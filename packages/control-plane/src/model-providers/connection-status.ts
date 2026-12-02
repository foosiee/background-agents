import {
  MODEL_PROVIDERS,
  getModelProvider,
  type ModelProviderDefinition,
  type ApiKeyFieldStatus,
  connectedProviderIds,
  type ModelProviderConnectionStatus,
  type ModelProviderId,
} from "@open-inspect/shared/model-providers";
import { isNoopProviderEnabled } from "@open-inspect/shared/models";
import { listConfiguredApiKeyProviders, readProviderApiKey } from "../db/provider-api-keys";
import type { SqlDatabase } from "../db/sql-database";
import type { Env } from "../types";

interface ConnectionStatusEnv {
  ENABLE_NOOP_PROVIDER?: string;
}

/**
 * Read-only connection status for every catalog provider.
 *
 * Subscription accounts and global secrets are workspace-wide (neither table
 * has an owner or team scope), so the status is the same for every caller. An
 * account counts only while it is `active` and not archived; `disabled` and
 * `reconnect_required` accounts cannot serve a request. API keys live in the
 * provider store; here they are detected by provider name only, and nothing is
 * decrypted (see getModelProviderConnectionStatusesWithFields for the fields).
 */
export async function getModelProviderConnectionStatuses(
  db: SqlDatabase,
  env: ConnectionStatusEnv
): Promise<ModelProviderConnectionStatus[]> {
  const [accountRows, apiKeyProviders] = await Promise.all([
    db
      .prepare(
        `SELECT provider, COUNT(*) AS accounts FROM model_provider_accounts
         WHERE status = 'active' AND archived_at IS NULL AND auth_kind = 'subscription'
         GROUP BY provider`
      )
      .all<{ provider: string; accounts: number }>(),
    listConfiguredApiKeyProviders(db),
  ]);

  const activeAccounts = new Map(accountRows.results.map((row) => [row.provider, row.accounts]));
  const configuredApiKeys = new Set<string>(apiKeyProviders);
  const noopEnabled = isNoopProviderEnabled(env);

  return MODEL_PROVIDERS.filter((provider) => noopEnabled || provider.id !== "noop").map(
    (provider): ModelProviderConnectionStatus => {
      const accounts = activeAccounts.get(provider.id) ?? 0;
      return {
        id: provider.id,
        subscription: "subscription" in provider ? { connected: accounts > 0, accounts } : null,
        apiKey: "apiKey" in provider ? { configured: configuredApiKeys.has(provider.id) } : null,
      };
    }
  );
}

export async function getConnectedProviderIds(
  db: SqlDatabase,
  env: ConnectionStatusEnv
): Promise<ModelProviderId[]> {
  return connectedProviderIds(await getModelProviderConnectionStatuses(db, env));
}

/** Secrets shorter than this reveal too much of themselves in a last-4 hint. */
const MIN_SECRET_LENGTH_FOR_LAST4 = 12;
/** Secrets shorter than this get no prefix fingerprint, only the last 4 characters. */
const MIN_SECRET_LENGTH_FOR_HINT = 24;
/** The structural prefix ("sk-ant-svc-") must end within this many leading characters. */
const MAX_HINT_PREFIX_LENGTH = 16;
/** Characters shown after the structural prefix, as provider consoles do ("sk-ant-svc-1YB"). */
const HINT_RANDOM_PREFIX_CHARS = 3;

/**
 * A provider-console-style fingerprint, e.g. "sk-ant-svc-1YB...uQAA": the key's structural prefix
 * (up to its last "-" or "_" within the first characters), a few characters, and the last 4.
 * Keys without such a prefix, or too short to spare the characters, get no hint.
 */
export function secretHint(value: string): string | undefined {
  if (value.length < MIN_SECRET_LENGTH_FOR_HINT) return undefined;
  const head = value.slice(0, MAX_HINT_PREFIX_LENGTH);
  const prefixEnd = Math.max(head.lastIndexOf("-"), head.lastIndexOf("_")) + 1;
  if (prefixEnd === 0) return undefined;
  return `${value.slice(0, prefixEnd + HINT_RANDOM_PREFIX_CHARS)}...${value.slice(-4)}`;
}

async function apiKeyFieldStatuses(
  db: SqlDatabase,
  env: Pick<Env, "PROVIDER_ACCOUNTS_ENCRYPTION_KEY" | "ENABLE_NOOP_PROVIDER">,
  provider: ModelProviderDefinition
): Promise<Record<string, ApiKeyFieldStatus> | undefined> {
  let stored: Awaited<ReturnType<typeof readProviderApiKey>>;
  try {
    stored = await readProviderApiKey(db, env, provider.id);
  } catch {
    return undefined; // undecryptable: still configured, but nothing to show
  }
  if (!stored || !provider.apiKey) return undefined;
  const fields: Record<string, ApiKeyFieldStatus> = {};
  for (const field of provider.apiKey.fields) {
    const value = stored.fields[field.name];
    if (field.type === "secret") {
      const set = typeof value === "string" && value.length > 0;
      fields[field.name] = {
        kind: "secret",
        set,
        ...(set && value.length >= MIN_SECRET_LENGTH_FOR_LAST4 ? { last4: value.slice(-4) } : {}),
        ...(set && secretHint(value) ? { hint: secretHint(value) } : {}),
      };
    } else if (value !== undefined) {
      fields[field.name] = { kind: "value", value };
    }
  }
  return fields;
}

/** Status for GET /model-providers: configured API keys also report their fields (secrets masked). */
export async function getModelProviderConnectionStatusesWithFields(
  db: SqlDatabase,
  env: Pick<Env, "PROVIDER_ACCOUNTS_ENCRYPTION_KEY" | "ENABLE_NOOP_PROVIDER">
): Promise<ModelProviderConnectionStatus[]> {
  const statuses = await getModelProviderConnectionStatuses(db, env);
  return Promise.all(
    statuses.map(async (status) => {
      const provider = getModelProvider(status.id);
      if (!status.apiKey?.configured || !provider) return status;
      const fields = await apiKeyFieldStatuses(db, env, provider);
      return fields ? { ...status, apiKey: { configured: true, fields } } : status;
    })
  );
}
