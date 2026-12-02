import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { AdmissionDeniedError, type AdmissionEvaluator } from "../admission-policy";
import {
  createTeleportIdentityVerifier,
  TeleportSignInProfileResolver,
  type TeleportIdentityVerifier,
} from "./teleport-identity";
import { OAuthProviderError } from "./types";

const AUDIENCE = "https://openinspect.example.teleport.sh";
const JWKS_URL = "https://example.teleport.sh/.well-known/jwks.json";

let signingKey: CryptoKey;
let otherKey: CryptoKey;
let publicJwk: JWK;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  signingKey = pair.privateKey;
  publicJwk = { ...(await exportJWK(pair.publicKey)), alg: "RS256", kid: "teleport-test" };
  otherKey = (await generateKeyPair("RS256")).privateKey;
});

function sign(
  claims: Record<string, unknown>,
  options: { key?: CryptoKey; audience?: string; expiresIn?: string | number } = {}
): Promise<string> {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256", kid: "teleport-test" })
    .setIssuer("example.teleport.sh")
    .setAudience(options.audience ?? AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(options.expiresIn ?? "5m")
    .sign(options.key ?? signingKey);
}

function verifier(): TeleportIdentityVerifier {
  return createTeleportIdentityVerifier(
    { jwksUrl: JWKS_URL, audience: AUDIENCE },
    createLocalJWKSet({ keys: [publicJwk] })
  );
}

describe("createTeleportIdentityVerifier", () => {
  it("turns a valid App Access assertion into a verified Teleport identity", async () => {
    const token = await sign({
      username: "Alice@Example.com",
      roles: ["access", "editor"],
      traits: { logins: ["root"] },
    });

    await expect(verifier().verify(token)).resolves.toEqual({
      identity: {
        provider: "teleport",
        issuer: "https://goteleport.com",
        subject: "Alice@Example.com",
        login: "Alice@Example.com",
        displayName: "Alice@Example.com",
        verifiedEmails: ["alice@example.com"],
        primaryEmail: "alice@example.com",
      },
      roles: ["access", "editor"],
      traits: { logins: ["root"] },
    });
  });

  it("accepts ES256, which clusters on Teleport's balanced key suites sign with", async () => {
    const pair = await generateKeyPair("ES256");
    const jwk = { ...(await exportJWK(pair.publicKey)), alg: "ES256", kid: "teleport-ec" };
    const token = await new SignJWT({ username: "alice@example.com" })
      .setProtectedHeader({ alg: "ES256", kid: "teleport-ec" })
      .setAudience(AUDIENCE)
      .setExpirationTime("5m")
      .sign(pair.privateKey);

    const ecVerifier = createTeleportIdentityVerifier(
      { jwksUrl: JWKS_URL, audience: AUDIENCE },
      createLocalJWKSet({ keys: [jwk] })
    );

    await expect(ecVerifier.verify(token)).resolves.toMatchObject({
      identity: { subject: "alice@example.com" },
    });
  });

  it("takes the email trait when the username is not an email", async () => {
    const token = await sign({ username: "alice", traits: { email: ["alice@example.com"] } });

    const { identity } = await verifier().verify(token);

    expect(identity.subject).toBe("alice");
    expect(identity.primaryEmail).toBe("alice@example.com");
  });

  it("refuses another application's audience", async () => {
    const token = await sign(
      { username: "alice@example.com" },
      { audience: "https://grafana.example.teleport.sh" }
    );

    await expect(verifier().verify(token)).rejects.toMatchObject({
      failure: "provider_rejected",
      message: expect.stringContaining('"https://grafana.example.teleport.sh"'),
    });
  });

  it("refuses an expired assertion", async () => {
    const token = await sign(
      { username: "alice@example.com" },
      { expiresIn: Math.floor(Date.now() / 1000) - 3600 }
    );

    await expect(verifier().verify(token)).rejects.toMatchObject({ failure: "provider_rejected" });
  });

  it("refuses an assertion signed by a key the cluster did not publish", async () => {
    const token = await sign({ username: "alice@example.com" }, { key: otherKey });

    await expect(verifier().verify(token)).rejects.toMatchObject({ failure: "provider_rejected" });
  });

  it("refuses an assertion without a username", async () => {
    const token = await sign({ roles: ["access"] });

    await expect(verifier().verify(token)).rejects.toMatchObject({
      failure: "malformed_response",
    });
  });
});

describe("TeleportSignInProfileResolver", () => {
  function resolver(admissionPolicy: AdmissionEvaluator = { requireAdmission: vi.fn() }) {
    return new TeleportSignInProfileResolver({ verifier: verifier(), admissionPolicy });
  }

  it("passes the identity and roles to admission and returns a verified profile", async () => {
    const requireAdmission = vi.fn(async () => ({ reason: "teleport_app_access" as const }));
    const token = await sign({ username: "alice@example.com", roles: ["access"] });

    const profile = await resolver({ requireAdmission }).getUserInfo({ idToken: token });

    expect(requireAdmission).toHaveBeenCalledWith(
      expect.objectContaining({
        roles: ["access"],
        identity: expect.objectContaining({ subject: "alice@example.com" }),
      })
    );
    expect(profile).toMatchObject({
      user: { email: "alice@example.com", emailVerified: true },
      data: { provider: "teleport", subject: "alice@example.com" },
    });
  });

  it("refuses a Teleport user with no email", async () => {
    const token = await sign({ username: "alice" });

    await expect(resolver().getUserInfo({ idToken: token })).rejects.toBeInstanceOf(
      OAuthProviderError
    );
  });

  it("lets admission refuse", async () => {
    const token = await sign({ username: "alice@example.com" });
    const requireAdmission = vi.fn(async () => {
      throw new AdmissionDeniedError();
    });

    await expect(
      resolver({ requireAdmission }).getUserInfo({ idToken: token })
    ).rejects.toBeInstanceOf(AdmissionDeniedError);
  });

  it("reports a forged token as a plain refusal to Better Auth", async () => {
    const forged = await sign({ username: "alice@example.com" }, { key: otherKey });

    await expect(resolver().verifyIdToken(forged)).resolves.toBe(false);
    await expect(resolver().verifyIdToken(await sign({ username: "a@b.co" }))).resolves.toBe(true);
  });
});
