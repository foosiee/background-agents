import type { ApiKeyFieldValue, ModelProviderId } from "@open-inspect/shared/model-providers";
import { decryptProviderAccountPayload } from "../auth/provider-account-crypto";
import { generateId } from "../auth/crypto";
import {
  API_KEY_CREDENTIAL_SCHEMA_VERSION,
  apiKeyCredentialPayloadSchema,
} from "../model-provider-accounts/provider-auth-contracts";
import type { Env } from "../types";

/** The slice of Env the store needs; any full Env satisfies it. */
type StoreEnv = Pick<Env, "PROVIDER_ACCOUNTS_ENCRYPTION_KEY">;
import { D1ModelProviderAccountAtomicWriter } from "./model-provider-account-atomic-writer";
import type { SqlDatabase } from "./sql-database";

/**
 * Provider API keys: one active `auth_kind = 'api_key'` row in
 * model_provider_accounts per provider (global scope), whose credential is an
 * encrypted `{ kind: "api_key", fields }` payload bound to the account and
 * provider.
 */

export class ProviderApiKeyNotFoundError extends Error {
  constructor(provider: ModelProviderId) {
    super(`No API key is stored for ${provider}`);
  }
}

export class ProviderApiKeyConflictError extends Error {
  constructor(provider: ModelProviderId) {
    super(`The ${provider} API key was changed concurrently`);
  }
}

const WRITE_ATTEMPTS = 2;

interface StoredRow {
  id: string;
  encrypted_payload: string;
  credential_schema_version: number;
  credential_version: number;
}

interface StoredApiKey {
  accountId: string;
  credentialVersion: number;
  fields: Record<string, ApiKeyFieldValue>;
}

async function readStored(
  db: SqlDatabase,
  env: StoreEnv,
  provider: ModelProviderId
): Promise<StoredApiKey | null> {
  const row = await db
    .prepare(
      `SELECT accounts.id, credentials.encrypted_payload, credentials.credential_schema_version,
              credentials.credential_version
       FROM model_provider_accounts AS accounts
       JOIN model_provider_account_credentials AS credentials
         ON credentials.provider_account_id = accounts.id
       WHERE accounts.provider = ? AND accounts.auth_kind = 'api_key'
         AND accounts.archived_at IS NULL AND accounts.status = 'active'`
    )
    .bind(provider)
    .first<StoredRow>();
  if (!row) return null;
  if (row.credential_schema_version !== API_KEY_CREDENTIAL_SCHEMA_VERSION) {
    throw new Error(`Unsupported ${provider} API key schema version`);
  }
  const payload = apiKeyCredentialPayloadSchema.parse(
    await decryptProviderAccountPayload(
      row.encrypted_payload,
      env.PROVIDER_ACCOUNTS_ENCRYPTION_KEY,
      {
        providerAccountId: row.id,
        provider,
        credentialSchemaVersion: row.credential_schema_version,
      }
    )
  );
  return { accountId: row.id, credentialVersion: row.credential_version, fields: payload.fields };
}

export async function readProviderApiKey(
  db: SqlDatabase,
  env: StoreEnv,
  provider: ModelProviderId
): Promise<{ fields: Record<string, ApiKeyFieldValue> } | null> {
  const stored = await readStored(db, env, provider);
  return stored ? { fields: stored.fields } : null;
}

/** Providers with an active API key, by name only: nothing is decrypted. */
export async function listConfiguredApiKeyProviders(db: SqlDatabase): Promise<ModelProviderId[]> {
  const rows = await db
    .prepare(
      `SELECT DISTINCT provider FROM model_provider_accounts
       WHERE auth_kind = 'api_key' AND archived_at IS NULL AND status = 'active'`
    )
    .all<{ provider: ModelProviderId }>();
  return rows.results.map((row) => row.provider);
}

