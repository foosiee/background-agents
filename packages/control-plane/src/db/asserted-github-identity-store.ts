import { generateId } from "../auth/crypto";
import type { SqlDatabase } from "./sql-database";

/**
 * GitHub identities that someone other than GitHub vouches for.
 *
 * A Teleport sign-in can name the person's GitHub account (a user trait, or
 * the user's Teleport-linked GitHub identity; see
 * `auth/user/providers/teleport-github-link.ts`). That is an assertion by the
 * Teleport cluster, not proof from GitHub, so it is stored apart from real
 * GitHub identities: same `user_identities` table, but the provider is
 * `github_asserted:<proof>` instead of `github`, and the issuer is NULL.
 *
 * The distinct provider is the fence. Everything that treats a GitHub identity
 * as proof or a credential matches `provider = 'github'` exactly and so never
 * sees these rows: Better Auth's account lookup at a GitHub sign-in, admission,
 * the credential authority (`providerId === "github"`), PR-as-user tokens,
 * bot ingress (`getIdentity("github", ...)`), automation ownership, provenance
 * trailers and the merge conflict check. Only commit attribution
 * (`session/identity.ts`) reads them, and only when the user has no real
 * GitHub identity and no other user has proven this GitHub account.
 */

export type AssertedGitHubProof = "teleport_trait" | "teleport_git_login";

export const ASSERTED_GITHUB_PROVIDER_PREFIX = "github_asserted:";

export function assertedGitHubProvider(proof: AssertedGitHubProof): string {
  return `${ASSERTED_GITHUB_PROVIDER_PREFIX}${proof}`;
}

export function isAssertedGitHubProvider(provider: string): boolean {
  return provider.startsWith(ASSERTED_GITHUB_PROVIDER_PREFIX);
}

/** SQL LIKE pattern matching every asserted provider (`_` escaped). */
const ASSERTED_PROVIDER_LIKE = "github\\_asserted:%";

export interface GitHubAccountOwners {
  /** Users holding this GitHub account as a real (GitHub-proven) identity. */
  readonly proven: readonly string[];
  /** Users holding this GitHub account as an asserted identity. */
  readonly asserted: readonly string[];
}

export class AssertedGitHubIdentityStore {
  constructor(private readonly db: SqlDatabase) {}

  /** Who holds GitHub account `githubUserId`, proven or asserted. */
  async findOwners(githubUserId: string): Promise<GitHubAccountOwners> {
    const { results } = await this.db
      .prepare(
        `SELECT user_id, provider FROM user_identities
         WHERE provider_user_id = ?
           AND (provider = 'github' OR provider LIKE ? ESCAPE '\\')`
      )
      .bind(githubUserId, ASSERTED_PROVIDER_LIKE)
      .all<{ user_id: string; provider: string }>();
    const rows = results ?? [];
    return {
      proven: rows.filter((row) => row.provider === "github").map((row) => row.user_id),
      asserted: rows
        .filter((row) => isAssertedGitHubProvider(row.provider))
        .map((row) => row.user_id),
    };
  }

  /** The real GitHub identities (`provider = 'github'`) the user holds. */
  async listProvenGitHubUserIds(userId: string): Promise<string[]> {
    const { results } = await this.db
      .prepare(
        `SELECT provider_user_id FROM user_identities WHERE user_id = ? AND provider = 'github'`
      )
      .bind(userId)
      .all<{ provider_user_id: string }>();
    return (results ?? []).map((row) => row.provider_user_id);
  }

  /**
   * Make `identity` the user's only asserted GitHub identity: other asserted
   * rows of the user are removed, and an existing row for the same account
   * and proof is refreshed (its login may have been renamed). The insert never
   * takes over a row another user holds; the result says whether the user
   * ends up holding it.
   */
  async replace(
    userId: string,
    identity: { proof: AssertedGitHubProof; githubUserId: string; login: string }
  ): Promise<boolean> {
    const provider = assertedGitHubProvider(identity.proof);
    const now = Date.now();
    await this.db.batch([
      this.db
        .prepare(
          `DELETE FROM user_identities
           WHERE user_id = ? AND provider LIKE ? ESCAPE '\\'
             AND NOT (provider = ? AND provider_user_id = ?)`
        )
        .bind(userId, ASSERTED_PROVIDER_LIKE, provider, identity.githubUserId),
      this.db
        .prepare(
          `INSERT INTO user_identities
             (id, user_id, provider, provider_user_id, provider_login, provider_email, provider_issuer, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?)
           ON CONFLICT (provider, provider_user_id) DO UPDATE
             SET provider_login = excluded.provider_login, updated_at = excluded.updated_at
             WHERE user_identities.user_id = excluded.user_id`
        )
        .bind(generateId(), userId, provider, identity.githubUserId, identity.login, now, now),
    ]);
    const row = await this.db
      .prepare(`SELECT user_id FROM user_identities WHERE provider = ? AND provider_user_id = ?`)
      .bind(provider, identity.githubUserId)
      .first<{ user_id: string }>();
    return row?.user_id === userId;
  }

  /** Remove every asserted GitHub identity the user holds; returns how many. */
  async revokeAll(userId: string): Promise<number> {
    const result = await this.db
      .prepare(`DELETE FROM user_identities WHERE user_id = ? AND provider LIKE ? ESCAPE '\\'`)
      .bind(userId, ASSERTED_PROVIDER_LIKE)
      .run();
    return result.meta.changes;
  }
}
