import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, URL as NodeURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyMigrations } from "../../../node/migrate";
import { createNodeSqlDatabase } from "../../../node/sqlite-database";
import {
  AssertedGitHubIdentityStore,
  assertedGitHubProvider,
} from "../../../db/asserted-github-identity-store";
import { UserStore } from "../../../db/user-store";
import { resolveAssertedGitHubEnrichment } from "../../../session/identity";
import {
  TeleportGitHubLinker,
  TeleportTraitGitHubLinkSource,
  teleportTraitGitHubLinkSourceFromEnv,
  type GitHubUserLookup,
  type TeleportGitHubLinkSource,
} from "./teleport-github-link";

const TRAIT = "github_username";
const OCTOCAT = { id: 583231, login: "octocat", type: "User" };

function teleport(traits: Record<string, string[] | null> = {}) {
  return { username: "alice@example.com", traits };
}

describe("TeleportTraitGitHubLinkSource", () => {
  const source = new TeleportTraitGitHubLinkSource(TRAIT);

  it("is off when no trait is configured", () => {
    expect(teleportTraitGitHubLinkSourceFromEnv(undefined)).toBeNull();
    expect(teleportTraitGitHubLinkSourceFromEnv("  ")).toBeNull();
    expect(teleportTraitGitHubLinkSourceFromEnv(" github_username ")).toBeInstanceOf(
      TeleportTraitGitHubLinkSource
    );
  });

  it("reads the login from the configured trait as a teleport_trait assertion", async () => {
    await expect(source.githubLinkFor(teleport({ [TRAIT]: [" octocat "] }))).resolves.toEqual({
      login: "octocat",
      proof: "teleport_trait",
    });
    // The same login repeated (any casing) is still one login.
    await expect(
      source.githubLinkFor(teleport({ [TRAIT]: ["octocat", "OctoCat"] }))
    ).resolves.toMatchObject({ login: "octocat" });
  });

  it.each([
    ["the trait is absent", {}],
    ["the trait is null", { [TRAIT]: null }],
    ["the trait is empty", { [TRAIT]: ["", " "] }],
    ["another trait carries the login", { logins: ["octocat"] }],
    ["the trait names two logins", { [TRAIT]: ["octocat", "hubot"] }],
    ["the value is not a GitHub login", { [TRAIT]: ["not a login"] }],
  ])("links nothing when %s", async (_case, traits) => {
    await expect(source.githubLinkFor(teleport(traits))).resolves.toBeNull();
  });
});

