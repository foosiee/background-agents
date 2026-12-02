/**
 * A person's Teleport delegation session for Beams sandboxes
 * (BEAMS_IDENTITY_MODE=delegated). The person creates it with
 * `tsh delegation create-session --bot=<BEAMS_DELEGATION_BOT>` and pastes the
 * id here; the control plane's bot then starts their beams as them.
 *
 * The id alone lets the bot act for whoever created it, so it is saved only
 * after an identity minted from it acts for the Teleport user this person
 * signed in as: pasting someone else's id cannot borrow their access.
 */

import { Hono } from "hono";
import { z } from "zod";
import { getUserAuthRuntime } from "../auth/user/runtime";
import { TeleportDelegationStore } from "../db/teleport-delegations";
import { UserStore } from "../db/user-store";
import { error, json } from "../http/responses";
import { createLogger } from "../logger";
import { admit, dispatch } from "../routing/admit";
import type { ControlPlaneHonoEnv } from "../routing/hono-env";
import { BeamsApiError, type BeamsDelegatedIdentities } from "../sandbox/beams-api";
import type { Env } from "../types";
import { parseBody } from "./body";
import {
  ACTIVE_SELF,
  activeSelf,
  SCM_AGNOSTIC_HUMAN_USER_ROUTE,
  type UserRouteContext,
} from "./shared";

const log = createLogger("routes:teleport-delegation");

const putSchema = z.object({ delegationSessionId: z.string().trim().min(1).max(64) });

/** The Teleport username this person signed in with, if they used Teleport. */
async function teleportUsername(ctx: UserRouteContext): Promise<string | null> {
  const identities = await new UserStore(ctx.db).getIdentitiesForUser(ctx.principal.userId);
  const teleport = identities.find((identity) => identity.provider === "teleport");
  return teleport ? (teleport.providerLogin ?? teleport.providerUserId) : null;
}

function isDelegatedMode(env: Env): boolean {
  return env.BEAMS_IDENTITY_MODE?.trim() === "delegated";
}

export type DelegationGrantCheck =
  | { ok: true; teleportUser: string }
  | { ok: false; status: 400 | 403 | 409 | 503; reason: string; message: string };

/**
 * Whether `delegationSessionId` may become this person's: an identity minted
 * from it must act for the Teleport user they signed in as.
 */
export async function checkDelegationGrant(
  broker: BeamsDelegatedIdentities,
  signedInAs: string | null,
  delegationSessionId: string
): Promise<DelegationGrantCheck> {
  if (!signedInAs) {
    return {
      ok: false,
      status: 409,
      reason: "not_teleport_user",
      message: "Sign in through Teleport before granting a delegation session",
    };
  }
  let actsFor: string;
  try {
    actsFor = (await broker.identityFor(delegationSessionId)).teleportUser;
  } catch (cause) {
    const transient = cause instanceof BeamsApiError && cause.isRetryable;
    return transient
      ? {
          ok: false,
          status: 503,
          reason: "teleport_unavailable",
          message: "Teleport could not be reached to check the delegation session; try again",
        }
      : {
          ok: false,
          status: 400,
          reason: "unusable_session",
          message:
            "That delegation session could not be used: check the id, that it names this deployment's bot, and that it has not expired",
        };
  }
  if (actsFor.toLowerCase() !== signedInAs.toLowerCase()) {
    return {
      ok: false,
      status: 403,
      reason: "other_teleport_user",
      message: "That delegation session was created by another Teleport user",
    };
  }
  return { ok: true, teleportUser: actsFor };
}

async function handleGet(
  _request: Request,
  env: Env,
  _params: object,
  ctx: UserRouteContext
): Promise<Response> {
  const delegation = await new TeleportDelegationStore(ctx.db).get(ctx.principal.userId);
  return json({
    enabled: isDelegatedMode(env) && !!env.BEAMS_DELEGATED_IDENTITIES,
    bot: env.BEAMS_DELEGATION_BOT?.trim() || null,
    teleportUser: await teleportUsername(ctx),
    delegation: delegation
      ? {
          teleportUser: delegation.teleportUser,
          updatedAt: delegation.updatedAt,
        }
      : null,
  });
}

async function handlePut(
  request: Request,
  env: Env,
  _params: object,
  ctx: UserRouteContext
): Promise<Response> {
  const broker = env.BEAMS_DELEGATED_IDENTITIES;
  if (!isDelegatedMode(env) || !broker) {
    return error("Delegated Beams identities are not enabled on this deployment", 409);
  }
  const parsed = await parseBody(request, putSchema, "Invalid delegation session");
  if (parsed instanceof Response) return parsed;

  const grant = await checkDelegationGrant(
    broker,
    await teleportUsername(ctx),
    parsed.delegationSessionId
  );
  if (!grant.ok) {
    log.warn("teleport_delegation.refused", {
      user_id: ctx.principal.userId,
      reason: grant.reason,
    });
    return error(grant.message, grant.status);
  }
  const actsFor = grant.teleportUser;

  const saved = await new TeleportDelegationStore(ctx.db).set(ctx.principal.userId, {
    delegationSessionId: parsed.delegationSessionId,
    teleportUser: actsFor,
  });
  // The delegated certificate carries the person's GitHub identity after
  // `tsh git login`: link it now rather than at their next sign-in. Never fails the grant.
  try {
    await getUserAuthRuntime(env, ctx.db).teleportGitHubLinker?.linkAtDelegationGrant(
      ctx.principal.userId,
      actsFor
    );
  } catch (cause) {
    log.warn("teleport_delegation.github_link_skipped", {
      user_id: ctx.principal.userId,
      error: cause instanceof Error ? cause.message : String(cause),
    });
  }
  return json({ delegation: { teleportUser: saved.teleportUser, updatedAt: saved.updatedAt } });
}

async function handleDelete(
  _request: Request,
  _env: Env,
  _params: object,
  ctx: UserRouteContext
): Promise<Response> {
  await new TeleportDelegationStore(ctx.db).delete(ctx.principal.userId);
  return json({ delegation: null });
}

export const teleportDelegationRoutes = new Hono<ControlPlaneHonoEnv>();

teleportDelegationRoutes.get(
  "/teleport-delegation",
  admit({
    ...SCM_AGNOSTIC_HUMAN_USER_ROUTE,
    authorization: ACTIVE_SELF,
    cacheControl: "private, no-store",
  }),
  (c) => dispatch(c, handleGet)
);

teleportDelegationRoutes.put(
  "/teleport-delegation",
  admit({ ...SCM_AGNOSTIC_HUMAN_USER_ROUTE, authorization: activeSelf({ auditAllowed: true }) }),
  (c) => dispatch(c, handlePut)
);

teleportDelegationRoutes.delete(
  "/teleport-delegation",
  admit({ ...SCM_AGNOSTIC_HUMAN_USER_ROUTE, authorization: activeSelf({ auditAllowed: true }) }),
  (c) => dispatch(c, handleDelete)
);
