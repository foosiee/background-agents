import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { encryptToken } from "../../src/auth/crypto";
import { createCloudflareEnv } from "../../src/cloudflare/platform";
import { readProviderApiKey } from "../../src/db/provider-api-keys";
import { cleanD1Tables } from "./cleanup";
import { serviceFetch, sqlDatabase } from "./helpers";

const URL_ = "https://test.local/admin/model-providers/migrate-secrets";

async function seedGlobalSecret(key: string, value: string) {
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO global_secrets (key, encrypted_value, created_at, updated_at) VALUES (?, ?, ?, ?)"
  )
    .bind(key, await encryptToken(value, env.REPO_SECRETS_ENCRYPTION_KEY as string), now, now)
    .run();
}

async function globalKeys(): Promise<string[]> {
  const rows = await env.DB.prepare("SELECT key FROM global_secrets ORDER BY key").all<{
    key: string;
  }>();
  return rows.results.map((row) => row.key);
}

describe("POST /admin/model-providers/migrate-secrets", () => {
  beforeEach(cleanD1Tables);

  it("reports a dry run without changing anything or exposing values", async () => {
    await seedGlobalSecret("DEEPSEEK_API_KEY", "sk-secret-value");
    await seedGlobalSecret("KEEP_ME", "x");

    const response = await serviceFetch(`${URL_}?dryRun=true`, { method: "POST" });
    const text = await response.text();
    expect(response.status).toBe(200);
    expect(text).not.toContain("sk-secret-value");
    const body = JSON.parse(text);
    expect(body.dryRun).toBe(true);
    expect(body.migrated.map((m: { provider: string }) => m.provider)).toEqual(["deepseek"]);
    expect(await globalKeys()).toEqual(["DEEPSEEK_API_KEY", "KEEP_ME"]);
    expect(
      await readProviderApiKey(sqlDatabase(env.DB), createCloudflareEnv(env), "deepseek")
    ).toBeNull();
  });

  it("moves the key into the provider store, deletes the original, and is idempotent", async () => {
    await seedGlobalSecret("DEEPSEEK_API_KEY", "sk-secret-value");
    await seedGlobalSecret("KEEP_ME", "x");

    const response = await serviceFetch(URL_, { method: "POST" });
    expect(response.status).toBe(200);
    const body = await response.json<{ migrated: unknown[]; deleted: Array<{ key: string }> }>();
    expect(body.migrated).toHaveLength(1);
    expect(body.deleted).toEqual([{ scope: { kind: "global" }, key: "DEEPSEEK_API_KEY" }]);
    expect(await globalKeys()).toEqual(["KEEP_ME"]);
    expect(
      await readProviderApiKey(sqlDatabase(env.DB), createCloudflareEnv(env), "deepseek")
    ).toEqual({ fields: { DEEPSEEK_API_KEY: "sk-secret-value" } });

    const again = await serviceFetch(URL_, { method: "POST" });
    expect(await again.json()).toMatchObject({ migrated: [], deleted: [], conflicts: [] });
  });

  it("rejects an invalid dryRun value", async () => {
    const response = await serviceFetch(`${URL_}?dryRun=maybe`, { method: "POST" });
    expect(response.status).toBe(400);
  });
});
