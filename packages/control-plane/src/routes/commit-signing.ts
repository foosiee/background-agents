import { parseBody } from "./body";
import { commitSigningWriteRequestSchema } from "@open-inspect/shared/types/commit-signing";
import { Hono } from "hono";

import {
  OpenSshKeyValidationError,
  signGitPayloadWithOpenSshEd25519PrivateKey,
  validateOpenSshEd25519PrivateKey,
} from "../auth/openssh-ed25519";
import {
  checkCommitProvenance,
  expectedTrailers,
  resolveExpectedProvenance,
  resolveProvenanceTrailerMode,
  runtimeSupportsProvenanceTrailers,
  type ExpectedProvenance,
} from "../commit-signing/provenance";
import { COMMIT_SIGNING_DISABLED_MESSAGE, isCommitSigningEnabled } from "../commit-signing/flag";
import { CommitSigningStore } from "../db/commit-signing";
import type { SqlDatabase } from "../db/sql-database";
import { readBoundedBytes } from "../http/bounded-body";
import { createLogger } from "../logger";
import { admit, dispatch } from "../routing/admit";
import type { ControlPlaneHonoEnv } from "../routing/hono-env";
import { resolveScmProviderFromEnv } from "../source-control";
import type { Env } from "../types";
import {
  error,
  json,
  type RequestContext,
  GITHUB_USER_OR_SERVICE_ROUTE,
  SCM_AGNOSTIC_SANDBOX_ROUTE,
  NO_AUTHORIZATION,
  requirePermission,
} from "./shared";

const MAX_SIGNING_PAYLOAD_BYTES = 1024 * 1024;

const logger = createLogger("router:commit-signing");

/** The session's expected provenance trailers, from the authenticated sandbox principal. */
async function resolveSessionProvenance(
  env: Env,
  sessionId: string,
  ctx: RequestContext
): Promise<ExpectedProvenance | null> {
  const principal = ctx.principal?.kind === "sandbox" ? ctx.principal : null;
  return resolveExpectedProvenance(ctx.db, env.SANDBOX_PROVIDER, {
    sessionId,
    sandboxId: principal?.sandboxId,
    providerObjectId: principal?.providerObjectId,
  });
}

