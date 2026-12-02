import { DatabaseSync } from "node:sqlite";
import { createHmac } from "node:crypto";
import { fileURLToPath, URL as NodeURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { emptyAdmissionRules } from "@open-inspect/shared/admission-settings";
import { BROWSER_AUTH_CLIENT_IP_HEADER } from "@open-inspect/shared/browser-auth-routes";
import { applyMigrations } from "../../node/migrate";
import { createNodeSqlDatabase } from "../../node/sqlite-database";
import {
  GitHubAttributionUnavailableError,
  resolveGitHubAccountProfile,
} from "../../source-control/github-credential-authority";
import type { Env } from "../../types";
import { AdmissionDeniedError, AdmissionUnavailableError } from "./admission-policy";
import { AdmissionPolicyStore } from "../../db/admission-policy-store";
import { OAuthProviderError } from "./providers/types";
import { createUserAuthRuntimeFromEnv } from "./runtime";
import type { SqlDatabase, SqlStatement } from "../../db/sql-database";
import { createUserAuth } from "./better-auth";

const PUBLIC_WEB_ORIGIN = "https://web.test.local";
const SECRET = "test-only-better-auth-secret-with-at-least-32-characters";
const UNUSED_PROFILE_RESOLVER = async () => null;

/** Provider rejection happens before any query executes. */
const UNREACHED_DATABASE: SqlDatabase = {
  prepare(): SqlStatement {
    throw new Error("Database access is not expected in this test");
  },
  batch(): never {
    throw new Error("Database access is not expected in this test");
  },
};

describe("Better Auth provider execution", () => {
  it("rejects a provider that is disabled before sign-in executes", async () => {
    const auth = createUserAuth({
      database: UNREACHED_DATABASE,
      publicWebOrigin: PUBLIC_WEB_ORIGIN,
      secret: SECRET,
      google: {
        clientId: "google-client-id",
        clientSecret: "google-client-secret",
        getUserInfo: UNUSED_PROFILE_RESOLVER,
      },
    });

    await expect(
      auth.api.signInSocial({
        body: {
          provider: "github",
          callbackURL: "/",
          disableRedirect: true,
        },
        headers: new Headers({ Origin: PUBLIC_WEB_ORIGIN }),
      })
    ).rejects.toMatchObject({
      statusCode: 404,
      body: {
        code: "PROVIDER_NOT_FOUND",
      },
    });
  });
});

describe("Better Auth internal account lookups", () => {
  it("reads existing 1.6.25 credentials and session cookies without rewriting identities", async () => {
    const sqlite = new DatabaseSync(":memory:");
    const database = createNodeSqlDatabase(sqlite);
    applyMigrations(
      sqlite,
      fileURLToPath(new NodeURL("../../../../../terraform/d1/migrations", import.meta.url))
    );
    const userId = "11111111111111111111111111111111";
    const accountId = "22222222222222222222222222222222";
    const nowMs = Date.now();
    // Generated with better-auth@1.6.25 symmetricEncrypt using SECRET, not the
    // version under test. This fixture must remain readable across the upgrade.
    const encryptedToken =
      "9b656aa06c536b7b8135704732d59ab8ce61c6c5ccd608bf701e3fb9ab1e7ec62748bfdc001873d39006361c9d81202425de29ac17554890559e47";
    const sessionToken = "existing-browser-session";
    const signature = createHmac("sha256", SECRET).update(sessionToken).digest("base64");
    const headers = new Headers({
      Cookie: `__Secure-openinspect.session_token=${encodeURIComponent(`${sessionToken}.${signature}`)}`,
      Origin: PUBLIC_WEB_ORIGIN,
    });
    try {
      await database.batch([
        database
          .prepare(
            "INSERT INTO users (id, email, email_verified, created_at, updated_at) VALUES (?, ?, 1, ?, ?)"
          )
          .bind(userId, "octocat@example.com", nowMs, nowMs),
        database
          .prepare(
            "INSERT INTO user_identities (id, user_id, provider, provider_user_id, created_at, updated_at, access_token) VALUES (?, ?, 'github', '583231', ?, ?, ?)"
          )
          .bind(accountId, userId, nowMs, nowMs, encryptedToken),
        database
          .prepare(
            "INSERT INTO auth_sessions (id, userId, token, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)"
          )
          .bind("existing-session-id", userId, sessionToken, nowMs + 3_600_000, nowMs, nowMs),
      ]);
      const auth = createUserAuth({
        database,
        publicWebOrigin: PUBLIC_WEB_ORIGIN,
        secret: SECRET,
        github: {
          clientId: "github-client-id",
          clientSecret: "github-client-secret",
          getUserInfo: UNUSED_PROFILE_RESOLVER,
        },
      });
      await expect(auth.api.getSession({ headers })).resolves.toMatchObject({
        user: { id: userId },
      });
      await expect(auth.api.getAccessToken({ body: { accountId, userId } })).resolves.toMatchObject(
        { accessToken: "github-access-token" }
      );
      await expect(
        auth.api.getAccessToken({ body: { accountId, userId: "another-user" } })
      ).rejects.toMatchObject({ body: { code: "ACCOUNT_NOT_FOUND" } });
      await auth.api.signOut({ headers });
      await expect(auth.api.getSession({ headers })).resolves.toBeNull();
    } finally {
      database.close();
    }
  });

  it.each([
    { failure: "admission", clientIp: "192.0.2.101" },
    { failure: "unavailable", clientIp: "192.0.2.102" },
    { failure: "integrity", clientIp: "192.0.2.103" },
  ] as const)(
    "preserves $failure error semantics after a browser callback",
    async ({ failure, clientIp }) => {
      // Better Auth's memory rate limiter is shared across auth instances.
      const browserHeaders = { [BROWSER_AUTH_CLIENT_IP_HEADER]: clientIp };
      const sqlite = new DatabaseSync(":memory:");
      const database = createNodeSqlDatabase(sqlite);
      applyMigrations(
        sqlite,
        fileURLToPath(new NodeURL("../../../../../terraform/d1/migrations", import.meta.url))
      );
      await database
        .prepare("UPDATE workspace_admission_policy SET rules_json = ? WHERE id = 1")
        .bind(JSON.stringify({ ...emptyAdmissionRules(), allowedGitHubUsers: ["octocat"] }))
        .run();
      const policyRead = vi.spyOn(AdmissionPolicyStore.prototype, "get");
      let malformedIdentity = false;
      const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = String(input);
        if (url === "https://github.com/login/oauth/access_token") {
          return Response.json({ access_token: "github-access-token", token_type: "bearer" });
        }
        if (url === "https://api.github.com/user") {
          return Response.json({ id: malformedIdentity ? 0 : 583231, login: "octocat" });
        }
        if (url.startsWith("https://api.github.com/user/emails")) {
          return Response.json([
            { email: "octocat@example.com", primary: true, verified: true, visibility: null },
          ]);
        }
        throw new Error(`Unexpected external request: ${url}`);
      });
      try {
        const env = {
          WEB_APP_URL: PUBLIC_WEB_ORIGIN,
          BROWSER_AUTH_SECRET: SECRET,
          GITHUB_CLIENT_ID: "github-client-id",
          GITHUB_CLIENT_SECRET: "github-client-secret",
          ALLOWED_USERS: "recovery-user",
        } as Env;
        const { auth } = createUserAuthRuntimeFromEnv(env, database);
        const initiation = await auth.handler(
          new Request(`${PUBLIC_WEB_ORIGIN}/api/auth/sign-in/social`, {
            method: "POST",
            headers: {
              ...browserHeaders,
              Origin: PUBLIC_WEB_ORIGIN,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ provider: "github", callbackURL: "/", disableRedirect: true }),
          })
        );
        expect(initiation.status).toBe(200);
        const initiationPayload = (await initiation.json()) as { url: string };
        const state = new URL(initiationPayload.url).searchParams.get("state");
        const cookie = initiation.headers.get("Set-Cookie")!.split(";", 1)[0];
        const callback = await auth.handler(
          new Request(
            `${PUBLIC_WEB_ORIGIN}/api/auth/callback/github?code=code&state=${encodeURIComponent(state ?? "")}`,
            { headers: { ...browserHeaders, Cookie: cookie } }
          )
        );
        expect(callback.status).toBe(302);
        expect(callback.headers.get("Set-Cookie")).toContain("__Secure-openinspect.session_token=");
        const user = await database.prepare("SELECT id FROM users").first<{ id: string }>();
        const account = await database
          .prepare("SELECT id FROM user_identities WHERE provider = 'github'")
          .first<{ id: string }>();
        expect(user).not.toBeNull();
        expect(account).not.toBeNull();
        malformedIdentity = failure === "integrity";
        if (failure === "admission") {
          await database
            .prepare(
              "UPDATE workspace_admission_policy SET rules_json = ?, revision = revision + 1 WHERE id = 1"
            )
            .bind(JSON.stringify(emptyAdmissionRules()))
            .run();
        } else if (failure === "unavailable") {
          await database.prepare("DELETE FROM workspace_admission_policy WHERE id = 1").run();
        }

        const sessionCookie = (callback.headers as Headers & { getSetCookie(): string[] })
          .getSetCookie()
          .find((value) => value.startsWith("__Secure-openinspect.session_token="))!
          .split(";", 1)[0];
        const readsAfterCallback = policyRead.mock.calls.length;
        await expect(
          auth.api.getSession({
            headers: new Headers({ ...browserHeaders, Cookie: sessionCookie }),
            query: { disableRefresh: true },
          })
        ).resolves.toMatchObject({ user: { id: user!.id } });
        expect(policyRead).toHaveBeenCalledTimes(readsAfterCallback);

        // Internal account-info resolution must recheck the newly committed policy,
        // even though the same auth instance still accepts its existing session.
        const lookup = resolveGitHubAccountProfile(auth.api, {
          accountId: account!.id,
          userId: user!.id,
        });
        await expect(lookup).rejects.toBeInstanceOf(
          failure === "admission"
            ? AdmissionDeniedError
            : failure === "unavailable"
              ? GitHubAttributionUnavailableError
              : OAuthProviderError
        );
        if (failure === "unavailable")
          await expect(lookup).rejects.toMatchObject({
            cause: expect.any(AdmissionUnavailableError),
          });
        if (failure === "integrity")
          await expect(lookup).rejects.toMatchObject({ failure: "malformed_response" });

        const persistedBefore = await Promise.all(
          ["users", "user_identities", "auth_sessions"].map((table) =>
            database.prepare(`SELECT * FROM ${table}`).all()
          )
        );
        const retry = await auth.handler(
          new Request(`${PUBLIC_WEB_ORIGIN}/api/auth/sign-in/social`, {
            method: "POST",
            headers: {
              ...browserHeaders,
              Origin: PUBLIC_WEB_ORIGIN,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ provider: "github", callbackURL: "/", disableRedirect: true }),
          })
        );
        expect(retry.status).toBe(200);
        const retryPayload = (await retry.json()) as { url: string };
        const retryState = new URL(retryPayload.url).searchParams.get("state");
        const failedCallback = await auth.handler(
          new Request(
            `${PUBLIC_WEB_ORIGIN}/api/auth/callback/github?code=retry&state=${encodeURIComponent(retryState ?? "")}`,
            {
              headers: {
                ...browserHeaders,
                Cookie: retry.headers.get("Set-Cookie")!.split(";", 1)[0],
              },
            }
          )
        );
        const expectedCode =
          failure === "admission"
            ? "admission_denied"
            : failure === "unavailable"
              ? "admission_unavailable"
              : "malformed_response";
        expect(failedCallback.status).toBe(302);
        expect(failedCallback.headers.get("Location")).toContain(expectedCode);
        const persistedAfter = await Promise.all(
          ["users", "user_identities", "auth_sessions"].map((table) =>
            database.prepare(`SELECT * FROM ${table}`).all()
          )
        );
        expect(persistedAfter.map((result) => result.results)).toEqual(
          persistedBefore.map((result) => result.results)
        );
      } finally {
        policyRead.mockRestore();
        fetchMock.mockRestore();
        database.close();
      }
    }
  );
});

