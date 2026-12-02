import { describe, expect, it } from "vitest";
import { createTestEnv } from "../router.test-support";
import { fakeBeamsApi } from "../sandbox/beams-api.test-helpers";
import type { Env } from "../types";
import { createImageBuildAdapterFactory } from "./provider-factory";
import { resolveImageBuildAdmission } from "./provider-policy";

function createEnv(overrides: Partial<Env>): Env {
  return createTestEnv({ TOKEN_ENCRYPTION_KEY: "test-token-key", ...overrides });
}

describe("createImageBuildAdapterFactory", () => {
  it("needs a base snapshot to start a Daytona image build, but not to reclaim one", () => {
    const env = createEnv({
      DAYTONA_API_URL: "https://daytona.test",
      DAYTONA_API_KEY: "daytona-key",
    });
    const factory = createImageBuildAdapterFactory(env);

    expect(() => factory.create("daytona", "start")).toThrow(
      "DAYTONA_BASE_SNAPSHOT is required to create Daytona sandboxes"
    );
    // A deployment that switched providers keeps credentials but stops
    // building a base image; finalization and cleanup must still construct.
    expect(factory.create("daytona", "existing_session")).toBeDefined();
  });

  it("needs a base snapshot to start a Boat image build, but not to reclaim one", () => {
    const factory = createImageBuildAdapterFactory(createEnv({ BOAT_API_KEY: "boat_key" }));

    expect(() => factory.create("boat", "start")).toThrow(
      "BOAT_BASE_SNAPSHOT is required to start a Boat image build"
    );
    // Images and build sources recorded against Boat are finalized and
    // reclaimed after a provider switch, when no base snapshot is built.
    expect(factory.create("boat", "existing_session")).toBeDefined();
    expect(
      createImageBuildAdapterFactory(
        createEnv({ BOAT_API_KEY: "boat_key", BOAT_BASE_SNAPSHOT: "open-inspect-abc" })
      ).create("boat", "start")
    ).toBeDefined();
  });

  it("still requires Boat credentials for every operation", () => {
    const factory = createImageBuildAdapterFactory(
      createEnv({ BOAT_BASE_SNAPSHOT: "open-inspect-abc" })
    );

    expect(() => factory.create("boat", "existing_session")).toThrow("BOAT_API_KEY is required");
  });

  it("still requires Daytona credentials for every operation", () => {
    const factory = createImageBuildAdapterFactory(
      createEnv({ DAYTONA_API_URL: "https://daytona.test" })
    );

    expect(() => factory.create("daytona", "existing_session")).toThrow(
      "DAYTONA_API_URL and DAYTONA_API_KEY are required"
    );
  });

  it("needs a base Phase to start a Beams image build, but not to reclaim one", () => {
    const factory = createImageBuildAdapterFactory(createEnv({ BEAMS_SANDBOXES: fakeBeamsApi() }));

    expect(() => factory.create("beams", "start")).toThrow(
      "BEAMS_BASE_PHASE is required to start a Beams image build"
    );
    expect(factory.create("beams", "existing_session")).toBeDefined();
    expect(
      createImageBuildAdapterFactory(
        createEnv({ BEAMS_SANDBOXES: fakeBeamsApi(), BEAMS_BASE_PHASE: "openinspect-base" })
      ).create("beams", "start")
    ).toBeDefined();
  });

  it("still requires the Node host's tsh binding for every Beams operation", () => {
    const factory = createImageBuildAdapterFactory(
      createEnv({ BEAMS_BASE_PHASE: "openinspect-base" })
    );

    expect(() => factory.create("beams", "existing_session")).toThrow("requires the Node host");
  });
});

describe("resolveImageBuildAdmission", () => {
  it("keeps Beams prebuilds closed until an operator opens them", () => {
    expect(resolveImageBuildAdmission(createEnv({ SANDBOX_PROVIDER: "beams" }))).toEqual({
      provider: "beams",
      admitted: false,
      reason: "beams_prebuilds_disabled",
    });
    expect(
      resolveImageBuildAdmission(
        createEnv({ SANDBOX_PROVIDER: "beams", BEAMS_PREBUILDS_ENABLED: "true" })
      )
    ).toEqual({ provider: "beams", admitted: true });
  });
});
