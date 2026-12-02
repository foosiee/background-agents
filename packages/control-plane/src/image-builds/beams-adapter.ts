/**
 * Teleport Beams adapter for provider-session image builds.
 *
 * A Beams image is a Phase snapshot. Each build forks the deployment's base
 * Phase into a Phase of its own, named from the build id (beamsImagePhaseName),
 * and opens a build beam for it. The launcher in that beam receives the build
 * environment on stdin, keeps it outside `/home` (which no snapshot saves) and
 * starts the runtime in image-build mode. The runtime clones into
 * `~/workspace`, runs each `.openinspect/setup.sh`, reports over the callback
 * and idles. Finalization stops it, clears what the run left in `/home` and
 * takes the final snapshot, which ends the build; the image is
 * `<phase>@<digest>`, the form `tsh beams add --phase` takes.
 *
 * Because the Phase name follows from the build id, cleanup never depends on
 * a response that may have been lost: a failed build deletes the Phase by
 * name, whatever it holds, and a superseded image deletes the Phase its
 * reference names.
 */

import { bytesToHex } from "@open-inspect/shared/auth";
import { createLogger } from "../logger";
import { BeamsApiError, type BeamsSandboxApi, type PhaseBuild } from "../sandbox/beams-api";
import { SandboxProviderError } from "../sandbox/provider";
import {
  BEAMS_FINALIZE_IMAGE_PATH,
  BEAMS_IMAGE_BUILD_LAUNCHER_COMMAND,
} from "../sandbox/providers/beams-provider";
import {
  buildImageBuildCallbackEnv,
  buildImageBuildEnvVars,
  DEFERRED_START_ENV_VAR,
  IMAGE_BUILD_EXECUTION_TIMEOUT_ENV_KEY,
  IMAGE_BUILD_MODE_ENV_VAR,
  scmCloneIdentity,
} from "../sandbox/sandbox-env";
import type { SourceControlProviderName } from "../source-control";
import { ImageBuildFinalizationAttemptError } from "./finalization-error";
import type { ImageBuildProviderImageRef } from "./model";
import { resolveImageBuildProviderSessionTimeoutSeconds } from "./timeouts";
import type {
  CompletedImageBuildInput,
  DeleteImageInput,
  FailedImageBuildInput,
  FinalizeImageBuildInput,
  ImageBuildAdapter,
  ImageBuildPlan,
  ImageBuildStartCallbacks,
} from "./types";

const log = createLogger("image-builds:beams");

const MS_PER_SECOND = 1000;

/** Every image Phase this adapter creates starts with it; it deletes no other Phase. */
export const BEAMS_IMAGE_PHASE_PREFIX = "oi-img-";
const BEAMS_IMAGE_PHASE_SLUG_MAX_CHARS = 24;
const BEAMS_IMAGE_PHASE_DIGEST_CHARS = 16;

export interface BeamsImageBuildConfig {
  scmProvider: SourceControlProviderName;
  /** Distinguishes this deployment's image Phases from another's on the same cluster. */
  deploymentName: string;
  /** The Phase builds fork. Needed to start a build, not to finish or reclaim one. */
  basePhase?: string;
  roles: readonly string[];
  region?: string;
}

export class BeamsImageBuildAdapter implements ImageBuildAdapter {
  constructor(
    private readonly api: BeamsSandboxApi,
    private readonly config: BeamsImageBuildConfig
  ) {}

