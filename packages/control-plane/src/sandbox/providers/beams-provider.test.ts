import { describe, expect, it, vi } from "vitest";
import { BeamsApiError, type BeamsSandboxApi } from "../beams-api";
import { FAKE_BEAM, FAKE_PUBLISHED_URL, fakeBeamsApi } from "../beams-api.test-helpers";
import type { SandboxBootstrapRecord, SandboxBootstrapStore } from "../bootstrap";
import {
  PrebuiltImageUnavailableError,
  SandboxLaunchRejectedError,
  SandboxProviderError,
  type CreateSandboxConfig,
} from "../provider";
import {
  BEAMS_LAUNCHER_PATH,
  BEAMS_CODE_SERVER_BEHIND_PROXY_PORT,
  BEAMS_PUBLISHED_PORT,
  BeamsSandboxProvider,
  parseBeamsRoles,
  renderBeamsLauncherInput,
} from "./beams-provider";

const NOW = 1_700_000_000_000;
const BEAM = FAKE_BEAM;
const fakeApi = fakeBeamsApi;

function fakeStore() {
  const puts: Array<{ record: SandboxBootstrapRecord; token: string; expiresAtMs: number }> = [];
  const store: SandboxBootstrapStore = {
    put: vi.fn(async (record, token, expiresAtMs) => {
      puts.push({ record, token, expiresAtMs });
    }),
    consume: vi.fn(async () => null),
  };
  return { store, puts };
}

function createProvider(api: BeamsSandboxApi, store: SandboxBootstrapStore) {
  return new BeamsSandboxProvider(
    api,
    store,
    {
      scmProvider: "github",
      basePhase: "openinspect-base",
      roles: ["openinspect-sandbox"],
      region: "us-east-1",
    },
    () => NOW
  );
}

const createConfig: CreateSandboxConfig = {
  sessionId: "session-1",
  sandboxId: "sandbox-acme-web-app-1700000000000",
  repoOwner: "acme",
  repoName: "web-app",
  controlPlaneUrl: "https://control.example.com/",
  sandboxAuthToken: "sandbox-auth-secret",
  harness: "opencode",
  provider: "anthropic",
  model: "claude-sonnet-4-5",
  userEnvVars: { MY_SECRET: "repo-secret" },
  timeoutSeconds: 3600,
  generationCreatedAtMs: NOW - 1000,
};

