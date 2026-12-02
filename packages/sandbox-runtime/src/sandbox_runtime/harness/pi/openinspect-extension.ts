/**
 * Open-Inspect's Pi extension, loaded with `pi -e` by the sandbox runtime
 * (sandbox_runtime/harness/pi). It has no imports beyond Node built-ins, so
 * jiti loads it from the runtime's install directory as is.
 *
 * It does two things Pi does not do on its own:
 *
 * 1. MCP. Pi has no MCP client. This registers every tool of the runtime's
 *    `oi` server (by its own name, as Codex sees them) and of the session's
 *    MCP servers (as `mcp__<server>__<tool>`) as Pi tools, over stdio or
 *    streamable HTTP.
 * 2. Model payloads. Pi 0.73 predates Claude 5 and sends budget thinking
 *    (`thinking.type: "enabled"`) or `"disabled"`, which those models reject;
 *    it is rewritten to adaptive thinking with `output_config.effort`. The
 *    runtime also pins the exact provider effort for each turn, because Pi's
 *    thinking levels stop at `xhigh` while Open-Inspect offers `max`.
 *
 * Configuration arrives once in OPENINSPECT_PI_CONFIG, which is removed from
 * the environment straight away so the agent's shell never inherits MCP
 * credentials. Pi re-runs this factory whenever it replaces a session, so the
 * parsed configuration and the MCP connections live on `globalThis`.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

interface ModelRule {
  /** The model takes `thinking.type: "adaptive"` and never budget thinking. */
  adaptiveThinking?: boolean;
  /** The model rejects `thinking.type: "disabled"`. */
  thinkingRequired?: boolean;
}

interface McpServerConfig {
  name: string;
  /** Register tools by their own names (the runtime's `oi` server). */
  bareToolNames?: boolean;
  command?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

interface OpenInspectConfig {
  models?: Record<string, ModelRule>;
  turnFile?: string;
  mcpServers?: McpServerConfig[];
  startupTimeoutMs?: number;
  toolTimeoutMs?: number;
}

interface McpTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

interface McpConnection {
  readonly server: McpServerConfig;
  request(method: string, params: Json, timeoutMs: number, signal?: AbortSignal): Promise<any>;
  notify(method: string, params: Json): Promise<void>;
  close(): void;
}

interface SharedState {
  config: OpenInspectConfig;
  connections: Map<string, { connection: McpConnection; tools: McpTool[] }>;
  failures: string[];
  ready?: Promise<void>;
}

const PROTOCOL_VERSION = "2025-06-18";
const MAX_TOOL_OUTPUT_CHARS = 50_000;
const MAX_TOOL_NAME = 64;
const STATE_KEY = "__openInspectPi";

function sharedState(): SharedState {
  const holder = globalThis as unknown as Record<string, SharedState | undefined>;
  let state = holder[STATE_KEY];
  if (!state) {
    let config: OpenInspectConfig = {};
    const raw = process.env.OPENINSPECT_PI_CONFIG;
    delete process.env.OPENINSPECT_PI_CONFIG;
    if (raw) {
      try {
        config = JSON.parse(raw) as OpenInspectConfig;
      } catch {
        config = {};
      }
    }
    state = { config, connections: new Map(), failures: [] };
    holder[STATE_KEY] = state;
  }
  return state;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string, signal?: AbortSignal) {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
    const onAbort = () => reject(new Error(`${what} was cancelled`));
    signal?.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
}

function rpcResult(message: any, method: string): any {
  if (message && typeof message === "object" && message.error) {
    const detail = typeof message.error.message === "string" ? message.error.message : "error";
    throw new Error(`MCP ${method} failed: ${detail}`);
  }
  return message?.result;
}

/** A local MCP server: newline-delimited JSON-RPC over the child's stdio. */
class StdioConnection implements McpConnection {
  readonly server: McpServerConfig;
  private readonly child: ChildProcess;
  private readonly pending = new Map<number, (message: any) => void>();
  private buffer = "";
  private sequence = 0;
  private exited: string | undefined;

