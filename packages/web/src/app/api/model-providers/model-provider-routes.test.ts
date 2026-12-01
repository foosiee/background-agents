import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/control-plane", () => ({ controlPlaneUserFetch: vi.fn() }));

import { controlPlaneUserFetch } from "@/lib/control-plane";
import { GET as listProviders } from "./route";
import { DELETE, PATCH, PUT } from "./[provider]/api-key/route";
import { POST as verify } from "./[provider]/api-key/verify/route";

function request(method: string, body?: unknown) {
  return new NextRequest("http://localhost/api/model-providers/noop/api-key", {
    method,
    headers: { Cookie: "openinspect.session_token=value" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe("model provider BFF routes", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(controlPlaneUserFetch).mockImplementation(async () => Response.json({}));
  });

  it("lists providers", async () => {
    await listProviders(new NextRequest("http://localhost/api/model-providers"), {
      params: Promise.resolve(undefined),
    });
    expect(controlPlaneUserFetch).toHaveBeenCalledWith("/model-providers", undefined, {
      timeoutMs: undefined,
    });
  });

  it.each([
    ["PUT", PUT, { fields: { A: "b" } }, "/model-providers/noop/api-key"],
    ["PATCH", PATCH, { fields: { A: "b" } }, "/model-providers/noop/api-key"],
    ["DELETE", DELETE, undefined, "/model-providers/noop/api-key"],
    ["POST", verify, { fields: {} }, "/model-providers/noop/api-key/verify"],
  ] as const)("proxies %s", async (method, handler, body, path) => {
    await handler(request(method, body), { params: Promise.resolve({ provider: "noop" }) });
    expect(controlPlaneUserFetch).toHaveBeenCalledTimes(1);
    expect(vi.mocked(controlPlaneUserFetch).mock.calls[0][0]).toBe(path);
    expect(vi.mocked(controlPlaneUserFetch).mock.calls[0][1]).toMatchObject({ method });
  });

  it("rejects unknown providers before proxying", async () => {
    const response = await PUT(request("PUT", { fields: {} }), {
      params: Promise.resolve({ provider: "../secrets" }),
    });
    expect(response.status).toBe(400);
    expect(controlPlaneUserFetch).not.toHaveBeenCalled();
  });
});