describe("TeleportGitHubLinker", () => {
  let sqlite: DatabaseSync;
  let store: AssertedGitHubIdentityStore;
  let users: UserStore;
  let lookup: ReturnType<typeof vi.fn<GitHubUserLookup>>;

  beforeEach(() => {
    sqlite = new DatabaseSync(":memory:");
    applyMigrations(
      sqlite,
      fileURLToPath(new NodeURL("../../../../../../terraform/d1/migrations", import.meta.url))
    );
    const database = createNodeSqlDatabase(sqlite);
    store = new AssertedGitHubIdentityStore(database);
    users = new UserStore(database);
    lookup = vi.fn<GitHubUserLookup>(async (login) =>
      login.toLowerCase() === "octocat" ? OCTOCAT : null
    );
  });

  afterEach(() => sqlite.close());

  function linker(source: TeleportGitHubLinkSource = new TeleportTraitGitHubLinkSource(TRAIT)) {
    return new TeleportGitHubLinker({ source, lookupGitHubUser: lookup, store });
  }

  async function user(displayName = "alice@example.com") {
    return (await users.createUser({ displayName })).id;
  }

  function identities(userId: string) {
    return sqlite
      .prepare(
        "SELECT provider, provider_user_id, provider_login, provider_issuer, access_token FROM user_identities WHERE user_id = ? ORDER BY provider"
      )
      .all(userId);
  }

  it("stores the resolved account as an asserted identity, with GitHub's ID and login casing", async () => {
    const userId = await user();

    const outcome = await linker().linkAtSignIn(userId, teleport({ [TRAIT]: ["OCTOCAT"] }));

    expect(outcome).toEqual({
      kind: "linked",
      githubUserId: "583231",
      login: "octocat",
      proof: "teleport_trait",
    });
    expect(lookup).toHaveBeenCalledWith("OCTOCAT", expect.any(AbortSignal));
    expect(identities(userId)).toEqual([
      {
        provider: "github_asserted:teleport_trait",
        provider_user_id: "583231",
        provider_login: "octocat",
        provider_issuer: null,
        access_token: null,
      },
    ]);
    // Nothing that reads real GitHub identities sees it.
    await expect(users.getIdentity("github", "583231")).resolves.toBeNull();
  });

  it("is idempotent across sign-ins and replaces the assertion when the trait changes", async () => {
    const userId = await user();
    lookup.mockImplementation(async (login) =>
      login === "hubot" ? { id: 7, login: "hubot", type: "User" } : OCTOCAT
    );

    await linker().linkAtSignIn(userId, teleport({ [TRAIT]: ["octocat"] }));
    await linker().linkAtSignIn(userId, teleport({ [TRAIT]: ["octocat"] }));
    expect(identities(userId)).toHaveLength(1);

    await linker().linkAtSignIn(userId, teleport({ [TRAIT]: ["hubot"] }));
    expect(identities(userId)).toMatchObject([{ provider_user_id: "7", provider_login: "hubot" }]);
  });

  it("removes the assertion when the cluster stops naming a GitHub account", async () => {
    const userId = await user();
    await linker().linkAtSignIn(userId, teleport({ [TRAIT]: ["octocat"] }));

    await expect(linker().linkAtSignIn(userId, teleport())).resolves.toEqual({
      kind: "unlinked",
      removed: 1,
    });
    expect(identities(userId)).toEqual([]);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it("refuses an account another user holds through GitHub, leaving both users unchanged", async () => {
    const owner = await user("Octo Cat");
    await users.createIdentity({
      userId: owner,
      provider: "github",
      providerUserId: "583231",
      providerLogin: "octocat",
    });
    const userId = await user();

    await expect(
      linker().linkAtSignIn(userId, teleport({ [TRAIT]: ["octocat"] }))
    ).resolves.toEqual({ kind: "refused", reason: "proven_by_other_user" });
    expect(identities(userId)).toEqual([]);
    expect(identities(owner)).toMatchObject([{ provider: "github" }]);
  });

  it("refuses an account another Teleport user already asserts", async () => {
    const first = await user();
    const second = await user();
    await linker().linkAtSignIn(first, teleport({ [TRAIT]: ["octocat"] }));

    await expect(
      linker().linkAtSignIn(second, teleport({ [TRAIT]: ["octocat"] }))
    ).resolves.toEqual({ kind: "refused", reason: "asserted_by_other_user" });
    expect(identities(second)).toEqual([]);
    expect(identities(first)).toHaveLength(1);
  });

  it("adds nothing when the user already proved that account, and drops a stale assertion", async () => {
    const userId = await user();
    await linker().linkAtSignIn(userId, teleport({ [TRAIT]: ["octocat"] }));
    await users.createIdentity({
      userId,
      provider: "github",
      providerUserId: "583231",
      providerLogin: "octocat",
    });

    await expect(
      linker().linkAtSignIn(userId, teleport({ [TRAIT]: ["octocat"] }))
    ).resolves.toEqual({ kind: "already_proven", githubUserId: "583231" });
    expect(identities(userId)).toMatchObject([{ provider: "github" }]);
  });

  it("does not assert a second GitHub account for a user with a proven one", async () => {
    const userId = await user();
    await users.createIdentity({
      userId,
      provider: "github",
      providerUserId: "7",
      providerLogin: "hubot",
    });

    await expect(
      linker().linkAtSignIn(userId, teleport({ [TRAIT]: ["octocat"] }))
    ).resolves.toEqual({ kind: "refused", reason: "user_has_other_proven_github_identity" });
    expect(identities(userId)).toMatchObject([{ provider: "github" }]);
  });

  it.each([
    ["no such GitHub account", null, undefined, "github_user_not_found"],
    [
      "an organization",
      { ...OCTOCAT, type: "Organization" },
      undefined,
      "github_account_not_a_user",
    ],
    ["an account whose ID differs from the source's", OCTOCAT, 1, "github_user_id_mismatch"],
  ] as const)("refuses %s", async (_case, account, sourceUserId, reason) => {
    const userId = await user();
    lookup.mockResolvedValue(account);
    const source: TeleportGitHubLinkSource = {
      githubLinkFor: async () => ({
        login: "octocat",
        proof: "teleport_git_login",
        ...(sourceUserId === undefined ? {} : { userId: sourceUserId }),
      }),
    };

    await expect(linker(source).linkAtSignIn(userId, teleport())).resolves.toEqual({
      kind: "refused",
      reason,
    });
    expect(identities(userId)).toEqual([]);
  });

  it("takes any source, recording that source's proof", async () => {
    const userId = await user();
    const source: TeleportGitHubLinkSource = {
      githubLinkFor: async () => ({
        login: "octocat",
        userId: 583231,
        proof: "teleport_git_login",
      }),
    };

    await expect(linker(source).linkAtSignIn(userId, teleport())).resolves.toMatchObject({
      kind: "linked",
      proof: "teleport_git_login",
    });
    expect(identities(userId)).toMatchObject([
      { provider: assertedGitHubProvider("teleport_git_login") },
    ]);
  });

  it("links at a delegation grant, and finding nothing there keeps a trait's link", async () => {
    const userId = await user();
    await linker().linkAtSignIn(userId, teleport({ [TRAIT]: ["octocat"] }));

    // No traits at a grant: the trait source finds nothing, which must not revoke.
    await expect(linker().linkAtDelegationGrant(userId, "alice@example.com")).resolves.toEqual({
      kind: "unlinked",
      removed: 0,
    });
    expect(identities(userId)).toMatchObject([{ provider: "github_asserted:teleport_trait" }]);

    const certificate: TeleportGitHubLinkSource = {
      githubLinkFor: async (who) =>
        who.username === "alice@example.com"
          ? { login: "octocat", userId: 583231, proof: "teleport_git_login" }
          : null,
    };
    await expect(
      linker(certificate).linkAtDelegationGrant(userId, "alice@example.com")
    ).resolves.toMatchObject({ kind: "linked", proof: "teleport_git_login" });
    expect(identities(userId)).toMatchObject([
      { provider: assertedGitHubProvider("teleport_git_login") },
    ]);
  });

  it("never throws: a failing lookup keeps the existing assertion", async () => {
    const userId = await user();
    await linker().linkAtSignIn(userId, teleport({ [TRAIT]: ["octocat"] }));
    lookup.mockRejectedValue(new Error("GitHub is down"));

    await expect(
      linker().linkAtSignIn(userId, teleport({ [TRAIT]: ["octocat"] }))
    ).resolves.toEqual({ kind: "failed" });
    expect(identities(userId)).toHaveLength(1);
  });

  describe("commit attribution from the assertion", () => {
    it("authors as the GitHub noreply address, named by login over an email display name", async () => {
      const userId = await user("alice@example.com");
      await linker().linkAtSignIn(userId, teleport({ [TRAIT]: ["octocat"] }));

      await expect(resolveAssertedGitHubEnrichment(users, userId)).resolves.toEqual({
        scmUserId: "583231",
        scmLogin: "octocat",
        displayName: "octocat",
        email: "583231+octocat@users.noreply.github.com",
      });
    });

    it("keeps a real display name", async () => {
      const userId = await user("Cole Foos");
      await linker().linkAtSignIn(userId, teleport({ [TRAIT]: ["octocat"] }));

      await expect(resolveAssertedGitHubEnrichment(users, userId)).resolves.toMatchObject({
        displayName: "Cole Foos",
      });
    });

    it("yields to a real GitHub identity the user holds", async () => {
      const userId = await user();
      await linker().linkAtSignIn(userId, teleport({ [TRAIT]: ["octocat"] }));
      await users.createIdentity({ userId, provider: "github", providerUserId: "7" });

      await expect(resolveAssertedGitHubEnrichment(users, userId)).resolves.toBeNull();
    });

    it("is ignored once another user proves the account through GitHub", async () => {
      const userId = await user();
      await linker().linkAtSignIn(userId, teleport({ [TRAIT]: ["octocat"] }));
      const owner = await user("Octo Cat");
      await users.createIdentity({ userId: owner, provider: "github", providerUserId: "583231" });

      await expect(resolveAssertedGitHubEnrichment(users, userId)).resolves.toBeNull();
    });

    it("is ignored while a merge has left the user with two assertions", async () => {
      const userId = await user();
      const merged = await user();
      lookup.mockImplementation(async (login) =>
        login === "hubot" ? { id: 7, login: "hubot", type: "User" } : OCTOCAT
      );
      await linker().linkAtSignIn(userId, teleport({ [TRAIT]: ["octocat"] }));
      await linker().linkAtSignIn(merged, teleport({ [TRAIT]: ["hubot"] }));
      sqlite
        .prepare("UPDATE user_identities SET user_id = ? WHERE user_id = ?")
        .run(userId, merged);

      await expect(resolveAssertedGitHubEnrichment(users, userId)).resolves.toBeNull();
    });
  });
});