  constructor(server: McpServerConfig) {
    this.server = server;
    const [command, ...args] = server.command ?? [];
    if (!command) throw new Error("a local MCP server needs a command");
    this.child = spawn(command, args, {
      env: { ...process.env, ...(server.env ?? {}) },
      stdio: ["pipe", "pipe", "ignore"],
    });
    this.child.stdout?.setEncoding("utf8");
    this.child.stdout?.on("data", (chunk: string) => this.read(chunk));
    const fail = (reason: string) => {
      this.exited ??= reason;
      for (const resolve of this.pending.values()) resolve({ error: { message: this.exited } });
      this.pending.clear();
    };
    this.child.on("error", (error) => fail(`could not start: ${error.message}`));
    this.child.on("exit", (code) => fail(`exited with code ${code}`));
  }

  private read(chunk: string): void {
    this.buffer += chunk;
    let newline: number;
    while ((newline = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, newline).replace(/\r$/, "");
      this.buffer = this.buffer.slice(newline + 1);
      if (!line.trim()) continue;
      let message: any;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof message?.id === "number" && !message.method) {
        const resolve = this.pending.get(message.id);
        this.pending.delete(message.id);
        resolve?.(message);
      } else if (message?.method && message.id !== undefined) {
        // Server-to-client requests (sampling, roots, elicitation) are not offered.
        this.write({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32601, message: "not supported" },
        });
      }
    }
  }

  private write(message: Json): void {
    if (this.exited) throw new Error(`MCP server ${this.server.name} ${this.exited}`);
    this.child.stdin?.write(`${JSON.stringify(message)}\n`);
  }

  async request(method: string, params: Json, timeoutMs: number, signal?: AbortSignal) {
    const id = ++this.sequence;
    const reply = new Promise<any>((resolve) => this.pending.set(id, resolve));
    this.write({ jsonrpc: "2.0", id, method, params });
    try {
      return rpcResult(await withTimeout(reply, timeoutMs, `MCP ${method}`, signal), method);
    } finally {
      this.pending.delete(id);
    }
  }

  async notify(method: string, params: Json): Promise<void> {
    this.write({ jsonrpc: "2.0", method, params });
  }

  close(): void {
    this.exited ??= "closed";
    this.child.stdin?.end();
    this.child.kill("SIGTERM");
  }
}

/** A remote MCP server over streamable HTTP (JSON or SSE responses). */
class HttpConnection implements McpConnection {
  readonly server: McpServerConfig;
  private sessionId: string | undefined;
  private sequence = 0;

  constructor(server: McpServerConfig) {
    this.server = server;
    if (!server.url) throw new Error("a remote MCP server needs a URL");
  }