  /**
   * Fork the base Phase, bind the build beam, then launch the runtime in it.
   * Until the bind the Phase is this call's, and a failure here deletes it;
   * from the bind on the workflow decides, through cleanupFailedBuild.
   */
  async startBuild(plan: ImageBuildPlan, callbacks: ImageBuildStartCallbacks): Promise<void> {
    const basePhase = this.requireBasePhase();
    const phase = await beamsImagePhaseName(this.config.deploymentName, plan.buildId);

    let build: PhaseBuild;
    try {
      build = await this.api.startPhaseBuild({
        phase,
        forkFrom: basePhase,
        roles: this.config.roles,
        region: this.config.region,
      });
    } catch (error) {
      // The fork may have recorded the Phase before the build failed to open.
      await this.removePhaseQuietly(phase, plan.buildId);
      throw classifyBeamsBuildError("Failed to start a Beams image build", error);
    }

    try {
      await callbacks.bindProviderSession(build.buildBeam);
    } catch (error) {
      await this.removeBuildQuietly(build, plan.buildId);
      throw error;
    }

    try {
      await this.api.exec({
        beam: build.buildBeam,
        script: BEAMS_IMAGE_BUILD_LAUNCHER_COMMAND,
        stdin: JSON.stringify({
          sandboxId: buildSandboxId(plan),
          env: this.buildEnv(plan, build.buildBeam),
        }),
      });
    } catch (error) {
      throw classifyBeamsBuildError("Failed to start the image build runtime in the beam", error);
    }
    log.info("beams.image_build_triggered", {
      build_id: plan.buildId,
      scope_kind: plan.scope.kind,
      scope_id: plan.scope.id,
      phase,
      beam: build.buildBeam,
      request_id: plan.correlation.request_id,
      trace_id: plan.correlation.trace_id,
    });
  }

  async finalizeSuccessfulBuild(
    input: FinalizeImageBuildInput
  ): Promise<ImageBuildProviderImageRef> {
    const phase = await beamsImagePhaseName(this.config.deploymentName, input.buildId);
    let digest: string;
    try {
      digest = await this.api.finalizePhaseBuild(
        { beam: input.providerSessionId, script: BEAMS_FINALIZE_IMAGE_PATH },
        input.signal
      );
    } catch (error) {
      // A retry is safe even if this attempt's snapshot landed: the Phase is
      // the build's by name, and a build that fails deletes it whole.
      if (error instanceof BeamsApiError && error.isRetryable) {
        throw new ImageBuildFinalizationAttemptError(error.message, "definitely_not_created", {
          cause: error,
        });
      }
      throw error;
    }
    return { providerImageId: `${phase}@${digest}`, providerSessionId: input.providerSessionId };
  }

  async cleanupCompletedBuild(input: CompletedImageBuildInput): Promise<void> {
    // The final snapshot ended the build beam; this removes one that lingers.
    await this.api.removeBeam(input.providerSessionId, input.signal);
  }

  async cleanupFailedBuild(input: FailedImageBuildInput): Promise<void> {
    await this.api.removeBeam(input.providerSessionId, input.signal);
    await this.api.removePhase(
      await beamsImagePhaseName(this.config.deploymentName, input.buildId),
      input.signal
    );
  }

  async deleteImage(input: DeleteImageInput): Promise<void> {
    await this.api.removePhase(
      imagePhaseFromReference(input.image.providerImageId, this.config.basePhase),
      input.signal
    );
  }

  private buildEnv(plan: ImageBuildPlan, buildBeam: string): Record<string, string> {
    const envVars = buildImageBuildEnvVars({
      sandboxId: buildSandboxId(plan),
      repositories: plan.repositories,
      scmIdentity: scmCloneIdentity(this.config.scmProvider),
      cloneToken: plan.cloneAuth.type === "credential_helper" ? plan.cloneAuth.token : undefined,
      baseEnvVars: plan.userEnvVars,
    });
    const providerSessionTimeoutSeconds = resolveImageBuildProviderSessionTimeoutSeconds(
      plan.buildTimeoutMs
    );
    // Stated last, so a scope secret can neither redirect the callback nor
    // reshape how the build boots.
    Object.assign(envVars, {
      [IMAGE_BUILD_EXECUTION_TIMEOUT_ENV_KEY]: String(
        Math.ceil(plan.buildTimeoutMs / MS_PER_SECOND)
      ),
      // The launcher's backstop stops the runtime after this, plus grace.
      SANDBOX_TIMEOUT_SECONDS: String(providerSessionTimeoutSeconds),
      ...buildImageBuildCallbackEnv({
        buildId: plan.buildId,
        callbackUrl: plan.callbackUrl,
        failureCallbackUrl: plan.failureCallbackUrl,
        token: plan.callbackToken,
        providerSessionId: buildBeam,
      }),
      [IMAGE_BUILD_MODE_ENV_VAR]: "true",
      [DEFERRED_START_ENV_VAR]: "false",
      RESTORED_FROM_SNAPSHOT: "false",
      FROM_REPO_IMAGE: "false",
    });
    return envVars;
  }

