/**
 * Linking a Teleport user's GitHub account at Teleport sign-in.
 *
 * Someone who signs in only through Teleport App Access has no GitHub identity
 * in Open-Inspect, so their commits fall back to the Open-Inspect author. When
 * the Teleport cluster says which GitHub account is theirs, a
 * `TeleportGitHubLinkSource` reads that from the verified App Access
 * assertion, and `TeleportGitHubLinker` resolves the login to a GitHub user ID
 * through the deployment's GitHub App and stores it as an *asserted* GitHub
 * identity (`db/asserted-github-identity-store.ts`).
 *
 * An asserted identity sets the commit author (the GitHub noreply address) and
 * lets an App-authored PR mention the person. It is never admission evidence,
 * never a credential (no tokens, no PR-as-user), never matched by a GitHub
 * sign-in or bot ingress, and never takes a GitHub account another user has
 * proven through GitHub.
 *
 * The assertion is re-derived at every Teleport sign-in: a changed source value
 * replaces the stored identity and a missing one removes it.
 */

import { githubLoginSchema } from "@open-inspect/shared/types/github-identity";
import type { GitHubUserAccount } from "../../github-app";
import type {
  AssertedGitHubIdentityStore,
  AssertedGitHubProof,
} from "../../../db/asserted-github-identity-store";
import { createLogger } from "../../../logger";

const log = createLogger("auth:teleport-github-link");

// ── Shared interface ────────────────────────────────────────────────

export interface TeleportGitHubLink {
  login: string;
  userId?: number;
  proof: "teleport_trait" | "teleport_git_login";
}

export interface TeleportGitHubLinkSource {
  githubLinkFor(
    teleport: { username: string; traits: Readonly<Record<string, readonly string[] | null>> },
    signal?: AbortSignal
  ): Promise<TeleportGitHubLink | null>;
}

// ── Trait source ────────────────────────────────────────────────────

/**
 * Reads the GitHub username from one Teleport user trait, such as
 * `github_username`, which an operator sets on the user (`tctl users update
 * --set-traits`) or maps from the SSO connector. A trait holding several
 * distinct logins is ambiguous and links nothing.
 */
export class TeleportTraitGitHubLinkSource implements TeleportGitHubLinkSource {
  constructor(private readonly traitName: string) {}

  async githubLinkFor(teleport: {
    username: string;
    traits: Readonly<Record<string, readonly string[] | null>>;
  }): Promise<TeleportGitHubLink | null> {
    const values = (teleport.traits[this.traitName] ?? [])
      .map((value) => value.trim())
      .filter((value) => value !== "");
    const distinct = [...new Set(values.map((value) => value.toLowerCase()))];
    if (distinct.length === 0) return null;
    if (distinct.length > 1) {
      log.warn("Teleport GitHub trait names more than one login; linking nothing", {
        event: "auth.teleport_github_link_ambiguous",
        teleport_user: teleport.username,
        trait: this.traitName,
        count: distinct.length,
      });
      return null;
    }
    const login = githubLoginSchema.safeParse(values[0]);
    if (!login.success) {
      log.warn("Teleport GitHub trait is not a GitHub login", {
        event: "auth.teleport_github_link_invalid",
        teleport_user: teleport.username,
        trait: this.traitName,
      });
      return null;
    }
    return { login: login.data, proof: "teleport_trait" };
  }
}

/** The trait source when `TELEPORT_GITHUB_USERNAME_TRAIT` names a trait; null (off) when unset. */
export function teleportTraitGitHubLinkSourceFromEnv(
  traitName: string | undefined
): TeleportTraitGitHubLinkSource | null {
  const name = traitName?.trim();
  return name ? new TeleportTraitGitHubLinkSource(name) : null;
}

// ── Consumer ────────────────────────────────────────────────────────

/** Resolves a login to its GitHub account (the GitHub App's `GET /users/{login}`). */
export type GitHubUserLookup = (
  login: string,
  signal?: AbortSignal
) => Promise<GitHubUserAccount | null>;

export type TeleportGitHubLinkOutcome =
  | { kind: "linked"; githubUserId: string; login: string; proof: AssertedGitHubProof }
  | { kind: "unlinked"; removed: number }
  | { kind: "already_proven"; githubUserId: string }
  | { kind: "refused"; reason: TeleportGitHubLinkRefusal }
  | { kind: "failed" };

export type TeleportGitHubLinkRefusal =
  | "github_user_not_found"
  | "github_account_not_a_user"
  | "github_user_id_mismatch"
  | "proven_by_other_user"
  | "asserted_by_other_user"
  | "user_has_other_proven_github_identity";

export interface TeleportGitHubLinkerDeps {
  readonly source: TeleportGitHubLinkSource;
  readonly lookupGitHubUser: GitHubUserLookup;
  readonly store: Pick<
    AssertedGitHubIdentityStore,
    "findOwners" | "listProvenGitHubUserIds" | "replace" | "revokeAll"
  >;
  /** Bound on the source and GitHub lookups, so a slow dependency cannot hold a sign-in. */
  readonly timeoutMs?: number;
}

const DEFAULT_LINK_TIMEOUT_MS = 5_000;

