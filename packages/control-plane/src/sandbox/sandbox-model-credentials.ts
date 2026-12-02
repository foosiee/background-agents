/**
 * Model providers whose credentials the sandbox itself supplies.
 *
 * A Teleport Beams sandbox calls Anthropic and OpenAI models through
 * Teleport's model proxy: the beam's own environment carries the proxy's base
 * URLs and tokens (ANTHROPIC_BASE_URL, OPENAI_BASE_URL and their keys). The
 * session's environment wins inside the beam (packages/beams-infra/exec-runtime.py),
 * so any key, OAuth token or base URL Open-Inspect injected would override the
 * proxy. For these providers Open-Inspect therefore stores and checks nothing:
 * no API key or connected account is needed, and every model call goes through
 * Teleport, under its access controls and audit.
 *
 * `BEAMS_MODEL_CREDENTIALS=openinspect` opts out, restoring Open-Inspect's own
 * provider keys and accounts on Beams.
 */

import type { SubscriptionProviderId } from "@open-inspect/shared/types/provider-accounts";

export interface SandboxModelCredentialsEnv {
  SANDBOX_PROVIDER?: string;
  BEAMS_MODEL_CREDENTIALS?: string;
}

const BEAMS_SUPPLIED_PROVIDERS: readonly SubscriptionProviderId[] = ["anthropic", "openai"];

/** Environment variable prefixes that configure each provider's model client. */
const PROVIDER_ENV_PREFIXES: Partial<Record<SubscriptionProviderId, readonly string[]>> = {
  anthropic: ["ANTHROPIC_", "CLAUDE_CODE_OAUTH_"],
  openai: ["OPENAI_"],
};

/** The providers whose model credentials come from the sandbox on this deployment. */
export function sandboxSuppliedModelProviders(
  env: SandboxModelCredentialsEnv
): readonly SubscriptionProviderId[] {
  if (env.SANDBOX_PROVIDER?.trim().toLowerCase() !== "beams") return [];
  const mode = env.BEAMS_MODEL_CREDENTIALS?.trim().toLowerCase() ?? "";
  if (mode === "openinspect") return [];
  return BEAMS_SUPPLIED_PROVIDERS;
}

/**
 * Removes every variable that would configure a sandbox-supplied provider's
 * model client, so the sandbox's own credentials are the only ones it sees.
 * Withheld user keys (OPENINSPECT_USER_*) are left: harnesses never read them.
 */
export function stripSandboxSuppliedProviderEnv(
  env: Record<string, string>,
  providers: readonly SubscriptionProviderId[]
): void {
  const prefixes = providers.flatMap((provider) => PROVIDER_ENV_PREFIXES[provider] ?? []);
  if (prefixes.length === 0) return;
  for (const key of Object.keys(env)) {
    if (prefixes.some((prefix) => key.startsWith(prefix))) delete env[key];
  }
}