  private requireBasePhase(): string {
    if (!this.config.basePhase) {
      throw new SandboxProviderError(
        "BEAMS_BASE_PHASE is required to start a Beams image build",
        "permanent"
      );
    }
    return this.config.basePhase;
  }

  private async removeBuildQuietly(build: PhaseBuild, buildId: string): Promise<void> {
    try {
      await this.api.removeBeam(build.buildBeam);
    } catch (error) {
      log.warn("beams.image_build_beam_cleanup_failed", {
        build_id: buildId,
        beam: build.buildBeam,
        error: error instanceof Error ? error : String(error),
      });
    }
    await this.removePhaseQuietly(build.phase, buildId);
  }

  private async removePhaseQuietly(phase: string, buildId: string): Promise<void> {
    try {
      await this.api.removePhase(phase);
    } catch (error) {
      log.warn("beams.image_build_phase_cleanup_failed", {
        build_id: buildId,
        phase,
        error: error instanceof Error ? error : String(error),
      });
    }
  }
}

/**
 * The Phase a build's image lives in: fixed by the deployment and the build
 * id, so cleanup can always find it, and distinct across deployments that
 * share a cluster. The build id's own text leads so `tsh phase ls` shows
 * which build a Phase belongs to.
 */
export async function beamsImagePhaseName(
  deploymentName: string,
  buildId: string
): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${deploymentName}:${buildId}`)
  );
  const slug = buildId
    .toLowerCase()
    .replace(/^imgb-/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, BEAMS_IMAGE_PHASE_SLUG_MAX_CHARS)
    .replace(/^-+|-+$/g, "");
  const digestHex = bytesToHex(new Uint8Array(digest)).slice(0, BEAMS_IMAGE_PHASE_DIGEST_CHARS);
  return `${BEAMS_IMAGE_PHASE_PREFIX}${slug ? `${slug}-` : ""}${digestHex}`;
}

/**
 * The Phase an image reference (`<phase>@<digest>`) names. Refuses anything
 * this adapter did not create, the base Phase above all: deleting it would
 * stop every session from starting.
 */
export function imagePhaseFromReference(providerImageId: string, basePhase?: string): string {
  const phase = providerImageId.split("@", 1)[0];
  const baseName = basePhase?.split("@", 1)[0];
  if (!phase.startsWith(BEAMS_IMAGE_PHASE_PREFIX) || phase === baseName) {
    throw new SandboxProviderError(
      `Refusing to delete Phase "${phase}": it is not a Beams image Phase`,
      "permanent"
    );
  }
  return phase;
}

/** The logical sandbox id a build reports as, in imageBuildSandboxIdentity's shape. */
function buildSandboxId(plan: ImageBuildPlan): string {
  return `build-env-${plan.scope.id}`;
}

function classifyBeamsBuildError(message: string, error: unknown): SandboxProviderError {
  if (error instanceof SandboxProviderError) return error;
  if (error instanceof BeamsApiError) {
    const detail =
      error.code === "quota"
        ? `${error.message}. Teleport keeps at most 100 Phases per cluster; ` +
          "delete unused Phases or ask Teleport to raise the limit"
        : error.message;
    return new SandboxProviderError(
      `${message}: ${detail}`,
      error.isRetryable ? "transient" : "permanent",
      error
    );
  }
  return SandboxProviderError.fromFetchError(`${message}: ${String(error)}`, error);
}
