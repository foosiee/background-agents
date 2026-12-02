import { describe, expect, it } from "vitest";
import { sshCertificateFromIdentityFile } from "./teleport-git-login";

const CERTIFICATE_LINE = "ssh-ed25519-cert-v01@openssh.com AAAAIHNzaC1lZDI1NTE5LWNlcnQ=";

const IDENTITY_FILE = [
  "-----BEGIN PRIVATE KEY-----",
  "MC4CAQAwBQYDK2VwBCIEIFAKEFAKEFAKE",
  "-----END PRIVATE KEY-----",
  CERTIFICATE_LINE,
  "-----BEGIN CERTIFICATE-----",
  "MIIBFAKE",
  "-----END CERTIFICATE-----",
  "",
].join("\n");

describe("sshCertificateFromIdentityFile", () => {
  it("returns only the certificate line", () => {
    expect(sshCertificateFromIdentityFile(IDENTITY_FILE)).toBe(CERTIFICATE_LINE);
    expect(
      sshCertificateFromIdentityFile(
        "ecdsa-sha2-nistp256-cert-v01@openssh.com AAAAE2VjZHNh comment\n"
      )
    ).toBe("ecdsa-sha2-nistp256-cert-v01@openssh.com AAAAE2VjZHNh");
  });

  it("returns null without one", () => {
    expect(sshCertificateFromIdentityFile("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5\n")).toBeNull();
  });
});
