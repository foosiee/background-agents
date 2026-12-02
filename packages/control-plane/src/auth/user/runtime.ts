import {
  AdmissionPolicy,
  admissionPolicyConfigFromEnv,
  type AdmissionPolicyConfig,
  type AdmissionEvaluator,
} from "./admission-policy";
import {
  SIGN_IN_PROVIDERS,
  SIGN_IN_PROVIDER_ISSUERS,
  type SignInProvider,
} from "@open-inspect/shared/sign-in-provider";
import {
  createUserAuth,
  type SocialProviderAuthConfig,
  type TeleportProviderAuthConfig,
} from "./better-auth";
import { GitHubProviderIdentityResolver } from "./providers/github-identity";
import { GitHubSignInProfileResolver } from "./providers/github-profile";
import { GoogleSignInProfileResolver } from "./providers/google-profile";
import {
  createTeleportIdentityVerifier,
  TeleportSignInProfileResolver,
  type TeleportAppAccessConfig,
} from "./providers/teleport-identity";
import {
  TeleportGitHubLinker,
  teleportTraitGitHubLinkSourceFromEnv,
  type TeleportGitHubLinkSource,
} from "./providers/teleport-github-link";
import {
  createTeleportCertificateGitHubLinkSource,
  delegatedIdentityCertificates,
  firstTeleportGitHubLink,
} from "./providers/teleport-git-login-source";
import { SignInClaim } from "./sign-in-claim";
import { TeleportDelegationStore } from "../../db/teleport-delegations";
import { getGitHubAppConfig, getGitHubUserByLogin } from "../github-app";
import { AssertedGitHubIdentityStore } from "../../db/asserted-github-identity-store";
import { resolveScmProviderFromEnv } from "../../source-control/config";
import { createLogger } from "../../logger";
import { IdentityClaimStore } from "../../db/identity-claim-store";
import { AdmissionPolicyStore } from "../../db/admission-policy-store";
import { resolveEffectiveAdmissionPolicy } from "./effective-admission-policy";
import type { SqlDatabase } from "../../db/sql-database";
import type { Env } from "../../types";

const log = createLogger("auth:runtime");

const MINIMUM_SECRET_LENGTH = 32;

export class UserAuthConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UserAuthConfigurationError";
  }
}

