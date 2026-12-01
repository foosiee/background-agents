import useSWR from "swr";
import { z } from "zod";
import {
  modelProviderConnectionStatusSchema,
  type ApiKeyFieldValue,
  type ModelProviderConnectionStatus,
  type ModelProviderId,
} from "@open-inspect/shared/model-providers";
import { useCurrentUserAuthorization } from "@/hooks/use-current-user-authorization";
import { browserApiFetch, type BrowserApiPath } from "@/lib/browser-api-fetch";

const MODEL_PROVIDERS_KEY = "/api/model-providers";

const modelProvidersResponseSchema = z.object({
  providers: z.array(modelProviderConnectionStatusSchema),
});
const providerResponseSchema = z.object({ provider: modelProviderConnectionStatusSchema });
const verifyResponseSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true) }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);
const errorResponseSchema = z.object({ error: z.string() });

export type ApiKeyFields = Record<string, ApiKeyFieldValue>;
export type ApiKeyVerification = z.infer<typeof verifyResponseSchema>;

export class ModelProviderRequestError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
    this.name = "ModelProviderRequestError";
  }
}

async function request(
  path: BrowserApiPath,
  init?: { method?: string; body?: unknown }
): Promise<Response> {
  const response = await browserApiFetch(path, {
    method: init?.method,
    headers: init?.body === undefined ? undefined : { "Content-Type": "application/json" },
    body: init?.body === undefined ? undefined : JSON.stringify(init.body),
  });
  if (!response.ok) {
    const parsed = errorResponseSchema.safeParse(await response.json().catch(() => null));
    throw new ModelProviderRequestError(
      parsed.success ? parsed.data.error : "Model provider request failed",
      response.status
    );
  }
  return response;
}

async function requestJson<T>(
  path: BrowserApiPath,
  schema: z.ZodType<T>,
  init?: { method?: string; body?: unknown }
): Promise<T> {
  const parsed = schema.safeParse(await (await request(path, init)).json().catch(() => null));
  if (!parsed.success) throw new Error("Invalid model provider response");
  return parsed.data;
}

function apiKeyPath(provider: ModelProviderId, suffix = ""): BrowserApiPath {
  return `/api/model-providers/${encodeURIComponent(provider)}/api-key${suffix}`;
}

/** Connection status of every provider the server exposes, in server order. */
export function useModelProviders() {
  const { hasPermission } = useCurrentUserAuthorization();
  const canRead = hasPermission("provider_accounts.read");
  const result = useSWR(canRead ? MODEL_PROVIDERS_KEY : null, async (path: BrowserApiPath) => {
    return (await requestJson(path, modelProvidersResponseSchema)).providers;
  });
  return {
    providers: (result.data ?? []) as ModelProviderConnectionStatus[],
    loading: result.isLoading,
    error: result.error,
    refresh: result.mutate,
  };
}

/** Connects an API key, replacing any stored connection. */
export async function connectProviderApiKey(provider: ModelProviderId, fields: ApiKeyFields) {
  return (
    await requestJson(apiKeyPath(provider), providerResponseSchema, {
      method: "PUT",
      body: { fields },
    })
  ).provider;
}

/** Updates a connection; secrets omitted from `fields` keep their stored values. */
export async function updateProviderApiKey(provider: ModelProviderId, fields: ApiKeyFields) {
  return (
    await requestJson(apiKeyPath(provider), providerResponseSchema, {
      method: "PATCH",
      body: { fields },
    })
  ).provider;
}

export async function removeProviderApiKey(provider: ModelProviderId): Promise<void> {
  const response = await request(apiKeyPath(provider), { method: "DELETE" });
  if (response.status !== 204) throw new Error("Invalid model provider response");
}

/** Verifies the given fields, or the stored connection when `fields` is omitted. */
export async function verifyProviderApiKey(
  provider: ModelProviderId,
  fields?: ApiKeyFields
): Promise<ApiKeyVerification> {
  return requestJson(apiKeyPath(provider, "/verify"), verifyResponseSchema, {
    method: "POST",
    body: fields ? { fields } : {},
  });
}
