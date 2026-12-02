import { supportsConfigurableSandboxTimeout } from "@open-inspect/shared/types/integrations";
import { createLogger } from "../../logger";
import type { SourceControlProviderName } from "../../source-control";
import {
  BeamsApiError,
  type Beam,
  type BeamsCallOptions,
  type BeamsDelegatedIdentities,
  type BeamsSandboxApi,
} from "../beams-api";
import {
  generateSandboxBootstrapToken,
  SANDBOX_BOOTSTRAP_TOKEN_TTL_MS,
  type SandboxBootstrapStore,
} from "../bootstrap";
import {
  DEFAULT_SANDBOX_TIMEOUT_SECONDS,
  PrebuiltImageUnavailableError,
  SandboxLaunchRejectedError,
  SandboxProviderError,
  signalUntilDeadline,
  type CreateSandboxConfig,
  type CreateSandboxResult,
  type SandboxLifetime,
  type SandboxProvider,
  type SandboxProviderCapabilities,
  type StopConfig,
  type StopResult,
} from "../provider";
import {
  buildSandboxEnvVars,
  DEFERRED_START_ENV_VAR,
  IMAGE_BUILD_MODE_ENV_VAR,
  scmCloneIdentity,
} from "../sandbox-env";
import { resolveSandboxPortPlan } from "./port-resolution";

const log = createLogger("beams-provider");

const BOOTSTRAP_PATH_SUFFIX = "/sandbox-bootstrap";

/** Read by the runtime (sandbox_runtime/sandbox_checkpoint.py). */
export const RESTORE_CHECKPOINT_ENV_VAR = "OPENINSPECT_RESTORE_CHECKPOINT";
const MS_PER_SECOND = 1000;

/**
 * Where packages/beams-infra/install.sh puts the launcher inside the base
 * Phase. `$HOME` is expanded by the beam's login shell.
 */
export const BEAMS_LAUNCHER_PATH = "$HOME/.openinspect/beams/launcher.sh";

/** The launcher in image-build mode: the build environment arrives as JSON on stdin. */
export const BEAMS_IMAGE_BUILD_LAUNCHER_COMMAND = `${BEAMS_LAUNCHER_PATH} --image-build`;

/**
 * Stops the build runtime, clears what the run left in `/home` and takes the
 * final Phase snapshot (packages/beams-infra/finalize-image.sh).
 */
export const BEAMS_FINALIZE_IMAGE_PATH = "$HOME/.openinspect/beams/finalize-image.sh";

