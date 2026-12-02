/**
 * GitHub links from the identity Teleport holds after `tsh git login`
 * ("route 2" in docs/research/teleport-github-identity.md, beamo repo).
 *
 * `tsh git login` runs a GitHub OAuth flow through the cluster's GitHub
 * integration (a `git_server`, which needs GitHub Enterprise Cloud). Auth
 * records the GitHub login and numeric ID it read from GitHub's `/user` with
 * that OAuth token on the person's user login state, and from then on puts
 * them in every certificate it issues for the person: the SSH certificate's
 * `github-login@goteleport.com` and `github-id@goteleport.com` extensions, and
 * the TLS certificate's subject (OID 1.3.9999.2.35, ID only). The App Access
 * JWT carries neither, so the sign-in assertion alone can't link.
 *
 * Two readers, both `proof: "teleport_git_login"`:
 *
 * - `createTeleportCertificateGitHubLinkSource`: reads the extensions from an
 *   SSH certificate issued for the person, in practice the delegated identity
 *   tbot mints from their delegation session (BEAMS_IDENTITY_MODE=delegated).
 *   Delegated certificates take the GitHub identity from the person's user
 *   login state, so this sees `tsh git login` identities. Needs no extra RBAC.
 * - `createTeleportUserGitHubLinkSource`: reads `spec.github_identities` from
 *   `tctl get user/<name>` with the shared identity, which needs `user: read`.
 *   It sees identities stored on the user resource (users created by a GitHub
 *   SSO connector, or an admin's edit), but not `tsh git login` ones: those
 *   live only in the user login state, which tctl can't read in v19.
 *
 * Trust: an admin who can write users (or user login states) can set any
 * GitHub identity, and certificates then carry it. Teleport checks the
 * person's OAuth token against the certificate's GitHub ID only when the
 * proxy uses that token, not when it issues the certificate. So a link from
 * either reader is the cluster's assertion, fit for attribution, never a
 * credential.
 *
 * No Node built-ins here: the file-reading and process-spawning halves are in
 * src/node/teleport-git-login.ts.
 */

import { githubLoginSchema } from "@open-inspect/shared/types/github-identity";
import type { BeamsDelegatedIdentities } from "../../../sandbox/beams-api";
import type { TeleportGitHubLink, TeleportGitHubLinkSource } from "./teleport-github-link";

/** SSH certificate extension holding the GitHub login (teleport `constants.go`). */
export const TELEPORT_GITHUB_LOGIN_EXTENSION = "github-login@goteleport.com";
/** SSH certificate extension holding the numeric GitHub user ID. */
export const TELEPORT_GITHUB_ID_EXTENSION = "github-id@goteleport.com";

const GITHUB_USER_ID_PATTERN = /^[1-9][0-9]{0,15}$/;

type TeleportUser = Parameters<TeleportGitHubLinkSource["githubLinkFor"]>[0];

/** A GitHub login and optional numeric ID as a link, or null when either is malformed. */
export function teleportGitLoginLink(login: unknown, userId: unknown): TeleportGitHubLink | null {
  const parsedLogin = githubLoginSchema.safeParse(login);
  if (!parsedLogin.success) return null;
  if (userId === undefined || userId === null || userId === "") {
    return { login: parsedLogin.data, proof: "teleport_git_login" };
  }
  const id = typeof userId === "number" ? String(userId) : userId;
  if (typeof id !== "string" || !GITHUB_USER_ID_PATTERN.test(id)) return null;
  const numeric = Number(id);
  if (!Number.isSafeInteger(numeric)) return null;
  return { login: parsedLogin.data, userId: numeric, proof: "teleport_git_login" };
}

// ── SSH certificates ────────────────────────────────────────────────

export interface OpenSshCertificate {
  readonly type: string;
  /** Teleport sets the key ID to the Teleport username. */
  readonly keyId: string;
  readonly principals: readonly string[];
  /** Seconds since the epoch; 2^64-1 (forever) is reported as Infinity. */
  readonly validAfter: number;
  readonly validBefore: number;
  /** Extension name to value; flag extensions (`permit-pty`) map to "". */
  readonly extensions: Readonly<Record<string, string>>;
}

/** The public-key fields between the nonce and the serial, per certificate type (PROTOCOL.certkeys). */
const PUBLIC_KEY_FIELDS: Record<string, number> = {
  "ssh-rsa-cert-v01@openssh.com": 2, // e, n
  "ssh-dss-cert-v01@openssh.com": 4, // p, q, g, y
  "ecdsa-sha2-nistp256-cert-v01@openssh.com": 2, // curve, Q
  "ecdsa-sha2-nistp384-cert-v01@openssh.com": 2,
  "ecdsa-sha2-nistp521-cert-v01@openssh.com": 2,
  "ssh-ed25519-cert-v01@openssh.com": 1, // pk
  "sk-ecdsa-sha2-nistp256-cert-v01@openssh.com": 3, // curve, Q, application
  "sk-ssh-ed25519-cert-v01@openssh.com": 2, // pk, application
};

