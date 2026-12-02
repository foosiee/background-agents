import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BeamsApiError } from "../sandbox/beams-api";
import {
  createBeamsIdentityBroker,
  type BeamsIdentityBrokerConfig,
  type IdentityInspector,
  type TbotRunner,
} from "./beams-identity-broker";

const SESSION = "72a06a16-aa59-4041-a468-21bd1fc9246c";
const HOUR = 60 * 60 * 1000;

describe("createBeamsIdentityBroker", () => {
  let root: string;
  let config: BeamsIdentityBrokerConfig;
  let now: number;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "beams-broker-"));
    config = {
      tbotPath: "tbot",
      proxy: "example.beams.run:443",
      storageDir: path.join(root, "storage"),
      joinMethod: "token",
      token: path.join(root, "token"),
      outputRoot: path.join(root, "identities"),
    };
    now = 1_700_000_000_000;
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function broker(run: TbotRunner, inspect?: IdentityInspector) {
    return createBeamsIdentityBroker(
      config,
      run,
      () => now,
      inspect ?? (async () => ({ teleportUser: "alice@example.com", expiresAtMs: now + HOUR }))
    );
  }

  it("issues an identity from a tbot config naming the delegation session", async () => {
    let configFile = "";
    const run = vi.fn<TbotRunner>(async (args) => {
      configFile = args[2];
      return { exitCode: 0, stdout: "", stderr: "" };
    });

    const identity = await broker(run).identityFor(SESSION);

    expect(run).toHaveBeenCalledWith(["start", "-c", configFile], { signal: undefined });
    const written = JSON.parse(await readFile(configFile, "utf8"));
    expect(written).toMatchObject({
      version: "v2",
      proxy_server: "example.beams.run:443",
      onboarding: { join_method: "token", token: config.token },
      storage: { type: "directory", path: config.storageDir },
      oneshot: true,
      outputs: [{ type: "identity", delegation_session_id: SESSION }],
    });
    expect(identity).toEqual({
      identityFile: path.join(written.outputs[0].destination.path, "identity"),
      teleportUser: "alice@example.com",
      expiresAtMs: now + HOUR,
    });
    // The id itself never names a directory.
    expect(configFile).not.toContain(SESSION);
  });

  it("carries the identity's SSH certificate line, for GitHub linking", async () => {
    const certificate = "ssh-ed25519-cert-v01@openssh.com AAAAIHNzaC1lZDI1NTE5LWNlcnQ=";
    const run = vi.fn<TbotRunner>(async (args) => {
      const written = JSON.parse(await readFile(args[2], "utf8"));
      await writeFile(
        path.join(written.outputs[0].destination.path, "identity"),
        `-----BEGIN PRIVATE KEY-----\nFAKE\n-----END PRIVATE KEY-----\n${certificate}\n`
      );
      return { exitCode: 0, stdout: "", stderr: "" };
    });

    await expect(broker(run).identityFor(SESSION)).resolves.toMatchObject({
      sshCertificate: certificate,
    });
  });

  it("reuses an identity until it nears expiry, then issues a new one", async () => {
    const run = vi.fn<TbotRunner>(async () => ({ exitCode: 0, stdout: "", stderr: "" }));
    const subject = broker(run);

    await subject.identityFor(SESSION);
    await subject.identityFor(SESSION);
    expect(run).toHaveBeenCalledTimes(1);

    now += HOUR - 5 * 60 * 1000;
    await subject.identityFor(SESSION);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("runs tbot one at a time, since tbot locks its storage", async () => {
    let running = 0;
    let overlapped = false;
    const run = vi.fn<TbotRunner>(async () => {
      running += 1;
      overlapped ||= running > 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
      return { exitCode: 0, stdout: "", stderr: "" };
    });
    const subject = broker(run);

    await Promise.all([
      subject.identityFor(SESSION),
      subject.identityFor("11111111-2222-4333-8444-555555555555"),
    ]);

    expect(overlapped).toBe(false);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("refuses anything that is not a delegation session id before writing a config", async () => {
    const run = vi.fn<TbotRunner>();

    await expect(broker(run).identityFor("../../etc/passwd")).rejects.toBeInstanceOf(BeamsApiError);
    expect(run).not.toHaveBeenCalled();
  });

  it("reports tbot's error and recovers for the next request", async () => {
    const run = vi
      .fn<TbotRunner>()
      .mockResolvedValueOnce({
        exitCode: 1,
        stdout: "",
        stderr: "ERROR: delegation session not found",
      })
      .mockResolvedValueOnce({ exitCode: 0, stdout: "", stderr: "" });
    const subject = broker(run);

    await expect(subject.identityFor(SESSION)).rejects.toMatchObject({
      code: "failed",
      message: expect.stringContaining("delegation session not found"),
    });
    await expect(subject.identityFor(SESSION)).resolves.toMatchObject({
      teleportUser: "alice@example.com",
    });
  });

  it("refuses an identity that names no Teleport user", async () => {
    const run = vi.fn<TbotRunner>(async () => ({ exitCode: 0, stdout: "", stderr: "" }));

    await expect(
      broker(run, async () => ({ teleportUser: null, expiresAtMs: now + HOUR })).identityFor(
        SESSION
      )
    ).rejects.toMatchObject({ code: "failed" });
  });
});