  private async post(body: Json, timeoutMs: number, signal?: AbortSignal): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const response = await fetch(this.server.url!, {
        method: "POST",
        headers: {
          ...(this.server.headers ?? {}),
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": PROTOCOL_VERSION,
          ...(this.sessionId ? { "mcp-session-id": this.sessionId } : {}),
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      this.sessionId = response.headers.get("mcp-session-id") ?? this.sessionId;
      return response;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async request(method: string, params: Json, timeoutMs: number, signal?: AbortSignal) {
    const id = ++this.sequence;
    const response = await this.post({ jsonrpc: "2.0", id, method, params }, timeoutMs, signal);
    if (!response.ok) throw new Error(`MCP ${method} failed: HTTP ${response.status}`);
    const type = response.headers.get("content-type") ?? "";
    if (!type.includes("text/event-stream")) return rpcResult(await response.json(), method);
    const text = await response.text();
    for (const event of text.split(/\r?\n\r?\n/)) {
      const data = event
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      if (!data) continue;
      try {
        const message = JSON.parse(data);
        if (message?.id === id) return rpcResult(message, method);
      } catch {
        // Not a JSON-RPC message.
      }
    }
    throw new Error(`MCP ${method} returned no result`);
  }

  async notify(method: string, params: Json): Promise<void> {
    await this.post({ jsonrpc: "2.0", method, params }, 10_000);
  }

  close(): void {
    if (!this.sessionId) return;
    void fetch(this.server.url!, {
      method: "DELETE",
      headers: { ...(this.server.headers ?? {}), "mcp-session-id": this.sessionId },
    }).catch(() => undefined);
  }
}

export async function connect(server: McpServerConfig, timeoutMs: number) {
  const connection: McpConnection = server.command
    ? new StdioConnection(server)
    : new HttpConnection(server);
  try {
    await connection.request(
      "initialize",
      {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "open-inspect-pi", version: "1.0.0" },
      },
      timeoutMs
    );
    await connection.notify("notifications/initialized", {});
    const tools: McpTool[] = [];
    let cursor: string | undefined;
    do {
      const page = await connection.request("tools/list", cursor ? { cursor } : {}, timeoutMs);
      for (const tool of Array.isArray(page?.tools) ? page.tools : []) {
        if (tool && typeof tool.name === "string") tools.push(tool as McpTool);
      }
      cursor =
        typeof page?.nextCursor === "string" && page.nextCursor ? page.nextCursor : undefined;
    } while (cursor);
    return { connection, tools };
  } catch (error) {
    connection.close();
    throw error;
  }
}

function sanitize(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, "_");
}

export function toolName(server: McpServerConfig, tool: McpTool): string {
  const name = server.bareToolNames
    ? sanitize(tool.name)
    : `mcp__${sanitize(server.name)}__${sanitize(tool.name)}`;
  return name.slice(0, MAX_TOOL_NAME);
}

function clipText(text: string): string {
  if (text.length <= MAX_TOOL_OUTPUT_CHARS) return text;
  return `${text.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n\n[Output truncated: ${text.length} characters in all.]`;
}

/** MCP tool content as Pi tool content. */
export function toolContent(result: any): any[] {
  const content: any[] = [];
  for (const item of Array.isArray(result?.content) ? result.content : []) {
    if (item?.type === "text" && typeof item.text === "string") {
      content.push({ type: "text", text: clipText(item.text) });
    } else if (item?.type === "image" && typeof item.data === "string") {
      content.push({ type: "image", data: item.data, mimeType: item.mimeType ?? "image/png" });
    } else if (item?.type === "resource" && typeof item.resource?.text === "string") {
      content.push({ type: "text", text: clipText(item.resource.text) });
    } else if (item) {
      content.push({ type: "text", text: clipText(JSON.stringify(item)) });
    }
  }
  if (content.length === 0 && result?.structuredContent !== undefined) {
    content.push({ type: "text", text: clipText(JSON.stringify(result.structuredContent)) });
  }
  return content.length ? content : [{ type: "text", text: "" }];
}

function parameters(tool: McpTool): Record<string, unknown> {
  const schema = tool.inputSchema;
  if (schema && typeof schema === "object" && schema.type === "object") return schema;
  return { type: "object", properties: {} };
}

async function connectAll(state: SharedState): Promise<void> {
  const timeoutMs = state.config.startupTimeoutMs ?? 30_000;
  await Promise.all(
    (state.config.mcpServers ?? []).map(async (server) => {
      if (state.connections.has(server.name)) return;
      try {
        state.connections.set(server.name, await connect(server, timeoutMs));
      } catch (error) {
        state.failures.push(`MCP server ${server.name} is unavailable: ${errorText(error)}`);
      }
    })
  );
}

/** The effort the runtime pinned for the current turn, if any. */
function pinnedEffort(config: OpenInspectConfig): string | undefined {
  if (!config.turnFile) return undefined;
  try {
    const turn = JSON.parse(readFileSync(config.turnFile, "utf8"));
    return typeof turn?.effort === "string" && turn.effort ? turn.effort : undefined;
  } catch {
    return undefined;
  }
}

/** Pi's own Anthropic effort for a thinking level, used when no effort is pinned. */
function levelEffort(level: string | undefined): string {
  switch (level) {
    case "minimal":
    case "low":
      return "low";
    case "medium":
      return "medium";
    case "xhigh":
      return "xhigh";
    default:
      return "high";
  }
}

export function rewritePayload(
  payload: any,
  config: OpenInspectConfig,
  level: string | undefined
): any {
  if (!payload || typeof payload !== "object" || typeof payload.model !== "string") return;
  const rule = config.models?.[payload.model];
  if (!rule) return;
  const effort = pinnedEffort(config);
  const anthropic = Array.isArray(payload.messages) && "max_tokens" in payload;
  if (anthropic && rule.adaptiveThinking) {
    const thinking = payload.thinking;
    if (thinking?.type === "enabled" || thinking?.type === "adaptive") {
      payload.thinking = { type: "adaptive", display: thinking.display ?? "summarized" };
      payload.output_config = {
        ...(payload.output_config ?? {}),
        effort: effort && effort !== "none" ? effort : levelEffort(level),
      };
      return payload;
    }
    if (thinking?.type === "disabled" && rule.thinkingRequired) {
      delete payload.thinking;
      if (effort && effort !== "none") {
        payload.output_config = { ...(payload.output_config ?? {}), effort };
      }
      return payload;
    }
    return;
  }
  // OpenAI Responses and Chat Completions: pin the exact effort.
  if (!anthropic && effort) {
    if (payload.reasoning && typeof payload.reasoning === "object") {
      payload.reasoning = { ...payload.reasoning, effort };
      return payload;
    }
    if ("reasoning_effort" in payload) {
      payload.reasoning_effort = effort;
      return payload;
    }
    if (effort !== "none" && Array.isArray(payload.input)) {
      payload.reasoning = { effort };
      return payload;
    }
  }
  return;
}

export default async function openInspect(pi: any): Promise<void> {
  const state = sharedState();
  state.ready ??= connectAll(state);
  await state.ready;

  const toolTimeoutMs = state.config.toolTimeoutMs ?? 120_000;
  const registered = new Set<string>();
  for (const { connection, tools } of state.connections.values()) {
    for (const tool of tools) {
      const name = toolName(connection.server, tool);
      if (registered.has(name)) continue;
      registered.add(name);
      pi.registerTool({
        name,
        label: connection.server.bareToolNames
          ? tool.name
          : `${connection.server.name}: ${tool.name}`,
        description:
          tool.description ?? `${tool.name} from the ${connection.server.name} MCP server`,
        parameters: parameters(tool),
        async execute(_id: string, params: unknown, signal?: AbortSignal) {
          const result = await connection.request(
            "tools/call",
            { name: tool.name, arguments: (params ?? {}) as Json },
            toolTimeoutMs,
            signal
          );
          const content = toolContent(result);
          if (result?.isError) {
            throw new Error(
              content.map((item) => (item.type === "text" ? item.text : "")).join("\n") ||
                "The tool reported an error"
            );
          }
          return { content, details: {} };
        },
      });
    }
  }

  pi.on("session_start", (_event: unknown, ctx: any) => {
    for (const failure of state.failures.splice(0)) ctx?.ui?.notify?.(failure, "warning");
  });

  pi.on("before_provider_request", (event: any) =>
    rewritePayload(event?.payload, state.config, pi.getThinkingLevel?.())
  );

  pi.on("session_shutdown", (event: any) => {
    // Session replacement re-runs this factory; the connections are kept for it.
    if (event?.reason && event.reason !== "quit") return;
    for (const { connection } of state.connections.values()) connection.close();
    state.connections.clear();
    state.ready = undefined;
  });
}
