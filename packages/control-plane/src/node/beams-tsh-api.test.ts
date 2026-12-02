import { describe, expect, it, vi } from "vitest";
import { BeamsApiError } from "../sandbox/beams-api";
import {
  classifyTshError,
  createBeamsTshApi,
  findBuildBeam,
  parseBeam,
  parsePublishedUrl,
  parseSnapshotDigest,
  shellQuote,
  tshErrorMessage,
  type TshResult,
  type TshRunner,
} from "./beams-tsh-api";

const UUID = "6f1c2d3e-0000-4000-8000-000000000001";
const ok = (stdout = ""): TshResult => ({ exitCode: 0, stdout, stderr: "" });
const fail = (stderr: string): TshResult => ({ exitCode: 1, stdout: "", stderr });

function runner(...results: TshResult[]) {
  const queue = [...results];
  return vi.fn<TshRunner>(async () => queue.shift() ?? ok());
}

const noSleep = async () => {};

describe("createBeamsTshApi", () => {
  it("starts a beam from the Phase with delegated roles and the identity flags first", async () => {
    const run = runner(
      ok(JSON.stringify({ id: "brave-otter", uuid: UUID, expires: "2026-12-01T20:00:00Z" }))
    );
    const api = createBeamsTshApi(
      { tshPath: "tsh", identityFile: "/var/lib/teleport/identity", proxy: "example.sh:443" },
      run,
      noSleep
    );

    const beam = await api.launchBeam({
      phase: "openinspect-base",
      roles: ["sandbox", "db-reader"],
      region: "us-east-1",
    });

    expect(run).toHaveBeenCalledWith(
      [
        "-i",
        "/var/lib/teleport/identity",
        "--proxy=example.sh:443",
        "beams",
        "add",
        "--no-console",
        "-f",
        "json",
        "--phase=openinspect-base",
        "--roles=sandbox,db-reader",
        "--region=us-east-1",
      ],
      { signal: undefined }
    );
    expect(beam).toEqual({
      uuid: UUID,
      alias: "brave-otter",
      expiresAtMs: Date.parse("2026-12-01T20:00:00Z"),
      region: null,
    });
  });

  it("finds a beam by UUID or alias, and reports a missing one as null", async () => {
    const listing = JSON.stringify([{ id: "brave-otter", uuid: UUID }]);
    const api = createBeamsTshApi({ tshPath: "tsh" }, runner(ok(listing), ok(listing), ok("null")));

    expect((await api.describeBeam(UUID))?.alias).toBe("brave-otter");
    expect((await api.describeBeam("brave-otter"))?.uuid).toBe(UUID);
    expect(await api.describeBeam(UUID)).toBeNull();
  });

  it("retries a removal Teleport refuses as concurrently modified", async () => {
    const run = runner(
      fail("ERROR: condition failed: beam was concurrently modified"),
      fail("ERROR: condition failed: beam was concurrently modified"),
      ok()
    );
    const sleep = vi.fn(noSleep);
    const api = createBeamsTshApi({ tshPath: "tsh" }, run, sleep);

    await api.removeBeam(UUID);

    expect(run).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenNthCalledWith(1, 2_000);
    expect(sleep).toHaveBeenNthCalledWith(2, 4_000);
  });

  it("publishes a beam and returns the URL tsh prints", async () => {
    const run = runner(
      ok(
        'Beam "brave-otter" successfully published.\n\nURL: https://brave-otter-6f1c.example.beams.run/\n'
      )
    );
    const api = createBeamsTshApi({ tshPath: "tsh" }, run, noSleep);

    await expect(api.publishBeam(UUID)).resolves.toBe("https://brave-otter-6f1c.example.beams.run");
    expect(run.mock.calls[0][0]).toEqual(["beams", "publish", UUID]);
  });

  it("refuses a publish that prints no URL", async () => {
    const api = createBeamsTshApi({ tshPath: "tsh" }, runner(ok("published\n")), noSleep);
    await expect(api.publishBeam(UUID)).rejects.toBeInstanceOf(BeamsApiError);
  });

  it("retries exec while a new beam is not ready for SSH", async () => {
    const notReady = 'ERROR: beam "fluid-fleet" is not ready to accept SSH connections';
    const run = runner(fail(notReady), fail(notReady), ok("started"));
    const sleep = vi.fn(noSleep);
    const api = createBeamsTshApi({ tshPath: "tsh" }, run, sleep);

    expect(await api.exec({ beam: UUID, script: "true" })).toBe("started");
    expect(run).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledWith(2_000);
  });

  it("gives up on a beam that never becomes ready, as a transient error", async () => {
    const run = vi.fn<TshRunner>(async () =>
      fail('ERROR: beam "fluid-fleet" is not ready to accept SSH connections')
    );
    const api = createBeamsTshApi({ tshPath: "tsh" }, run, noSleep);

    const error = await api.exec({ beam: UUID, script: "true" }).catch((caught: unknown) => caught);

    expect(run).toHaveBeenCalledTimes(45);
    expect(error).toBeInstanceOf(BeamsApiError);
    expect((error as BeamsApiError).code).toBe("transient");
  });

  it("treats removing a beam that is already gone as success", async () => {
    const api = createBeamsTshApi(
      { tshPath: "tsh" },
      runner(fail(`ERROR: beam "${UUID}" not found`)),
      noSleep
    );

    await expect(api.removeBeam(UUID)).resolves.toBeUndefined();
  });

  it("passes stdin to exec and keeps the script out of error messages", async () => {
    const run = runner(fail("ERROR: exit status 2"));
    const api = createBeamsTshApi({ tshPath: "tsh" }, run, noSleep);

    const error = await api
      .exec({ beam: UUID, script: "echo 'secret-value'", stdin: "TOKEN=abc\n" })
      .catch((caught: unknown) => caught);

    expect(run).toHaveBeenCalledWith(
      ["beams", "exec", UUID, "--", "sh", "-lc", `'echo '\\''secret-value'\\'''`],
      { stdin: "TOKEN=abc\n", signal: undefined }
    );
    expect(error).toBeInstanceOf(BeamsApiError);
    expect((error as Error).message).toBe("tsh beams exec: exit status 2");
    expect((error as Error).message).not.toContain("secret-value");
  });

  it("reports a tsh that cannot be started as transient", async () => {
    const api = createBeamsTshApi(
      { tshPath: "tsh" },
      vi.fn<TshRunner>(async () => {
        throw new Error("spawn tsh ENOENT");
      }),
      noSleep
    );

    await expect(api.describeBeam(UUID)).rejects.toMatchObject({ code: "transient" });
  });
});

