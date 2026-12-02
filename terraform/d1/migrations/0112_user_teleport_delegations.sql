-- A person's Teleport delegation session, granted to the control plane's bot
-- so Beams sandboxes can start as that person (BEAMS_IDENTITY_MODE=delegated).
-- The id alone lets the bot act for whoever created it, so it is saved only
-- after the control plane has minted an identity from it and checked that it
-- acts for this user's Teleport identity (teleport_user).
CREATE TABLE user_teleport_delegations (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  delegation_session_id TEXT NOT NULL,
  teleport_user TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
