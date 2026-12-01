import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { getModelProvider } from "@open-inspect/shared/model-providers";
import { PRIVATE_NO_STORE_HEADERS } from "@/lib/control-plane-json-proxy";
import { settingsProxy } from "@/lib/settings-proxy";

type Params = { provider: string };

/**
 * Proxies `/model-providers/:provider<suffix>` to the control plane, refusing provider ids that are
 * not in the catalog so the id can never alter the proxied path.
 */
export function modelProviderApiKeyProxy(suffix: string, label: string) {
  const handlers = settingsProxy<Params>(
    ({ provider }) => `/model-providers/${encodeURIComponent(provider)}${suffix}`,
    label
  );
  const handler =
    (method: keyof typeof handlers) =>
    async (request: NextRequest, context: { params: Promise<Params> }) =>
      getModelProvider((await context.params).provider)
        ? handlers[method](request, context)
        : NextResponse.json(
            { error: "Invalid model provider" },
            { status: 400, headers: PRIVATE_NO_STORE_HEADERS }
          );

  return {
    GET: handler("GET"),
    POST: handler("POST"),
    PATCH: handler("PATCH"),
    PUT: handler("PUT"),
    DELETE: handler("DELETE"),
  };
}