describe("Teleport App Access sign-in", () => {
  const JWKS_URL = "https://example.teleport.sh/.well-known/jwks.json";
  const AUDIENCE = "https://openinspect.example.teleport.sh";

  async function teleportHarness(
    env: Partial<Env> = {},
    route: (url: string) => Response | undefined = () => undefined
  ) {
    const { exportJWK, generateKeyPair, SignJWT } = await import("jose");
    const pair = await generateKeyPair("RS256");
    const jwk = { ...(await exportJWK(pair.publicKey)), alg: "RS256", kid: "teleport-e2e" };
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input) === JWKS_URL) return Response.json({ keys: [jwk] });
      const routed = route(String(input));
      if (routed) return routed;
      throw new Error(`Unexpected external request: ${String(input)}`);
    });
    const sqlite = new DatabaseSync(":memory:");
    const database = createNodeSqlDatabase(sqlite);
    applyMigrations(
      sqlite,
      fileURLToPath(new NodeURL("../../../../../terraform/d1/migrations", import.meta.url))
    );
    const { auth, enabledProviders } = createUserAuthRuntimeFromEnv(
      {
        WEB_APP_URL: PUBLIC_WEB_ORIGIN,
        BROWSER_AUTH_SECRET: SECRET,
        TELEPORT_APP_JWKS_URL: JWKS_URL,
        TELEPORT_APP_AUDIENCE: AUDIENCE,
        ...env,
      } as Env,
      database
    );
    const assertion = (claims: Record<string, unknown>) =>
      new SignJWT(claims)
        .setProtectedHeader({ alg: "RS256", kid: "teleport-e2e" })
        .setAudience(AUDIENCE)
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(pair.privateKey);
    const signIn = async (token: string, clientIp: string) => {
      const result = await auth.api.signInSocial({
        body: { provider: "teleport", callbackURL: "/", idToken: { token } },
        headers: new Headers({
          Origin: PUBLIC_WEB_ORIGIN,
          [BROWSER_AUTH_CLIENT_IP_HEADER]: clientIp,
        }),
      });
      // An id-token sign-in answers with the session, never a redirect.
      if (!("user" in result)) throw new Error("Teleport sign-in returned a redirect");
      return result;
    };
    return {
      auth,
      enabledProviders,
      assertion,
      signIn,
      sqlite,
      fetchMock,
      close() {
        fetchMock.mockRestore();
        sqlite.close();
      },
    };
  }

  it("signs a Teleport user in with a session and a teleport identity, reusing the user next time", async () => {
    const h = await teleportHarness();
    try {
      expect(h.enabledProviders).toEqual(["teleport"]);
      const token = await h.assertion({ username: "alice@example.com", roles: ["access"] });

      const first = await h.signIn(token, "192.0.2.201");
      const second = await h.signIn(
        await h.assertion({ username: "alice@example.com" }),
        "192.0.2.202"
      );

      expect(first).toMatchObject({ user: { email: "alice@example.com" } });
      expect(second.user.id).toBe(first.user.id);
      const identities = h.sqlite
        .prepare("SELECT provider, provider_user_id FROM user_identities WHERE user_id = ?")
        .all(first.user.id);
      expect(identities).toEqual([{ provider: "teleport", provider_user_id: "alice@example.com" }]);
      await expect(
        h.auth.api.getSession({
          headers: new Headers({ Authorization: `Bearer ${first.token}` }),
        })
      ).resolves.toBeDefined();
    } finally {
      h.close();
    }
  });

  it("refuses an assertion the cluster did not sign", async () => {
    const h = await teleportHarness();
    try {
      const { generateKeyPair, SignJWT } = await import("jose");
      const forged = await new SignJWT({ username: "alice@example.com" })
        .setProtectedHeader({ alg: "RS256", kid: "teleport-e2e" })
        .setAudience(AUDIENCE)
        .setExpirationTime("5m")
        .sign((await generateKeyPair("RS256")).privateKey);

      await expect(h.signIn(forged, "192.0.2.203")).rejects.toMatchObject({ statusCode: 401 });
      expect(h.sqlite.prepare("SELECT COUNT(*) AS n FROM users").get()).toEqual({ n: 0 });
    } finally {
      h.close();
    }
  });

  describe("GitHub account from a Teleport trait", () => {
    async function githubAppEnv(): Promise<Partial<Env>> {
      const { exportPKCS8, generateKeyPair } = await import("jose");
      const { privateKey } = await generateKeyPair("RS256", { extractable: true });
      return {
        TELEPORT_GITHUB_USERNAME_TRAIT: "github_username",
        GITHUB_APP_ID: "123",
        GITHUB_APP_INSTALLATION_ID: "456",
        GITHUB_APP_PRIVATE_KEY: await exportPKCS8(privateKey),
      };
    }

    const githubApi = (url: string) => {
      if (url === "https://api.github.com/app/installations/456/access_tokens") {
        return Response.json({
          token: "ghs_installation",
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        });
      }
      if (url === "https://api.github.com/users/octocat") {
        return Response.json({ id: 583231, login: "octocat", type: "User" });
      }
      return undefined;
    };

    it("links the trait's GitHub account as an asserted identity, never a GitHub account", async () => {
      const h = await teleportHarness(await githubAppEnv(), githubApi);
      try {
        const token = await h.assertion({
          username: "alice@example.com",
          traits: { github_username: ["octocat"] },
        });
        const { user } = await h.signIn(token, "192.0.2.211");

        expect(
          h.sqlite
            .prepare(
              "SELECT provider, provider_user_id, provider_login, access_token FROM user_identities WHERE user_id = ? ORDER BY provider"
            )
            .all(user.id)
        ).toEqual([
          {
            provider: "github_asserted:teleport_trait",
            provider_user_id: "583231",
            provider_login: "octocat",
            access_token: null,
          },
          {
            provider: "teleport",
            provider_user_id: "alice@example.com",
            provider_login: null,
            access_token: null,
          },
        ]);
      } finally {
        h.close();
      }
    });

    it("signs in unchanged when the GitHub lookup fails", async () => {
      const h = await teleportHarness(await githubAppEnv(), (url) =>
        url.startsWith("https://api.github.com/")
          ? new Response("down", { status: 502 })
          : undefined
      );
      try {
        const token = await h.assertion({
          username: "alice@example.com",
          traits: { github_username: ["octocat"] },
        });
        const { user } = await h.signIn(token, "192.0.2.213");
        expect(
          h.sqlite.prepare("SELECT provider FROM user_identities WHERE user_id = ?").all(user.id)
        ).toEqual([{ provider: "teleport" }]);
      } finally {
        h.close();
      }
    });

    it("looks nothing up when the trait is not configured", async () => {
      const env = await githubAppEnv();
      const h = await teleportHarness({ ...env, TELEPORT_GITHUB_USERNAME_TRAIT: "" }, githubApi);
      try {
        const token = await h.assertion({
          username: "alice@example.com",
          traits: { github_username: ["octocat"] },
        });
        await h.signIn(token, "192.0.2.214");
        expect(h.fetchMock.mock.calls.map(([input]) => String(input))).toEqual([JWKS_URL]);
      } finally {
        h.close();
      }
    });
  });

  it("admits only holders of ALLOWED_TELEPORT_ROLES when it is set", async () => {
    const h = await teleportHarness({ ALLOWED_TELEPORT_ROLES: "sre" });
    try {
      await expect(
        h.signIn(
          await h.assertion({ username: "alice@example.com", roles: ["access"] }),
          "192.0.2.204"
        )
      ).rejects.toBeDefined();
      await expect(
        h.signIn(
          await h.assertion({ username: "alice@example.com", roles: ["SRE"] }),
          "192.0.2.205"
        )
      ).resolves.toMatchObject({ user: { email: "alice@example.com" } });
    } finally {
      h.close();
    }
  });
});