function noStore(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function createStore(env: Env, db: SqlDatabase): CommitSigningStore | Response {
  if (!env.REPO_SECRETS_ENCRYPTION_KEY) {
    return noStore(error("Commit signing encryption is not configured", 503));
  }
  return new CommitSigningStore(db, env.REPO_SECRETS_ENCRYPTION_KEY);
}

async function readSigningPayload(request: Request): Promise<Uint8Array | null> {
  const result = await readBoundedBytes(
    request.body,
    MAX_SIGNING_PAYLOAD_BYTES,
    request.headers.get("content-length")
  );
  return result.ok ? result.bytes : null;
}

async function handleGetCommitSigning(
  _request: Request,
  env: Env,
  _params: object,
  ctx: RequestContext
): Promise<Response> {
  if (!isCommitSigningEnabled(env.COMMIT_SIGNING_ENABLED)) {
    return noStore(json({ enabled: false }));
  }
  const store = createStore(env, ctx.db);
  if (store instanceof Response) return store;

  try {
    const metadata = await store.getMetadata();
    return noStore(json(metadata ? { enabled: true, ...metadata } : { enabled: false }));
  } catch {
    return noStore(error("Commit signing storage unavailable", 503));
  }
}

async function handlePutCommitSigning(
  request: Request,
  env: Env,
  _params: object,
  ctx: RequestContext
): Promise<Response> {
  if (!isCommitSigningEnabled(env.COMMIT_SIGNING_ENABLED)) {
    return noStore(error(COMMIT_SIGNING_DISABLED_MESSAGE, 409));
  }
  const store = createStore(env, ctx.db);
  if (store instanceof Response) return store;

  const body = await parseBody(
    request,
    commitSigningWriteRequestSchema,
    "Invalid commit signing configuration"
  );
  if (body instanceof Response) return noStore(body);

  try {
    const validatedKey = await validateOpenSshEd25519PrivateKey(body.privateKey);
    const metadata = await store.save({
      ...body,
      ...validatedKey,
    });
    return noStore(json({ enabled: true, ...metadata }));
  } catch (caught) {
    const validationFailure = caught instanceof OpenSshKeyValidationError;
    return noStore(
      validationFailure
        ? error(caught.message, 400)
        : error("Commit signing storage unavailable", 503)
    );
  }
}

async function handleDeleteCommitSigning(
  _request: Request,
  env: Env,
  _params: object,
  ctx: RequestContext
): Promise<Response> {
  const store = createStore(env, ctx.db);
  if (store instanceof Response) return store;

  try {
    await store.delete();
    return noStore(json({ enabled: false }));
  } catch {
    return noStore(error("Commit signing storage unavailable", 503));
  }
}

async function handleGetSandboxCommitSigning(
  request: Request,
  env: Env,
  params: { id: string },
  ctx: RequestContext
): Promise<Response> {
  // The bridge runs on every supported SCM deployment. Signing is GitHub-only,
  // so other providers receive the explicit disabled state required for safe
  // unsigned execution instead of failing the session at the provider gate.
  if (
    resolveScmProviderFromEnv(env.SCM_PROVIDER) !== "github" ||
    !isCommitSigningEnabled(env.COMMIT_SIGNING_ENABLED)
  ) {
    return noStore(json({ enabled: false }));
  }

  const store = createStore(env, ctx.db);
  if (store instanceof Response) return store;

  try {
    const configuration = await store.getRuntimeConfiguration();
    if (!configuration) return noStore(json({ enabled: false }));
    if (resolveProvenanceTrailerMode(env.COMMIT_PROVENANCE_TRAILERS) !== "required") {
      return noStore(json({ enabled: true, ...configuration }));
    }
    // A runtime from before provenance trailers rejects a configuration that
    // carries them and fails its boot, so a deployment that turns trailers on
    // over older images would replace every sandbox in a loop. Such a runtime
    // gets the plain configuration instead: it stamps nothing, and each of its
    // signing requests is refused below with the reason.
    if (!runtimeSupportsProvenanceTrailers(request)) {
      logger.warn("commit_signing.runtime_lacks_provenance", {
        event: "commit_signing.runtime_lacks_provenance",
        session_id: params.id,
        request_id: ctx.request_id,
        trace_id: ctx.trace_id,
      });
      return noStore(json({ enabled: true, ...configuration }));
    }
    // The sandbox stamps exactly what the signing request will be held to.
    // Unresolvable provenance omits the trailers rather than failing the
    // sandbox's boot; its signing requests are then refused with the reason.
    const provenance = await resolveSessionProvenance(env, params.id, ctx);
    if (!provenance) {
      logger.warn("commit_signing.provenance_unresolved", {
        event: "commit_signing.provenance_unresolved",
        session_id: params.id,
        request_id: ctx.request_id,
        trace_id: ctx.trace_id,
      });
      return noStore(json({ enabled: true, ...configuration }));
    }
    return noStore(
      json({ enabled: true, ...configuration, provenanceTrailers: expectedTrailers(provenance) })
    );
  } catch {
    return noStore(error("Commit signing configuration unavailable", 503));
  }
}

/** Null when the payload may be signed; otherwise the refusal to answer with. */
async function enforceCommitProvenance(
  env: Env,
  sessionId: string,
  payload: Uint8Array,
  ctx: RequestContext
): Promise<Response | null> {
  if (resolveProvenanceTrailerMode(env.COMMIT_PROVENANCE_TRAILERS) !== "required") return null;

  let provenance: ExpectedProvenance | null;
  try {
    provenance = await resolveSessionProvenance(env, sessionId, ctx);
  } catch {
    return noStore(error("Commit provenance unavailable", 503));
  }
  const check = provenance
    ? checkCommitProvenance(payload, provenance)
    : { ok: false as const, reason: "the session's owner or sandbox is unknown" };
  if (check.ok) return null;

  logger.warn("commit_signing.provenance_refused", {
    event: "commit_signing.provenance_refused",
    session_id: sessionId,
    reason: check.reason,
    request_id: ctx.request_id,
    trace_id: ctx.trace_id,
  });
  return noStore(error(`Commit provenance refused: ${check.reason}`, 422));
}

async function handlePostSandboxCommitSigning(
  request: Request,
  env: Env,
  params: { id: string },
  ctx: RequestContext
): Promise<Response> {
  if (resolveScmProviderFromEnv(env.SCM_PROVIDER) !== "github") {
    return noStore(error("Commit signing is disabled", 409));
  }
  if (!isCommitSigningEnabled(env.COMMIT_SIGNING_ENABLED)) {
    return noStore(error(COMMIT_SIGNING_DISABLED_MESSAGE, 409));
  }

  const requestedFingerprint = request.headers.get("X-Open-Inspect-Signing-Fingerprint");
  if (!requestedFingerprint) {
    return noStore(error("Commit signing fingerprint required", 400));
  }
  const payload = await readSigningPayload(request);
  if (!payload) return noStore(error("Commit signing payload is too large", 413));
  if (payload.length === 0) return noStore(error("Commit signing payload required", 400));
  const refusal = await enforceCommitProvenance(env, params.id, payload, ctx);
  if (refusal) return refusal;

  const store = createStore(env, ctx.db);
  if (store instanceof Response) return store;

  try {
    const configuration = await store.getDecryptedSigningConfiguration();
    if (!configuration) return noStore(error("Commit signing is disabled", 409));
    if (configuration.fingerprint !== requestedFingerprint) {
      return noStore(error("Commit signing key changed", 409));
    }

    const signature = await signGitPayloadWithOpenSshEd25519PrivateKey(
      configuration.privateKey,
      payload
    );
    if (
      signature.fingerprint !== configuration.fingerprint ||
      signature.publicKey !== configuration.publicKey
    ) {
      throw new Error("Configured signing key metadata mismatch");
    }
    return noStore(
      new Response(signature.armoredSignature, {
        status: 200,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      })
    );
  } catch {
    return noStore(error("Commit signing unavailable", 503));
  }
}

const COMMIT_SIGNING_MANAGE = admit({
  ...GITHUB_USER_OR_SERVICE_ROUTE,
  authorization: requirePermission("commit_signing.manage"),
});
const SANDBOX = admit({ ...SCM_AGNOSTIC_SANDBOX_ROUTE, authorization: NO_AUTHORIZATION });

export const commitSigningRoutes = new Hono<ControlPlaneHonoEnv>();

commitSigningRoutes.get(
  "/commit-signing",
  admit({ ...GITHUB_USER_OR_SERVICE_ROUTE, authorization: requirePermission("integrations.read") }),
  (c) => dispatch(c, handleGetCommitSigning)
);
commitSigningRoutes.put("/commit-signing", COMMIT_SIGNING_MANAGE, (c) =>
  dispatch(c, handlePutCommitSigning)
);
commitSigningRoutes.delete("/commit-signing", COMMIT_SIGNING_MANAGE, (c) =>
  dispatch(c, handleDeleteCommitSigning)
);
commitSigningRoutes.get("/sessions/:id/commit-signing", SANDBOX, (c) =>
  dispatch(c, handleGetSandboxCommitSigning)
);
commitSigningRoutes.post("/sessions/:id/commit-signing", SANDBOX, (c) =>
  dispatch(c, handlePostSandboxCommitSigning)
);
