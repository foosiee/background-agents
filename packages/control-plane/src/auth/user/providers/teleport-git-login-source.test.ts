import { describe, expect, it, vi } from "vitest";
import {
  createTeleportCertificateGitHubLinkSource,
  createTeleportUserGitHubLinkSource,
  delegatedIdentityCertificates,
  firstTeleportGitHubLink,
  githubLinkFromSshCertificate,
  githubLinkFromUserResource,
  parseOpenSshCertificate,
  teleportGitLoginLink,
  type TctlRunner,
} from "./teleport-git-login-source";
import type { BeamsDelegatedIdentities } from "../../../sandbox/beams-api";
import type { TeleportGitHubLinkSource } from "./teleport-github-link";

/**
 * Made with ssh-keygen from throwaway keys: an ECDSA CA (as Teleport's balanced
 * key suites use) signing an Ed25519 user key for key ID alice@example.com,
 * valid 2026-01-01T05:00Z to 2099-01-01T05:00Z, with the extensions Teleport adds after
 * `tsh git login` (github-login@goteleport.com=octo-alice,
 * github-id@goteleport.com=583231), permit-pty and teleport-roles.
 */
const SSH_KEYGEN_CERTIFICATE =
  "ssh-ed25519-cert-v01@openssh.com AAAAIHNzaC1lZDI1NTE5LWNlcnQtdjAxQG9wZW5zc2guY29tAAAAIG8PhPa2UZ5BpTDGH1HLWMWCWi/k6VYSXbMy7rx4EDhbAAAAIBj/gv6dFtGIZZbYSLGKufHdUSLw3zhUS5z+hLV0nv1yAAAAAAAAAAAAAAABAAAAEWFsaWNlQGV4YW1wbGUuY29tAAAAEgAAAAVhbGljZQAAAAViZWFtcwAAAABpVf9QAAAAAPKladAAAAAAAAAAmwAAABhnaXRodWItaWRAZ290ZWxlcG9ydC5jb20AAAAKAAAABjU4MzIzMQAAABtnaXRodWItbG9naW5AZ290ZWxlcG9ydC5jb20AAAAOAAAACm9jdG8tYWxpY2UAAAAKcGVybWl0LXB0eQAAAAAAAAAOdGVsZXBvcnQtcm9sZXMAAAAYAAAAFHsicm9sZXMiOlsiYWNjZXNzIl19AAAAAAAAAGgAAAATZWNkc2Etc2hhMi1uaXN0cDI1NgAAAAhuaXN0cDI1NgAAAEEEtl7FcH/GtB6Kv55GNAC+cI1mTpqSTsGuAVNjmen7f8aAhLlfWCPYVIdZZ8LLVDZpQs5rXeQPFIuO5DL2MxCK4AAAAGUAAAATZWNkc2Etc2hhMi1uaXN0cDI1NgAAAEoAAAAhAMy4xD7w+aBaw/ph6xTxLeKod6SiObnKelpELDxXtcN0AAAAIQC1nvJ+NiF2VizxBgTwjFmYlSFgXDa5UIQjQSsbOxkUig== user";

const NOW = Date.parse("2026-12-02T12:00:00Z");
const ALICE = { username: "alice@example.com", traits: {} };

// ── A minimal OpenSSH certificate encoder for edge cases ────────────

function u32(value: number): number[] {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
}
function u64(value: number): number[] {
  return [...u32(Math.floor(value / 2 ** 32)), ...u32(value % 2 ** 32)];
}
function sshBytes(bytes: number[]): number[] {
  return [...u32(bytes.length), ...bytes];
}
function sshString(text: string): number[] {
  return sshBytes([...new TextEncoder().encode(text)]);
}
function options(entries: Record<string, string>): number[] {
  return Object.entries(entries).flatMap(([name, value]) => [
    ...sshString(name),
    ...sshBytes(value === "" ? [] : sshString(value)),
  ]);
}

