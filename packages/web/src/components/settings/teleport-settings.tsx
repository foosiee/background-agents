"use client";

import { useState } from "react";
import useSWR from "swr";
import { toast } from "sonner";
import { browserApiFetch } from "@/lib/browser-api-fetch";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

interface TeleportDelegationState {
  enabled: boolean;
  bot: string | null;
  teleportUser: string | null;
  delegation: { teleportUser: string; updatedAt: number } | null;
}

/**
 * Grants the control plane a Teleport delegation session, so Beams sandboxes
 * start as you (BEAMS_IDENTITY_MODE=delegated).
 */
export function TeleportSettings() {
  const { data, error, isLoading, mutate } = useSWR<TeleportDelegationState>(
    "/api/teleport-delegation"
  );
  const [sessionId, setSessionId] = useState("");
  const [busy, setBusy] = useState(false);

  async function save(method: "PUT" | "DELETE") {
    setBusy(true);
    try {
      const response = await browserApiFetch("/api/teleport-delegation", {
        method,
        headers: { "Content-Type": "application/json" },
        body: method === "PUT" ? JSON.stringify({ delegationSessionId: sessionId.trim() }) : "{}",
      });
      const body = (await response.json().catch(() => ({}))) as { error?: string };
      if (!response.ok) throw new Error(body.error ?? "Could not save the delegation session");
      setSessionId("");
      await mutate();
      toast.success(method === "PUT" ? "Delegation session saved" : "Delegation session removed");
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : "Could not save the delegation session");
    } finally {
      setBusy(false);
    }
  }

  const command = `tsh delegation create-session --bot=${data?.bot ?? "<bot>"} --allow-all --session-ttl=8h`;

  return (
    <section className="space-y-6">
      <div>
        <h2 className="text-lg font-medium">Teleport</h2>
        <p className="text-sm text-muted-foreground">
          Let the control plane start your Beams sandboxes as you, with your Teleport roles, for as
          long as a delegation session you grant it lasts.
        </p>
      </div>
      {isLoading && <p>Loading…</p>}
      {error && <p role="alert">Unable to load your Teleport settings.</p>}
      {data && !data.enabled && (
        <p className="text-sm text-muted-foreground">
          This deployment starts every Beams sandbox under its own identity. An operator can turn on
          delegated identities with BEAMS_IDENTITY_MODE=delegated.
        </p>
      )}
      {data?.enabled && !data.teleportUser && (
        <p className="text-sm text-muted-foreground">
          Sign in through Teleport to grant a delegation session.
        </p>
      )}
      {data?.enabled && data.teleportUser && (
        <div className="space-y-4">
          <p className="text-sm">
            {data.delegation
              ? `Sandboxes start as ${data.delegation.teleportUser}, granted ${new Date(data.delegation.updatedAt).toLocaleString()}.`
              : `No delegation session yet: sandboxes cannot start as ${data.teleportUser}.`}
          </p>
          <div className="space-y-2">
            <p className="text-sm text-muted-foreground">
              Run this with your own <code>tsh</code> login, then paste the session id it prints:
            </p>
            <pre className="overflow-x-auto rounded-md border bg-muted p-3 text-xs">{command}</pre>
          </div>
          <div className="flex gap-2">
            <Input
              aria-label="Delegation session id"
              className="flex-1"
              placeholder="72a06a16-aa59-4041-a468-21bd1fc9246c"
              value={sessionId}
              onChange={(event) => setSessionId(event.target.value)}
              disabled={busy}
            />
            <Button
              type="button"
              disabled={busy || sessionId.trim() === ""}
              onClick={() => void save("PUT")}
            >
              Save
            </Button>
            {data.delegation && (
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => void save("DELETE")}
              >
                Remove
              </Button>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
