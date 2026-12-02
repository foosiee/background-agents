/**
 * Signed provenance trailers (prototype).
 *
 * With `COMMIT_PROVENANCE_TRAILERS=required`, the commit-signing endpoint signs
 * a commit only when the message's trailer block names the session's owner,
 * the session, and the sandbox that asked for the signature. The deployment's
 * signing key then covers those trailers, so a GitHub-Verified commit carries
 * an unforgeable "who asked / where it ran" claim.
 *
 * Policy: every commit the endpoint signs must carry matching trailers, merges,
 * amends and rewrites included. The sandbox's Git hooks re-stamp the trailers
 * with the current session's values on every commit Git creates (rebase,
 * cherry-pick, revert, merge, amend), so a rewritten commit attests where it
 * was re-created, not where its predecessor was made. Tag objects and any
 * other non-commit payload are refused while required.
 */

import { SessionIndexStore } from "../db/session-index";
import type { SqlDatabase } from "../db/sql-database";
import { UserStore } from "../db/user-store";
import { resolveSandboxBackendName } from "../sandbox/provider-name";
import { TELEPORT_IDENTITY_PROVIDER } from "../session/sandbox-lifecycle-adapters";

export const PROVENANCE_TRAILER_KEYS = {
  requestedBy: "Requested-by",
  session: "Open-Inspect-Session",
  sandbox: "Open-Inspect-Sandbox",
} as const;

export type ProvenanceTrailerMode = "off" | "required";

/**
 * The header a sandbox runtime sends when it fetches its signing
 * configuration, listing what it understands. Mirrored in the runtime's
 * git_signing.py; runtimes from before provenance trailers send none.
 */
export const SIGNING_CAPABILITIES_HEADER = "X-Open-Inspect-Signing-Capabilities";
export const PROVENANCE_TRAILERS_CAPABILITY = "provenance-trailers";

/** Whether the runtime fetching its configuration can stamp provenance trailers. */
export function runtimeSupportsProvenanceTrailers(request: Request): boolean {
  const header = request.headers.get(SIGNING_CAPABILITIES_HEADER) ?? "";
  return header
    .split(",")
    .some((capability) => capability.trim().toLowerCase() === PROVENANCE_TRAILERS_CAPABILITY);
}

/**
 * `required` turns enforcement on; unset, empty or `off` leaves signing as it
 * was. Any other value fails closed as `required`, so a typo cannot silently
 * disable a control an operator meant to turn on.
 */
export function resolveProvenanceTrailerMode(value: string | undefined): ProvenanceTrailerMode {
  const normalized = value?.trim().toLowerCase() ?? "";
  if (normalized === "" || normalized === "off") return "off";
  return "required";
}

export interface CommitTrailer {
  key: string;
  value: string;
}

/** What the session's commits must say, as resolved from authenticated state. */
export interface ExpectedProvenance {
  requestedBy: string;
  session: string;
  /**
   * Accepted `Open-Inspect-Sandbox` values, canonical first. Both name the
   * current sandbox generation: `<provider>/<provider object id>` once the
   * spawn has recorded it, else `<provider>/<Open-Inspect sandbox id>`.
   */
  sandboxes: string[];
}

/** The trailers the sandbox should stamp, in order. */
export function expectedTrailers(expected: ExpectedProvenance): CommitTrailer[] {
  return [
    { key: PROVENANCE_TRAILER_KEYS.requestedBy, value: expected.requestedBy },
    { key: PROVENANCE_TRAILER_KEYS.session, value: expected.session },
    { key: PROVENANCE_TRAILER_KEYS.sandbox, value: expected.sandboxes[0] },
  ];
}

export interface SessionOwnerIdentity {
  userId: string;
  identities: ReadonlyArray<{
    provider: string;
    providerUserId: string;
    providerLogin: string | null;
  }>;
}

/**
 * The requester as a namespaced name: the owner's Teleport username when they
 * have a Teleport identity, else their GitHub login, else their Open-Inspect
 * user id. The namespace keeps a Teleport user and a GitHub login that share a
 * name from reading as the same person.
 */
export function resolveRequester(owner: SessionOwnerIdentity): string {
  const teleport = owner.identities.find((i) => i.provider === TELEPORT_IDENTITY_PROVIDER);
  if (teleport) return `teleport:${teleport.providerLogin || teleport.providerUserId}`;
  const github = owner.identities.find((i) => i.provider === "github");
  if (github?.providerLogin) return `github:${github.providerLogin}`;
  return `open-inspect:${owner.userId}`;
}

const SAFE_TRAILER_VALUE = /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/;

export interface ExpectedProvenanceInput {
  sessionId: string;
  owner: SessionOwnerIdentity | null;
  sandboxProvider: string;
  sandboxId: string | null | undefined;
  providerObjectId: string | null | undefined;
}

/** Null when any part cannot be attested (no owner, no sandbox, unsafe value). */
export function buildExpectedProvenance(input: ExpectedProvenanceInput): ExpectedProvenance | null {
  if (!input.owner) return null;
  const sandboxes = [input.providerObjectId, input.sandboxId]
    .filter((id): id is string => typeof id === "string" && id.length > 0)
    .map((id) => `${input.sandboxProvider}/${id}`);
  if (sandboxes.length === 0) return null;
  const expected: ExpectedProvenance = {
    requestedBy: resolveRequester(input.owner),
    session: input.sessionId,
    sandboxes: [...new Set(sandboxes)],
  };
  const values = [expected.requestedBy, expected.session, ...expected.sandboxes];
  return values.every((value) => SAFE_TRAILER_VALUE.test(value)) ? expected : null;
}

