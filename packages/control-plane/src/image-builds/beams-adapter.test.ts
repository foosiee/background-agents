import { describe, expect, it, vi } from "vitest";
import { BeamsApiError } from "../sandbox/beams-api";
import {
  FAKE_BUILD_BEAM,
  FAKE_SNAPSHOT_DIGEST,
  fakeBeamsApi,
} from "../sandbox/beams-api.test-helpers";
import { SandboxProviderError } from "../sandbox/provider";
import {
  BEAMS_FINALIZE_IMAGE_PATH,
  BEAMS_IMAGE_BUILD_LAUNCHER_COMMAND,
} from "../sandbox/providers/beams-provider";
import {
  BeamsImageBuildAdapter,
  beamsImagePhaseName,
  imagePhaseFromReference,
  type BeamsImageBuildConfig,
} from "./beams-adapter";
import { ImageBuildFinalizationAttemptError } from "./finalization-error";
import { immediateFinalizationInput } from "./test-helpers";
import { resolveImageBuildProviderSessionTimeoutSeconds } from "./timeouts";
import type { ImageBuildPlan } from "./types";

const CONFIG: BeamsImageBuildConfig = {
  scmProvider: "github",
  deploymentName: "test-deployment",
  basePhase: "openinspect-base",
  roles: ["openinspect-sandbox"],
  region: "us-east-1",
};

const CORRELATION = { request_id: "request-1", trace_id: "trace-1" };

function createPlan(): ImageBuildPlan {
  return {
    buildId: "imgb-acme-repo-1",
    scope: { kind: "repo", id: "acme/repo" },
    repositories: [{ repoOwner: "acme", repoName: "repo", baseBranch: "develop" }],
    repositoriesFingerprint: "fp-1",
    callbackUrl: "https://worker.test/image-builds/build-complete",
    failureCallbackUrl: "https://worker.test/image-builds/build-failed",
    callbackToken: "callback-token",
    cloneAuth: { type: "credential_helper", token: "clone-token" },
    buildTimeoutMs: 1_800_001,
    userEnvVars: {
      FOO: "bar",
      // A scope secret must not redirect the callback or reshape the boot.
      OI_REPO_IMAGE_CALLBACK_URL: "https://attacker.test",
      IMAGE_BUILD_MODE: "false",
    },
    correlation: CORRELATION,
  };
}