/** Values on the launcher's stdin; must match packages/beams-infra/launcher.sh. */
const BOOTSTRAP_VALUE_PATTERN = /^[A-Za-z0-9._~:/?#[\]@!$&()*+,;=%-]+$/;

/**
 * Delegated mode (BEAMS_IDENTITY_MODE=delegated): each beam starts as the
 * session's owner, through the delegation session they granted in Settings ›
 * Teleport. Without one the launch is refused; nothing falls back to the
 * shared identity.
 */
export interface BeamsDelegation {
  identities: BeamsDelegatedIdentities;
  /** The delegation session id the user granted, or null. */
  delegationFor(userId: string): Promise<string | null>;
  /** A session's owner, for stops (which carry only the session id). */
  ownerOf(sessionId: string): Promise<string | null>;
}

/** Shown when a launch needs a delegation session the owner has not granted. */
export const BEAMS_DELEGATION_REQUIRED_MESSAGE =
  "This deployment starts Beams sandboxes as the person who asked: grant the control plane a delegation session in Settings › Teleport";

export interface BeamsProviderConfig {
  scmProvider: SourceControlProviderName;
  /** Phase name or `<parent>@<digest>` holding the runtime and launcher. */
  basePhase: string;
  /** Roles delegated to every beam; empty uses the control plane identity's own. */
  roles: readonly string[];
  region?: string;
  /** Set in delegated mode; absent, every beam starts as the shared identity. */
  delegation?: BeamsDelegation;
}

/**
 * Teleport Beams sandboxes: one beam per sandbox generation.
 *
 * The beam starts from a base Phase that already holds the sandbox runtime
 * and launcher (packages/beams-infra), or from a repository image: a Phase
 * forked from it whose `~/workspace` holds the checkout with setup.sh already
 * run (image-builds/beams-adapter.ts). The control plane stores the session
 * environment behind a single-use bootstrap token and hands the launcher only
 * the URL and token, on stdin. The launcher redeems them and starts the
 * runtime as a beamctl service, which connects back over WebSocket.
 *
 * Beams cannot be stopped and resumed, and a beam's files can only be kept
 * through a Phase snapshot, which this provider does not take. Instead the
 * runtime uploads a checkpoint of its repositories and agent session on
 * graceful shutdown (session/sandbox-shutdown.ts), and the next beam gets its
 * id in `OPENINSPECT_RESTORE_CHECKPOINT` and restores it after cloning.
 */
export class BeamsSandboxProvider implements SandboxProvider {
  readonly name = "beams";

  readonly capabilities: SandboxProviderCapabilities = {
    supportsSandboxTimeout: supportsConfigurableSandboxTimeout(this.name),
    supportsSnapshots: false,
    supportsRestore: false,
    supportsPersistentResume: false,
    supportsExplicitStop: true,
    supportsRuntimeCheckpoint: true,
  };

  constructor(
    private readonly api: BeamsSandboxApi,
    private readonly bootstrapStore: SandboxBootstrapStore,
    private readonly config: BeamsProviderConfig,
    private readonly now: () => number = Date.now
  ) {}

  async createSandbox(config: CreateSandboxConfig): Promise<CreateSandboxResult> {
    const bootstrapUrl = `${config.controlPlaneUrl.replace(/\/+$/, "")}/sessions/${encodeURIComponent(
      config.sessionId
    )}${BOOTSTRAP_PATH_SUFFIX}`;
    const token = generateSandboxBootstrapToken();
    const launcherInput = renderBeamsLauncherInput(bootstrapUrl, token);
    const call = await this.identityForOwner(config.owner?.userId ?? null);

    // Stored before the launch: the launcher redeems it as soon as it runs.
    await this.bootstrapStore.put(
      { sandboxId: config.sandboxId, env: this.buildEnvVars(config) },
      token,
      this.now() + SANDBOX_BOOTSTRAP_TOKEN_TTL_MS
    );

    let beam: Beam;
    try {
      beam = await this.api.launchBeam(
        {
          phase: config.prebuiltImageId || this.config.basePhase,
          roles: this.config.roles,
          region: this.config.region,
        },
        undefined,
        call
      );
    } catch (error) {
      if (config.prebuiltImageId && error instanceof BeamsApiError && error.code === "not_found") {
        // Only a Phase Teleport no longer has retires the image; anything
        // else may pass, and a good prebuild must survive it.
        throw new PrebuiltImageUnavailableError(
          `Prebuilt Beams image ${config.prebuiltImageId} is gone: ${error.message}`,
          error
        );
      }
      throw classifyBeamsError("Failed to start a beam", error);
    }
    log.info("beams.beam_started", {
      session_id: config.sessionId,
      sandbox_id: config.sandboxId,
      beam: beam.uuid,
      beam_alias: beam.alias,
      // Beams run under one shared Teleport identity; this is the audit trail of who asked.
      requested_by: config.owner?.teleportUsername || config.owner?.userId || null,
      requested_by_user_id: config.owner?.userId ?? null,
    });

    try {
      await this.api.exec(
        { beam: beam.uuid, script: BEAMS_LAUNCHER_PATH, stdin: launcherInput },
        undefined,
        call
      );
    } catch (error) {
      throw await this.abandonLaunch(beam, config, error, call);
    }

    const createdAt = this.now();
    return {
      sandboxId: config.sandboxId,
      providerObjectId: beam.uuid,
      createdAt,
      lifetime: this.computeLifetime(
        config.generationCreatedAtMs ?? createdAt,
        config.timeoutSeconds,
        beam.expiresAtMs
      ),
    };
  }

  async stopSandbox(config: StopConfig): Promise<StopResult> {
    // A beam keeps nothing once removed, and it cannot be paused, so
    // preserving and destroying both remove it.
    const signal = signalUntilDeadline(config.deadlineAtMs, config.signal);
    const call = await this.identityForStop(config.sessionId);
    try {
      await this.api.removeBeam(config.providerObjectId, signal, call);
      return { success: true };
    } catch (error) {
      throw classifyBeamsError("Failed to remove beam", error);
    }
  }

  /** Removes a beam whose launcher failed; a beam that stays is the caller's to clean up. */
  private async abandonLaunch(
    beam: Beam,
    config: CreateSandboxConfig,
    cause: unknown,
    call: BeamsCallOptions | undefined
  ): Promise<SandboxProviderError> {
    const launchError = classifyBeamsError(
      "Failed to start the sandbox runtime in the beam",
      cause
    );
    try {
      await this.api.removeBeam(beam.uuid, undefined, call);
      return launchError;
    } catch (removeError) {
      log.warn("beams.abandon_failed", {
        session_id: config.sessionId,
        sandbox_id: config.sandboxId,
        beam: beam.uuid,
        error: removeError instanceof Error ? removeError : String(removeError),
      });
      return new SandboxLaunchRejectedError(launchError.message, beam.uuid, launchError);
    }
  }

  /**
   * The identity a launch runs as: the shared one (undefined), or in
   * delegated mode the owner's delegated identity, or a refusal.
   */
  private async identityForOwner(userId: string | null): Promise<BeamsCallOptions | undefined> {
    const delegation = this.config.delegation;
    if (!delegation) return undefined;
    const delegationSessionId = userId ? await delegation.delegationFor(userId) : null;
    if (!delegationSessionId) {
      throw new SandboxProviderError(BEAMS_DELEGATION_REQUIRED_MESSAGE, "permanent");
    }
    try {
      const identity = await delegation.identities.identityFor(delegationSessionId);
      return { identityFile: identity.identityFile };
    } catch (error) {
      if (error instanceof BeamsApiError && !error.isRetryable) {
        // Most often the session expired or was revoked.
        throw new SandboxProviderError(
          `${BEAMS_DELEGATION_REQUIRED_MESSAGE} (the saved one could not be used: ${error.message})`,
          "permanent",
          error
        );
      }
      throw classifyBeamsError("Failed to issue a delegated identity", error);
    }
  }

  /**
   * A stop runs as the owner's delegated identity when it can still be issued:
   * only it can remove the owner's beam. Otherwise it tries the shared
   * identity, and a beam it cannot remove ends at Teleport's expiry and the
   * launcher's lifetime backstop.
   */
  private async identityForStop(sessionId: string): Promise<BeamsCallOptions | undefined> {
    const delegation = this.config.delegation;
    if (!delegation) return undefined;
    try {
      const owner = await delegation.ownerOf(sessionId);
      return owner ? await this.identityForOwner(owner) : undefined;
    } catch (error) {
      log.warn("beams.delegated_stop_unavailable", {
        session_id: sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  private buildEnvVars(config: CreateSandboxConfig): Record<string, string> {
    const envVars = buildSandboxEnvVars(config, {
      scmIdentity: scmCloneIdentity(this.config.scmProvider),
      portPlan: resolveSandboxPortPlan({ codeServer: false, terminal: false, vnc: false }, {}),
      emitDisabledTerminalEnv: true,
    });
    Object.assign(envVars, {
      [DEFERRED_START_ENV_VAR]: "false",
      [IMAGE_BUILD_MODE_ENV_VAR]: "false",
      RESTORED_FROM_SNAPSHOT: "false",
      // A prebuilt image already ran setup.sh; the runtime syncs and skips it.
      FROM_REPO_IMAGE: config.prebuiltImageId ? "true" : "false",
    });
    if (config.prebuiltImageId) {
      envVars.REPO_IMAGE_SHA = config.prebuiltImageSha ?? "";
    }
    if (config.restoreCheckpointId) {
      envVars[RESTORE_CHECKPOINT_ENV_VAR] = config.restoreCheckpointId;
    }
    return envVars;
  }

  /**
   * The requested lifetime, or Teleport's own removal time when that comes
   * first. Must stay before the launcher's backstop (lifetime plus grace,
   * from launch; beams-infra/launcher.sh).
   */
  private computeLifetime(
    startAtMs: number,
    timeoutSeconds: number | undefined,
    beamExpiresAtMs: number | null
  ): Extract<SandboxLifetime, { kind: "finite" }> {
    const requestedExpiresAtMs =
      startAtMs + (timeoutSeconds ?? DEFAULT_SANDBOX_TIMEOUT_SECONDS) * MS_PER_SECOND;
    if (beamExpiresAtMs !== null && beamExpiresAtMs < requestedExpiresAtMs) {
      return {
        kind: "finite",
        expiresAtMs: beamExpiresAtMs,
        observedAtMs: this.now(),
        source: "provider",
      };
    }
    return {
      kind: "finite",
      expiresAtMs: requestedExpiresAtMs,
      observedAtMs: this.now(),
      source: "conservative_start_bound",
    };
  }
}

/** The launcher's stdin: two KEY=value lines, read by beams-infra/launcher.sh. */
export function renderBeamsLauncherInput(bootstrapUrl: string, token: string): string {
  for (const value of [bootstrapUrl, token]) {
    if (!BOOTSTRAP_VALUE_PATTERN.test(value)) {
      throw new SandboxProviderError("Beams bootstrap value is not launcher safe", "permanent");
    }
  }
  if (new URL(bootstrapUrl).protocol !== "https:") {
    throw new SandboxProviderError(
      "Beams sandboxes need an https:// control plane URL to receive their environment",
      "permanent"
    );
  }
  return `OPENINSPECT_BOOTSTRAP_URL=${bootstrapUrl}\nOPENINSPECT_BOOTSTRAP_TOKEN=${token}\n`;
}

/** Roles from a comma-separated setting, blanks dropped. */
export function parseBeamsRoles(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((role) => role.trim())
    .filter((role) => role.length > 0);
}

function classifyBeamsError(message: string, error: unknown): SandboxProviderError {
  if (error instanceof SandboxProviderError) return error;
  if (error instanceof BeamsApiError) {
    return new SandboxProviderError(
      `${message}: ${error.message}`,
      error.isRetryable ? "transient" : "permanent",
      error
    );
  }
  return SandboxProviderError.fromFetchError(`${message}: ${String(error)}`, error);
}

export function createBeamsProvider(
  api: BeamsSandboxApi,
  bootstrapStore: SandboxBootstrapStore,
  config: BeamsProviderConfig
): BeamsSandboxProvider {
  return new BeamsSandboxProvider(api, bootstrapStore, config);
}
