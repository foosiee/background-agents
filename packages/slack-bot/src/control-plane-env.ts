import { createHttpFetchClient } from "@open-inspect/shared/service-auth";
import type { Env } from "./types";

/**
 * The env with a `CONTROL_PLANE` client. A Cloudflare deployment binds the
 * control plane Worker; a Node-hosted control plane has no binding, so the
 * bot reaches it at `CONTROL_PLANE_URL` over HTTPS with the same signed
 * requests.
 */
export function withControlPlane(env: Env): Env {
  if (env.CONTROL_PLANE || !env.CONTROL_PLANE_URL) return env;
  return { ...env, CONTROL_PLANE: createHttpFetchClient(env.CONTROL_PLANE_URL) };
}