describe("BeamsImageBuildAdapter.startBuild", () => {
  it("forks the base Phase, binds the build beam, then launches the build with its env on stdin", async () => {
    const api = fakeBeamsApi();
    const order: string[] = [];
    api.startPhaseBuild.mockImplementation(async (request) => {
      order.push("fork");
      return { phase: request.phase, buildBeam: FAKE_BUILD_BEAM };
    });
    api.exec.mockImplementation(async () => {
      order.push("launch");
      return "";
    });
    const bindProviderSession = vi.fn(async () => {
      order.push("bind");
    });

    await new BeamsImageBuildAdapter(api, CONFIG).startBuild(createPlan(), {
      bindProviderSession,
    });

    const phase = await beamsImagePhaseName("test-deployment", "imgb-acme-repo-1");
    expect(order).toEqual(["fork", "bind", "launch"]);
    expect(api.startPhaseBuild).toHaveBeenCalledWith({
      phase,
      forkFrom: "openinspect-base",
      roles: ["openinspect-sandbox"],
      region: "us-east-1",
    });
    expect(bindProviderSession).toHaveBeenCalledWith(FAKE_BUILD_BEAM);

    const [launch] = api.exec.mock.calls[0];
    expect(launch.beam).toBe(FAKE_BUILD_BEAM);
    expect(launch.script).toBe(BEAMS_IMAGE_BUILD_LAUNCHER_COMMAND);
    // Nothing secret on the command line.
    expect(launch.script).not.toContain("clone-token");
    const delivered = JSON.parse(launch.stdin!) as {
      sandboxId: string;
      env: Record<string, string>;
    };
    expect(delivered.sandboxId).toBe("build-env-acme/repo");
    expect(delivered.env).toMatchObject({
      FOO: "bar",
      IMAGE_BUILD_MODE: "true",
      OI_DEFERRED_START: "false",
      FROM_REPO_IMAGE: "false",
      OI_REPO_IMAGE_BUILD_ID: "imgb-acme-repo-1",
      OI_REPO_IMAGE_CALLBACK_URL: "https://worker.test/image-builds/build-complete",
      OI_REPO_IMAGE_FAILURE_CALLBACK_URL: "https://worker.test/image-builds/build-failed",
      OI_REPO_IMAGE_CALLBACK_TOKEN: "callback-token",
      OI_REPO_IMAGE_PROVIDER_SESSION_ID: FAKE_BUILD_BEAM,
      OI_IMAGE_BUILD_EXECUTION_TIMEOUT_SECONDS: "1801",
      SANDBOX_TIMEOUT_SECONDS: String(resolveImageBuildProviderSessionTimeoutSeconds(1_800_001)),
      VCS_CLONE_TOKEN: "clone-token",
    });
  });

  it("deletes the Phase when the build beam cannot be opened", async () => {
    const api = fakeBeamsApi({
      startPhaseBuild: vi.fn(async () => {
        throw new BeamsApiError("tsh phase edit opened no build beam", "failed");
      }),
    });
    const bindProviderSession = vi.fn();

    const error = await new BeamsImageBuildAdapter(api, CONFIG)
      .startBuild(createPlan(), { bindProviderSession })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(SandboxProviderError);
    expect(api.removePhase).toHaveBeenCalledWith(
      await beamsImagePhaseName("test-deployment", "imgb-acme-repo-1")
    );
    expect(bindProviderSession).not.toHaveBeenCalled();
  });

  it("names the Phase limit when Teleport refuses the fork", async () => {
    const api = fakeBeamsApi({
      startPhaseBuild: vi.fn(async () => {
        throw new BeamsApiError("tsh phase add: phase limit reached", "quota");
      }),
    });

    await expect(
      new BeamsImageBuildAdapter(api, CONFIG).startBuild(createPlan(), {
        bindProviderSession: vi.fn(),
      })
    ).rejects.toMatchObject({
      errorType: "permanent",
      message: expect.stringContaining("100 Phases"),
    });
  });

  it("removes the build when the bind fails, and launches nothing", async () => {
    const api = fakeBeamsApi();
    const bindProviderSession = vi.fn(async () => {
      throw new Error("build superseded");
    });

    await expect(
      new BeamsImageBuildAdapter(api, CONFIG).startBuild(createPlan(), { bindProviderSession })
    ).rejects.toThrow("build superseded");
    expect(api.removeBeam).toHaveBeenCalledWith(FAKE_BUILD_BEAM);
    expect(api.removePhase).toHaveBeenCalled();
    expect(api.exec).not.toHaveBeenCalled();
  });

  it("leaves a bound build to the workflow when the launcher fails", async () => {
    const api = fakeBeamsApi({
      exec: vi.fn(async () => {
        throw new BeamsApiError("tsh beams exec: exit status 1", "failed");
      }),
    });

    await expect(
      new BeamsImageBuildAdapter(api, CONFIG).startBuild(createPlan(), {
        bindProviderSession: vi.fn(),
      })
    ).rejects.toMatchObject({ errorType: "permanent" });
    expect(api.removeBeam).not.toHaveBeenCalled();
    expect(api.removePhase).not.toHaveBeenCalled();
  });

  it("refuses to start without a base Phase", async () => {
    await expect(
      new BeamsImageBuildAdapter(fakeBeamsApi(), { ...CONFIG, basePhase: undefined }).startBuild(
        createPlan(),
        { bindProviderSession: vi.fn() }
      )
    ).rejects.toThrow("BEAMS_BASE_PHASE");
  });
});