function certificate(
  overrides: {
    type?: string;
    keyFields?: number;
    certType?: number;
    keyId?: string;
    validBefore?: number;
    extensions?: Record<string, string>;
  } = {}
): string {
  const type = overrides.type ?? "ecdsa-sha2-nistp256-cert-v01@openssh.com";
  const keyFields = overrides.keyFields ?? 2;
  const bytes = [
    ...sshString(type),
    ...sshBytes([1, 2, 3]), // nonce
    ...Array.from({ length: keyFields }, () => sshBytes([9, 9])).flat(),
    ...u64(0), // serial
    ...u32(overrides.certType ?? 1),
    ...sshString(overrides.keyId ?? "alice@example.com"),
    ...sshBytes(sshString("alice")),
    ...u64(Date.parse("2026-12-01T00:00:00Z") / 1000),
    ...u64(overrides.validBefore ?? Date.parse("2026-12-03T00:00:00Z") / 1000),
    ...sshBytes([]), // critical options
    ...sshBytes(
      options(
        overrides.extensions ?? {
          "github-id@goteleport.com": "583231",
          "github-login@goteleport.com": "octo-alice",
          "permit-pty": "",
        }
      )
    ),
    ...sshBytes([]), // reserved
    ...sshBytes([7]), // signature key
    ...sshBytes([8]), // signature
  ];
  return `${type} ${btoa(String.fromCharCode(...bytes))}`;
}

// ── Tests ───────────────────────────────────────────────────────────

describe("teleportGitLoginLink", () => {
  it("accepts a login with or without a numeric ID", () => {
    expect(teleportGitLoginLink("octo-alice", "583231")).toEqual({
      login: "octo-alice",
      userId: 583231,
      proof: "teleport_git_login",
    });
    expect(teleportGitLoginLink("octo-alice", 583231)?.userId).toBe(583231);
    expect(teleportGitLoginLink("octo-alice", undefined)).toEqual({
      login: "octo-alice",
      proof: "teleport_git_login",
    });
  });

  it("refuses malformed logins and IDs", () => {
    expect(teleportGitLoginLink("not a login", "1")).toBeNull();
    expect(teleportGitLoginLink("-bad", "1")).toBeNull();
    expect(teleportGitLoginLink("octo-alice", "12a")).toBeNull();
    expect(teleportGitLoginLink("octo-alice", "0")).toBeNull();
    expect(teleportGitLoginLink("octo-alice", "99999999999999999")).toBeNull();
    expect(teleportGitLoginLink(42, "1")).toBeNull();
  });
});

describe("parseOpenSshCertificate", () => {
  it("reads an ssh-keygen certificate", () => {
    const parsed = parseOpenSshCertificate(SSH_KEYGEN_CERTIFICATE);
    expect(parsed.type).toBe("ssh-ed25519-cert-v01@openssh.com");
    expect(parsed.keyId).toBe("alice@example.com");
    expect(parsed.principals).toEqual(["alice", "beams"]);
    expect(parsed.validBefore).toBe(Date.parse("2099-01-01T05:00:00Z") / 1000);
    expect(parsed.extensions).toEqual({
      "github-id@goteleport.com": "583231",
      "github-login@goteleport.com": "octo-alice",
      "permit-pty": "",
      "teleport-roles": '{"roles":["access"]}',
    });
  });

  it("reads RSA certificates, whose public key has two fields", () => {
    const parsed = parseOpenSshCertificate(
      certificate({ type: "ssh-rsa-cert-v01@openssh.com", keyFields: 2 })
    );
    expect(parsed.extensions["github-login@goteleport.com"]).toBe("octo-alice");
  });

  it("refuses plain keys, host certificates and truncated input", () => {
    expect(() => parseOpenSshCertificate("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5")).toThrow(
      "not an OpenSSH certificate"
    );
    expect(() => parseOpenSshCertificate(certificate({ certType: 2 }))).toThrow(
      "not an SSH user certificate"
    );
    const [type, encoded] = certificate().split(" ");
    expect(() => parseOpenSshCertificate(`${type} ${encoded.slice(0, 60)}`)).toThrow();
    expect(() => parseOpenSshCertificate(`${type} !!!`)).toThrow("not base64");
  });
});