describe("BeamsSandboxProvider.createSandbox", () => {
  it("stores the environment behind a token and hands the launcher only the URL and token", async () => {
    const api = fakeApi();
    const { store, puts } = fakeStore();

    const result = await createProvider(api, store).createSandbox(createConfig);

    expect(puts).toHaveLength(1);
    const [{ record, token }] = puts;
    expect(record.sandboxId).toBe(createConfig.sandboxId);
    expect(record.env).toMatchObject({
      SANDBOX_AUTH_TOKEN: "sandbox-auth-secret",
      MY_SECRET: "repo-secret",
      SANDBOX_TIMEOUT_SECONDS: "3600",
      FROM_REPO_IMAGE: "false",
      RESTORED_FROM_SNAPSHOT: "false",
    });

    expect(api.launchBeam).toHaveBeenCalledWith(
      { phase: "openinspect-base", roles: ["openinspect-sandbox"], region: "us-east-1" },
      undefined,
      undefined
    );
    expect(api.exec).toHaveBeenCalledTimes(1);
    const [execRequest] = vi.mocked(api.exec).mock.calls[0];
    expect(execRequest.beam).toBe(BEAM.uuid);
    expect(execRequest.script).toBe(BEAMS_LAUNCHER_PATH);
    expect(execRequest.stdin).toBe(
      "OPENINSPECT_BOOTSTRAP_URL=https://control.example.com/sessions/session-1/sandbox-bootstrap\n" +
        `OPENINSPECT_BOOTSTRAP_TOKEN=${token}\n`
    );
    // No session value ever reaches the command line or stdin.
    expect(JSON.stringify(vi.mocked(api.exec).mock.calls)).not.toContain("sandbox-auth-secret");
    expect(JSON.stringify(vi.mocked(api.exec).mock.calls)).not.toContain("repo-secret");

    expect(result).toMatchObject({
      sandboxId: createConfig.sandboxId,
      providerObjectId: BEAM.uuid,
      lifetime: {
        kind: "finite",
        expiresAtMs: NOW - 1000 + 3600 * 1000,
        source: "conservative_start_bound",
      },
    });
  });

  it.each([
    {
      name: "the Teleport username",
      owner: { userId: "user-1", teleportUsername: "alice@example.com" },
      requestedBy: "alice@example.com",
      requestedByUserId: "user-1",
    },
    {
      name: "the user id when there is no Teleport login",
      owner: { userId: "user-1", teleportUsername: null },
      requestedBy: "user-1",
      requestedByUserId: "user-1",
    },
    {
      name: "nobody for an ownerless session",
      owner: undefined,
      requestedBy: null,
      requestedByUserId: null,
    },
  ])("logs $name as who asked for the beam", async ({ owner, requestedBy, requestedByUserId }) => {
    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await createProvider(fakeApi(), fakeStore().store).createSandbox({ ...createConfig, owner });

      const started = consoleLog.mock.calls
        .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
        .find((entry) => entry.msg === "beams.beam_started");
      expect(started).toMatchObject({
        beam: BEAM.uuid,
        requested_by: requestedBy,
        requested_by_user_id: requestedByUserId,
      });
    } finally {
      consoleLog.mockRestore();
    }
  });

  it("keeps the terminal off and publishes nothing unless the setting asks", async () => {
    const api = fakeApi();
    const { store, puts } = fakeStore();

    const result = await createProvider(api, store).createSandbox(createConfig);

    expect(api.publishBeam).not.toHaveBeenCalled();
    expect(result.ttydUrl).toBeUndefined();
    expect(puts[0].record.env.TERMINAL_ENABLED).toBe("");
  });

  it("serves the terminal on the published port and returns the Teleport URL", async () => {
    const api = fakeApi();
    const { store, puts } = fakeStore();
    const config = {
      ...createConfig,
      sandboxSettings: { terminalEnabled: true, terminalPort: 9999 },
    };

    const result = await createProvider(api, store).createSandbox(config);

    expect(puts[0].record.env).toMatchObject({
      TERMINAL_ENABLED: "true",
      TTYD_PROXY_PORT: String(BEAMS_PUBLISHED_PORT),
    });
    expect(api.publishBeam).toHaveBeenCalledWith(BEAM.uuid, undefined, undefined);
    // Published after the launcher started the runtime.
    expect(vi.mocked(api.exec).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(api.publishBeam).mock.invocationCallOrder[0]
    );
    expect(result.ttydUrl).toBe(FAKE_PUBLISHED_URL);
  });

  it("starts the session without a terminal when publishing fails", async () => {
    const api = fakeApi({
      publishBeam: vi.fn(async () => {
        throw new BeamsApiError("tsh beams publish: boom", "failed");
      }),
    });
    const { store } = fakeStore();

    const result = await createProvider(api, store).createSandbox({
      ...createConfig,
      sandboxSettings: { terminalEnabled: true },
    });

    expect(result.ttydUrl).toBeUndefined();
    expect(result.providerObjectId).toBe(BEAM.uuid);
  });

  it("serves code-server under the terminal's proxy when both are on", async () => {
    const api = fakeApi();
    const { store, puts } = fakeStore();

    const result = await createProvider(api, store).createSandbox({
      ...createConfig,
      codeServerEnabled: true,
      sandboxSettings: { terminalEnabled: true, codeServerPort: 9000 },
    });

    const env = puts[0].record.env;
    expect(env).toMatchObject({
      TERMINAL_ENABLED: "true",
      TTYD_PROXY_PORT: String(BEAMS_PUBLISHED_PORT),
      CODE_SERVER_PORT: String(BEAMS_CODE_SERVER_BEHIND_PROXY_PORT),
      TTYD_PROXY_CODE_SERVER_PORT: String(BEAMS_CODE_SERVER_BEHIND_PROXY_PORT),
    });
    expect(env.CODE_SERVER_PASSWORD).toMatch(/^[0-9a-f]{32}$/);
    expect(api.publishBeam).toHaveBeenCalledTimes(1);
    expect(result.ttydUrl).toBe(FAKE_PUBLISHED_URL);
    expect(result.codeServerUrl).toBe(`${FAKE_PUBLISHED_URL.replace(/\/+$/, "")}/code/`);
    expect(result.codeServerPassword).toBe(env.CODE_SERVER_PASSWORD);
  });

  it("puts code-server on the published port when the terminal is off", async () => {
    const api = fakeApi();
    const { store, puts } = fakeStore();

    const result = await createProvider(api, store).createSandbox({
      ...createConfig,
      codeServerEnabled: true,
    });

    const env = puts[0].record.env;
    expect(env.CODE_SERVER_PORT).toBe(String(BEAMS_PUBLISHED_PORT));
    expect(env.TERMINAL_ENABLED).toBe("");
    expect(env.TTYD_PROXY_CODE_SERVER_PORT).toBeUndefined();
    expect(result.ttydUrl).toBeUndefined();
    expect(result.codeServerUrl).toBe(`${FAKE_PUBLISHED_URL.replace(/\/+$/, "")}/`);
    expect(result.codeServerPassword).toBe(env.CODE_SERVER_PASSWORD);
  });

  it("gives each sandbox its own code-server password", async () => {
    const { store, puts } = fakeStore();
    const provider = createProvider(fakeApi(), store);
    const config = { ...createConfig, codeServerEnabled: true };

    await provider.createSandbox(config);
    await provider.createSandbox({ ...config, sandboxId: "sandbox-2" });

    expect(puts[0].record.env.CODE_SERVER_PASSWORD).not.toBe(
      puts[1].record.env.CODE_SERVER_PASSWORD
    );
  });

  it("returns no code-server address when publishing fails", async () => {
    const api = fakeApi({
      publishBeam: vi.fn(async () => {
        throw new BeamsApiError("tsh beams publish: boom", "failed");
      }),
    });

    const result = await createProvider(api, fakeStore().store).createSandbox({
      ...createConfig,
      codeServerEnabled: true,
    });

    expect(result.codeServerUrl).toBeUndefined();
    expect(result.codeServerPassword).toBeUndefined();
  });

  it("reports Teleport's removal time when the beam expires before the requested lifetime", async () => {
    const expiresAtMs = NOW + 600_000;
    const api = fakeApi({ launchBeam: vi.fn(async () => ({ ...BEAM, expiresAtMs })) });

    const result = await createProvider(api, fakeStore().store).createSandbox(createConfig);

    expect(result.lifetime).toMatchObject({ kind: "finite", expiresAtMs, source: "provider" });
  });

  it("stores the bootstrap before starting the beam", async () => {
    const order: string[] = [];
    const api = fakeApi({
      launchBeam: vi.fn(async () => {
        order.push("launch");
        return BEAM;
      }),
    });
    const store: SandboxBootstrapStore = {
      put: vi.fn(async () => {
        order.push("put");
      }),
      consume: vi.fn(async () => null),
    };

    await createProvider(api, store).createSandbox(createConfig);

    expect(order).toEqual(["put", "launch"]);
  });

  it("counts a quota refusal against the circuit breaker", async () => {
    const api = fakeApi({
      launchBeam: vi.fn(async () => {
        throw new BeamsApiError("tsh beams add: beam limit reached", "quota");
      }),
    });

    const error = await createProvider(api, fakeStore().store)
      .createSandbox(createConfig)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(SandboxProviderError);
    expect((error as SandboxProviderError).errorType).toBe("permanent");
    expect(api.exec).not.toHaveBeenCalled();
  });

  it("treats an unreachable Teleport as transient", async () => {
    const api = fakeApi({
      launchBeam: vi.fn(async () => {
        throw new BeamsApiError("tsh beams add: connection refused", "transient");
      }),
    });

    const error = await createProvider(api, fakeStore().store)
      .createSandbox(createConfig)
      .catch((caught: unknown) => caught);

    expect((error as SandboxProviderError).errorType).toBe("transient");
  });

  it("removes the beam when the launcher fails", async () => {
    const api = fakeApi({
      exec: vi.fn(async () => {
        throw new BeamsApiError("tsh beams exec: exit status 1", "failed");
      }),
    });

    const error = await createProvider(api, fakeStore().store)
      .createSandbox(createConfig)
      .catch((caught: unknown) => caught);

    expect(api.removeBeam).toHaveBeenCalledWith(BEAM.uuid, undefined, undefined);
    expect(error).toBeInstanceOf(SandboxProviderError);
    expect(error).not.toBeInstanceOf(SandboxLaunchRejectedError);
  });

  it("hands back the beam for cleanup when it cannot be removed after a failed launch", async () => {
    const api = fakeApi({
      exec: vi.fn(async () => {
        throw new BeamsApiError("tsh beams exec: exit status 1", "failed");
      }),
      removeBeam: vi.fn(async () => {
        throw new BeamsApiError("tsh beams rm: connection refused", "transient");
      }),
    });

    const error = await createProvider(api, fakeStore().store)
      .createSandbox(createConfig)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(SandboxLaunchRejectedError);
    expect((error as SandboxLaunchRejectedError).providerObjectId).toBe(BEAM.uuid);
  });

  it("starts from a prebuilt image and tells the runtime to sync rather than set up", async () => {
    const api = fakeApi();
    const { store, puts } = fakeStore();
    const image = `oi-img-acme-web-app-0123456789abcdef@sha256:${"cd".repeat(32)}`;

    await createProvider(api, store).createSandbox({
      ...createConfig,
      prebuiltImageId: image,
      prebuiltImageSha: "abc123",
    });

    expect(api.launchBeam).toHaveBeenCalledWith(
      expect.objectContaining({ phase: image }),
      undefined,
      undefined
    );
    expect(puts[0].record.env).toMatchObject({ FROM_REPO_IMAGE: "true", REPO_IMAGE_SHA: "abc123" });
  });

  it("hands the runtime the checkpoint to restore, and nothing otherwise", async () => {
    const api = fakeApi();
    const { store, puts } = fakeStore();
    const provider = createProvider(api, store);
    expect(provider.capabilities.supportsRuntimeCheckpoint).toBe(true);

    await provider.createSandbox({ ...createConfig, restoreCheckpointId: "checkpoint-1" });
    await provider.createSandbox(createConfig);

    expect(puts[0].record.env).toMatchObject({ OPENINSPECT_RESTORE_CHECKPOINT: "checkpoint-1" });
    expect(puts[1].record.env).not.toHaveProperty("OPENINSPECT_RESTORE_CHECKPOINT");
  });

  it("retires a prebuilt image whose Phase Teleport no longer has", async () => {
    const api = fakeApi({
      launchBeam: vi.fn(async () => {
        throw new BeamsApiError("tsh beams add: phase oi-img-acme not found", "not_found");
      }),
    });

    await expect(
      createProvider(api, fakeStore().store).createSandbox({
        ...createConfig,
        prebuiltImageId: "oi-img-acme@sha256:00",
      })
    ).rejects.toBeInstanceOf(PrebuiltImageUnavailableError);
  });

  it("keeps a prebuilt image through a transient launch failure", async () => {
    const api = fakeApi({
      launchBeam: vi.fn(async () => {
        throw new BeamsApiError("tsh beams add: connection refused", "transient");
      }),
    });

    const error = await createProvider(api, fakeStore().store)
      .createSandbox({ ...createConfig, prebuiltImageId: "oi-img-acme@sha256:00" })
      .catch((caught: unknown) => caught);

    expect(error).not.toBeInstanceOf(PrebuiltImageUnavailableError);
    expect((error as SandboxProviderError).errorType).toBe("transient");
  });

  it("refuses a control plane URL a beam cannot reach securely", async () => {
    const api = fakeApi();

    await expect(
      createProvider(api, fakeStore().store).createSandbox({
        ...createConfig,
        controlPlaneUrl: "http://control.example.com",
      })
    ).rejects.toMatchObject({ errorType: "permanent" });
    expect(api.launchBeam).not.toHaveBeenCalled();
  });
});

