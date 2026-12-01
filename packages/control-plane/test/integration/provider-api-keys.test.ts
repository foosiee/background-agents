import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { ModelProviderConnectionStatus } from "@open-inspect/shared/model-providers";
import {
  deleteProviderApiKey,
  listConfiguredApiKeyProviders,
  mergeProviderApiKey,
  readProviderApiKey,
  upsertProviderApiKey,
} from "../../src/db/provider-api-keys";
import { cleanD1Tables } from "./cleanup";
import { serviceFetch, sqlDatabase } from "./helpers";

const SECRET = "sk-integration-secret-value";
const actor = { userId: null };

function db() {
  return sqlDatabase(env.DB);
}

async function api(path: string, method: string, body?: unknown) {
  return serviceFetch(`https://test.local${path}`, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe("provider API key store", () => {
  beforeEach(cleanD1Tables);

  it("round-trips an encrypted payload and keeps ciphertext free of the secret", async () => {
    await upsertProviderApiKey(db(), env, "noop", { NOOP_API_KEY: SECRET, project: "p1" }, actor);
    expect(await readProviderApiKey(db(), env, "noop")).toEqual({
      fields: { NOOP_API_KEY: SECRET, project: "p1" },
    });
    const row = await env.DB.prepare(
      "SELECT encrypted_payload, credential_schema_version FROM model_provider_account_credentials"
    ).first<{ encrypted_payload: string; credential_schema_version: number }>();
    expect(row?.encrypted_payload).not.toContain(SECRET);
    expect(await listConfiguredApiKeyProviders(db())).toEqual(["noop"]);
  });

  it("keeps one active api_key row per provider and replaces fully on upsert", async () => {
    await upsertProviderApiKey(db(), env, "noop", { NOOP_API_KEY: SECRET, project: "p1" }, actor);
    await upsertProviderApiKey(db(), env, "noop", { NOOP_API_KEY: "other-secret" }, actor);
    expect(await readProviderApiKey(db(), env, "noop")).toEqual({
      fields: { NOOP_API_KEY: "other-secret" },
    });
    const count = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM model_provider_accounts WHERE auth_kind = 'api_key'"
    ).first<{ n: number }>();
    expect(count?.n).toBe(1);
  });

  it("enforces the partial unique index and accepts non-subscription provider ids", async () => {
    const insert = (id: string, provider: string, kind: string, archivedAt: number | null) =>
      env.DB.prepare(
        `INSERT INTO model_provider_accounts
           (id, provider, display_name, status, auth_kind, created_at, updated_at, archived_at)
         VALUES (?, ?, 'k', 'active', ?, 1, 1, ?)`
      )
        .bind(id, provider, kind, archivedAt)
        .run();
    await insert("a1", "amazon-bedrock", "api_key", null);
    await expect(insert("a2", "amazon-bedrock", "api_key", null)).rejects.toThrow(/UNIQUE/);
    await insert("a3", "amazon-bedrock", "api_key", 5); // archived rows do not count
    await insert("a4", "amazon-bedrock", "subscription", null);
    await expect(insert("a5", "deepseek", "bogus", null)).rejects.toThrow(/CHECK/);
  });

  it("merge keeps omitted secrets, overrides supplied fields, and requires a stored key", async () => {
    await expect(mergeProviderApiKey(db(), env, "noop", { project: "x" }, actor)).rejects.toThrow(
      /No API key/
    );
    await upsertProviderApiKey(db(), env, "noop", { NOOP_API_KEY: SECRET, project: "p1" }, actor);
    await mergeProviderApiKey(db(), env, "noop", { project: "p2", labels: { team: "a" } }, actor);
    expect(await readProviderApiKey(db(), env, "noop")).toEqual({
      fields: { NOOP_API_KEY: SECRET, project: "p2", labels: { team: "a" } },
    });
  });

  it("clears optional fields with empty strings on merge and replace", async () => {
    await upsertProviderApiKey(
      db(),
      env,
      "noop",
      { NOOP_API_KEY: SECRET, project: "p1", region: "test", labels: { a: "b" } },
      actor
    );
    await mergeProviderApiKey(db(), env, "noop", { project: "", labels: "" }, actor);
    expect((await readProviderApiKey(db(), env, "noop"))?.fields).toEqual({
      NOOP_API_KEY: SECRET,
      region: "test",
    });
    await upsertProviderApiKey(db(), env, "noop", { NOOP_API_KEY: SECRET, region: "" }, actor);
    expect((await readProviderApiKey(db(), env, "noop"))?.fields).toEqual({
      NOOP_API_KEY: SECRET,
    });
  });

  it("deletes the connection and its ciphertext", async () => {
    expect(await deleteProviderApiKey(db(), env, "noop", actor)).toBe(false);
    await upsertProviderApiKey(db(), env, "noop", { NOOP_API_KEY: SECRET }, actor);
    expect(await deleteProviderApiKey(db(), env, "noop", actor)).toBe(true);
    expect(await readProviderApiKey(db(), env, "noop")).toBeNull();
    const left = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM model_provider_account_credentials"
    ).first<{ n: number }>();
    expect(left?.n).toBe(0);
  });

  it("is invisible to subscription account listings and defaults", async () => {
    await upsertProviderApiKey(db(), env, "anthropic", { ANTHROPIC_API_KEY: SECRET }, actor);
    const list = await api("/model-provider-accounts?provider=anthropic", "GET");
    expect(await list.json()).toEqual({ accounts: [] });
    const defaults = await api("/model-provider-account-defaults", "GET");
    expect(await defaults.json()).toEqual({ defaults: [] });
    const status = await api("/model-providers", "GET");
    const providers = (await status.json<{ providers: ModelProviderConnectionStatus[] }>())
      .providers;
    expect(providers.find((p) => p.id === "anthropic")).toMatchObject({
      subscription: { connected: false, accounts: 0 },
      apiKey: { configured: true },
    });
  });
});