describe("githubLinkFromSshCertificate", () => {
  it("links from the GitHub extensions of the person's certificate", () => {
    expect(githubLinkFromSshCertificate(SSH_KEYGEN_CERTIFICATE, "alice@example.com", NOW)).toEqual({
      login: "octo-alice",
      userId: 583231,
      proof: "teleport_git_login",
    });
    expect(githubLinkFromSshCertificate(certificate(), "Alice@Example.com", NOW)?.login).toBe(
      "octo-alice"
    );
  });

  it("links nothing from someone else's, an expired, or a GitHub-less certificate", () => {
    expect(githubLinkFromSshCertificate(certificate(), "bob@example.com", NOW)).toBeNull();
    expect(
      githubLinkFromSshCertificate(
        certificate({ validBefore: Date.parse("2026-12-02T00:00:00Z") / 1000 }),
        "alice@example.com",
        NOW
      )
    ).toBeNull();
    expect(
      githubLinkFromSshCertificate(
        certificate({ extensions: { "permit-pty": "" } }),
        "alice@example.com",
        NOW
      )
    ).toBeNull();
  });

  it("links nothing when the GitHub ID is malformed, and keeps a login without one", () => {
    expect(
      githubLinkFromSshCertificate(
        certificate({
          extensions: {
            "github-login@goteleport.com": "octo-alice",
            "github-id@goteleport.com": "abc",
          },
        }),
        "alice@example.com",
        NOW
      )
    ).toBeNull();
    expect(
      githubLinkFromSshCertificate(
        certificate({ extensions: { "github-login@goteleport.com": "octo-alice" } }),
        "alice@example.com",
        NOW
      )
    ).toEqual({ login: "octo-alice", proof: "teleport_git_login" });
  });
});

describe("createTeleportCertificateGitHubLinkSource", () => {
  it("asks for the person's certificate and links from it", async () => {
    const sshCertificateFor = vi.fn(async () => certificate());
    const source = createTeleportCertificateGitHubLinkSource({ sshCertificateFor }, () => NOW);
    const signal = new AbortController().signal;
    await expect(source.githubLinkFor(ALICE, signal)).resolves.toEqual({
      login: "octo-alice",
      userId: 583231,
      proof: "teleport_git_login",
    });
    expect(sshCertificateFor).toHaveBeenCalledWith("alice@example.com", signal);
  });

  it("links nothing when the person has no certificate", async () => {
    const source = createTeleportCertificateGitHubLinkSource(
      { sshCertificateFor: async () => null },
      () => NOW
    );
    await expect(source.githubLinkFor(ALICE)).resolves.toBeNull();
  });
});

function userResource(name: string, githubIdentities?: unknown): string {
  return JSON.stringify([
    {
      kind: "user",
      version: "v2",
      metadata: { name, revision: "r1" },
      spec: {
        roles: ["access"],
        traits: { logins: ["root"] },
        ...(githubIdentities === undefined ? {} : { github_identities: githubIdentities }),
      },
    },
  ]);
}

describe("githubLinkFromUserResource", () => {
  it("links from the first GitHub identity of the named user", () => {
    const stdout = userResource("alice@example.com", [
      { connector_id: "github", username: "octo-alice", user_id: "583231" },
      { connector_id: "other", username: "someone-else", user_id: "1" },
    ]);
    expect(githubLinkFromUserResource(stdout, "alice@example.com")).toEqual({
      login: "octo-alice",
      userId: 583231,
      proof: "teleport_git_login",
    });
  });

  it("links nothing for another user, no identities, or a malformed one", () => {
    const identity = [{ username: "octo-alice", user_id: "583231" }];
    expect(
      githubLinkFromUserResource(userResource("bob@example.com", identity), "alice@example.com")
    ).toBeNull();
    expect(
      githubLinkFromUserResource(userResource("alice@example.com"), "alice@example.com")
    ).toBeNull();
    expect(
      githubLinkFromUserResource(
        userResource("alice@example.com", [{ username: "octo alice" }]),
        "alice@example.com"
      )
    ).toBeNull();
  });

  it("accepts a single object as well as tctl's list", () => {
    const one = JSON.parse(
      userResource("alice@example.com", [{ username: "octo-alice", user_id: "583231" }])
    )[0];
    expect(githubLinkFromUserResource(JSON.stringify(one), "alice@example.com")?.login).toBe(
      "octo-alice"
    );
  });
});