/**
 * Resolve the session's expected provenance the way the Beams launch resolves
 * its owner: D1 `sessions.user_id`, then that user's identities.
 */
export async function resolveExpectedProvenance(
  db: SqlDatabase,
  sandboxProviderSetting: string | undefined,
  principal: {
    sessionId: string;
    sandboxId?: string | null;
    providerObjectId?: string | null;
  }
): Promise<ExpectedProvenance | null> {
  const entry = await new SessionIndexStore(db).get(principal.sessionId);
  const userId = entry?.userId;
  const owner = userId
    ? { userId, identities: await new UserStore(db).getIdentitiesForUser(userId) }
    : null;
  return buildExpectedProvenance({
    sessionId: principal.sessionId,
    owner,
    sandboxProvider: resolveSandboxBackendName(sandboxProviderSetting),
    sandboxId: principal.sandboxId,
    providerObjectId: principal.providerObjectId,
  });
}

export interface ParsedSigningPayload {
  /** `commit` when the object starts with a `tree` header. */
  kind: "commit" | "other";
  message: string;
}

/** Split a Git object buffer into its kind and message (everything after the header block). */
export function parseSigningPayload(payload: Uint8Array): ParsedSigningPayload | null {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(payload);
  } catch {
    return null;
  }
  // Header continuation lines start with a space, so the first empty line
  // always ends the header block.
  const boundary = text.indexOf("\n\n");
  if (boundary < 0) return null;
  return {
    kind: text.startsWith("tree ") ? "commit" : "other",
    message: text.slice(boundary + 2),
  };
}

const TRAILER_LINE = /^([A-Za-z0-9-]+)[ \t]*:[ \t]*(.*)$/;
const CHERRY_PICKED_PREFIX = "(cherry picked from commit ";

/**
 * Parse a commit message's trailer block the way `git interpret-trailers
 * --parse` does: the last paragraph, never the subject paragraph, counts as a
 * trailer block when every line is a trailer, or when at least a quarter are
 * and one is a `Signed-off-by` or cherry-pick line.
 */
export function parseTrailers(message: string): CommitTrailer[] {
  const lines = message.split("\n");
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();

  const subjectEnd = lines.findIndex((line) => line.trim() === "");
  if (subjectEnd < 0) return [];

  let blockStart = lines.length;
  while (blockStart > subjectEnd + 1 && lines[blockStart - 1].trim() !== "") blockStart--;
  const block = lines.slice(blockStart);
  if (block.length === 0) return [];

  const trailers: CommitTrailer[] = [];
  let nonTrailerLines = 0;
  let recognizedPrefix = false;
  let current: CommitTrailer | null = null;
  for (const line of block) {
    if (current && /^[ \t]/.test(line)) {
      current.value = `${current.value} ${line.trim()}`.trim();
      continue;
    }
    const match = TRAILER_LINE.exec(line);
    if (match) {
      current = { key: match[1], value: match[2].trim() };
      trailers.push(current);
      if (current.key.toLowerCase() === "signed-off-by") recognizedPrefix = true;
      continue;
    }
    current = null;
    nonTrailerLines++;
    if (line.startsWith(CHERRY_PICKED_PREFIX)) recognizedPrefix = true;
  }

  if (trailers.length === 0) return [];
  if (nonTrailerLines === 0) return trailers;
  return recognizedPrefix && trailers.length * 3 >= nonTrailerLines ? trailers : [];
}

export type ProvenanceCheck = { ok: true } | { ok: false; reason: string };

/** Decide whether `payload` may be signed for a session expecting `expected`. */
export function checkCommitProvenance(
  payload: Uint8Array,
  expected: ExpectedProvenance
): ProvenanceCheck {
  const parsed = parseSigningPayload(payload);
  if (!parsed) return { ok: false, reason: "payload is not a UTF-8 Git object" };
  if (parsed.kind !== "commit") {
    return { ok: false, reason: "only commits can be signed while provenance is required" };
  }

  const trailers = parseTrailers(parsed.message);
  const checks: Array<{ key: string; accepted: string[] }> = [
    { key: PROVENANCE_TRAILER_KEYS.requestedBy, accepted: [expected.requestedBy] },
    { key: PROVENANCE_TRAILER_KEYS.session, accepted: [expected.session] },
    { key: PROVENANCE_TRAILER_KEYS.sandbox, accepted: expected.sandboxes },
  ];
  for (const { key, accepted } of checks) {
    const found = trailers.filter((t) => t.key.toLowerCase() === key.toLowerCase());
    if (found.length === 0) return { ok: false, reason: `missing ${key} trailer` };
    if (found.length > 1) return { ok: false, reason: `more than one ${key} trailer` };
    if (!accepted.includes(found[0].value)) {
      return {
        ok: false,
        reason: `${key} trailer does not match this session (expected ${accepted[0]})`,
      };
    }
  }
  return { ok: true };
}
