import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import openInspect, {
  connect,
  rewritePayload,
  toolContent,
  toolName,
} from "../src/sandbox_runtime/harness/pi/openinspect-extension.ts";

const MODELS = {
  "claude-opus-5-5": { adaptiveThinking: true, thinkingRequired: true },
  "claude-sonnet-5": { adaptiveThinking: true, thinkingRequired: false },
  "gpt-6.2-sol": { adaptiveThinking: false, thinkingRequired: false },
};

function turnFile(effort) {
  const path = join(mkdtempSync(join(tmpdir(), "pi-ext-")), "turn.json");
  writeFileSync(path, JSON.stringify(effort === undefined ? {} : { effort }));
  return path;
}

const anthropic = (model, thinking) => ({
  model,
  max_tokens: 1000,
  messages: [{ role: "user", content: "hi" }],
  ...(thinking ? { thinking } : {}),
});

test("budget thinking becomes adaptive thinking with the pinned effort", () => {
  const config = { models: MODELS, turnFile: turnFile("max") };
  const payload = rewritePayload(
    anthropic("claude-opus-5-5", { type: "enabled", budget_tokens: 4096, display: "summarized" }),
    config,
    "xhigh"
  );
  assert.deepEqual(payload.thinking, { type: "adaptive", display: "summarized" });
  assert.deepEqual(payload.output_config, { effort: "max" });
});

test("without a pinned effort the thinking level picks it", () => {
  const config = { models: MODELS, turnFile: turnFile() };
  const payload = rewritePayload(
    anthropic("claude-sonnet-5", { type: "enabled", budget_tokens: 1024 }),
    config,
    "low"
  );
  assert.equal(payload.thinking.type, "adaptive");
  assert.equal(payload.output_config.effort, "low");
});

test("disabled thinking is dropped only where the model requires thinking", () => {
  const config = { models: MODELS, turnFile: turnFile() };
  const opus = rewritePayload(anthropic("claude-opus-5-5", { type: "disabled" }), config, "off");
  assert.equal(opus.thinking, undefined);
  const sonnet = anthropic("claude-sonnet-5", { type: "disabled" });
  assert.equal(rewritePayload(sonnet, config, "off"), undefined);
  assert.deepEqual(sonnet.thinking, { type: "disabled" });
});

test("OpenAI requests get the exact pinned reasoning effort", () => {
  const config = { models: MODELS, turnFile: turnFile("max") };
  const payload = rewritePayload(
    { model: "gpt-6.2-sol", input: [], reasoning: { effort: "xhigh", summary: "auto" } },
    config,
    "xhigh"
  );
  assert.deepEqual(payload.reasoning, { effort: "max", summary: "auto" });
});

test("models the runtime did not declare are left alone", () => {
  const config = { models: MODELS, turnFile: turnFile("max") };
  const payload = anthropic("claude-haiku-4-5", { type: "enabled", budget_tokens: 1024 });
  assert.equal(rewritePayload(payload, config, "high"), undefined);
  assert.equal(payload.thinking.type, "enabled");
});

test("tool names: bare for the runtime's server, namespaced and sanitized otherwise", () => {
  assert.equal(
    toolName({ name: "oi", bareToolNames: true }, { name: "memory_read" }),
    "memory_read"
  );
  assert.equal(toolName({ name: "git hub" }, { name: "list.prs" }), "mcp__git_hub__list_prs");
  assert.equal(toolName({ name: "s" }, { name: "x".repeat(100) }).length, 64);
});

test("MCP content becomes Pi content", () => {
  assert.deepEqual(
    toolContent({
      content: [
        { type: "text", text: "one" },
        { type: "image", data: "AAAA", mimeType: "image/jpeg" },
        { type: "resource", resource: { uri: "x", text: "two" } },
      ],
    }),
    [
      { type: "text", text: "one" },
      { type: "image", data: "AAAA", mimeType: "image/jpeg" },
      { type: "text", text: "two" },
    ]
  );
  assert.deepEqual(toolContent({ structuredContent: { a: 1 } }), [
    { type: "text", text: '{"a":1}' },
  ]);
  assert.match(
    toolContent({ content: [{ type: "text", text: "y".repeat(60_000) }] })[0].text,
    /truncated/
  );
});