describe("createTeleportUserGitHubLinkSource", () => {
  it("runs tctl get with the shared identity and links from the result", async () => {
    const run = vi.fn<TctlRunner>(async () => ({
      exitCode: 0,
      stdout: userResource("alice@example.com", [{ username: "octo-alice", user_id: "583231" }]),
      stderr: "",
    }));
    const source = createTeleportUserGitHubLinkSource(
      { identityFile: "/var/lib/bot/identity", authServer: "teleport.example.com:443" },
      run
    );
    await expect(source.githubLinkFor(ALICE)).resolves.toMatchObject({ login: "octo-alice" });
    expect(run).toHaveBeenCalledWith(
      [
        "-i",
        "/var/lib/bot/identity",
        "--auth-server=teleport.example.com:443",
        "get",
        "user/alice@example.com",
        "--format=json",
      ],
      { signal: undefined }
    );
  });

  it("treats a missing user as no link and other failures as errors", async () => {
    const notFound = createTeleportUserGitHubLinkSource({}, async () => ({
      exitCode: 1,
      stdout: "",
      // tctl 19.0 against a Beams cluster, for a user that doesn't exist.
      stderr:
        '\x1b[31mERROR: \x1b[0mgetting resource "alice@example.com" of type "user"\n\t"user" "alice@example.com/params" does not exist\n',
    }));
    await expect(notFound.githubLinkFor(ALICE)).resolves.toBeNull();
    const olderNotFound = createTeleportUserGitHubLinkSource({}, async () => ({
      exitCode: 1,
      stdout: "",
      stderr: 'ERROR: user "alice@example.com" not found\n',
    }));
    await expect(olderNotFound.githubLinkFor(ALICE)).resolves.toBeNull();

    const denied = createTeleportUserGitHubLinkSource({}, async () => ({
      exitCode: 1,
      stdout: "",
      stderr: '\x1b[31mERROR: \x1b[0maccess denied to perform action "read" on "user"\n',
    }));
    await expect(denied.githubLinkFor(ALICE)).rejects.toThrow(
      'tctl get user: access denied to perform action "read" on "user"'
    );
  });

  it("never passes a username tctl could read as a flag or another resource", async () => {
    const run = vi.fn<TctlRunner>();
    const source = createTeleportUserGitHubLinkSource({}, run);
    for (const username of ["--insecure", "alice/../role", "a,b", "with space"]) {
      await expect(source.githubLinkFor({ username, traits: {} })).resolves.toBeNull();
    }
    expect(run).not.toHaveBeenCalled();
  });
});

describe("firstTeleportGitHubLink", () => {
  it("asks each source in turn until one links", async () => {
    const none: TeleportGitHubLinkSource = { githubLinkFor: vi.fn(async () => null) };
    const linked: TeleportGitHubLinkSource = {
      githubLinkFor: vi.fn(async () => ({
        login: "octo-alice",
        proof: "teleport_git_login" as const,
      })),
    };
    const unused: TeleportGitHubLinkSource = { githubLinkFor: vi.fn(async () => null) };
    await expect(
      firstTeleportGitHubLink(none, linked, unused).githubLinkFor(ALICE)
    ).resolves.toEqual({
      login: "octo-alice",
      proof: "teleport_git_login",
    });
    expect(unused.githubLinkFor).not.toHaveBeenCalled();
  });
});

describe("delegatedIdentityCertificates", () => {
  const CERTIFICATE = "ssh-ed25519-cert-v01@openssh.com AAAAIHNzaC1lZDI1NTE5LWNlcnQ=";
  const SESSION = "6f1c3a2e-0000-4000-8000-000000000001";
  const identities = (teleportUser: string, sshCertificate?: string): BeamsDelegatedIdentities => ({
    identityFor: vi.fn(async () => ({
      identityFile: "/srv/delegated/abc/out/identity",
      teleportUser,
      expiresAtMs: Date.now() + 3_600_000,
      ...(sshCertificate ? { sshCertificate } : {}),
    })),
  });

  it("returns the certificate of the person's delegated identity", async () => {
    const broker = identities("alice@example.com", CERTIFICATE);
    const certificates = delegatedIdentityCertificates({
      delegationSessionFor: async (user) => (user === "alice@example.com" ? SESSION : null),
      identities: broker,
    });
    await expect(certificates.sshCertificateFor("alice@example.com")).resolves.toBe(CERTIFICATE);
    expect(broker.identityFor).toHaveBeenCalledWith(SESSION, undefined);
  });

  it("returns null without a delegation, a certificate, or when the identity acts for someone else", async () => {
    const none = delegatedIdentityCertificates({
      delegationSessionFor: async () => null,
      identities: identities("alice@example.com", CERTIFICATE),
    });
    await expect(none.sshCertificateFor("alice@example.com")).resolves.toBeNull();

    const noCertificate = delegatedIdentityCertificates({
      delegationSessionFor: async () => SESSION,
      identities: identities("alice@example.com"),
    });
    await expect(noCertificate.sshCertificateFor("alice@example.com")).resolves.toBeNull();

    const other = delegatedIdentityCertificates({
      delegationSessionFor: async () => SESSION,
      identities: identities("bob@example.com", CERTIFICATE),
    });
    await expect(other.sshCertificateFor("alice@example.com")).resolves.toBeNull();
  });
});
