/**
 * The Node host's process entry: configuration from the environment, the
 * host started, and the process signals turned into an orderly shutdown.
 * Everything else is `host.ts`, so a test can boot the host in-process.
 */

import { createLogger, parseLogLevel } from "../logger";
import { readEnvConfig, readNodeHostSettings } from "./config";
import { startNodeHost } from "./host";
import { createS3ObjectStorage, readS3ObjectStorageConfig } from "./s3-object-storage";
import { createBeamsTshApi, DEFAULT_BEAMS_TSH_PATH } from "./beams-tsh-api";
import { createBeamsIdentityBroker, DEFAULT_TBOT_PATH } from "./beams-identity-broker";
import path from "node:path";
import { createEc2SandboxApi } from "./ec2-sandbox-api";
import { resolveSandboxBackendName } from "../sandbox/provider-name";

/** Past the drain budget, how much longer the process gets before it is forced down. */
const FORCE_EXIT_GRACE_MS = 5_000;

const log = createLogger("node-main", {}, parseLogLevel(process.env.LOG_LEVEL));

function requireEc2SandboxRegion(region: string | undefined): string {
  if (!region?.trim()) throw new Error("EC2_SANDBOX_REGION is required when SANDBOX_PROVIDER=ec2");
  return region.trim();
}

function requireSetting(value: string | undefined, name: string, when: string): string {
  const trimmed = value?.trim();
  if (!trimmed) throw new Error(`${name} is required when ${when}`);
  return trimmed;
}

async function main(): Promise<void> {
  const settings = readNodeHostSettings(process.env);
  const config = readEnvConfig(process.env);
  const objectStorage = createS3ObjectStorage(readS3ObjectStorageConfig(process.env));
  const backend = resolveSandboxBackendName(config.SANDBOX_PROVIDER);
  const ec2Sandboxes =
    backend === "ec2"
      ? createEc2SandboxApi(requireEc2SandboxRegion(config.EC2_SANDBOX_REGION))
      : undefined;
  const beamsSandboxes =
    backend === "beams"
      ? createBeamsTshApi({
          tshPath: config.BEAMS_TSH_PATH?.trim() || DEFAULT_BEAMS_TSH_PATH,
          identityFile: config.BEAMS_IDENTITY_FILE?.trim() || undefined,
          proxy: config.BEAMS_PROXY?.trim() || undefined,
        })
      : undefined;
  const beamsDelegatedIdentities =
    backend === "beams" && config.BEAMS_IDENTITY_MODE?.trim() === "delegated"
      ? createBeamsIdentityBroker({
          tbotPath: config.BEAMS_TBOT_PATH?.trim() || DEFAULT_TBOT_PATH,
          proxy: requireSetting(config.BEAMS_PROXY, "BEAMS_PROXY", "BEAMS_IDENTITY_MODE=delegated"),
          storageDir: requireSetting(
            config.BEAMS_TBOT_STORAGE,
            "BEAMS_TBOT_STORAGE",
            "BEAMS_IDENTITY_MODE=delegated"
          ),
          joinMethod: config.BEAMS_TBOT_JOIN_METHOD?.trim() || "token",
          token: config.BEAMS_TBOT_TOKEN?.trim() || undefined,
          outputRoot: path.join(settings.dataDir, "beams-identities"),
        })
      : undefined;
  const host = await startNodeHost({
    config,
    settings,
    objectStorage,
    ec2Sandboxes,
    beamsSandboxes,
    beamsDelegatedIdentities,
  });

  const stop = (signal: NodeJS.Signals): void => {
    log.info("node_host.signal", { event: "node_host.signal", signal });
    // Unreferenced, so it never holds the process open: a clean shutdown
    // exits on its own, and one whose abandoned work keeps the event loop
    // alive is forced down here.
    setTimeout(() => {
      log.error("node_host.shutdown_forced", {
        event: "node_host.shutdown_forced",
        timeout_ms: settings.shutdownTimeoutMs + FORCE_EXIT_GRACE_MS,
      });
      process.exit(1);
    }, settings.shutdownTimeoutMs + FORCE_EXIT_GRACE_MS).unref();
    host.shutdown().catch((error: unknown) => {
      log.error("node_host.shutdown_failed", {
        event: "node_host.shutdown_failed",
        error: error instanceof Error ? error : String(error),
      });
      process.exitCode = 1;
    });
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

main().catch((error: unknown) => {
  log.error("node_host.boot_failed", {
    event: "node_host.boot_failed",
    error: error instanceof Error ? error : String(error),
  });
  process.exit(1);
});