describe("BeamsSandboxProvider.stopSandbox", () => {
  it.each(["preserve", "destroy"] as const)("removes the beam on a %s stop", async (intent) => {
    const api = fakeApi();

    const result = await createProvider(api, fakeStore().store).stopSandbox({
      providerObjectId: BEAM.uuid,
      sessionId: "session-1",
      reason: "inactivity_timeout",
      intent,
    });

    expect(result).toEqual({ success: true });
    expect(api.removeBeam).toHaveBeenCalledWith(BEAM.uuid, undefined, undefined);
  });

  it("classifies a failed removal", async () => {
    const api = fakeApi({
      removeBeam: vi.fn(async () => {
        throw new BeamsApiError("tsh beams rm: concurrently modified", "transient");
      }),
    });

    await expect(
      createProvider(api, fakeStore().store).stopSandbox({
        providerObjectId: BEAM.uuid,
        sessionId: "session-1",
        reason: "archived",
        intent: "destroy",
      })
    ).rejects.toMatchObject({ errorType: "transient" });
  });
});

describe("renderBeamsLauncherInput", () => {
  it("refuses a value that could break the launcher's line format", () => {
    expect(() =>
      renderBeamsLauncherInput("https://control.example.com/x", "token\nOPENINSPECT_EVIL=1")
    ).toThrow(SandboxProviderError);
  });
});