function writer(db: SqlDatabase, env: StoreEnv): D1ModelProviderAccountAtomicWriter {
  return new D1ModelProviderAccountAtomicWriter(db, env.PROVIDER_ACCOUNTS_ENCRYPTION_KEY);
}

function isUniqueViolation(cause: unknown): boolean {
  return cause instanceof Error && /UNIQUE constraint/i.test(cause.message);
}

/**
 * Write `compute(stored)` as the provider's credential, creating the
 * connection when none exists. Retries once when a concurrent writer wins.
 */
async function write(
  db: SqlDatabase,
  env: StoreEnv,
  provider: ModelProviderId,
  actor: { userId: string | null },
  compute: (stored: StoredApiKey | null) => Record<string, ApiKeyFieldValue>
): Promise<void> {
  const atomic = writer(db, env);
  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
    const stored = await readStored(db, env, provider);
    const payload = { kind: "api_key", fields: compute(stored) };
    const now = Date.now();
    if (stored) {
      const replaced = await atomic.replaceApiKeyCredential({
        accountId: stored.accountId,
        provider,
        expectedCredentialVersion: stored.credentialVersion,
        actorId: actor.userId,
        payload,
        now,
      });
      if (replaced) return;
      continue;
    }
    try {
      await atomic.createApiKeyAccount({
        id: generateId(16),
        provider,
        displayName: "API key",
        actorId: actor.userId,
        payload,
        now,
      });
      return;
    } catch (cause) {
      if (!isUniqueViolation(cause)) throw cause;
    }
  }
  throw new ProviderApiKeyConflictError(provider);
}

/** Overlay `patch` on `base`; an empty string clears the field. */
export function overlayApiKeyFields(
  base: Record<string, ApiKeyFieldValue>,
  patch: Record<string, ApiKeyFieldValue>
): Record<string, ApiKeyFieldValue> {
  const merged = { ...base, ...patch };
  for (const [name, value] of Object.entries(merged)) {
    if (value === "") delete merged[name];
  }
  return merged;
}

/** Full replace: fields not supplied (or empty) are cleared. */
export async function upsertProviderApiKey(
  db: SqlDatabase,
  env: StoreEnv,
  provider: ModelProviderId,
  fields: Record<string, ApiKeyFieldValue>,
  actor: { userId: string | null }
): Promise<void> {
  await write(db, env, provider, actor, () => overlayApiKeyFields({}, fields));
}

/**
 * Create-only: stores the key unless one already exists, and never replaces a stored key.
 * Returns false when a connection already exists, including one created concurrently.
 */
export async function createProviderApiKeyIfAbsent(
  db: SqlDatabase,
  env: StoreEnv,
  provider: ModelProviderId,
  fields: Record<string, ApiKeyFieldValue>,
  actor: { userId: string | null }
): Promise<boolean> {
  try {
    await writer(db, env).createApiKeyAccount({
      id: generateId(16),
      provider,
      displayName: "API key",
      actorId: actor.userId,
      payload: { kind: "api_key", fields: overlayApiKeyFields({}, fields) },
      now: Date.now(),
    });
    return true;
  } catch (cause) {
    if (isUniqueViolation(cause)) return false;
    throw cause;
  }
}

/** Merge: fields omitted from `patch` (secrets included) keep their stored values. */
export async function mergeProviderApiKey(
  db: SqlDatabase,
  env: StoreEnv,
  provider: ModelProviderId,
  patch: Record<string, ApiKeyFieldValue>,
  actor: { userId: string | null }
): Promise<void> {
  await write(db, env, provider, actor, (stored) => {
    if (!stored) throw new ProviderApiKeyNotFoundError(provider);
    return overlayApiKeyFields(stored.fields, patch);
  });
}

export async function deleteProviderApiKey(
  db: SqlDatabase,
  env: StoreEnv,
  provider: ModelProviderId,
  _actor: { userId: string | null }
): Promise<boolean> {
  return writer(db, env).deleteApiKeyAccount(provider);
}