/**
 * Runs once per Teleport sign-in, after Better Auth has resolved the person's
 * Open-Inspect user. Never throws: the sign-in already succeeded, and a link
 * failure only leaves commit attribution as it was.
 */
export class TeleportGitHubLinker {
  constructor(private readonly deps: TeleportGitHubLinkerDeps) {}

  async linkAtSignIn(
    userId: string,
    teleport: { username: string; traits: Readonly<Record<string, readonly string[] | null>> }
  ): Promise<TeleportGitHubLinkOutcome> {
    return this.run(userId, teleport, { revokeWhenUnlinked: true });
  }

  /**
   * Runs when a person grants a delegation session, so a GitHub identity in
   * their delegated certificate links without waiting for the next sign-in.
   * There are no traits here, so finding no link removes nothing: a link from
   * a trait stays until the next sign-in re-derives it.
   */
  async linkAtDelegationGrant(
    userId: string,
    teleportUser: string
  ): Promise<TeleportGitHubLinkOutcome> {
    return this.run(userId, { username: teleportUser, traits: {} }, { revokeWhenUnlinked: false });
  }

  private async run(
    userId: string,
    teleport: { username: string; traits: Readonly<Record<string, readonly string[] | null>> },
    options: { revokeWhenUnlinked: boolean }
  ): Promise<TeleportGitHubLinkOutcome> {
    const signal = AbortSignal.timeout(this.deps.timeoutMs ?? DEFAULT_LINK_TIMEOUT_MS);
    try {
      return await this.link(userId, teleport, signal, options);
    } catch (error) {
      log.error("Teleport GitHub link failed; attribution left unchanged", {
        event: "auth.teleport_github_link_failed",
        user_id: userId,
        teleport_user: teleport.username,
        error: error instanceof Error ? error.message : String(error),
      });
      return { kind: "failed" };
    }
  }

  private async link(
    userId: string,
    teleport: { username: string; traits: Readonly<Record<string, readonly string[] | null>> },
    signal: AbortSignal,
    options: { revokeWhenUnlinked: boolean }
  ): Promise<TeleportGitHubLinkOutcome> {
    const { store } = this.deps;
    const link = await this.deps.source.githubLinkFor(teleport, signal);
    if (!link && !options.revokeWhenUnlinked) return { kind: "unlinked", removed: 0 };
    if (!link) {
      // The cluster no longer names a GitHub account: drop any earlier assertion.
      const removed = await store.revokeAll(userId);
      if (removed > 0) {
        log.info("Removed asserted GitHub identity the Teleport user no longer carries", {
          event: "auth.teleport_github_unlinked",
          user_id: userId,
          teleport_user: teleport.username,
        });
      }
      return { kind: "unlinked", removed };
    }

    const account = await this.deps.lookupGitHubUser(link.login, signal);
    if (!account) return this.refuse(userId, teleport.username, link, "github_user_not_found");
    if (account.type !== null && account.type !== "User") {
      return this.refuse(userId, teleport.username, link, "github_account_not_a_user");
    }
    if (link.userId !== undefined && link.userId !== account.id) {
      return this.refuse(userId, teleport.username, link, "github_user_id_mismatch");
    }
    const githubUserId = String(account.id);

    const owners = await store.findOwners(githubUserId);
    if (owners.proven.includes(userId)) {
      // A GitHub-proven identity already carries attribution; an assertion adds nothing.
      await store.revokeAll(userId);
      return { kind: "already_proven", githubUserId };
    }
    if (owners.proven.length > 0) {
      return this.refuse(userId, teleport.username, link, "proven_by_other_user", {
        github_user_id: githubUserId,
        owner_user_ids: owners.proven,
      });
    }
    if (owners.asserted.some((owner) => owner !== userId)) {
      return this.refuse(userId, teleport.username, link, "asserted_by_other_user", {
        github_user_id: githubUserId,
        owner_user_ids: owners.asserted.filter((owner) => owner !== userId),
      });
    }
    if ((await store.listProvenGitHubUserIds(userId)).length > 0) {
      return this.refuse(userId, teleport.username, link, "user_has_other_proven_github_identity", {
        github_user_id: githubUserId,
      });
    }

    const held = await store.replace(userId, {
      proof: link.proof,
      githubUserId,
      login: account.login,
    });
    if (!held) {
      // Lost a race with another user's link of the same account.
      return this.refuse(userId, teleport.username, link, "asserted_by_other_user", {
        github_user_id: githubUserId,
      });
    }
    log.info("Linked asserted GitHub identity from Teleport", {
      event: "auth.teleport_github_linked",
      user_id: userId,
      teleport_user: teleport.username,
      github_user_id: githubUserId,
      github_login: account.login,
      proof: link.proof,
    });
    return { kind: "linked", githubUserId, login: account.login, proof: link.proof };
  }

  private refuse(
    userId: string,
    teleportUser: string,
    link: TeleportGitHubLink,
    reason: TeleportGitHubLinkRefusal,
    detail: Record<string, unknown> = {}
  ): TeleportGitHubLinkOutcome {
    log.warn("Refused to link the GitHub account a Teleport user asserts", {
      event: "auth.teleport_github_link_refused",
      reason,
      user_id: userId,
      teleport_user: teleportUser,
      github_login: link.login,
      proof: link.proof,
      ...detail,
    });
    return { kind: "refused", reason };
  }
}
