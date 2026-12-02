import type { SqlDatabase } from "./sql-database";

export interface TeleportDelegation {
  readonly delegationSessionId: string;
  /** The Teleport user the delegation session acts for, checked when it was saved. */
  readonly teleportUser: string;
  readonly updatedAt: number;
}

interface TeleportDelegationRow {
  delegation_session_id: string;
  teleport_user: string;
  updated_at: number;
}

/** Each person's Teleport delegation session for Beams sandboxes (one per user). */
export class TeleportDelegationStore {
  constructor(private readonly db: SqlDatabase) {}

  async get(userId: string): Promise<TeleportDelegation | null> {
    const row = await this.db
      .prepare(
        "SELECT delegation_session_id, teleport_user, updated_at FROM user_teleport_delegations WHERE user_id = ?"
      )
      .bind(userId)
      .first<TeleportDelegationRow>();
    return row
      ? {
          delegationSessionId: row.delegation_session_id,
          teleportUser: row.teleport_user,
          updatedAt: row.updated_at,
        }
      : null;
  }

  /**
   * The newest delegation session saved for a Teleport user. Saving checks
   * that the session acts for the Teleport user the person signed in as.
   */
  async findDelegationSessionForTeleportUser(teleportUser: string): Promise<string | null> {
    const row = await this.db
      .prepare(
        "SELECT delegation_session_id FROM user_teleport_delegations WHERE lower(teleport_user) = lower(?) ORDER BY updated_at DESC LIMIT 1"
      )
      .bind(teleportUser)
      .first<{ delegation_session_id: string }>();
    return row?.delegation_session_id ?? null;
  }

  async set(
    userId: string,
    delegation: Omit<TeleportDelegation, "updatedAt">,
    now: number = Date.now()
  ): Promise<TeleportDelegation> {
    await this.db
      .prepare(
        `INSERT INTO user_teleport_delegations (user_id, delegation_session_id, teleport_user, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           delegation_session_id = excluded.delegation_session_id,
           teleport_user = excluded.teleport_user,
           updated_at = excluded.updated_at`
      )
      .bind(userId, delegation.delegationSessionId, delegation.teleportUser, now)
      .run();
    return { ...delegation, updatedAt: now };
  }

  async delete(userId: string): Promise<void> {
    await this.db
      .prepare("DELETE FROM user_teleport_delegations WHERE user_id = ?")
      .bind(userId)
      .run();
  }
}
