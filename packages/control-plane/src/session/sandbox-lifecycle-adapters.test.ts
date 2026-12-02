/**
 * Unit tests for the lifecycle-manager port adapters: the session-context
 * facade's repository-shape defaults and the socket slice's send branches.
 * Sandbox storage needs no adapter — the repository satisfies that port
 * directly and is tested as itself.
 */

import { describe, expect, it, vi } from "vitest";
import type { UserIdentity } from "../db/user-store";
import {
  LifecycleSessionContext,
  LifecycleSocketAdapter,
  type SessionOwnerDirectory,
} from "./sandbox-lifecycle-adapters";
import type { SessionCoreRepository } from "./session-core-repository";
import type { UserEnvResolver } from "./user-env-resolver";
import type { SessionWebSocketManager } from "./websocket-manager";

describe("LifecycleSessionContext", () => {
  function createContext() {
    const sessions = {
      getSessionRepositories: vi.fn(() => [
        { repoOwner: "acme", repoName: "web-app", baseBranch: null, row: undefined },
        {
          repoOwner: "acme",
          repoName: "api",
          baseBranch: "develop",
          row: { base_sha: "abc123" },
        },
      ]),
    } as unknown as SessionCoreRepository;
    const userEnv = {
      getUserEnvVars: vi.fn(async () => ({ FOO: "bar" })),
    } as unknown as UserEnvResolver;
    return { context: new LifecycleSessionContext(sessions, userEnv), userEnv };
  }

  it("maps repository entries with baseBranch and baseSha defaults", () => {
    const { context } = createContext();

    expect(context.getSessionRepositories()).toEqual([
      { repoOwner: "acme", repoName: "web-app", baseBranch: "main", baseSha: null },
      { repoOwner: "acme", repoName: "api", baseBranch: "develop", baseSha: "abc123" },
    ]);
  });

  it("forwards user env resolution to the resolver", async () => {
    const { context, userEnv } = createContext();

    await expect(context.getUserEnvVars()).resolves.toEqual({ FOO: "bar" });
    expect(userEnv.getUserEnvVars).toHaveBeenCalledOnce();
  });
});

describe("LifecycleSessionContext.getSessionOwner", () => {
  function identity(overrides: Partial<UserIdentity>): UserIdentity {
    return {
      id: "identity-1",
      userId: "user-1",
      provider: "github",
      providerUserId: "12345",
      providerLogin: "alice-gh",
      providerEmail: null,
      providerIssuer: null,
      createdAt: 1,
      ...overrides,
    };
  }

  function createContext(userId: string | null | undefined, identities: UserIdentity[] = []) {
    const owners = {
      sessionIndex: {
        get: vi.fn(async () => (userId === undefined ? null : { userId })),
      },
      users: { getIdentitiesForUser: vi.fn(async () => identities) },
      getSessionId: () => "public-session-1",
    } as unknown as SessionOwnerDirectory;
    const context = new LifecycleSessionContext(
      {} as SessionCoreRepository,
      {} as UserEnvResolver,
      owners
    );
    return { context, owners };
  }

  it("returns the owner with their Teleport login", async () => {
    const { context, owners } = createContext("user-1", [
      identity({}),
      identity({ provider: "teleport", providerUserId: "tp-1", providerLogin: "alice" }),
    ]);

    await expect(context.getSessionOwner()).resolves.toEqual({
      userId: "user-1",
      teleportUsername: "alice",
    });
    expect(owners.sessionIndex.get).toHaveBeenCalledWith("public-session-1");
    expect(owners.users.getIdentitiesForUser).toHaveBeenCalledWith("user-1");
  });

  it("falls back to the Teleport provider user id when no login is recorded", async () => {
    const { context } = createContext("user-1", [
      identity({ provider: "teleport", providerUserId: "alice@example.com", providerLogin: null }),
    ]);

    await expect(context.getSessionOwner()).resolves.toEqual({
      userId: "user-1",
      teleportUsername: "alice@example.com",
    });
  });

  it("returns a null Teleport username for an owner without a Teleport identity", async () => {
    const { context } = createContext("user-1", [identity({})]);

    await expect(context.getSessionOwner()).resolves.toEqual({
      userId: "user-1",
      teleportUsername: null,
    });
  });

  it.each([
    ["an ownerless session", null],
    ["a session missing from the index", undefined],
  ])("returns null for %s", async (_name, userId) => {
    const { context, owners } = createContext(userId);

    await expect(context.getSessionOwner()).resolves.toBeNull();
    expect(owners.users.getIdentitiesForUser).not.toHaveBeenCalled();
  });

  it("returns null without an owner directory", async () => {
    const context = new LifecycleSessionContext({} as SessionCoreRepository, {} as UserEnvResolver);

    await expect(context.getSessionOwner()).resolves.toBeNull();
  });
});

describe("LifecycleSocketAdapter", () => {
  function createSockets(sandboxSocket: WebSocket | null) {
    return {
      getSandboxSocket: vi.fn(() => sandboxSocket),
      send: vi.fn(() => true),
      detachSandboxSocket: vi.fn(),
      getConnectedClientCount: vi.fn(() => 2),
    } as unknown as SessionWebSocketManager;
  }

  it("reports an unsent message when no sandbox socket is connected", () => {
    const sockets = createSockets(null);
    const adapter = new LifecycleSocketAdapter(sockets);

    expect(adapter.sendToSandbox({ type: "ping" })).toBe(false);
    expect(sockets.send).not.toHaveBeenCalled();
  });

  it("sends through the registered sandbox socket", () => {
    const sandboxSocket = { readyState: 1 } as unknown as WebSocket;
    const sockets = createSockets(sandboxSocket);
    const adapter = new LifecycleSocketAdapter(sockets);

    expect(adapter.sendToSandbox({ type: "ping" })).toBe(true);
    expect(sockets.send).toHaveBeenCalledWith(sandboxSocket, { type: "ping" });
  });
});
