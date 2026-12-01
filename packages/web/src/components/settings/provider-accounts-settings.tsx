"use client";

import { useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import {
  getModelProvider,
  isProviderConnected,
  type ModelProviderConnectionStatus,
  type ModelProviderId,
} from "@open-inspect/shared/model-providers";
import {
  modelProviderAccountReconnectMethod,
  STATIC_CREDENTIAL_PROVIDER_IDS,
  SUBSCRIPTION_PROVIDER_DISPLAY_METADATA,
  type ModelProviderAccount,
  type SubscriptionProviderId,
} from "@open-inspect/shared/types/provider-accounts";
import {
  archiveProviderAccount,
  connectProviderAccount,
  reconnectProviderAccount,
  renameProviderAccount,
  runProviderAccountAction,
  setProviderAccountDefault,
  useLegacyProviderCredentials,
  useProviderAccounts,
  type LegacyProviderKeyLocation,
} from "@/hooks/use-provider-accounts";
import {
  removeProviderApiKey,
  useModelProviders,
  verifyProviderApiKey,
} from "@/hooks/use-model-providers";
import { ProviderApiKeyDialog } from "@/components/settings/provider-api-key-dialog";
import {
  ProviderDeviceAuthorizationDialog,
  type ProviderDeviceAuthorizationTarget,
} from "@/components/settings/provider-device-authorization-dialog";
import {
  ANTHROPIC_CREDENTIAL_ROTATION_WARNING,
  ProviderAuthorizationCodeDialog,
  type ProviderAuthorizationCodeTarget,
} from "@/components/settings/provider-authorization-code-dialog";
import { getHarnessesForProvider, getHarnessLabel } from "@open-inspect/shared/harnesses";
import { formatRelativeTime } from "@/lib/time";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ErrorBanner } from "@/components/ui/error-banner";
import { KeyIcon, MoreIcon, PencilIcon, PlusIcon } from "@/components/ui/icons";
import { SubscriptionProviderIcon } from "@/components/subscription-provider-icon";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useCurrentUserAuthorization } from "@/hooks/use-current-user-authorization";

type Confirm = { account: ModelProviderAccount; action: "disable" | "archive" } | null;
type Connection =
  | { kind: "device"; target: ProviderDeviceAuthorizationTarget }
  | { kind: "authorization-code"; target: ProviderAuthorizationCodeTarget }
  | { kind: "legacy-xai"; account: ModelProviderAccount };

type ConnectionStrategy = {
  add: () => Connection;
  reconnect: (account: ModelProviderAccount) => Connection;
};

const CONNECTION_STRATEGIES: Record<SubscriptionProviderId, ConnectionStrategy> = {
  openai: {
    add: () => ({ kind: "device", target: { provider: "openai", operation: "create" } }),
    reconnect: (account) => ({
      kind: "device",
      target: {
        provider: "openai",
        operation: "reconnect",
        providerAccountId: account.id,
        displayName: account.displayName,
      },
    }),
  },
  xai: {
    add: () => ({ kind: "device", target: { provider: "xai", operation: "create" } }),
    reconnect: (account) =>
      modelProviderAccountReconnectMethod(account) === "device_authorization"
        ? {
            kind: "device",
            target: {
              provider: "xai",
              operation: "reconnect",
              providerAccountId: account.id,
              displayName: account.displayName,
            },
          }
        : { kind: "legacy-xai", account },
  },
  anthropic: {
    add: () => ({
      kind: "authorization-code",
      target: { provider: "anthropic", operation: "create" },
    }),
    reconnect: (account) => ({
      kind: "authorization-code",
      target: {
        provider: "anthropic",
        operation: "reconnect",
        providerAccountId: account.id,
        displayName: account.displayName,
        externalAccountId: account.externalAccountId,
      },
    }),
  },
};

function connectionKey(
  target: ProviderDeviceAuthorizationTarget | ProviderAuthorizationCodeTarget
) {
  return target.operation === "create"
    ? `${target.provider}:create`
    : `${target.provider}:reconnect:${target.providerAccountId}`;
}

