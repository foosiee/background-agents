/**
 * Sign-in through Teleport App Access.
 *
 * When Open-Inspect's web app is published as a Teleport application, the
 * Teleport proxy authenticates every request and adds a signed
 * `Teleport-Jwt-Assertion` header naming the user, their roles and traits.
 * The web app forwards that header as the id token of a `teleport` sign-in
 * (packages/web/src/lib/browser-auth-proxy.ts), and this module verifies it
 * against the cluster's JWKS before Better Auth creates the session.
 * Measured on a Teleport 19 Beams cluster: ES256, `aud` the app's URI.
 *
 * https://goteleport.com/docs/enroll-resources/application-access/jwt/introduction/
 */

import { SIGN_IN_PROVIDER_ISSUERS } from "@open-inspect/shared/sign-in-provider";
import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from "jose";
import { z } from "zod";
import type { AdmissionEvaluator, TeleportAdmissionEvidence } from "../admission-policy";
import type { ProviderProfile, ProviderTokens } from "../provider-profile";
import { createLogger } from "../../../logger";
import { OAuthProviderError, type VerifiedProviderIdentity } from "./types";

const log = createLogger("auth:teleport");

/** The header Teleport's application proxy adds to every request it forwards. */
export const TELEPORT_JWT_ASSERTION_HEADER = "Teleport-Jwt-Assertion";

/**
 * Teleport signs with the JWT CA's key: RS256 on clusters with the legacy key
 * suite, ES256 (ECDSA P-256) on the balanced suites newer clusters default to.
 */
const TELEPORT_JWT_ALGORITHMS = ["RS256", "ES256"];

/** Tolerance for clock drift between the Teleport proxy and this host. */
const CLOCK_TOLERANCE_SECONDS = 30;

export interface TeleportAppAccessConfig {
  /** `https://<cluster>/.well-known/jwks.json` */
  readonly jwksUrl: string;
  /** The `aud` claim Teleport signs for this application. */
  readonly audience: string;
}

const teleportClaimsSchema = z.object({
  username: z.string().trim().min(1),
  roles: z.array(z.string()).default([]),
  traits: z.record(z.string(), z.array(z.string()).nullable()).default({}),
});

export interface TeleportIdentity {
  readonly identity: VerifiedProviderIdentity<"teleport">;
  readonly roles: readonly string[];
  /**
   * The user's Teleport traits as the cluster signed them. Never admission
   * evidence: only `TeleportGitHubLinkSource`s read them, after sign-in
   * (teleport-github-link.ts).
   */
  readonly traits: Readonly<Record<string, readonly string[] | null>>;
}

export interface TeleportIdentityVerifier {
  verify(token: string): Promise<TeleportIdentity>;
}

/** Verifies an App Access JWT: signed by the cluster (RS256 or ES256), for this application, unexpired. */
export function createTeleportIdentityVerifier(
  config: TeleportAppAccessConfig,
  keys: JWTVerifyGetKey = createRemoteJWKSet(new URL(config.jwksUrl))
): TeleportIdentityVerifier {
  return {
    async verify(token) {
      let payload: unknown;
      try {
        ({ payload } = await jwtVerify(token, keys, {
          algorithms: TELEPORT_JWT_ALGORITHMS,
          audience: config.audience,
          clockTolerance: CLOCK_TOLERANCE_SECONDS,
          requiredClaims: ["exp"],
        }));
      } catch (error) {
        throw new OAuthProviderError(
          "provider_rejected",
          `Teleport assertion is not valid${audienceHint(error, config.audience)}`,
          { cause: error }
        );
      }
      const parsed = teleportClaimsSchema.safeParse(payload);
      if (!parsed.success) {
        throw new OAuthProviderError("malformed_response", "Teleport assertion has no username");
      }
      const { username, roles, traits } = parsed.data;
      const email = teleportEmail(username, traits);
      return {
        identity: {
          provider: "teleport",
          issuer: SIGN_IN_PROVIDER_ISSUERS.teleport,
          subject: username,
          login: username,
          displayName: username,
          verifiedEmails: email ? [email] : [],
          primaryEmail: email,
        },
        roles,
        traits,
      };
    },
  };
}

/**
 * Names the audience Teleport actually signed when it is the only mismatch,
 * so an operator can set TELEPORT_APP_AUDIENCE from the error.
 */
function audienceHint(error: unknown, expected: string): string {
  if (!(error instanceof errors.JWTClaimValidationFailed) || error.claim !== "aud") return "";
  const actual = (error.payload as { aud?: unknown }).aud;
  return `: it is for audience ${JSON.stringify(actual)}, not ${JSON.stringify(expected)}`;
}

/**
 * The person's email: the username when it is one (SSO and most local users),
 * else an `email` trait. Teleport vouches for both: the cluster signed them.
 */
function teleportEmail(
  username: string,
  traits: Readonly<Record<string, readonly string[] | null>>
): string | null {
  if (isEmail(username)) return username.toLowerCase();
  const trait = traits.email?.find(isEmail);
  return trait ? trait.toLowerCase() : null;
}

function isEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

export interface TeleportSignInProfileResolverConfig {
  readonly verifier: TeleportIdentityVerifier;
  readonly admissionPolicy: AdmissionEvaluator;
}

export class TeleportSignInProfileResolver {
  constructor(private readonly config: TeleportSignInProfileResolverConfig) {}

  /** For Better Auth's id-token check; failures are a plain refusal. */
  readonly verifyIdToken = async (token: string): Promise<boolean> => {
    try {
      await this.config.verifier.verify(token);
      return true;
    } catch (error) {
      // Better Auth reports only "Invalid id token"; the reason (an audience
      // mismatch names the signed audience) is what an operator needs.
      log.warn("teleport_sign_in.assertion_refused", {
        reason: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  };

  readonly getUserInfo = async (tokens: ProviderTokens): Promise<ProviderProfile> => {
    if (!tokens.idToken) {
      throw new OAuthProviderError(
        "invalid_request",
        "Teleport sign-in needs the App Access assertion"
      );
    }
    const { identity, roles } = await this.config.verifier.verify(tokens.idToken);
    const email = identity.primaryEmail;
    if (!email) {
      throw new OAuthProviderError(
        "malformed_response",
        "Teleport user has no email: use an email username or set an email trait"
      );
    }
    const signIn: TeleportAdmissionEvidence = { identity, roles };
    await this.config.admissionPolicy.requireAdmission(signIn);
    return {
      user: { name: identity.displayName ?? email, email, emailVerified: true },
      data: identity,
    };
  };
}
