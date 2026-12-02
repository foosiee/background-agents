import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { applyMigrations } from "./migrate";

it("admits the Pi harness on sessions and automations without losing rows", () => {
  const directory = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../../../../terraform/d1/migrations"
  );
  const baseline = mkdtempSync(join(tmpdir(), "pi-migration-"));
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("PRAGMA foreign_keys=ON");
    const files = readdirSync(directory).filter((file) => file.endsWith(".sql"));
    for (const file of files.filter((file) => file < "0113")) {
      copyFileSync(join(directory, file), join(baseline, file));
    }
    applyMigrations(db, baseline);
    db.exec(
      "INSERT INTO sessions (id, created_at, updated_at, harness) VALUES ('codex-session', 1, 1, 'codex')"
    );
    expect(() =>
      db.exec("INSERT INTO sessions (id, created_at, updated_at, harness) VALUES ('p', 1, 1, 'pi')")
    ).toThrow();

    for (const file of files.filter((file) => file >= "0113")) {
      copyFileSync(join(directory, file), join(baseline, file));
    }
    expect(applyMigrations(db, baseline)).toContain("0113_pi_harness.sql");
    expect(db.prepare("SELECT harness FROM sessions WHERE id='codex-session'").get()).toEqual({
      harness: "codex",
    });
    db.exec(
      "INSERT INTO sessions (id, created_at, updated_at, harness) VALUES ('pi-session', 1, 1, 'pi')"
    );
    db.exec("INSERT INTO sessions (id, created_at, updated_at) VALUES ('default', 1, 1)");
    expect(db.prepare("SELECT harness FROM sessions WHERE id='default'").get()).toEqual({
      harness: "opencode",
    });
    expect(() => db.exec("UPDATE sessions SET harness='unknown'")).toThrow();
    const automations = db
      .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='automations'")
      .get() as { sql: string };
    expect(automations.sql).toContain("CHECK (harness IN ('opencode', 'claude', 'codex', 'pi'))");
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    db.close();
    rmSync(baseline, { recursive: true, force: true });
  }
});