const FAKE_SERVER = `
import json, sys
for line in sys.stdin:
    m = json.loads(line)
    if "id" not in m:
        continue
    method = m["method"]
    if method == "initialize":
        result = {"protocolVersion": "2025-06-18", "capabilities": {"tools": {}}}
    elif method == "tools/list":
        if m["params"].get("cursor"):
            result = {"tools": [{"name": "fail", "inputSchema": {"type": "object"}}]}
        else:
            result = {"tools": [{"name": "echo", "description": "Echo", "inputSchema": {"type": "object", "properties": {"text": {"type": "string"}}}}], "nextCursor": "2"}
    elif method == "tools/call":
        args = m["params"]["arguments"]
        if m["params"]["name"] == "fail":
            result = {"isError": True, "content": [{"type": "text", "text": "it broke"}]}
        else:
            result = {"content": [{"type": "text", "text": "echo:" + args.get("text", "")}]}
    else:
        print(json.dumps({"jsonrpc": "2.0", "id": m["id"], "error": {"message": "no"}}), flush=True)
        continue
    print(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": result}), flush=True)
`;

const python = process.env.PYTHON ?? "python3";

test("a stdio MCP server's paginated tools are listed and called", async () => {
  const { connection, tools } = await connect(
    { name: "fake", command: [python, "-c", FAKE_SERVER] },
    10_000
  );
  try {
    assert.deepEqual(
      tools.map((tool) => tool.name),
      ["echo", "fail"]
    );
    const result = await connection.request(
      "tools/call",
      { name: "echo", arguments: { text: "hi" } },
      10_000
    );
    assert.deepEqual(result.content, [{ type: "text", text: "echo:hi" }]);
  } finally {
    connection.close();
  }
});

test("the extension registers MCP tools, reports failures and rewrites payloads", async () => {
  process.env.OPENINSPECT_PI_CONFIG = JSON.stringify({
    models: MODELS,
    turnFile: turnFile("high"),
    mcpServers: [
      { name: "oi", bareToolNames: true, command: [python, "-c", FAKE_SERVER] },
      { name: "broken", command: ["/nonexistent/mcp-server"] },
    ],
    startupTimeoutMs: 10_000,
  });
  const tools = new Map();
  const handlers = new Map();
  const notices = [];
  const pi = {
    registerTool: (tool) => tools.set(tool.name, tool),
    on: (event, handler) => handlers.set(event, handler),
    getThinkingLevel: () => "medium",
  };
  await openInspect(pi);
  try {
    // The configuration never reaches the agent's shell.
    assert.equal(process.env.OPENINSPECT_PI_CONFIG, undefined);
    assert.deepEqual([...tools.keys()].sort(), ["echo", "fail"]);
    const echoed = await tools.get("echo").execute("call-1", { text: "yo" });
    assert.deepEqual(echoed.content, [{ type: "text", text: "echo:yo" }]);
    await assert.rejects(tools.get("fail").execute("call-2", {}), /it broke/);

    handlers.get("session_start")(
      {},
      { ui: { notify: (message, kind) => notices.push([message, kind]) } }
    );
    assert.equal(notices.length, 1);
    assert.match(notices[0][0], /MCP server broken is unavailable/);
    assert.equal(notices[0][1], "warning");

    const payload = handlers.get("before_provider_request")({
      payload: anthropic("claude-opus-5-5", { type: "enabled", budget_tokens: 2048 }),
    });
    assert.equal(payload.thinking.type, "adaptive");
    assert.equal(payload.output_config.effort, "high");

    // A session switch re-runs the factory with the same connections.
    const again = new Map();
    await openInspect({ ...pi, registerTool: (tool) => again.set(tool.name, tool) });
    assert.deepEqual([...again.keys()].sort(), ["echo", "fail"]);
  } finally {
    handlers.get("session_shutdown")({ reason: "quit" });
  }
});
