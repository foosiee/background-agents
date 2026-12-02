import { describe, expect, it } from "vitest";
import type { ObjectStorage, ObjectStoragePutValue } from "../storage/object-storage";
import type { Env } from "../types";
import type { RequestContext } from "../http/request-context";
import { SANDBOX_CHECKPOINT_MAX_BYTES, sandboxCheckpointKey } from "../sandbox/checkpoint-storage";
import {
  handleCheckpointDownload,
  handleCheckpointUpload,
  sandboxCheckpointRoutes,
} from "./sandbox-checkpoints";

function memoryStorage() {
  const objects = new Map<string, Uint8Array>();
  const storage: ObjectStorage = {
    async put(key: string, value: ObjectStoragePutValue) {
      objects.set(key, value as Uint8Array);
    },
    async delete(key: string) {
      objects.delete(key);
    },
    async head(key: string) {
      const bytes = objects.get(key);
      return bytes ? { size: bytes.byteLength, httpEtag: "e", writeHttpMetadata() {} } : null;
    },
    async get(key: string) {
      const bytes = objects.get(key);
      if (!bytes) return null;
      return {
        size: bytes.byteLength,
        httpEtag: "e",
        writeHttpMetadata() {},
        body: new Response(bytes).body!,
      };
    },
  };
  return { objects, env: { MEDIA_BUCKET: storage } as unknown as Env };
}

const ctx = {
  request_id: "request-1",
  principal: { kind: "sandbox", sessionId: "session-1", sandboxId: "sandbox-1" },
} as unknown as RequestContext;

describe("sandbox checkpoint routes", () => {
  it("stores an upload under the session and serves it back", async () => {
    const { objects, env } = memoryStorage();
    const upload = await handleCheckpointUpload(
      new Request("https://cp.test/sessions/session-1/sandbox-checkpoints", {
        method: "POST",
        body: new Uint8Array([1, 2, 3]),
      }),
      env,
      { id: "session-1" },
      ctx
    );
    expect(upload.status).toBe(201);
    const { checkpointId, sizeBytes } = (await upload.json()) as {
      checkpointId: string;
      sizeBytes: number;
    };
    expect(sizeBytes).toBe(3);
    expect([...objects.keys()]).toEqual([sandboxCheckpointKey("session-1", checkpointId)]);

    const download = await handleCheckpointDownload(
      new Request("https://cp.test/"),
      env,
      { id: "session-1", checkpointId },
      ctx
    );
    expect(download.status).toBe(200);
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));

    // Another session's path never reaches it.
    const other = await handleCheckpointDownload(
      new Request("https://cp.test/"),
      env,
      { id: "session-2", checkpointId },
      ctx
    );
    expect(other.status).toBe(404);
  });

  it("refuses an oversized or empty upload without storing it", async () => {
    const { objects, env } = memoryStorage();
    const oversized = await handleCheckpointUpload(
      new Request("https://cp.test/", {
        method: "POST",
        body: "x",
        headers: { "Content-Length": String(SANDBOX_CHECKPOINT_MAX_BYTES + 1) },
      }),
      env,
      { id: "session-1" },
      ctx
    );
    expect(oversized.status).toBe(413);
    const empty = await handleCheckpointUpload(
      new Request("https://cp.test/", { method: "POST", body: "" }),
      env,
      { id: "session-1" },
      ctx
    );
    expect(empty.status).toBe(400);
    expect(objects.size).toBe(0);
  });

  it("refuses a malformed checkpoint id", async () => {
    const { env } = memoryStorage();
    const response = await handleCheckpointDownload(
      new Request("https://cp.test/"),
      env,
      { id: "session-1", checkpointId: "../media" },
      ctx
    );
    expect(response.status).toBe(404);
  });

  it("registers the upload and download routes", () => {
    const routes = sandboxCheckpointRoutes.routes.map((route) => `${route.method} ${route.path}`);
    expect(routes).toEqual(
      expect.arrayContaining([
        "POST /sessions/:id/sandbox-checkpoints",
        "GET /sessions/:id/sandbox-checkpoints/:checkpointId",
      ])
    );
  });
});
