/**
 * The Node halves of the `tsh git login` GitHub link sources
 * (src/auth/user/providers/teleport-git-login-source.ts): running tctl, and
 * finding the SSH certificate in an identity file.
 *
 * The broker (src/node/beams-identity-broker.ts) reads the certificate of each
 * delegated identity it mints. Teleport builds those certificates from the
 * person's user login state, so after `tsh git login` they carry the person's
 * GitHub login and ID.
 */

import { spawn } from "node:child_process";
import type { TctlRunner } from "../auth/user/providers/teleport-git-login-source";

export const DEFAULT_TCTL_PATH = "tctl";

const SSH_CERTIFICATE_LINE = /^(?:[a-z0-9-]+-)+cert-v01@openssh\.com\s+\S+/m;

/**
 * The SSH certificate line of a Teleport identity file (private key, then the
 * certificate, then TLS PEM blocks). Only that line is returned.
 */
export function sshCertificateFromIdentityFile(contents: string): string | null {
  return SSH_CERTIFICATE_LINE.exec(contents)?.[0] ?? null;
}

/** Runs tctl (which the `beams` image does not ship yet; see the research note). */
export function spawnTctl(tctlPath: string = DEFAULT_TCTL_PATH): TctlRunner {
  return (args, options) =>
    new Promise((resolve, reject) => {
      const child = spawn(tctlPath, args, {
        stdio: ["ignore", "pipe", "pipe"],
        signal: options.signal,
        // A tctl older or newer than the cluster would otherwise try to fetch a matching one.
        env: { ...process.env, TELEPORT_TOOLS_VERSION: "off" },
      });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
      child.on("error", reject);
      child.on("close", (code) =>
        resolve({
          exitCode: code ?? 1,
          stdout: Buffer.concat(stdout).toString("utf8"),
          stderr: Buffer.concat(stderr).toString("utf8"),
        })
      );
    });
}