/** Static credentials (a Claude setup token) cannot be verified against the provider. */
function supportsVerify(provider: SubscriptionProviderId) {
  return !STATIC_CREDENTIAL_PROVIDER_IDS.includes(provider);
}

function dateLabel(timestamp: number | null) {
  return timestamp ? new Date(timestamp).toLocaleString() : "Never";
}

function relativeDateLabel(timestamp: number | null) {
  if (!timestamp) return "Never";
  const relative = formatRelativeTime(timestamp);
  return relative === "now" ? relative : `${relative} ago`;
}

function accountStatusLabel(status: ModelProviderAccount["status"]) {
  if (status === "reconnect_required") return "Reconnect required";
  if (status === "disabled") return "Disabled";
  return "Ready";
}

type DetailPart = { label: string; title?: string };

/**
 * Identifying details from the account list. The API returns the creator only
 * as an opaque actor id, so "connected by" is not shown.
 */
function accountDetailParts(account: ModelProviderAccount): DetailPart[] {
  const parts: DetailPart[] = [];
  parts.push({
    label: `Connected ${new Date(account.createdAt).toLocaleDateString()}`,
    title: dateLabel(account.createdAt),
  });
  if (account.lastUsedAt) {
    parts.push({
      label: `last used ${relativeDateLabel(account.lastUsedAt)}`,
      title: dateLabel(account.lastUsedAt),
    });
  }
  if (account.lastVerifiedAt) {
    parts.push({
      label: `verified ${relativeDateLabel(account.lastVerifiedAt)}`,
      title: dateLabel(account.lastVerifiedAt),
    });
  }
  if (account.externalAccountId) {
    parts.push({
      label: `acct …${account.externalAccountId.slice(-4)}`,
      title: account.externalAccountId,
    });
  }
  return parts;
}

function ExternalLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
    >
      {children} <span aria-hidden="true">↗</span>
    </a>
  );
}

function InlineAccountName({
  account,
  canManage,
  saving,
  onRename,
}: {
  account: ModelProviderAccount;
  canManage: boolean;
  saving: boolean;
  onRename: (displayName: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(account.displayName);

  function commit() {
    const next = draft.trim();
    setEditing(false);
    if (next && next !== account.displayName) onRename(next);
  }

  if (editing) {
    return (
      <Input
        autoFocus
        aria-label={`Name for ${account.displayName}`}
        className="h-7 w-48"
        maxLength={100}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") commit();
          if (event.key === "Escape") setEditing(false);
        }}
        onBlur={() => setEditing(false)}
      />
    );
  }
  return (
    <>
      <span className="font-medium text-foreground">{account.displayName}</span>
      {canManage && (
        <Button
          size="icon"
          variant="subtle"
          className="size-6"
          aria-label={`Rename ${account.displayName}`}
          disabled={saving}
          onClick={() => {
            setDraft(account.displayName);
            setEditing(true);
          }}
        >
          <PencilIcon className="size-3.5" />
        </Button>
      )}
    </>
  );
}

function legacyKeyLocationLabel(location: LegacyProviderKeyLocation): string {
  if (location.scope === "global") return `Global: ${location.key}`;
  if (location.scope === "repository") {
    return `Repository ${location.repository} (${location.scopeId}): ${location.key}`;
  }
  return `Environment ${location.scopeId}: ${location.key}`;
}

function connectionToastMessage(
  provider: SubscriptionProviderId,
  reconnectedExisting: boolean,
  operation: "create" | "reconnect"
): string {
  if (!reconnectedExisting) {
    return `${SUBSCRIPTION_PROVIDER_DISPLAY_METADATA[provider].subscriptionName} account connected`;
  }
  return operation === "reconnect"
    ? "Account reconnected"
    : `Existing ${SUBSCRIPTION_PROVIDER_DISPLAY_METADATA[provider].subscriptionName} account reconnected`;
}