const DIGEST = `sha256:${"ab".repeat(32)}`;
const BUILD_UUID = "6f1c2d3e-0000-4000-8000-0000000000b1";

describe("Phase builds", () => {
  it("forks the base Phase and uses the build beam the fork reports", async () => {
    const run = runner(ok(JSON.stringify({ name: "oi-img-acme", build_beam: BUILD_UUID })));
    const api = createBeamsTshApi({ tshPath: "tsh" }, run, noSleep);

    const build = await api.startPhaseBuild({
      phase: "oi-img-acme",
      forkFrom: "openinspect-base",
      roles: ["sandbox"],
      region: "us-east-1",
    });

    expect(build).toEqual({ phase: "oi-img-acme", buildBeam: BUILD_UUID });
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][0]).toEqual([
      "phase",
      "add",
      "oi-img-acme",
      "--no-console",
      "--format=json",
      "--fork-from=openinspect-base",
      "--roles=sandbox",
      "--region=us-east-1",
    ]);
  });

  it("opens the build with phase edit when the fork opens none, waiting out an active operation", async () => {
    const run = runner(
      ok(JSON.stringify({ name: "oi-img-acme" })),
      fail("ERROR: Phase already has an active operation"),
      ok(JSON.stringify({ status: { build_beam: { uuid: BUILD_UUID, id: "calm-heron" } } }))
    );
    const sleep = vi.fn(async () => {});
    const api = createBeamsTshApi({ tshPath: "tsh" }, run, sleep);

    const build = await api.startPhaseBuild({
      phase: "oi-img-acme",
      forkFrom: "openinspect-base",
      roles: [],
    });

    expect(build.buildBeam).toBe(BUILD_UUID);
    expect(run.mock.calls[2][0]).toEqual([
      "phase",
      "edit",
      "oi-img-acme",
      "--no-console",
      "--format=json",
    ]);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it("fails when no build beam opens", async () => {
    const api = createBeamsTshApi({ tshPath: "tsh" }, runner(ok("{}"), ok("{}")), noSleep);

    await expect(
      api.startPhaseBuild({ phase: "oi-img-acme", forkFrom: "openinspect-base", roles: [] })
    ).rejects.toMatchObject({ code: "failed" });
  });

  it("counts a final snapshot that tsh printed before the beam shut down", async () => {
    const run = runner({
      exitCode: 255,
      stdout: `{"name":"oi-img-acme","image_digest":"${DIGEST}"}\nQuitting this build.\n`,
      stderr: "Connection to beam closed.",
    });
    const api = createBeamsTshApi({ tshPath: "tsh" }, run, noSleep);

    const digest = await api.finalizePhaseBuild({ beam: BUILD_UUID, script: "finalize.sh" });

    expect(digest).toBe(DIGEST);
    expect(run.mock.calls[0][0]).toEqual([
      "beams",
      "exec",
      BUILD_UUID,
      "--",
      "sh",
      "-lc",
      "'finalize.sh'",
    ]);
  });

  it("fails a finalize that printed no snapshot", async () => {
    const api = createBeamsTshApi(
      { tshPath: "tsh" },
      runner({ exitCode: 1, stdout: "", stderr: "ERROR: changes outside /home: /etc/hosts" }),
      noSleep
    );

    await expect(
      api.finalizePhaseBuild({ beam: BUILD_UUID, script: "finalize.sh" })
    ).rejects.toMatchObject({ code: "failed", message: expect.stringContaining("/etc/hosts") });
  });

  it("removes a Phase, treating one already gone as removed", async () => {
    const run = runner(fail("ERROR: phase oi-img-acme not found"));
    const api = createBeamsTshApi({ tshPath: "tsh" }, run, noSleep);

    await expect(api.removePhase("oi-img-acme")).resolves.toBeUndefined();
    expect(run.mock.calls[0][0]).toEqual(["phase", "rm", "oi-img-acme"]);
  });
});

