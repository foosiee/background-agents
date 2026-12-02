/**
 * Delegated Beams identities: turns a person's Teleport delegation session into
 * an identity file the control plane's bot can run `tsh` with, so a beam
 * starts as that person (BEAMS_IDENTITY_MODE=delegated).
 *
 * The person grants the bot a session with
 * `tsh delegation create-session --bot=<bot> ...`; `tbot` then issues the bot
 * an identity for it when its identity output names `delegation_session_id`.
 * The tbot CLI has no flag for that, so each run gets a generated config (JSON,
 * which tbot reads as YAML). Runs are serialized because tbot locks its
 * storage, and each identity is reused until shortly before it expires.
 */

import { spawn } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  BeamsApiError,
  type BeamsDelegatedIdentities,
  type DelegatedBeamsIdentity,
} from "../sandbox/beams-api";
import { tshErrorMessage } from "./beams-tsh-api";
import { sshCertificateFromIdentityFile } from "./teleport-git-login";

export const DEFAULT_TBOT_PATH = "tbot";

/** An identity is renewed once less than this is left on it. */
const RENEW_BEFORE_EXPIRY_MS = 10 * 60 * 1000;
/** Teleport delegation session ids are UUIDs; anything else never reaches a config file. */
const DELEGATION_SESSION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface BeamsIdentityBrokerConfig {
  tbotPath: string;
  /** Teleport proxy address, `host:443`. */
  proxy: string;
  /** tbot's own storage: the bot's renewable identity. */
  storageDir: string;
  /** How the bot joins on first run (`token`, a cloud method, ...). */
  joinMethod: string;
  /** Join token or the path of a file holding it; needed only for the first join. */
  token?: string;
  /** Where each delegated identity is written, one directory per session. */
  outputRoot: string;
}

export interface TbotResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Who an issued identity acts for and until when; read from its TLS certificate. */
export type IdentityInspector = (
  outputDir: string
) => Promise<{ teleportUser: string | null; expiresAtMs: number }>;

export type TbotRunner = (
  args: readonly string[],
  options: { signal?: AbortSignal }
) => Promise<TbotResult>;

export function isDelegationSessionId(value: string): boolean {
  return DELEGATION_SESSION_ID_PATTERN.test(value);
}

export function createBeamsIdentityBroker(
  config: BeamsIdentityBrokerConfig,
  run: TbotRunner = spawnTbot(config.tbotPath),
  now: () => number = Date.now,
  inspect: IdentityInspector = inspectIdentityCertificate
): BeamsDelegatedIdentities {
  const cache = new Map<string, DelegatedBeamsIdentity>();
  let queue: Promise<unknown> = Promise.resolve();

  async function issue(delegationSessionId: string, signal?: AbortSignal) {
    const directory = path.join(config.outputRoot, sessionDirectoryName(delegationSessionId));
    const outputDir = path.join(directory, "out");
    await mkdir(outputDir, { recursive: true, mode: 0o700 });
    const configFile = path.join(directory, "tbot.json");
    await writeFile(
      configFile,
      JSON.stringify(tbotConfig(config, delegationSessionId, outputDir), null, 2),
      { mode: 0o600 }
    );

    let result: TbotResult;
    try {
      result = await run(["start", "-c", configFile], { signal });
    } catch (error) {
      throw new BeamsApiError(`tbot: ${String(error)}`, "transient", error);
    }
    if (result.exitCode !== 0) {
      const message = tshErrorMessage(result.stderr) || `exit status ${result.exitCode}`;
      throw new BeamsApiError(`tbot could not issue a delegated identity: ${message}`, "failed");
    }

    let inspected: Awaited<ReturnType<IdentityInspector>>;
    try {
      inspected = await inspect(outputDir);
    } catch (error) {
      throw new BeamsApiError("tbot wrote no delegated identity", "failed", error);
    }
    if (!inspected.teleportUser) {
      throw new BeamsApiError("The delegated identity names no Teleport user", "failed");
    }
    const identityFile = path.join(outputDir, "identity");
    const sshCertificate = await readSshCertificate(identityFile);
    return {
      identityFile,
      teleportUser: inspected.teleportUser,
      expiresAtMs: inspected.expiresAtMs,
      ...(sshCertificate ? { sshCertificate } : {}),
    };
  }

  return {
    identityFor(delegationSessionId, signal) {
      if (!isDelegationSessionId(delegationSessionId)) {
        return Promise.reject(
          new BeamsApiError("That is not a Teleport delegation session id", "failed")
        );
      }
      const cached = cache.get(delegationSessionId);
      if (cached && cached.expiresAtMs - now() > RENEW_BEFORE_EXPIRY_MS) {
        return Promise.resolve(cached);
      }
      const next = queue.then(async () => {
        const fresh = cache.get(delegationSessionId);
        if (fresh && fresh.expiresAtMs - now() > RENEW_BEFORE_EXPIRY_MS) return fresh;
        const identity = await issue(delegationSessionId, signal);
        cache.set(delegationSessionId, identity);
        return identity;
      });
      // One failed issue must not wedge the next.
      queue = next.catch(() => undefined);
      return next;
    },
  };
}

/** The tbot config for one delegated identity; tbot reads JSON as YAML. */
export function tbotConfig(
  config: BeamsIdentityBrokerConfig,
  delegationSessionId: string,
  outputDir: string
): Record<string, unknown> {
  return {
    version: "v2",
    proxy_server: config.proxy,
    onboarding: {
      join_method: config.joinMethod,
      ...(config.token ? { token: config.token } : {}),
    },
    storage: { type: "directory", path: config.storageDir },
    oneshot: true,
    outputs: [
      {
        type: "identity",
        delegation_session_id: delegationSessionId,
        destination: { type: "directory", path: outputDir },
      },
    ],
  };
}

/** A directory name for a session that never puts the id itself on disk paths. */
function sessionDirectoryName(delegationSessionId: string): string {
  return createHash("sha256").update(delegationSessionId).digest("hex").slice(0, 16);
}

/** The identity file's SSH certificate line, for GitHub linking; absent is not an error. */
async function readSshCertificate(identityFile: string): Promise<string | undefined> {
  try {
    return sshCertificateFromIdentityFile(await readFile(identityFile, "utf8")) ?? undefined;
  } catch {
    return undefined;
  }
}

async function inspectIdentityCertificate(outputDir: string) {
  const certificate = new X509Certificate(await readFile(path.join(outputDir, "tlscert")));
  return {
    teleportUser: certificateUser(certificate),
    expiresAtMs: Date.parse(certificate.validTo),
  };
}

/** Teleport puts the username in the certificate subject's CN. */
export function certificateUser(certificate: X509Certificate): string | null {
  for (const line of certificate.subject.split("\n")) {
    if (line.startsWith("CN=")) return line.slice("CN=".length).trim() || null;
  }
  return null;
}

function spawnTbot(tbotPath: string): TbotRunner {
  return (args, options) =>
    new Promise((resolve, reject) => {
      const child = spawn(tbotPath, args, {
        stdio: ["ignore", "pipe", "pipe"],
        signal: options.signal,
      });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
      child.on("error", reject);
      child.on("close", (code) =>
        resolve({
          exitCode: code ?? 1,
          stdout: Buffer.concat(stdout).toString("utf8"),
          stderr: Buffer.concat(stderr).toString("utf8"),
        })
      );
    });
}
