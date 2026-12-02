/**
 * Upload and download of runtime checkpoints (sandbox/checkpoint-storage.ts).
 * Both are authenticated by the sandbox's own token and reach only the
 * session that token belongs to; the bytes never leave through a public URL.
 */

import { Hono } from "hono";
import { generateId } from "../auth/crypto";
import { readBoundedBytes } from "../http/bounded-body";
import type { RequestContext } from "../http/request-context";
import { createLogger } from "../logger";
import { admit, dispatch } from "../routing/admit";
import type { ControlPlaneHonoEnv } from "../routing/hono-env";
import {
  isSandboxCheckpointId,
  SANDBOX_CHECKPOINT_MAX_BYTES,
  SandboxCheckpointStore,
} from "../sandbox/checkpoint-storage";
import type { Env } from "../types";
import { error, json, NO_AUTHORIZATION, SCM_AGNOSTIC_SANDBOX_ROUTE } from "./shared";

const logger = createLogger("router:sandbox-checkpoints");

export async function handleCheckpointUpload(
  request: Request,
  env: Env,
  params: { id: string },
  ctx: RequestContext
): Promise<Response> {
  const sandboxId = ctx.principal?.kind === "sandbox" ? ctx.principal.sandboxId : null;
  const body = await readBoundedBytes(
    request.body,
    SANDBOX_CHECKPOINT_MAX_BYTES,
    request.headers.get("Content-Length")
  );
  if (!body.ok) {
    return error(`Checkpoints must be ${SANDBOX_CHECKPOINT_MAX_BYTES} bytes or smaller`, 413);
  }
  if (body.bytes.byteLength === 0) return error("Checkpoint is empty", 400);
  const checkpointId = generateId();
  await new SandboxCheckpointStore(env.MEDIA_BUCKET).put(params.id, checkpointId, body.bytes);
  logger.info("Sandbox checkpoint stored", {
    event: "sandbox.checkpoint_stored",
    session_id: params.id,
    sandbox_id: sandboxId,
    checkpoint_id: checkpointId,
    size_bytes: body.bytes.byteLength,
    request_id: ctx.request_id,
  });
  return json({ checkpointId, sizeBytes: body.bytes.byteLength }, 201);
}

export async function handleCheckpointDownload(
  _request: Request,
  env: Env,
  params: { id: string; checkpointId: string },
  _ctx: RequestContext
): Promise<Response> {
  if (!isSandboxCheckpointId(params.checkpointId)) return error("Checkpoint not found", 404);
  const object = await new SandboxCheckpointStore(env.MEDIA_BUCKET).get(
    params.id,
    params.checkpointId
  );
  if (!object) return error("Checkpoint not found", 404);
  return new Response(object.body, {
    status: 200,
    headers: {
      "Content-Type": "application/gzip",
      "Content-Length": String(object.size),
      "Cache-Control": "no-store",
    },
  });
}

export const sandboxCheckpointRoutes = new Hono<ControlPlaneHonoEnv>();

sandboxCheckpointRoutes.post(
  "/sessions/:id/sandbox-checkpoints",
  admit({ ...SCM_AGNOSTIC_SANDBOX_ROUTE, authorization: NO_AUTHORIZATION }),
  (c) => dispatch(c, handleCheckpointUpload)
);
sandboxCheckpointRoutes.get(
  "/sessions/:id/sandbox-checkpoints/:checkpointId",
  admit({ ...SCM_AGNOSTIC_SANDBOX_ROUTE, authorization: NO_AUTHORIZATION }),
  (c) => dispatch(c, handleCheckpointDownload)
);