function LegacyReconnectForm({
  account,
  saving,
  onSave,
  onCancel,
}: {
  account: ModelProviderAccount;
  saving: boolean;
  onSave: (refreshToken: string) => void;
  onCancel: () => void;
}) {
  const [refreshToken, setRefreshToken] = useState("");

  return (
    <div className="space-y-3 rounded-md border border-border-muted p-4">
      <h3 className="font-medium">Reconnect {account.displayName}</h3>
      <p className="text-xs text-muted-foreground">
        This legacy account predates device authorization. Enter a fresh xAI refresh token once; new
        SuperGrok accounts connect through xAI directly.
      </p>
      <div>
        <Label htmlFor="provider-refresh-token">Refresh token</Label>
        <Input
          id="provider-refresh-token"
          type="password"
          autoComplete="off"
          value={refreshToken}
          onChange={(event) => setRefreshToken(event.target.value)}
        />
      </div>
      <div className="flex gap-2">
        <Button size="sm" disabled={saving || !refreshToken} onClick={() => onSave(refreshToken)}>
          Save
        </Button>
        <Button size="sm" variant="subtle" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

/**
 * Displays provider accounts while restricting connection and account-management actions by permission.
 */
export function ProviderAccountsSettings() {
  const { hasPermission } = useCurrentUserAuthorization();
  const canManage = hasPermission("provider_accounts.manage");
  const { providers, accounts, defaults, loading, error, refresh } = useProviderAccounts();
  const {
    providers: statuses,
    loading: statusesLoading,
    error: statusesError,
    refresh: refreshStatuses,
  } = useModelProviders();
  const legacyCredentials = useLegacyProviderCredentials();
  const [apiKeyDialog, setApiKeyDialog] = useState<ModelProviderId | null>(null);
  const [removeApiKey, setRemoveApiKey] = useState<ModelProviderId | null>(null);
  const [connection, setConnection] = useState<Connection | null>(null);
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [saving, setSaving] = useState(false);
  const operationInFlightRef = useRef(false);

  async function run(operation: () => Promise<unknown>, success: string) {
    if (operationInFlightRef.current) return;
    operationInFlightRef.current = true;
    setSaving(true);
    try {
      await operation();
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "Provider account request failed");
      return;
    } finally {
      operationInFlightRef.current = false;
      setSaving(false);
    }
    // The write is durable once the request succeeds, so the form closes
    // before the list refreshes: a refresh failure must not leave a form that
    // would repeat the write (an identity-less setup-token account has no
    // uniqueness backstop).
    setConnection(null);
    setConfirm(null);
    toast.success(success);
    try {
      await Promise.all([refresh(), refreshStatuses()]);
    } catch {
      toast.error("Saved, but the account list could not be refreshed. Reload the page to see it.");
    }
  }

  function beginConnection(next: Connection) {
    if (!operationInFlightRef.current) setConnection(next);
  }

  function beginConfirmation(next: Exclude<Confirm, null>) {
    if (!operationInFlightRef.current) setConfirm(next);
  }

  function renderAccount(account: ModelProviderAccount) {
    const providerDefault = defaults.find((item) => item.provider === account.provider);
    const isDefault = providerDefault?.providerAccountId === account.id;
    const isDefaultForAutomation =
      isDefault && providerDefault.unattendedMode === "provider_account";
    const externalAccountId = account.externalAccountId;
    const manageUrl = getModelProvider(account.provider)?.subscription?.manageUrl;
    return (
      <div key={account.id} className="p-4">
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-3">
            <div className="flex size-10 shrink-0 items-center justify-center text-foreground">
              <SubscriptionProviderIcon
                provider={account.provider}
                className="size-6 text-primary"
              />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <InlineAccountName
                  account={account}
                  canManage={canManage}
                  saving={saving}
                  onRename={(displayName) =>
                    void run(
                      () => renameProviderAccount(account.id, displayName),
                      "Account renamed"
                    )
                  }
                />
                {manageUrl && <ExternalLink href={manageUrl}>Manage subscription</ExternalLink>}
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-1.5">
                <span
                  className={`rounded px-1.5 py-0.5 text-xs ${
                    account.status === "active"
                      ? "bg-success-muted text-success"
                      : account.status === "reconnect_required"
                        ? "bg-warning-muted text-warning"
                        : "bg-muted text-muted-foreground"
                  }`}
                >
                  {accountStatusLabel(account.status)}
                </span>
                {isDefaultForAutomation && (
                  <span className="rounded bg-primary/10 px-1.5 py-0.5 text-xs text-primary">
                    Default
                  </span>
                )}
              </div>
              <p className="mt-2 flex flex-wrap gap-x-1.5 text-xs text-muted-foreground">
                {accountDetailParts(account).map((part, index) => (
                  <span key={part.label} className="whitespace-nowrap" title={part.title}>
                    {index > 0 && <span aria-hidden="true">· </span>}
                    {part.label}
                  </span>
                ))}
              </p>
            </div>
          </div>
          {canManage && (
            <div className="flex shrink-0 items-center gap-1.5">
              {account.status === "reconnect_required" && (
                <Button
                  size="xs"
                  disabled={saving}
                  onClick={() =>
                    beginConnection(CONNECTION_STRATEGIES[account.provider].reconnect(account))
                  }
                >
                  Reconnect
                </Button>
              )}
              {account.status === "disabled" && (
                <Button
                  size="xs"
                  disabled={saving}
                  onClick={() =>
                    void run(
                      () => runProviderAccountAction(account.id, "enable"),
                      "Account enabled"
                    )
                  }
                >
                  Enable
                </Button>
              )}
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    size="icon"
                    variant="subtle"
                    className="size-7"
                    aria-label={`More actions for ${account.displayName}`}
                    disabled={saving}
                  >
                    <MoreIcon className="size-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {account.status !== "reconnect_required" && (
                    <DropdownMenuItem
                      disabled={saving}
                      onSelect={() =>
                        beginConnection(CONNECTION_STRATEGIES[account.provider].reconnect(account))
                      }
                    >
                      Reconnect
                    </DropdownMenuItem>
                  )}
                  {supportsVerify(account.provider) && (
                    <DropdownMenuItem
                      disabled={saving || account.status !== "active"}
                      onSelect={() =>
                        void run(
                          () => runProviderAccountAction(account.id, "verify"),
                          "Account verified"
                        )
                      }
                    >
                      Verify
                    </DropdownMenuItem>
                  )}
                  {account.status === "active" && !isDefaultForAutomation && (
                    <DropdownMenuItem
                      disabled={saving}
                      onSelect={() =>
                        void run(
                          () =>
                            setProviderAccountDefault(
                              account.provider,
                              account.id,
                              "provider_account"
                            ),
                          "Default updated"
                        )
                      }
                    >
                      Make default
                    </DropdownMenuItem>
                  )}
                  {externalAccountId && (
                    <DropdownMenuItem
                      onSelect={() =>
                        void navigator.clipboard
                          .writeText(externalAccountId)
                          .then(() => toast.success("Account ID copied"))
                          .catch(() => toast.error("Failed to copy account ID"))
                      }
                    >
                      Copy account ID
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuSeparator />
                  {account.status === "active" && (
                    <DropdownMenuItem
                      disabled={saving}
                      onSelect={() => beginConfirmation({ account, action: "disable" })}
                    >
                      Disable
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuItem
                    className="text-destructive focus:text-destructive"
                    disabled={saving}
                    onSelect={() => beginConfirmation({ account, action: "archive" })}
                  >
                    Archive
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          )}
        </div>
        {account.status !== "active" && (
          <p
            className={`mt-3 rounded-md px-3 py-2 text-xs ${
              account.status === "reconnect_required"
                ? "bg-warning-muted text-warning"
                : "bg-muted text-muted-foreground"
            }`}
          >
            {account.status === "reconnect_required"
              ? "This account cannot start new sessions until it is reconnected."
              : "This account is disabled and is not available for new sessions."}
          </p>
        )}
      </div>
    );
  }

  async function verifyStoredApiKey(id: ModelProviderId, name: string) {
    if (operationInFlightRef.current) return;
    operationInFlightRef.current = true;
    setSaving(true);
    try {
      const result = await verifyProviderApiKey(id);
      if (result.ok) toast.success(`${name} API key verified`);
      else toast.error(`${name} API key verification failed: ${result.error}`);
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "Verification request failed");
    } finally {
      operationInFlightRef.current = false;
      setSaving(false);
    }
  }

  /** The configured API key as a connection row; null when none is configured. */
  function renderApiKeyRow(status: ModelProviderConnectionStatus, name: string) {
    const providerDefault = defaults.find((item) => item.provider === status.id);
    // Without a default account the API key is implicitly the default.
    const isDefault = !providerDefault || providerDefault.unattendedMode === "api_key";
    const apiKey = status.apiKey;
    const definition = getModelProvider(status.id);
    if (!apiKey?.configured || !definition?.apiKey) return null;
    const last4 = definition.apiKey.fields
      .map((field) => apiKey.fields?.[field.name])
      .find((field) => field?.kind === "secret" && field.set && field.last4);
    const summary = `API key${last4?.kind === "secret" ? ` · ••••${last4.last4}` : ""}`;
    return (
      <div key="api-key" className="flex flex-wrap items-center justify-between gap-3 p-4">
        <div className="flex min-w-0 items-center gap-3">
          <div className="flex size-10 shrink-0 items-center justify-center">
            <KeyIcon className="size-6 text-primary" />
          </div>
          <div className="min-w-0">
            <p className="font-medium text-foreground" data-testid={`api-key-status-${status.id}`}>
              {summary}
            </p>
            <div className="mt-1 flex flex-wrap items-center gap-1.5">
              <span className="rounded bg-success-muted px-1.5 py-0.5 text-xs text-success">
                Ready
              </span>
              {isDefault && (
                <span className="rounded bg-primary/10 px-1.5 py-0.5 text-xs text-primary">
                  Default
                </span>
              )}
              {definition.apiKey.consoleUrl && (
                <ExternalLink href={definition.apiKey.consoleUrl}>API keys</ExternalLink>
              )}
            </div>
          </div>
        </div>
        {canManage && (
          <div className="flex items-center gap-1.5">
            {!isDefault && providerDefault && (
              <Button
                size="xs"
                variant="subtle"
                disabled={saving}
                aria-label={`Make ${name} API key default`}
                onClick={() =>
                  void run(
                    () =>
                      setProviderAccountDefault(
                        status.id as SubscriptionProviderId,
                        providerDefault.providerAccountId,
                        "api_key"
                      ),
                    "Default updated"
                  )
                }
              >
                Make default
              </Button>
            )}
            <Button
              size="xs"
              variant="subtle"
              disabled={saving}
              aria-label={`Edit ${name} API key`}
              onClick={() => setApiKeyDialog(status.id)}
            >
              Edit
            </Button>
            <Button
              size="xs"
              variant="subtle"
              disabled={saving}
              aria-label={`Verify ${name} API key`}
              onClick={() => void verifyStoredApiKey(status.id, name)}
            >
              Verify
            </Button>
            <Button
              size="xs"
              variant="destructive"
              disabled={saving}
              aria-label={`Remove ${name} API key`}
              onClick={() => setRemoveApiKey(status.id)}
            >
              Remove
            </Button>
          </div>
        )}
      </div>
    );
  }

  function renderProviderCard(status: ModelProviderConnectionStatus) {
    const name = getModelProvider(status.id)?.displayName ?? status.id;
    const subscriptionProvider = status.subscription
      ? providers.find((item) => item.provider === status.id)
      : undefined;
    const title = subscriptionProvider
      ? `${SUBSCRIPTION_PROVIDER_DISPLAY_METADATA[subscriptionProvider.provider].displayName} / ${
          SUBSCRIPTION_PROVIDER_DISPLAY_METADATA[subscriptionProvider.provider].subscriptionName
        }`
      : name;
    const connected = isProviderConnected(status);
    const harnesses = getHarnessesForProvider(status.id);
    const providerAccounts = subscriptionProvider
      ? accounts.filter((account) => account.provider === status.id)
      : [];
    const subscriptionName = subscriptionProvider
      ? SUBSCRIPTION_PROVIDER_DISPLAY_METADATA[subscriptionProvider.provider].subscriptionName
      : "";
    const consoleUrl = getModelProvider(status.id)?.apiKey?.consoleUrl;
    const apiKeyRow = renderApiKeyRow(status, name);
    const canConnectApiKey = !!getModelProvider(status.id)?.apiKey && !status.apiKey?.configured;
    const hasConnections = providerAccounts.length > 0 || apiKeyRow !== null;
    const showActions = canManage && (subscriptionProvider || canConnectApiKey);
    return (
      <section
        key={status.id}
        aria-label={title}
        className="overflow-hidden rounded-md border border-border-muted"
      >
        <div className="flex items-center justify-between gap-3 border-b border-border-muted p-4">
          <div className="min-w-0">
            <h3 className="font-medium text-foreground">{title}</h3>
            {harnesses.length > 0 && (
              <p className="text-xs text-muted-foreground">
                Works with {harnesses.map(getHarnessLabel).join(", ")}
              </p>
            )}
          </div>
          <span
            className={`rounded px-1.5 py-0.5 text-xs ${
              connected ? "bg-success-muted text-success" : "bg-muted text-muted-foreground"
            }`}
          >
            {connected ? "Connected" : "Not connected"}
          </span>
        </div>
        {hasConnections ? (
          <div className="divide-y divide-border-muted">
            {providerAccounts.map((account) => renderAccount(account))}
            {apiKeyRow}
            <p className="px-4 py-2 text-xs text-muted-foreground">
              The default connection is used by automations and integrations.
            </p>
          </div>
        ) : (
          <p className="p-4 text-sm text-muted-foreground">No connections.</p>
        )}
        {showActions && (
          <div className="flex flex-wrap items-center gap-2 border-t border-border-muted p-4">
            {subscriptionProvider && (
              <Button
                size="sm"
                variant="subtle"
                disabled={saving}
                aria-label={`Connect ${subscriptionName} subscription`}
                onClick={() =>
                  beginConnection(CONNECTION_STRATEGIES[subscriptionProvider.provider].add())
                }
              >
                <PlusIcon className="size-4" />
                <SubscriptionProviderIcon
                  provider={subscriptionProvider.provider}
                  className="size-4"
                />
                Connect {subscriptionName} subscription
              </Button>
            )}
            {canConnectApiKey && (
              <Button
                size="sm"
                variant="subtle"
                disabled={saving}
                aria-label={`Add ${name} API key`}
                onClick={() => setApiKeyDialog(status.id)}
              >
                <PlusIcon className="size-4" />
                <KeyIcon className="size-4" />
                Add {name} API key
              </Button>
            )}
            {canConnectApiKey && consoleUrl && (
              <ExternalLink href={consoleUrl}>API keys</ExternalLink>
            )}
          </div>
        )}
      </section>
    );
  }

  if (loading || statusesLoading) {
    return <p className="text-sm text-muted-foreground">Loading model providers...</p>;
  }
  if (error || statusesError) {
    return <ErrorBanner role="alert">Failed to load model providers.</ErrorBanner>;
  }
  const apiKeyDialogProvider = apiKeyDialog ? getModelProvider(apiKeyDialog) : undefined;
  const apiKeyDialogStatus = statuses.find((status) => status.id === apiKeyDialog)?.apiKey ?? null;

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold text-foreground">Model Providers</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Connect each provider by subscription or API key. Connections are installation-wide and
          credential values are write-only.
        </p>
      </div>

      {legacyCredentials.error && (
        <ErrorBanner role="alert">Failed to inspect legacy OAuth credentials.</ErrorBanner>
      )}

      {!legacyCredentials.loading &&
        !legacyCredentials.error &&
        legacyCredentials.legacyKeys.length > 0 && (
          <div className="rounded-md border border-border-muted p-4">
            <div>
              <h3 className="text-sm font-medium text-foreground">Legacy OAuth credentials</h3>
              <p className="text-xs text-muted-foreground">
                Existing legacy-bound sessions may depend on these credentials. Provider-account
                defaults affect only sessions created afterward.
              </p>
            </div>
            <ul className="mt-3 space-y-1 text-xs text-destructive">
              {legacyCredentials.legacyKeys.map((location) => (
                <li
                  key={`${location.scope}:${"scopeId" in location ? location.scopeId : ""}:${location.key}`}
                >
                  {legacyKeyLocationLabel(location)}
                </li>
              ))}
            </ul>
          </div>
        )}

      {statuses.length === 0 ? (
        <div className="rounded-md border border-border-muted p-4 text-sm text-muted-foreground">
          No model providers are available.
        </div>
      ) : (
        <div className="space-y-4">{statuses.map((status) => renderProviderCard(status))}</div>
      )}

      {canManage && connection?.kind === "device" && (
        <ProviderDeviceAuthorizationDialog
          key={connectionKey(connection.target)}
          target={connection.target}
          onClose={() => setConnection(null)}
          onConnected={(result) => {
            const target = connection.target;
            setConnection(null);
            void refresh();
            void refreshStatuses();
            toast.success(
              connectionToastMessage(target.provider, result.reconnectedExisting, target.operation)
            );
          }}
        />
      )}

      {canManage && connection?.kind === "authorization-code" && (
        <ProviderAuthorizationCodeDialog
          key={connectionKey(connection.target)}
          target={connection.target}
          saving={saving}
          onClose={() => setConnection(null)}
          onConnected={(result) => {
            const target = connection.target;
            setConnection(null);
            void refresh();
            void refreshStatuses();
            toast.success(
              connectionToastMessage(target.provider, result.reconnectedExisting, target.operation)
            );
          }}
          onSubmitSetupToken={(submission) =>
            void run(
              () =>
                submission.operation === "create"
                  ? connectProviderAccount({
                      provider: "anthropic",
                      displayName: submission.displayName,
                      setupToken: submission.setupToken,
                    })
                  : reconnectProviderAccount(submission.providerAccountId, {
                      provider: "anthropic",
                      setupToken: submission.setupToken,
                    }),
              submission.operation === "create"
                ? connectionToastMessage("anthropic", false, "create")
                : "Account reconnected"
            )
          }
        />
      )}

      {canManage && connection?.kind === "legacy-xai" && (
        <LegacyReconnectForm
          key={connection.account.id}
          account={connection.account}
          saving={saving}
          onSave={(refreshToken) =>
            void run(
              () =>
                reconnectProviderAccount(connection.account.id, {
                  provider: "xai",
                  refreshToken,
                }),
              "Account reconnected"
            )
          }
          onCancel={() => setConnection(null)}
        />
      )}

      <AlertDialog open={canManage && !!confirm} onOpenChange={(open) => !open && setConfirm(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirm?.action === "archive" ? "Archive" : "Disable"} this account?
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirm?.account.provider === "anthropic"
                ? ANTHROPIC_CREDENTIAL_ROTATION_WARNING
                : "Running sessions may retain issued access until it expires."}{" "}
              Defaults and pinned automations can cause a conflict and must be updated first.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={saving}
              onClick={(event) => {
                event.preventDefault();
                if (confirm)
                  void run(
                    () =>
                      confirm.action === "archive"
                        ? archiveProviderAccount(confirm.account.id)
                        : runProviderAccountAction(confirm.account.id, "disable"),
                    confirm.action === "archive" ? "Account archived" : "Account disabled"
                  );
              }}
            >
              {confirm?.action === "archive" ? "Archive" : "Disable"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {canManage && apiKeyDialog && apiKeyDialogProvider && (
        <ProviderApiKeyDialog
          key={apiKeyDialog}
          provider={apiKeyDialogProvider}
          status={apiKeyDialogStatus}
          onClose={() => setApiKeyDialog(null)}
          onSaved={() => {
            setApiKeyDialog(null);
            void refreshStatuses();
          }}
        />
      )}

      <AlertDialog
        open={canManage && removeApiKey !== null}
        onOpenChange={(open) => !open && setRemoveApiKey(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Remove the {removeApiKey ? getModelProvider(removeApiKey)?.displayName : ""} API key?
            </AlertDialogTitle>
            <AlertDialogDescription>
              New sessions can no longer use this provider through its API key. Running sessions may
              retain issued access until they end.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={saving}
              onClick={(event) => {
                event.preventDefault();
                const target = removeApiKey;
                if (target)
                  void run(async () => {
                    await removeProviderApiKey(target);
                    setRemoveApiKey(null);
                  }, "API key removed");
              }}
            >
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
