import { describe, expect, it } from "vitest";
import {
  sandboxSuppliedModelProviders,
  stripSandboxSuppliedProviderEnv,
} from "./sandbox-model-credentials";

describe("sandboxSuppliedModelProviders", () => {
  it("is Anthropic and OpenAI on Beams unless the deployment opts out", () => {
    expect(sandboxSuppliedModelProviders({ SANDBOX_PROVIDER: "beams" })).toEqual([
      "anthropic",
      "openai",
    ]);
    expect(
      sandboxSuppliedModelProviders({
        SANDBOX_PROVIDER: " Beams ",
        BEAMS_MODEL_CREDENTIALS: "teleport",
      })
    ).toEqual(["anthropic", "openai"]);
    expect(
      sandboxSuppliedModelProviders({
        SANDBOX_PROVIDER: "beams",
        BEAMS_MODEL_CREDENTIALS: "openinspect",
      })
    ).toEqual([]);
    expect(sandboxSuppliedModelProviders({ SANDBOX_PROVIDER: "modal" })).toEqual([]);
    expect(sandboxSuppliedModelProviders({})).toEqual([]);
  });
});

describe("stripSandboxSuppliedProviderEnv", () => {
  it("removes every variable that configures those providers' clients", () => {
    const env = {
      ANTHROPIC_AUTH_TOKEN: "t",
      CLAUDE_CODE_OAUTH_TOKEN: "o",
      OPENAI_API_BASE: "b",
      OPENINSPECT_USER_ANTHROPIC_API_KEY: "kept",
      XAI_API_KEY: "kept",
    };
    stripSandboxSuppliedProviderEnv(env, ["anthropic", "openai"]);
    expect(env).toEqual({ OPENINSPECT_USER_ANTHROPIC_API_KEY: "kept", XAI_API_KEY: "kept" });
  });
});