function requireConfig(value: string | undefined, name: string): string {
  const normalized = value?.trim();
  if (!normalized) {
    throw new UserAuthConfigurationError(`${name} is not configured`);
  }
  return normalized;
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

export function parsePublicWebOrigin(value: string | undefined): string {
  const configured = requireConfig(value, "WEB_APP_URL");
  let url: URL;
  try {
    url = new URL(configured);
  } catch {
    throw new UserAuthConfigurationError("WEB_APP_URL is invalid");
  }

  const isOriginOnly =
    url.username === "" &&
    url.password === "" &&
    url.pathname === "/" &&
    url.search === "" &&
    url.hash === "";
  const isSecure = url.protocol === "https:";
  const isLocalDevelopment = url.protocol === "http:" && isLoopbackHost(url.hostname);
  if (!isOriginOnly || (!isSecure && !isLocalDevelopment)) {
    throw new UserAuthConfigurationError(
      "WEB_APP_URL must be an HTTPS origin or an HTTP loopback origin"
    );
  }
  return url.origin;
}

interface OAuthCredentials {
  readonly clientId: string;
  readonly clientSecret: string;
}

interface ProviderCredentials {
  readonly github: OAuthCredentials | null;
  readonly google: OAuthCredentials | null;
  readonly teleport: TeleportAppAccessConfig | null;
}

interface NormalizedUserAuthConfig {
  readonly publicWebOrigin: string;
  readonly secret: string;
  readonly appName: string;
  readonly admission: AdmissionPolicyConfig;
  readonly providers: ProviderCredentials;
  /** The Teleport trait naming the person's GitHub login; null leaves the trait source off. */
  readonly teleportGitHubUsernameTrait: string | null;
}

function normalizeProviderCredentials(
  id: SignInProvider,
  clientIdValue: string | undefined,
  clientSecretValue: string | undefined
): OAuthCredentials | null {
  const clientId = clientIdValue?.trim();
  const clientSecret = clientSecretValue?.trim();
  if (Boolean(clientId) !== Boolean(clientSecret)) {
    const prefix = id.toUpperCase();
    throw new UserAuthConfigurationError(
      `${prefix}_CLIENT_ID and ${prefix}_CLIENT_SECRET must be configured together`
    );
  }
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

function normalizeTeleportAppAccess(
  jwksUrlValue: string | undefined,
  audienceValue: string | undefined
): TeleportAppAccessConfig | null {
  const jwksUrl = jwksUrlValue?.trim();
  const audience = audienceValue?.trim();
  if (Boolean(jwksUrl) !== Boolean(audience)) {
    throw new UserAuthConfigurationError(
      "TELEPORT_APP_JWKS_URL and TELEPORT_APP_AUDIENCE must be configured together"
    );
  }
  if (!jwksUrl || !audience) return null;
  let url: URL;
  try {
    url = new URL(jwksUrl);
  } catch {
    throw new UserAuthConfigurationError("TELEPORT_APP_JWKS_URL is invalid");
  }
  if (url.protocol !== "https:") {
    throw new UserAuthConfigurationError("TELEPORT_APP_JWKS_URL must be an HTTPS URL");
  }
  return { jwksUrl: url.href, audience };
}

function normalizeUserAuthConfig(env: Env): NormalizedUserAuthConfig {
  const secret = requireConfig(env.BROWSER_AUTH_SECRET, "BROWSER_AUTH_SECRET");
  if (secret.length < MINIMUM_SECRET_LENGTH) {
    throw new UserAuthConfigurationError(
      `BROWSER_AUTH_SECRET must be at least ${MINIMUM_SECRET_LENGTH} characters`
    );
  }

  const providers: ProviderCredentials = Object.freeze({
    github: normalizeProviderCredentials("github", env.GITHUB_CLIENT_ID, env.GITHUB_CLIENT_SECRET),
    google: normalizeProviderCredentials("google", env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET),
    teleport: normalizeTeleportAppAccess(env.TELEPORT_APP_JWKS_URL, env.TELEPORT_APP_AUDIENCE),
  });
  if (!SIGN_IN_PROVIDERS.some((provider) => providers[provider] !== null)) {
    throw new UserAuthConfigurationError(
      "At least one sign-in provider must be configured: set GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET, GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET, or TELEPORT_APP_JWKS_URL and TELEPORT_APP_AUDIENCE"
    );
  }

  return {
    publicWebOrigin: parsePublicWebOrigin(env.WEB_APP_URL),
    secret,
    appName: env.APP_NAME?.trim() || "Open-Inspect",
    admission: admissionPolicyConfigFromEnv(env),
    providers,
    teleportGitHubUsernameTrait: env.TELEPORT_GITHUB_USERNAME_TRAIT?.trim() || null,
  };
}

const UNSUPPORTED_ADMISSION_MESSAGE: Readonly<Record<SignInProvider, string>> = {
  github:
    "GitHub sign-in has no compatible admission policy; configure a GitHub-specific or provider-neutral admission rule, or UNSAFE_ALLOW_ALL_USERS",
  google:
    "Google sign-in requires provider-neutral admission through ALLOWED_EMAILS, ALLOWED_EMAIL_DOMAINS, or UNSAFE_ALLOW_ALL_USERS",
  teleport: "Teleport sign-in is admitted by Teleport's application access rules",
};

function requireProviderAdmission(
  admissionPolicy: AdmissionPolicy,
  provider: SignInProvider
): void {
  if (!admissionPolicy.supportsSignInProvider(provider)) {
    throw new UserAuthConfigurationError(UNSUPPORTED_ADMISSION_MESSAGE[provider]);
  }
}

function createGitHubAuthConfig(
  credentials: OAuthCredentials | null,
  appName: string,
  admissionPolicy: AdmissionEvaluator
): SocialProviderAuthConfig | undefined {
  if (!credentials) return undefined;

  const profile = new GitHubSignInProfileResolver({
    identityResolver: new GitHubProviderIdentityResolver({
      issuer: SIGN_IN_PROVIDER_ISSUERS.github,
      userAgent: `${appName} Control Plane`,
    }),
    admissionPolicy,
  });
  return {
    clientId: credentials.clientId,
    clientSecret: credentials.clientSecret,
    getUserInfo: profile.getUserInfo,
  };
}

function createGoogleAuthConfig(
  credentials: OAuthCredentials | null,
  admissionPolicy: AdmissionEvaluator
): SocialProviderAuthConfig | undefined {
  if (!credentials) return undefined;

  const profile = new GoogleSignInProfileResolver({
    clientId: credentials.clientId,
    admissionPolicy,
  });
  return {
    clientId: credentials.clientId,
    clientSecret: credentials.clientSecret,
    getUserInfo: profile.getUserInfo,
  };
}

/**
 * Where a Teleport sign-in learns the person's GitHub account, or null when
 * no source is configured. Any `TeleportGitHubLinkSource` plugs in here.
 */
function resolveTeleportGitHubLinkSource(
  config: NormalizedUserAuthConfig,
  env: Env,
  database: SqlDatabase
): TeleportGitHubLinkSource | null {
  const sources: TeleportGitHubLinkSource[] = [];
  const trait = teleportTraitGitHubLinkSourceFromEnv(
    config.teleportGitHubUsernameTrait ?? undefined
  );
  if (trait) sources.push(trait);
  const delegated = delegatedCertificateGitHubLinkSource(env, database);
  if (delegated) sources.push(delegated);
  if (sources.length === 0) return null;
  return sources.length === 1 ? sources[0] : firstTeleportGitHubLink(...sources);
}

/**
 * In delegated mode, the GitHub identity Teleport holds from `tsh git login`,
 * read from the person's delegated certificate (proof `teleport_git_login`).
 */
function delegatedCertificateGitHubLinkSource(
  env: Env,
  database: SqlDatabase
): TeleportGitHubLinkSource | null {
  const identities = env.BEAMS_DELEGATED_IDENTITIES;
  if (env.BEAMS_IDENTITY_MODE?.trim() !== "delegated" || !identities) return null;
  const delegations = new TeleportDelegationStore(database);
  return createTeleportCertificateGitHubLinkSource(
    delegatedIdentityCertificates({
      delegationSessionFor: (teleportUser) =>
        delegations.findDelegationSessionForTeleportUser(teleportUser),
      identities,
    })
  );
}

/**
 * The linker that turns a Teleport-asserted GitHub login into an asserted
 * GitHub identity, or null when no source is configured or the deployment
 * cannot resolve logins (not a GitHub deployment, or no GitHub App).
 */
function createTeleportGitHubLinker(
  config: NormalizedUserAuthConfig,
  env: Env,
  database: SqlDatabase
): TeleportGitHubLinker | null {
  const source = resolveTeleportGitHubLinkSource(config, env, database);
  if (!source) return null;
  const appConfig = getGitHubAppConfig(env);
  if (resolveScmProviderFromEnv(env.SCM_PROVIDER) !== "github" || !appConfig) {
    log.warn("Teleport GitHub linking is configured but needs a GitHub App deployment; off", {
      event: "auth.teleport_github_link_unavailable",
    });
    return null;
  }
  const bindings = { cacheStore: env.REPOS_CACHE, userAgent: `${config.appName} Control Plane` };
  return new TeleportGitHubLinker({
    source,
    lookupGitHubUser: (login, signal) => getGitHubUserByLogin(appConfig, login, bindings, signal),
    store: new AssertedGitHubIdentityStore(database),
  });
}

function createTeleportAuthConfig(
  appAccess: TeleportAppAccessConfig | null,
  admissionPolicy: AdmissionEvaluator,
  githubLinker: TeleportGitHubLinker | null
): TeleportProviderAuthConfig | undefined {
  if (!appAccess) return undefined;
  const verifier = createTeleportIdentityVerifier(appAccess);
  const profile = new TeleportSignInProfileResolver({ verifier, admissionPolicy });
  return {
    verifyIdToken: profile.verifyIdToken,
    getUserInfo: profile.getUserInfo,
    ...(githubLinker
      ? {
          // Traits are read only here, after Better Auth has signed the person in:
          // they never take part in admission or account resolution.
          afterSignIn: async ({ userId, idToken }) => {
            const { identity, traits } = await verifier.verify(idToken);
            await githubLinker.linkAtSignIn(userId, { username: identity.subject, traits });
          },
        }
      : {}),
  };
}

function withClaim(
  claim: SignInClaim,
  config: SocialProviderAuthConfig | undefined
): SocialProviderAuthConfig | undefined {
  if (!config) return undefined;
  return {
    ...config,
    getUserInfo: claim.wrapResolver(config.getUserInfo),
  };
}

function createUserAuthRuntime(
  config: NormalizedUserAuthConfig,
  env: Env,
  database: SqlDatabase
): UserAuthRuntime {
  const baseline = new AdmissionPolicy(config.admission);
  for (const provider of SIGN_IN_PROVIDERS) {
    if (config.providers[provider]) requireProviderAdmission(baseline, provider);
  }
  const admissionStore = new AdmissionPolicyStore(database);
  const admissionPolicy: AdmissionEvaluator = {
    async requireAdmission(signIn) {
      const policy = await resolveEffectiveAdmissionPolicy(config.admission, admissionStore);
      return policy.requireAdmission(signIn);
    },
  };
  const claim = new SignInClaim(new IdentityClaimStore(database));
  const github = withClaim(
    claim,
    createGitHubAuthConfig(config.providers.github, config.appName, admissionPolicy)
  );
  const google = withClaim(claim, createGoogleAuthConfig(config.providers.google, admissionPolicy));
  const teleportGitHubLinker = config.providers.teleport
    ? createTeleportGitHubLinker(config, env, database)
    : null;
  const teleportConfig = createTeleportAuthConfig(
    config.providers.teleport,
    admissionPolicy,
    teleportGitHubLinker
  );
  const teleport = teleportConfig
    ? { ...teleportConfig, getUserInfo: claim.wrapResolver(teleportConfig.getUserInfo) }
    : undefined;

  const auth = createUserAuth({
    database,
    publicWebOrigin: config.publicWebOrigin,
    secret: config.secret,
    ...(github ? { github } : {}),
    ...(google ? { google } : {}),
    ...(teleport ? { teleport } : {}),
  });
  return {
    auth,
    enabledProviders: Object.freeze(
      SIGN_IN_PROVIDERS.filter((provider) => config.providers[provider] !== null)
    ),
    teleportGitHubLinker,
  };
}

export function createUserAuthRuntimeFromEnv(env: Env, database: SqlDatabase): UserAuthRuntime {
  return createUserAuthRuntime(normalizeUserAuthConfig(env), env, database);
}

type BetterAuthInstance = ReturnType<typeof createUserAuth>;

export interface UserAuthRuntime {
  readonly auth: BetterAuthInstance;
  readonly enabledProviders: readonly SignInProvider[];
  /** Links a Teleport user's GitHub account, or null when no source is configured. */
  readonly teleportGitHubLinker: TeleportGitHubLinker | null;
}

interface CachedUserAuth {
  readonly fingerprint: string;
  readonly runtime: UserAuthRuntime;
}

const userAuthByDatabase = new WeakMap<SqlDatabase, CachedUserAuth>();

function configurationFingerprint(config: NormalizedUserAuthConfig): string {
  return JSON.stringify(config);
}

export function getUserAuthRuntime(env: Env, database: SqlDatabase): UserAuthRuntime {
  const config = normalizeUserAuthConfig(env);
  const fingerprint = configurationFingerprint(config);
  const cached = userAuthByDatabase.get(database);
  if (cached?.fingerprint === fingerprint) {
    return cached.runtime;
  }
  const runtime = createUserAuthRuntime(config, env, database);
  userAuthByDatabase.set(database, { fingerprint, runtime });
  return runtime;
}

export function getUserAuth(env: Env, database: SqlDatabase): BetterAuthInstance {
  return getUserAuthRuntime(env, database).auth;
}

export type BetterAuthRuntime = BetterAuthInstance;