const USER_CERTIFICATE = 1;

class SshReader {
  private offset = 0;
  constructor(private readonly bytes: Uint8Array) {}

  uint32(): number {
    if (this.offset + 4 > this.bytes.length) throw new Error("truncated SSH certificate");
    const b = this.bytes;
    const o = this.offset;
    this.offset += 4;
    return ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3];
  }

  uint64(): number {
    const high = this.uint32();
    const low = this.uint32();
    if (high === 0xffffffff && low === 0xffffffff) return Infinity;
    return high * 2 ** 32 + low;
  }

  bytesField(): Uint8Array {
    const length = this.uint32();
    if (this.offset + length > this.bytes.length) throw new Error("truncated SSH certificate");
    const value = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return value;
  }

  string(): string {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(this.bytesField());
  }

  get done(): boolean {
    return this.offset >= this.bytes.length;
  }
}

/**
 * Parses an OpenSSH certificate line (`<type> <base64> [comment]`), such as a
 * tbot `key-cert.pub` or the certificate line of an identity file. It does not
 * check the CA signature: the caller trusts where the certificate came from.
 */
export function parseOpenSshCertificate(line: string): OpenSshCertificate {
  const [type, encoded] = line.trim().split(/\s+/);
  const keyFields = type ? PUBLIC_KEY_FIELDS[type] : undefined;
  if (!type || !encoded || keyFields === undefined) {
    throw new Error("not an OpenSSH certificate");
  }
  let raw: string;
  try {
    raw = atob(encoded);
  } catch {
    throw new Error("OpenSSH certificate is not base64");
  }
  const reader = new SshReader(Uint8Array.from(raw, (char) => char.charCodeAt(0)));
  if (reader.string() !== type) throw new Error("OpenSSH certificate type mismatch");
  reader.bytesField(); // nonce
  for (let field = 0; field < keyFields; field++) reader.bytesField();
  reader.uint64(); // serial
  const certificateType = reader.uint32();
  if (certificateType !== USER_CERTIFICATE) throw new Error("not an SSH user certificate");
  const keyId = reader.string();
  const principals = readStrings(reader.bytesField());
  const validAfter = reader.uint64();
  const validBefore = reader.uint64();
  reader.bytesField(); // critical options
  const extensions = readOptions(reader.bytesField());
  return { type, keyId, principals, validAfter, validBefore, extensions };
}

function readStrings(bytes: Uint8Array): string[] {
  const reader = new SshReader(bytes);
  const values: string[] = [];
  while (!reader.done) values.push(reader.string());
  return values;
}

/** Name/data pairs; a non-empty data field wraps the value in one more SSH string. */
function readOptions(bytes: Uint8Array): Record<string, string> {
  const reader = new SshReader(bytes);
  const options: Record<string, string> = {};
  while (!reader.done) {
    const name = reader.string();
    const data = reader.bytesField();
    options[name] = data.length === 0 ? "" : new SshReader(data).string();
  }
  return options;
}

/**
 * The GitHub link in an SSH certificate Teleport issued for `teleportUser`:
 * null when the certificate is for someone else, has expired, or carries no
 * (or a malformed) GitHub identity.
 */
export function githubLinkFromSshCertificate(
  certificateLine: string,
  teleportUser: string,
  nowMs: number = Date.now()
): TeleportGitHubLink | null {
  const certificate = parseOpenSshCertificate(certificateLine);
  if (certificate.keyId.toLowerCase() !== teleportUser.toLowerCase()) return null;
  if (certificate.validBefore * 1000 <= nowMs) return null;
  const login = certificate.extensions[TELEPORT_GITHUB_LOGIN_EXTENSION];
  if (!login) return null;
  return teleportGitLoginLink(login, certificate.extensions[TELEPORT_GITHUB_ID_EXTENSION]);
}

/** Supplies an SSH certificate Teleport issued for a person, or null when there is none. */
export interface TeleportSshCertificateSource {
  sshCertificateFor(teleportUser: string, signal?: AbortSignal): Promise<string | null>;
}

/** Links from a certificate Teleport issued for the person, such as their delegated identity. */
export function createTeleportCertificateGitHubLinkSource(
  certificates: TeleportSshCertificateSource,
  now: () => number = Date.now
): TeleportGitHubLinkSource {
  return {
    async githubLinkFor(teleport: TeleportUser, signal?: AbortSignal) {
      const certificate = await certificates.sshCertificateFor(teleport.username, signal);
      if (!certificate) return null;
      return githubLinkFromSshCertificate(certificate, teleport.username, now());
    },
  };
}