describe("findBuildBeam", () => {
  it.each([
    [{ build_beam: "brave-otter" }, "brave-otter"],
    [{ buildBeam: { uuid: BUILD_UUID } }, BUILD_UUID],
    [{ spec: { beam: { id: "calm-heron" } } }, "calm-heron"],
    [{ name: "oi-img-acme" }, null],
    [null, null],
  ])("reads %j", (value, expected) => {
    expect(findBuildBeam(value)).toBe(expected);
  });
});

describe("parseSnapshotDigest", () => {
  it("prefers the JSON field and falls back to a digest anywhere in the output", () => {
    expect(parseSnapshotDigest(`Saving…\n{"digest":"${DIGEST}"}`)).toBe(DIGEST);
    expect(parseSnapshotDigest(`snapshot ${DIGEST} saved`)).toBe(DIGEST);
    expect(parseSnapshotDigest("no snapshot")).toBeNull();
  });
});

describe("tshErrorMessage", () => {
  it("keeps tsh's ERROR line without colour codes", () => {
    expect(
      tshErrorMessage("usage: tsh beams add [<flags>]\n\x1b[31mERROR:\x1b[0m beam limit reached\n")
    ).toBe("beam limit reached");
  });
});

describe("classifyTshError", () => {
  it.each([
    ['beam "x" not found', "not_found"],
    ["Phase does not exist", "not_found"],
    ["beam limit reached for this region", "quota"],
    ["too many beams created, try again in a minute", "quota"],
    ["Phase already has an active operation", "transient"],
    ["dial tcp: connection refused", "transient"],
    ["access denied to perform action create on beam", "failed"],
  ] as const)("%s → %s", (message, code) => {
    expect(classifyTshError(message)).toBe(code);
  });
});

describe("parseBeam", () => {
  it("falls back between UUID and alias", () => {
    expect(parseBeam({ id: "brave-otter" })?.uuid).toBe("brave-otter");
    expect(parseBeam({ uuid: UUID })?.alias).toBe(UUID);
    expect(parseBeam({})).toBeNull();
  });
});

describe("shellQuote", () => {
  it("quotes single quotes for a POSIX shell", () => {
    expect(shellQuote("it's")).toBe(`'it'\\''s'`);
  });
});

describe("parsePublishedUrl", () => {
  it("reads the URL line and drops a trailing slash", () => {
    expect(parsePublishedUrl("URL: https://a-1.example.beams.run/")).toBe(
      "https://a-1.example.beams.run"
    );
    expect(parsePublishedUrl("nothing here")).toBeNull();
    expect(parsePublishedUrl("URL: http://plain.example")).toBeNull();
  });
});
