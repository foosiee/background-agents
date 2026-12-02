import { describe, expect, it, vi } from "vitest";
import { BeamsApiError, type BeamsDelegatedIdentities } from "../sandbox/beams-api";
import { checkDelegationGrant } from "./teleport-delegation";

const SESSION = "72a06a16-aa59-4041-a468-21bd1fc9246c";

function broker(teleportUser: string | Error): BeamsDelegatedIdentities {
  return {
    identityFor: vi.fn(async () => {
      if (teleportUser instanceof Error) throw teleportUser;
      return { identityFile: "/tmp/identity", teleportUser, expiresAtMs: Date.now() + 3_600_000 };
    }),
  };
}

describe("checkDelegationGrant", () => {
  it("accepts a session that acts for the Teleport user the person signed in as", async () => {
    await expect(
      checkDelegationGrant(broker("Alice@Example.com"), "alice@example.com", SESSION)
    ).resolves.toEqual({ ok: true, teleportUser: "Alice@Example.com" });
  });

  it("refuses another Teleport user's session, so it cannot borrow their access", async () => {
    await expect(
      checkDelegationGrant(broker("mallory@example.com"), "alice@example.com", SESSION)
    ).resolves.toMatchObject({ ok: false, status: 403, reason: "other_teleport_user" });
  });

  it("refuses someone who did not sign in through Teleport, before asking Teleport", async () => {
    const subject = broker("alice@example.com");

    await expect(checkDelegationGrant(subject, null, SESSION)).resolves.toMatchObject({
      ok: false,
      status: 409,
    });
    expect(subject.identityFor).not.toHaveBeenCalled();
  });

  it("tells a retryable Teleport failure from an unusable session", async () => {
    await expect(
      checkDelegationGrant(
        broker(new BeamsApiError("tbot: connection refused", "transient")),
        "alice@example.com",
        SESSION
      )
    ).resolves.toMatchObject({ ok: false, status: 503 });
    await expect(
      checkDelegationGrant(
        broker(new BeamsApiError("tbot could not issue a delegated identity", "failed")),
        "alice@example.com",
        SESSION
      )
    ).resolves.toMatchObject({ ok: false, status: 400, reason: "unusable_session" });
  });
});