export interface DelegatedIdentityCertificatesDeps {
  /** The delegation session a Teleport user granted this deployment, or null. */
  delegationSessionFor(teleportUser: string, signal?: AbortSignal): Promise<string | null>;
  identities: BeamsDelegatedIdentities;
}

/**
 * SSH certificates from people's delegated identities (BEAMS_IDENTITY_MODE=delegated),
 * for `createTeleportCertificateGitHubLinkSource`. The broker reads each
 * identity's certificate when it mints it, so this needs no file access.
 */
export function delegatedIdentityCertificates(
  deps: DelegatedIdentityCertificatesDeps
): TeleportSshCertificateSource {
  return {
    async sshCertificateFor(teleportUser, signal) {
      const delegationSessionId = await deps.delegationSessionFor(teleportUser, signal);
      if (!delegationSessionId) return null;
      const identity = await deps.identities.identityFor(delegationSessionId, signal);
      if (identity.teleportUser.toLowerCase() !== teleportUser.toLowerCase()) return null;
      return identity.sshCertificate ?? null;
    },
  };
}

// ── The user resource, through tctl ─────────────────────────────────

export interface TeleportCliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Runs tctl with the given arguments; replaced in tests. */
export type TctlRunner = (
  args: readonly string[],
  options: { signal?: AbortSignal }
) => Promise<TeleportCliResult>;

export interface TeleportUserReaderConfig {
  /** Machine ID identity file, passed as `-i`. */
  readonly identityFile?: string;
  /** Proxy or auth address, passed as `--auth-server`; required with an identity file. */
  readonly authServer?: string;
}

/** Teleport usernames tctl can name as `user/<name>` without being read as a flag or a second ref. */
const TCTL_USERNAME_PATTERN = /^[^\s/,-][^\s/,]*$/;

/** The first GitHub identity of the named user in `tctl get user/<name> --format=json` output. */
export function githubLinkFromUserResource(
  stdout: string,
  teleportUser: string
): TeleportGitHubLink | null {
  const parsed: unknown = JSON.parse(stdout);
  const resources = Array.isArray(parsed) ? parsed : [parsed];
  for (const resource of resources) {
    if (!isRecord(resource) || resource.kind !== "user") continue;
    const metadata = isRecord(resource.metadata) ? resource.metadata : {};
    if (metadata.name !== teleportUser) continue;
    const spec = isRecord(resource.spec) ? resource.spec : {};
    const identities = Array.isArray(spec.github_identities) ? spec.github_identities : [];
    // Teleport keeps at most one and uses the first (services.FindGitHubIdentity).
    const first: unknown = identities[0];
    if (!isRecord(first)) return null;
    return teleportGitLoginLink(first.username, first.user_id);
  }
  return null;
}

/** Links from the user resource, read with the shared identity (`user: read`). */
export function createTeleportUserGitHubLinkSource(
  config: TeleportUserReaderConfig,
  run: TctlRunner
): TeleportGitHubLinkSource {
  const globalArgs = [
    ...(config.identityFile ? ["-i", config.identityFile] : []),
    ...(config.authServer ? [`--auth-server=${config.authServer}`] : []),
  ];
  return {
    async githubLinkFor(teleport: TeleportUser, signal?: AbortSignal) {
      if (!TCTL_USERNAME_PATTERN.test(teleport.username)) return null;
      const result = await run(
        [...globalArgs, "get", `user/${teleport.username}`, "--format=json"],
        { signal }
      );
      if (result.exitCode !== 0) {
        // v19 says `"user" "<name>/params" does not exist`; older tctl said "not found".
        if (/not found|does not exist/i.test(result.stderr)) return null;
        throw new Error(
          `tctl get user: ${firstLine(result.stderr) || `exit status ${result.exitCode}`}`
        );
      }
      return githubLinkFromUserResource(result.stdout, teleport.username);
    },
  };
}

// ── Composition ─────────────────────────────────────────────────────

/** The first source that links; later sources are asked only when earlier ones return null. */
export function firstTeleportGitHubLink(
  ...sources: readonly TeleportGitHubLinkSource[]
): TeleportGitHubLinkSource {
  return {
    async githubLinkFor(teleport: TeleportUser, signal?: AbortSignal) {
      for (const source of sources) {
        const link = await source.githubLinkFor(teleport, signal);
        if (link) return link;
      }
      return null;
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function firstLine(text: string): string {
  // tctl colours its "ERROR:" prefix.
  // eslint-disable-next-line no-control-regex
  const plain = text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").trim();
  const error = plain.split("\n").find((line) => line.trim().startsWith("ERROR:"));
  return (error ? error.trim().slice("ERROR:".length).trim() : plain.split("\n")[0]).slice(0, 400);
}
