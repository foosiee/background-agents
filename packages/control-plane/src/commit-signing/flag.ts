/**
 * COMMIT_SIGNING_ENABLED: the deployment-level switch for commit signing.
 *
 * Signing is otherwise on whenever an Owner has saved a key in Settings (a
 * database row). The flag lets a deployment turn it off regardless: unset or
 * "true" keeps the setting in charge, "false" disables signing everywhere. A
 * value that is neither fails closed, as disabled.
 */
export function isCommitSigningEnabled(value: string | undefined): boolean {
  const flag = value?.trim().toLowerCase();
  if (!flag) return true;
  return flag === "true" || flag === "on" || flag === "1";
}

export const COMMIT_SIGNING_DISABLED_MESSAGE =
  "Commit signing is disabled for this deployment (COMMIT_SIGNING_ENABLED)";