describe("parseBeamsRoles", () => {
  it("splits a comma-separated list and drops blanks", () => {
    expect(parseBeamsRoles(" sandbox, db-replica-reader ,,")).toEqual([
      "sandbox",
      "db-replica-reader",
    ]);
    expect(parseBeamsRoles(undefined)).toEqual([]);
  });
});

describe("BeamsSandboxProvider in delegated mode", () => {
  const IDENTITY = "/data/beams-identities/abc/out/identity";

  function delegated(
    overrides: {
      delegationFor?: (userId: string) => Promise<string | null>;
      ownerOf?: (sessionId: string) => Promise<string | null>;
      identityFor?: () => Promise<{
        identityFile: string;
        teleportUser: string;
        expiresAtMs: number;
      }>;
    } = {}
  ) {
    const api = fakeApi();
    const { store, puts } = fakeStore();
    const identityFor = vi.fn(
      overrides.identityFor ??
        (async () => ({
          identityFile: IDENTITY,
          teleportUser: "alice@example.com",
          expiresAtMs: NOW + 3_600_000,
        }))
    );
    const provider = new BeamsSandboxProvider(
      api,
      store,
      {
        scmProvider: "github",
        basePhase: "openinspect-base",
        roles: [],
        delegation: {
          identities: { identityFor },
          delegationFor: vi.fn(
            overrides.delegationFor ?? (async () => "72a06a16-aa59-4041-a468-21bd1fc9246c")
          ),
          ownerOf: vi.fn(overrides.ownerOf ?? (async () => "user-1")),
        },
      },
      () => NOW
    );
    return { api, puts, provider, identityFor };
  }

  const owned = {
    ...createConfig,
    owner: { userId: "user-1", teleportUsername: "alice@example.com" },
  };

  it("starts and launches the beam as the owner's delegated identity", async () => {
    const { api, provider } = delegated();

    await provider.createSandbox(owned);

    expect(api.launchBeam).toHaveBeenCalledWith(expect.anything(), undefined, {
      identityFile: IDENTITY,
    });
    expect(api.exec).toHaveBeenCalledWith(expect.anything(), undefined, { identityFile: IDENTITY });
  });

  it.each([
    ["the session has no owner", createConfig, {}],
    ["the owner granted no delegation session", owned, { delegationFor: async () => null }],
  ])("refuses, storing and starting nothing, when %s", async (_label, config, overrides) => {
    const { api, puts, provider } = delegated(overrides);

    await expect(provider.createSandbox(config)).rejects.toMatchObject({
      errorType: "permanent",
      message: expect.stringContaining("Settings › Teleport"),
    });
    expect(puts).toHaveLength(0);
    expect(api.launchBeam).not.toHaveBeenCalled();
  });

  it("asks for a new grant when the saved session can no longer be used", async () => {
    const { provider } = delegated({
      identityFor: async () => {
        throw new BeamsApiError("tbot could not issue a delegated identity: expired", "failed");
      },
    });

    await expect(provider.createSandbox(owned)).rejects.toMatchObject({
      errorType: "permanent",
      message: expect.stringMatching(/Settings › Teleport.*expired/),
    });
  });

  it("stops the beam as its owner", async () => {
    const { api, provider } = delegated();

    await provider.stopSandbox({
      providerObjectId: BEAM.uuid,
      sessionId: "session-1",
      reason: "archived",
      intent: "destroy",
    });

    expect(api.removeBeam).toHaveBeenCalledWith(BEAM.uuid, undefined, { identityFile: IDENTITY });
  });

  it("falls back to the shared identity when the owner's cannot be issued for a stop", async () => {
    const { api, provider } = delegated({ delegationFor: async () => null });

    await provider.stopSandbox({
      providerObjectId: BEAM.uuid,
      sessionId: "session-1",
      reason: "archived",
      intent: "destroy",
    });

    expect(api.removeBeam).toHaveBeenCalledWith(BEAM.uuid, undefined, undefined);
  });
});
