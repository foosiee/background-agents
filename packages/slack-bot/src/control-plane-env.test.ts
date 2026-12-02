import { describe, expect, it, vi } from "vitest";
import { withControlPlane } from "./control-plane-env";
import type { Env } from "./types";

describe("withControlPlane", () => {
  it("keeps a bound control plane Worker", () => {
    const binding = { fetch: vi.fn() };
    const env = {
      CONTROL_PLANE: binding,
      CONTROL_PLANE_URL: "https://cp.example.com",
    } as unknown as Env;

    expect(withControlPlane(env).CONTROL_PLANE).toBe(binding);
  });

  it("reaches a Node-hosted control plane at CONTROL_PLANE_URL when nothing is bound", async () => {
    const fetchSpy = vi.fn(async () => new Response("ok"));
    vi.stubGlobal("fetch", fetchSpy);
    try {
      const env = { CONTROL_PLANE_URL: "https://cp.example.com" } as unknown as Env;

      await withControlPlane(env).CONTROL_PLANE.fetch("https://internal/sessions", {
        method: "POST",
      });

      expect(fetchSpy).toHaveBeenCalledWith(new URL("https://cp.example.com/sessions"), {
        method: "POST",
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