describe("provider API key routes", () => {
  beforeEach(cleanD1Tables);

  it("PUT stores, GET never leaks secrets, PATCH keeps them, DELETE removes", async () => {
    const put = await api("/model-providers/deepseek/api-key", "PUT", {
      fields: { DEEPSEEK_API_KEY: SECRET },
    });
    expect(put.status).toBe(200);
    expect(put.headers.get("Cache-Control")).toBe("private, no-store");
    const putText = await put.text();
    expect(putText).not.toContain(SECRET);
    expect(JSON.parse(putText).provider).toMatchObject({
      id: "deepseek",
      apiKey: { configured: true, fields: { DEEPSEEK_API_KEY: { kind: "secret", set: true } } },
    });

    const patch = await api("/model-providers/deepseek/api-key", "PATCH", { fields: {} });
    expect(patch.status).toBe(200);
    expect((await readProviderApiKey(db(), env, "deepseek"))?.fields).toEqual({
      DEEPSEEK_API_KEY: SECRET,
    });

    const list = await api("/model-providers", "GET");
    expect(await list.text()).not.toContain(SECRET);

    expect((await api("/model-providers/deepseek/api-key", "DELETE")).status).toBe(204);
    expect((await api("/model-providers/deepseek/api-key", "DELETE")).status).toBe(404);
    expect((await api("/model-providers/deepseek/api-key", "PATCH", { fields: {} })).status).toBe(
      404
    );
  });

  it("rejects invalid fields, unknown providers, hidden noop and providers without an API key", async () => {
    expect((await api("/model-providers/deepseek/api-key", "PUT", { fields: {} })).status).toBe(
      400
    );
    expect(
      (
        await api("/model-providers/deepseek/api-key", "PUT", {
          fields: { DEEPSEEK_API_KEY: SECRET, extra: "x" },
        })
      ).status
    ).toBe(400);
    expect((await api("/model-providers/nope/api-key", "PUT", { fields: { X: "y" } })).status).toBe(
      400
    );
    expect(
      (await api("/model-providers/noop/api-key", "PUT", { fields: { NOOP_API_KEY: "k" } })).status
    ).toBe(400);
  });

  it("verify requires a stored or supplied key and reports validator results", async () => {
    expect((await api("/model-providers/deepseek/api-key/verify", "POST", {})).status).toBe(404);
    await api("/model-providers/deepseek/api-key", "PUT", { fields: { DEEPSEEK_API_KEY: SECRET } });
    const verify = await api("/model-providers/deepseek/api-key/verify", "POST", {});
    expect(verify.status).toBe(200);
    expect(await verify.json()).toEqual({ ok: true }); // no validator for deepseek
  });

  it("verify merges supplied fields over stored ones and 400s an incomplete set", async () => {
    await api("/model-providers/opencode/api-key", "PUT", {
      fields: { OPENCODE_API_KEY: SECRET },
    });
    // Empty supplied fields reuse the stored secret.
    const stored = await api("/model-providers/opencode/api-key/verify", "POST", { fields: {} });
    expect(await stored.json()).toEqual({ ok: true });
    // A required secret cleared by "" is invalid, not silently dropped.
    const cleared = await api("/model-providers/opencode/api-key/verify", "POST", {
      fields: { OPENCODE_API_KEY: "" },
    });
    expect(cleared.status).toBe(400);
    // Nothing stored and nothing supplied for a provider: 404; supplied alone validates.
    const fresh = await api("/model-providers/deepseek/api-key/verify", "POST", {
      fields: { DEEPSEEK_API_KEY: SECRET },
    });
    expect(await fresh.json()).toEqual({ ok: true });
  });

  it("requires a human principal", async () => {
    const response = await serviceFetch("https://test.local/model-providers/deepseek/api-key", {
      method: "PUT",
      service: "linear-bot",
      body: JSON.stringify({ fields: { DEEPSEEK_API_KEY: SECRET } }),
    });
    expect(response.status).toBe(403);
  });
});
