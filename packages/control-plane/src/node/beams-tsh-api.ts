/**
 * The `beams` sandbox provider's Teleport access, by running `tsh`.
 *
 * Driving the CLI rather than Teleport's API keeps Machine ID identities,
 * per-cluster login state and delegated roles exactly as an operator sees them
 * with `tsh`. The behaviours handled here were observed on a real Beams
 * cluster (tsh 18.11): `beams rm` briefly refusing with "concurrently
 * modified" after a state change, `phase edit` and `phase rm` refusing with
 * "active operation" just after a build beam goes, and `phase snapshot
 * --final` exiting 255 after printing the snapshot because the beam shuts
 * down under the exec. `phase add --fork-from` opened no build beam on older
 * clusters and opens one on tsh 18.11.10 against a 19.0 proxy; both work.
 */

import { spawn } from "node:child_process";
import {
  BeamsApiError,
  type Beam,
  type BeamExecRequest,
  type BeamLaunchRequest,
  type BeamsApiErrorCode,
  type BeamsCallOptions,
  type BeamsSandboxApi,
  type PhaseBuild,
  type PhaseBuildRequest,
} from "../sandbox/beams-api";

export const DEFAULT_BEAMS_TSH_PATH = "tsh";

/** Attempts at a call while Teleport reports the resource busy. */
const BUSY_ATTEMPTS = 4;
const BUSY_RETRY_STEP_MS = 2_000;
const BUSY_PATTERN = /concurrently modified|active operation/;

/**
 * A freshly added beam refuses `beams exec` for a few seconds with "not ready
 * to accept SSH connections" (observed from ECS, 1.5 s after `beams add`).
 * Nothing ran, so the exec is retried until the beam takes it.
 */
const NOT_READY_PATTERN = /not ready to accept ssh/;
const NOT_READY_RETRY_MS = 2_000;
const NOT_READY_ATTEMPTS = 45;

const SNAPSHOT_DIGEST_PATTERN = /sha256:[0-9a-f]{64}/;

/** Longest tsh stderr excerpt kept in an error message. */
const STDERR_EXCERPT_CHARS = 800;

export interface BeamsTshConfig {
  tshPath: string;
  /** Machine ID identity file, passed as `-i`. */
  identityFile?: string;
  /** Proxy address, passed as `--proxy`. */
  proxy?: string;
}

export interface TshResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Runs tsh with the given arguments; replaced in tests. */
export type TshRunner = (
  args: readonly string[],
  options: { stdin?: string; signal?: AbortSignal }
) => Promise<TshResult>;

