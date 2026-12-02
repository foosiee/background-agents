import { vi } from "vitest";
import type {
  Beam,
  BeamExecRequest,
  BeamLaunchRequest,
  BeamsSandboxApi,
  PhaseBuildRequest,
} from "./beams-api";

export const FAKE_BEAM: Beam = {
  uuid: "6f1c2d3e-0000-4000-8000-000000000001",
  alias: "brave-otter",
  expiresAtMs: 1_700_000_000_000 + 11 * 60 * 60 * 1000,
  region: "us-east-1",
};

export const FAKE_PUBLISHED_URL = "https://brave-otter-6f1c.example.beams.run";

export const FAKE_BUILD_BEAM = "6f1c2d3e-0000-4000-8000-0000000000b1";

export const FAKE_SNAPSHOT_DIGEST = `sha256:${"ab".repeat(32)}`;

/** A BeamsSandboxApi whose every call succeeds, with each method a mock to inspect or override. */
export function fakeBeamsApi(overrides: Partial<BeamsSandboxApi> = {}) {
  const defaults = {
    launchBeam: vi.fn(async (_request: BeamLaunchRequest) => FAKE_BEAM),
    describeBeam: vi.fn(async (_beam: string) => FAKE_BEAM),
    removeBeam: vi.fn(async (_beam: string, _signal?: AbortSignal) => {}),
    exec: vi.fn(async (_request: BeamExecRequest) => ""),
    publishBeam: vi.fn(async (_beam: string) => FAKE_PUBLISHED_URL),
    startPhaseBuild: vi.fn(async (request: PhaseBuildRequest) => ({
      phase: request.phase,
      buildBeam: FAKE_BUILD_BEAM,
    })),
    finalizePhaseBuild: vi.fn(async (_request: BeamExecRequest) => FAKE_SNAPSHOT_DIGEST),
    removePhase: vi.fn(async (_phase: string, _signal?: AbortSignal) => {}),
  } satisfies BeamsSandboxApi;
  // Overrides are vi.fn mocks too; the cast keeps every method's mock API visible.
  return { ...defaults, ...overrides } as typeof defaults;
}
