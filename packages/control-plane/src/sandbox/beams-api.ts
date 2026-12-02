/**
 * Teleport Beams control for the `beams` sandbox provider.
 *
 * A beam is a Teleport micro-VM that lives at most 11 hours. The Node host
 * implements this interface by running `tsh` (src/node/beams-tsh-api.ts), so
 * login, MFA, Machine ID identities and delegated roles behave exactly as they
 * do on the command line.
 */

/** A beam as `tsh beams add/ls -f json` reports it. */
export interface Beam {
  /** Stable identifier; every later call addresses the beam by it. */
  uuid: string;
  /** Human alias, such as "brave-otter". */
  alias: string;
  /** When Teleport will remove the beam, if reported. */
  expiresAtMs: number | null;
  region: string | null;
}

export interface BeamLaunchRequest {
  /** Phase name or `<parent>@<digest>` the beam starts from. */
  phase: string;
  /** Roles delegated to the beam; empty means the identity's own. */
  roles: readonly string[];
  region?: string;
}

export interface BeamExecRequest {
  beam: string;
  /** Shell script run with `sh -lc` as the beam's login user. */
  script: string;
  /** Written to the script's stdin; never part of the command line. */
  stdin?: string;
}

export interface PhaseBuildRequest {
  /** Name of the new Phase. */
  phase: string;
  /** Phase name or `<parent>@<digest>` whose `/home` the build starts from. */
  forkFrom: string;
  /** Roles delegated to the build beam; empty means the identity's own. */
  roles: readonly string[];
  region?: string;
}

/** A Phase whose build beam is open. */
export interface PhaseBuild {
  phase: string;
  /** The build beam's id; exec into it to install, then snapshot from inside it. */
  buildBeam: string;
}

export type BeamsApiErrorCode =
  /** The beam (or Phase) does not exist. */
  | "not_found"
  /** A Teleport limit refused the call: beams per region, beams per minute, Phases. */
  | "quota"
  /** Teleport asked for a retry, or tsh could not reach it. */
  | "transient"
  /** Anything else, including a missing or expired login. */
  | "failed";

export class BeamsApiError extends Error {
  constructor(
    message: string,
    readonly code: BeamsApiErrorCode,
    cause?: unknown
  ) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "BeamsApiError";
  }

  get isRetryable(): boolean {
    return this.code === "transient";
  }
}

/** Per-call options shared by every Beams call. */
export interface BeamsCallOptions {
  /**
   * Identity file to run this call as (`tsh -i`), in place of the configured
   * one; set when a beam starts as the person who asked (delegated mode).
   */
  identityFile?: string;
}

/** An identity acting for the person who created a Teleport delegation session. */
export interface DelegatedBeamsIdentity {
  identityFile: string;
  /** The Teleport user the identity acts for. */
  teleportUser: string;
  expiresAtMs: number;
  /**
   * The identity's OpenSSH user certificate line. Teleport puts the person's
   * GitHub identity from `tsh git login` in its extensions.
   */
  sshCertificate?: string;
}

/**
 * Turns a person's delegation session into an identity the control plane's
 * bot can run `tsh` with (src/node/beams-identity-broker.ts, Node host only).
 */
export interface BeamsDelegatedIdentities {
  identityFor(delegationSessionId: string, signal?: AbortSignal): Promise<DelegatedBeamsIdentity>;
}

export interface BeamsSandboxApi {
  launchBeam(
    request: BeamLaunchRequest,
    signal?: AbortSignal,
    options?: BeamsCallOptions
  ): Promise<Beam>;
  /** The beam, or null when Teleport no longer knows it. */
  describeBeam(
    beam: string,
    signal?: AbortSignal,
    options?: BeamsCallOptions
  ): Promise<Beam | null>;
  /** Removing a beam that is already gone succeeds. */
  removeBeam(beam: string, signal?: AbortSignal, options?: BeamsCallOptions): Promise<void>;
  /** Runs a script in the beam and returns its stdout. */
  exec(request: BeamExecRequest, signal?: AbortSignal, options?: BeamsCallOptions): Promise<string>;
  /**
   * Publishes the beam's HTTP service on port 8080 (the only port Teleport
   * publishes) as a Teleport application, and returns its URL. Teleport's
   * proxy authenticates every request; the beam's owner can open it.
   */
  publishBeam(beam: string, signal?: AbortSignal, options?: BeamsCallOptions): Promise<string>;
  /** Creates a Phase forked from another and opens a build beam for it. */
  startPhaseBuild(request: PhaseBuildRequest, signal?: AbortSignal): Promise<PhaseBuild>;
  /**
   * Runs a script in a build beam that ends with
   * `tsh phase snapshot --format=json --final` and returns the snapshot's
   * digest (`sha256:…`). The final snapshot ends the build and the beam.
   */
  finalizePhaseBuild(request: BeamExecRequest, signal?: AbortSignal): Promise<string>;
  /** Deleting a Phase that is already gone succeeds. */
  removePhase(phase: string, signal?: AbortSignal): Promise<void>;
}
