/**
 * Runtime checkpoints: what a sandbox whose provider keeps nothing across a
 * stop (Teleport Beams) uploads on graceful shutdown so the next sandbox can
 * restore it. One gzipped tar per checkpoint, in the deployment's object
 * storage under the session, written and read only through the sandbox-token
 * routes in routes/sandbox-checkpoints.ts.
 */

import { VIDEO_MAX_BYTES } from "../media";
import type { ObjectStorage, ObjectStorageObject } from "../storage/object-storage";

/**
 * The largest checkpoint accepted. Object storage buffers a put in memory
 * and accepts at most the largest media object, so this is also its limit.
 */
export const SANDBOX_CHECKPOINT_MAX_BYTES = VIDEO_MAX_BYTES;

/** A checkpoint older than this is not restored; the next sandbox starts fresh. */
export const SANDBOX_CHECKPOINT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const CHECKPOINT_PREFIX = "sandbox-checkpoints";
const CHECKPOINT_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

export function isSandboxCheckpointId(value: unknown): value is string {
  return typeof value === "string" && CHECKPOINT_ID_PATTERN.test(value);
}

/** Keys are scoped to the session the authenticated sandbox belongs to. */
export function sandboxCheckpointKey(sessionId: string, checkpointId: string): string {
  if (!isSandboxCheckpointId(checkpointId)) throw new Error("Invalid sandbox checkpoint id");
  return `${CHECKPOINT_PREFIX}/${encodeURIComponent(sessionId)}/${checkpointId}.tar.gz`;
}

export class SandboxCheckpointStore {
  constructor(private readonly storage: ObjectStorage) {}

  async put(sessionId: string, checkpointId: string, bytes: Uint8Array): Promise<void> {
    await this.storage.put(sandboxCheckpointKey(sessionId, checkpointId), bytes, {
      contentType: "application/gzip",
    });
  }

  async get(sessionId: string, checkpointId: string): Promise<ObjectStorageObject | null> {
    return this.storage.get(sandboxCheckpointKey(sessionId, checkpointId));
  }

  /** The stored size, or null when there is no such checkpoint. */
  async size(sessionId: string, checkpointId: string): Promise<number | null> {
    const metadata = await this.storage.head(sandboxCheckpointKey(sessionId, checkpointId));
    return metadata ? metadata.size : null;
  }

  async delete(sessionId: string, checkpointId: string): Promise<void> {
    await this.storage.delete(sandboxCheckpointKey(sessionId, checkpointId));
  }
}