export function createBeamsTshApi(
  config: BeamsTshConfig,
  run: TshRunner = spawnTsh(config.tshPath),
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
): BeamsSandboxApi {
  const proxyArgs = config.proxy ? [`--proxy=${config.proxy}`] : [];
  const globalArgs: string[] = [
    ...(config.identityFile ? ["-i", config.identityFile] : []),
    ...proxyArgs,
  ];
  /** The configured identity, or the one a call names (a person's delegated identity). */
  const argsFor = (call?: BeamsCallOptions): string[] =>
    call?.identityFile ? ["-i", call.identityFile, ...proxyArgs] : globalArgs;

  async function tsh(
    args: readonly string[],
    options: {
      stdin?: string;
      signal?: AbortSignal;
      describe?: string;
      call?: BeamsCallOptions;
    } = {}
  ): Promise<string> {
    let result: TshResult;
    try {
      result = await run([...argsFor(options.call), ...args], {
        stdin: options.stdin,
        signal: options.signal,
      });
    } catch (error) {
      throw new BeamsApiError(
        `tsh ${options.describe ?? args.slice(0, 2).join(" ")}: ${String(error)}`,
        "transient",
        error
      );
    }
    if (result.exitCode !== 0) {
      const message = tshErrorMessage(result.stderr) || `exit status ${result.exitCode}`;
      throw new BeamsApiError(
        // Exec scripts can carry session values, so only the verb is named.
        `tsh ${options.describe ?? args.slice(0, 2).join(" ")}: ${message}`,
        classifyTshError(message)
      );
    }
    return result.stdout;
  }

  return {
    async launchBeam(
      request: BeamLaunchRequest,
      signal?: AbortSignal,
      call?: BeamsCallOptions
    ): Promise<Beam> {
      const args = ["beams", "add", "--no-console", "-f", "json", `--phase=${request.phase}`];
      if (request.roles.length > 0) args.push(`--roles=${request.roles.join(",")}`);
      if (request.region) args.push(`--region=${request.region}`);
      const stdout = await tsh(args, { signal, call });
      const beam = parseBeam(parseJson(stdout, "beams add"));
      if (!beam) {
        throw new BeamsApiError("tsh beams add returned no beam id", "failed");
      }
      return beam;
    },

    async describeBeam(
      beam: string,
      signal?: AbortSignal,
      call?: BeamsCallOptions
    ): Promise<Beam | null> {
      const stdout = await tsh(["beams", "ls", "-f", "json"], { signal, call });
      const trimmed = stdout.trim();
      if (trimmed === "" || trimmed === "null") return null;
      const rows = parseJson(trimmed, "beams ls");
      if (!Array.isArray(rows)) {
        throw new BeamsApiError("tsh beams ls did not return a list", "failed");
      }
      for (const row of rows) {
        const parsed = parseBeam(row);
        if (parsed && (parsed.uuid === beam || parsed.alias === beam)) return parsed;
      }
      return null;
    },

    async removeBeam(beam: string, signal?: AbortSignal, call?: BeamsCallOptions): Promise<void> {
      await ignoreNotFound(
        retryWhileBusy(() => tsh(["beams", "rm", beam], { signal, call }), signal)
      );
    },

    async exec(
      request: BeamExecRequest,
      signal?: AbortSignal,
      call?: BeamsCallOptions
    ): Promise<string> {
      // tsh joins the words after `--` and hands them to the remote shell, so
      // the script is quoted exactly once.
      return retryWhileNotReady(
        () =>
          tsh(["beams", "exec", request.beam, "--", "sh", "-lc", shellQuote(request.script)], {
            stdin: request.stdin,
            signal,
            describe: "beams exec",
            call,
          }),
        signal
      );
    },

    async publishBeam(
      beam: string,
      signal?: AbortSignal,
      call?: BeamsCallOptions
    ): Promise<string> {
      const output = await retryWhileBusy(
        () => tsh(["beams", "publish", beam], { signal, describe: "beams publish", call }),
        signal
      );
      const url = parsePublishedUrl(output);
      if (!url) {
        throw new BeamsApiError(`tsh beams publish printed no URL: ${output.trim()}`, "failed");
      }
      return url;
    },

    async startPhaseBuild(request: PhaseBuildRequest, signal?: AbortSignal): Promise<PhaseBuild> {
      const add = ["phase", "add", request.phase, "--no-console", "--format=json"];
      add.push(`--fork-from=${request.forkFrom}`);
      if (request.roles.length > 0) add.push(`--roles=${request.roles.join(",")}`);
      if (request.region) add.push(`--region=${request.region}`);
      let buildBeam = findBuildBeam(parseJsonOrNull(await tsh(add, { signal })));
      if (!buildBeam) {
        // A fork records the snapshot without opening a build; an edit opens
        // one from it, once the fork's own operation has settled.
        const edit = ["phase", "edit", request.phase, "--no-console", "--format=json"];
        const stdout = await retryWhileBusy(() => tsh(edit, { signal }), signal);
        buildBeam = findBuildBeam(parseJsonOrNull(stdout));
      }
      if (!buildBeam) {
        throw new BeamsApiError(
          `tsh phase edit opened no build beam for ${request.phase}`,
          "failed"
        );
      }
      return { phase: request.phase, buildBeam };
    },

    async finalizePhaseBuild(request: BeamExecRequest, signal?: AbortSignal): Promise<string> {
      let result: TshResult;
      try {
        result = await run(
          [
            ...globalArgs,
            "beams",
            "exec",
            request.beam,
            "--",
            "sh",
            "-lc",
            shellQuote(request.script),
          ],
          { stdin: request.stdin, signal }
        );
      } catch (error) {
        throw new BeamsApiError(`tsh beams exec: ${String(error)}`, "transient", error);
      }
      // The final snapshot shuts the beam down under the exec, which then
      // fails; the snapshot counts once tsh has printed it.
      const digest = parseSnapshotDigest(result.stdout);
      if (digest) return digest;
      const message = tshErrorMessage(result.stderr) || `exit status ${result.exitCode}`;
      throw new BeamsApiError(
        `tsh phase snapshot reported no snapshot: ${message}`,
        result.exitCode === 0 ? "failed" : classifyTshError(message)
      );
    },

    async removePhase(phase: string, signal?: AbortSignal): Promise<void> {
      await ignoreNotFound(retryWhileBusy(() => tsh(["phase", "rm", phase], { signal }), signal));
    },
  };

  /** Retries a call while Teleport says the resource is busy (linear backoff). */
  function retryWhileBusy<T>(call: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return retryOn(
      BUSY_PATTERN,
      BUSY_ATTEMPTS,
      (attempt) => attempt * BUSY_RETRY_STEP_MS,
      call,
      signal
    );
  }

  /** Retries an exec while a new beam is not yet taking SSH (fixed step). */
  function retryWhileNotReady<T>(call: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return retryOn(NOT_READY_PATTERN, NOT_READY_ATTEMPTS, () => NOT_READY_RETRY_MS, call, signal);
  }

  async function retryOn<T>(
    pattern: RegExp,
    attempts: number,
    delayMs: (attempt: number) => number,
    call: () => Promise<T>,
    signal?: AbortSignal
  ): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await call();
      } catch (error) {
        const matches = error instanceof BeamsApiError && pattern.test(error.message.toLowerCase());
        if (!matches || attempt >= attempts || signal?.aborted) throw error;
        await sleep(delayMs(attempt));
      }
    }
  }
}