describe("BeamsImageBuildAdapter.finalizeSuccessfulBuild", () => {
  it("takes the final snapshot in the build beam and returns <phase>@<digest>", async () => {
    const api = fakeBeamsApi();

    const image = await new BeamsImageBuildAdapter(api, CONFIG).finalizeSuccessfulBuild(
      immediateFinalizationInput({
        buildId: "imgb-acme-repo-1",
        providerSessionId: FAKE_BUILD_BEAM,
        correlation: CORRELATION,
      })
    );

    expect(api.finalizePhaseBuild).toHaveBeenCalledWith(
      { beam: FAKE_BUILD_BEAM, script: BEAMS_FINALIZE_IMAGE_PATH },
      undefined
    );
    expect(image).toEqual({
      providerImageId: `${await beamsImagePhaseName("test-deployment", "imgb-acme-repo-1")}@${FAKE_SNAPSHOT_DIGEST}`,
      providerSessionId: FAKE_BUILD_BEAM,
    });
  });

  it("asks for another delivery when Teleport could not be reached", async () => {
    const api = fakeBeamsApi({
      finalizePhaseBuild: vi.fn(async () => {
        throw new BeamsApiError("tsh beams exec: connection refused", "transient");
      }),
    });

    const error = await new BeamsImageBuildAdapter(api, CONFIG)
      .finalizeSuccessfulBuild(
        immediateFinalizationInput({
          buildId: "imgb-acme-repo-1",
          providerSessionId: FAKE_BUILD_BEAM,
          correlation: CORRELATION,
        })
      )
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ImageBuildFinalizationAttemptError);
    expect((error as ImageBuildFinalizationAttemptError).outcome).toBe("definitely_not_created");
  });

  it("fails the build when the snapshot is refused", async () => {
    const refusal = new BeamsApiError("tsh phase snapshot reported no snapshot", "failed");
    const api = fakeBeamsApi({
      finalizePhaseBuild: vi.fn(async () => {
        throw refusal;
      }),
    });

    await expect(
      new BeamsImageBuildAdapter(api, CONFIG).finalizeSuccessfulBuild(
        immediateFinalizationInput({
          buildId: "imgb-acme-repo-1",
          providerSessionId: FAKE_BUILD_BEAM,
          correlation: CORRELATION,
        })
      )
    ).rejects.toBe(refusal);
  });
});

describe("BeamsImageBuildAdapter cleanup", () => {
  it("removes only the build beam once the image is saved", async () => {
    const api = fakeBeamsApi();

    await new BeamsImageBuildAdapter(api, CONFIG).cleanupCompletedBuild({
      buildId: "imgb-acme-repo-1",
      providerSessionId: FAKE_BUILD_BEAM,
      correlation: CORRELATION,
    });

    expect(api.removeBeam).toHaveBeenCalledWith(FAKE_BUILD_BEAM, undefined);
    expect(api.removePhase).not.toHaveBeenCalled();
  });

  it("removes the build beam and the build's Phase when the build fails", async () => {
    const api = fakeBeamsApi();

    await new BeamsImageBuildAdapter(api, CONFIG).cleanupFailedBuild({
      buildId: "imgb-acme-repo-1",
      providerSessionId: FAKE_BUILD_BEAM,
      errorMessage: "setup.sh failed",
      correlation: CORRELATION,
    });

    expect(api.removeBeam).toHaveBeenCalledWith(FAKE_BUILD_BEAM, undefined);
    expect(api.removePhase).toHaveBeenCalledWith(
      await beamsImagePhaseName("test-deployment", "imgb-acme-repo-1"),
      undefined
    );
  });

  it("deletes a superseded image's Phase", async () => {
    const api = fakeBeamsApi();

    await new BeamsImageBuildAdapter(api, CONFIG).deleteImage({
      image: { providerImageId: `oi-img-acme-repo-0123456789abcdef@${FAKE_SNAPSHOT_DIGEST}` },
    });

    expect(api.removePhase).toHaveBeenCalledWith("oi-img-acme-repo-0123456789abcdef", undefined);
  });
});

describe("beamsImagePhaseName", () => {
  it("is stable per deployment and build, and differs across deployments", async () => {
    const first = await beamsImagePhaseName("prod", "imgb-Acme/Repo_1");
    expect(first).toMatch(/^oi-img-acme-repo-1-[0-9a-f]{16}$/);
    expect(await beamsImagePhaseName("prod", "imgb-Acme/Repo_1")).toBe(first);
    expect(await beamsImagePhaseName("staging", "imgb-Acme/Repo_1")).not.toBe(first);
  });
});

describe("imagePhaseFromReference", () => {
  it("refuses the base Phase and Phases this adapter did not create", () => {
    expect(() => imagePhaseFromReference("openinspect-base@sha256:00", "openinspect-base")).toThrow(
      SandboxProviderError
    );
    expect(() => imagePhaseFromReference("someone-elses-phase@sha256:00")).toThrow(
      SandboxProviderError
    );
    expect(imagePhaseFromReference("oi-img-a-0123@sha256:00", "openinspect-base")).toBe(
      "oi-img-a-0123"
    );
  });
});