async function ignoreNotFound(call: Promise<unknown>): Promise<void> {
  try {
    await call;
  } catch (error) {
    if (error instanceof BeamsApiError && error.code === "not_found") return;
    throw error;
  }
}

/** The build beam a `phase add/edit --format=json` reports, under any of the keys tsh builds used. */
export function findBuildBeam(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  for (const key of ["build_beam", "buildBeam", "beam"]) {
    const field = record[key];
    if (typeof field === "string" && field.trim()) return field.trim();
    const beam = parseBeam(field);
    if (beam) return beam.uuid;
  }
  for (const key of ["status", "spec"]) {
    const nested = findBuildBeam(record[key]);
    if (nested) return nested;
  }
  return null;
}

/** The digest from `tsh phase snapshot --format=json` output, which may follow other lines. */
export function parseSnapshotDigest(stdout: string): string | null {
  const start = stdout.indexOf("{");
  const end = stdout.lastIndexOf("}");
  if (start >= 0 && end > start) {
    const record = parseJsonOrNull(stdout.slice(start, end + 1));
    if (record && typeof record === "object") {
      const fields = record as Record<string, unknown>;
      for (const key of ["image_digest", "digest", "snapshot_digest"]) {
        const value = fields[key];
        if (typeof value === "string" && SNAPSHOT_DIGEST_PATTERN.test(value)) {
          return SNAPSHOT_DIGEST_PATTERN.exec(value)![0];
        }
      }
    }
  }
  return SNAPSHOT_DIGEST_PATTERN.exec(stdout)?.[0] ?? null;
}

function parseJsonOrNull(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** tsh's own `ERROR:` line when it printed one (it prints usage first on parse errors), else the tail. */
export function tshErrorMessage(stderr: string): string {
  // tsh colours its output; ANSI escapes would land in the session's error.
  // eslint-disable-next-line no-control-regex
  const text = stderr.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").trim();
  if (!text) return "";
  const lines = text.split("\n");
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index].trim();
    if (line.startsWith("ERROR:")) return line.slice("ERROR:".length).trim();
  }
  return lines.slice(-6).join("\n").slice(-STDERR_EXCERPT_CHARS);
}

export function classifyTshError(message: string): BeamsApiErrorCode {
  const text = message.toLowerCase();
  if (/not found|doesn't exist|does not exist/.test(text)) return "not_found";
  if (/limit|quota|too many|rate exceeded/.test(text)) return "quota";
  if (
    /concurrently modified|active operation|not ready to accept ssh|connection refused|connection reset|timed out|timeout|temporarily|unavailable|\beof\b/.test(
      text
    )
  ) {
    return "transient";
  }
  return "failed";
}

function parseJson(text: string, verb: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new BeamsApiError(`tsh ${verb} printed output that is not JSON`, "failed", error);
  }
}

function stringField(record: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

/** Field names follow tsh's JSON (tool/tsh/common/beams.go), with the aliases older builds used. */
export function parseBeam(value: unknown): Beam | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const uuid = stringField(record, "uuid");
  const alias = stringField(record, "id", "alias", "name");
  if (!uuid && !alias) return null;
  const expires = stringField(record, "expires", "expires_at");
  const expiresAtMs = expires ? Date.parse(expires) : NaN;
  return {
    uuid: uuid ?? alias!,
    alias: alias ?? uuid!,
    expiresAtMs: Number.isFinite(expiresAtMs) ? expiresAtMs : null,
    region: stringField(record, "region"),
  };
}

function spawnTsh(tshPath: string): TshRunner {
  return (args, options) =>
    new Promise((resolve, reject) => {
      const child = spawn(tshPath, args, {
        stdio: ["pipe", "pipe", "pipe"],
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
      child.stdin.on("error", () => {
        // A tsh that exits before reading stdin reports through its exit code.
      });
      child.stdin.end(options.stdin ?? "");
    });
}

/** The URL `tsh beams publish` prints (`URL: https://<beam>-<id>.<cluster>`), without a trailing slash. */
export function parsePublishedUrl(output: string): string | null {
  const match = /^\s*URL:\s*(https:\/\/\S+)/m.exec(output);
  return match ? match[1].replace(/\/+$/, "") : null;
}
