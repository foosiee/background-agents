"""Pi harness: RPC framing, event projection, native config and the turn lifecycle."""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path
from unittest.mock import MagicMock

import pytest

from sandbox_runtime.harness import HarnessId, HarnessPrompt, PromptLimits, parse_harness_id
from sandbox_runtime.harness.base import HarnessStartError
from sandbox_runtime.harness.pi import PiHarness, PiHarnessConfig
from sandbox_runtime.harness.pi import client as pi_client
from sandbox_runtime.harness.pi.client import PiRpcClient, PiTransportError
from sandbox_runtime.harness.pi.config import (
    child_env,
    extension_config,
    mcp_servers,
    models_json,
    oi_mcp_server,
)
from sandbox_runtime.harness.pi.events import PiTurnEvents
from sandbox_runtime.harness.pi.models import PI_MODELS, resolve_pi_model, thinking_level
from sandbox_runtime.harness.tools import ToolServerConfig
from sandbox_runtime.managed_mcp import MANAGED_MCP_VERSION

FAKE_PI = Path(__file__).parent / "fixtures" / "fake_pi.py"
LIMITS = PromptLimits(
    inactivity_timeout_seconds=5.0,
    prompt_max_duration_seconds=30.0,
    prompt_cleanup_timeout_seconds=1.0,
)


def test_pi_is_a_runtime_harness():
    assert parse_harness_id("pi") is HarnessId.PI


# --- RPC transport ----------------------------------------------------------


def _script_client(tmp_path: Path, body: str) -> PiRpcClient:
    script = tmp_path / "script.py"
    script.write_text(body)
    return PiRpcClient(command=(sys.executable, str(script)), cwd=tmp_path, env={})


async def test_records_split_on_lf_only(tmp_path):
    # U+2028 inside a JSON string, CRLF endings and a record written in pieces.
    client = _script_client(
        tmp_path,
        "import sys, time\n"
        "out = sys.stdout.buffer\n"
        'out.write(\'{"type":"message_update","text":"a\\u2028b"}\\r\\n\'.encode())\n'
        'out.write(b\'{"type":"turn_\')\n'
        "out.flush(); time.sleep(0.05)\n"
        "out.write(b'start\"}\\n')\n"
        "out.write(b'not json\\n')\n"
        'out.write(b\'{"type":"agent_end"}\\n\')\n'
        "out.flush()\n",
    )
    await client.open()
    try:
        first = await client.next_event()
        assert first == {"type": "message_update", "text": "a\u2028b"}
        assert (await client.next_event())["type"] == "turn_start"
        assert (await client.next_event())["type"] == "agent_end"
        with pytest.raises(PiTransportError):
            await client.next_event()
    finally:
        assert await client.close(timeout_seconds=2)


async def test_an_oversized_record_keeps_only_its_type(tmp_path, monkeypatch):
    monkeypatch.setattr(pi_client, "MAX_FRAME_BYTES", 1024)
    client = _script_client(
        tmp_path,
        "import sys\n"
        "out = sys.stdout.buffer\n"
        'out.write(b\'{"type":"agent_end","messages":"\' + b\'x\' * 200000 + b\'"}\\n\')\n'
        'out.write(b\'{"type":"after"}\\n\')\n'
        "out.flush()\n",
    )
    await client.open()
    try:
        assert await client.next_event() == {"type": "agent_end", "oversized": True}
        assert (await client.next_event())["type"] == "after"
    finally:
        await client.close(timeout_seconds=2)


async def test_responses_are_matched_by_id_and_failures_raise(tmp_path):
    client = _script_client(
        tmp_path,
        "import json, sys\n"
        "for line in sys.stdin:\n"
        "    c = json.loads(line)\n"
        "    ok = c['type'] != 'bad'\n"
        "    print(json.dumps({'type': 'agent_start'}))\n"
        "    print(json.dumps({'id': c['id'], 'type': 'response', 'command': c['type'], 'success': ok, 'error': 'nope'}), flush=True)\n",
    )
    await client.open()
    try:
        response = await client.command("get_state")
        assert response["command"] == "get_state"
        with pytest.raises(pi_client.PiCommandError, match="nope"):
            await client.command("bad")
        assert [event["type"] for event in client.drain_events()] == ["agent_start", "agent_start"]
    finally:
        await client.close(timeout_seconds=2)


# --- Event projection ---------------------------------------------------------


def _assistant(content, stop, **extra):
    return {"role": "assistant", "content": content, "stopReason": stop, **extra}


def test_text_tools_usage_and_finish():
    state = PiTurnEvents("m1", "s1", 1, "anthropic/claude-sonnet-5")
    assert state.start() == {
        "type": "step_start",
        "messageId": "m1",
        "stepId": "pi:s1:1",
        "model": "anthropic/claude-sonnet-5",
    }
    events = state.accept({"type": "message_start", "message": _assistant([], "stop")})
    events += state.accept(
        {
            "type": "message_update",
            "assistantMessageEvent": {"type": "text_delta", "delta": "Hello"},
        }
    )
    assert events == [{"type": "token", "messageId": "m1", "content": "Hello"}]
    end = state.accept(
        {
            "type": "message_end",
            "message": _assistant(
                [{"type": "text", "text": "Hello there"}],
                "toolUse",
                usage={
                    "input": 3,
                    "output": 4,
                    "cacheRead": 5,
                    "cacheWrite": 6,
                    "cost": {"total": 0.5},
                },
            ),
        }
    )
    assert end == [{"type": "token", "messageId": "m1", "content": "Hello there"}]
    started = state.accept(
        {
            "type": "tool_execution_start",
            "toolCallId": "c1",
            "toolName": "edit",
            "args": {"path": "x.py", "edits": []},
        }
    )
    assert state.tools_running
    assert started == [
        {
            "type": "tool_call",
            "messageId": "m1",
            "callId": "pi:c1",
            "tool": "edit",
            "args": {"path": "x.py", "edits": [], "filePath": "x.py"},
            "status": "running",
            "output": "",
        }
    ]
    finished = state.accept(
        {
            "type": "tool_execution_end",
            "toolCallId": "c1",
            "toolName": "edit",
            "result": {"content": [{"type": "text", "text": "ok"}]},
            "isError": True,
        }
    )
    assert finished[0]["status"] == "error" and finished[0]["output"] == "ok"
    assert not state.tools_running
    found = state.accept(
        {"type": "tool_execution_start", "toolCallId": "c2", "toolName": "find", "args": {}}
    )
    assert found[0]["tool"] == "glob"
    state.accept({"type": "message_start", "message": _assistant([], "stop")})
    second = state.accept(
        {
            "type": "message_end",
            "message": _assistant(
                [{"type": "text", "text": "Done"}], "stop", usage={"input": 1, "output": 1}
            ),
        }
    )
    assert second[-1]["content"] == "Hello there\n\nDone"
    assert state.accept({"type": "agent_end", "messages": []}) == []
    assert state.done and not state.failed and not state.cancelled
    finish = state.finish()
    assert finish["tokens"] == {"input": 4, "output": 5, "cache": {"read": 5, "write": 6}}
    assert finish["messageCostUsd"] == 0.5 and finish["reason"] == "stop"


def test_a_retried_error_is_a_warning_and_a_final_error_fails():
    state = PiTurnEvents("m1", "s1", 1, "openai/gpt-6.2-sol")
    state.accept(
        {
            "type": "message_end",
            "message": _assistant([], "error", errorMessage="529 Authorization: Bearer abc123"),
        }
    )
    warning = state.accept(
        {"type": "auto_retry_start", "attempt": 1, "maxAttempts": 3, "errorMessage": "529"}
    )
    assert warning == [
        {
            "type": "warning",
            "scope": "provider",
            "message": "Pi hit a model error and is retrying (attempt 1 of 3): 529",
        }
    ]
    state.accept({"type": "message_end", "message": _assistant([], "stop")})
    assert state.accept({"type": "agent_end"}) == []
    assert not state.failed

    failing = PiTurnEvents("m2", "s1", 2, "openai/gpt-6.2-sol")
    failing.accept(
        {
            "type": "message_end",
            "message": _assistant([], "error", errorMessage="401 Authorization: Bearer abc123"),
        }
    )
    events = failing.accept({"type": "agent_settled"})
    assert failing.failed and failing.done
    assert [event["type"] for event in events] == ["error"]
    assert events[0]["error"].startswith("401") and "abc123" not in events[0]["error"]


def test_compaction_notices_and_abort():
    state = PiTurnEvents("m1", "s1", 1, "anthropic/claude-opus-5-5")
    assert state.accept({"type": "compaction_end", "result": {"summary": "s"}}) == [
        {"type": "context_compacted", "messageId": "m1"}
    ]
    assert state.accept({"type": "extension_error", "error": "boom"})[0]["type"] == "warning"
    notices = state.notices(
        [
            {"type": "extension_ui_request", "method": "notify", "message": "MCP down"},
            {"type": "agent_start"},
        ]
    )
    assert notices == [{"type": "warning", "scope": "provider", "message": "MCP down"}]
    state.accept({"type": "message_end", "message": _assistant([], "aborted")})
    state.accept({"type": "agent_end"})
    assert state.cancelled and not state.failed


# --- Native configuration -----------------------------------------------------


def test_models_json_points_the_built_in_providers_at_the_model_proxy():
    environ = {
        "ANTHROPIC_BASE_URL": "https://anthropic.proxy.example/",
        "ANTHROPIC_AUTH_TOKEN": "token",
        "OPENAI_BASE_URL": "https://openai.proxy.example",
    }
    catalog = {"anthropic": {"models": {"claude-sonnet-5": {"cost": {"input": 3, "output": 15}}}}}
    models, unpriced = models_json(environ, catalog)
    anthropic, openai = models["providers"]["anthropic"], models["providers"]["openai"]
    # Pi's Anthropic SDK appends /v1/messages; the OpenAI SDK needs /v1.
    assert anthropic["baseUrl"] == "https://anthropic.proxy.example"
    assert openai["baseUrl"] == "https://openai.proxy.example/v1"
    assert anthropic["apiKey"] == "ANTHROPIC_AUTH_TOKEN" and anthropic["authHeader"] is True
    assert "apiKey" not in openai
    assert "token" not in json.dumps(models)
    ids = {model["id"] for provider in models["providers"].values() for model in provider["models"]}
    assert ids == {model.model_id for model in PI_MODELS.values()}
    sonnet = next(m for m in anthropic["models"] if m["id"] == "claude-sonnet-5")
    assert sonnet["cost"] == {"input": 3.0, "output": 15.0, "cacheRead": 0.0, "cacheWrite": 0.0}
    opus = next(m for m in anthropic["models"] if m["id"] == "claude-opus-5-5")
    assert opus["thinkingLevelMap"]["off"] is None
    assert "anthropic/claude-sonnet-5" not in unpriced and "openai/gpt-6.2-sol" in unpriced


def test_models_json_keeps_versioned_urls_and_plain_keys():
    models, _ = models_json(
        {
            "ANTHROPIC_BASE_URL": "https://a.example/v1",
            "ANTHROPIC_API_KEY": "k",
            "ANTHROPIC_AUTH_TOKEN": "t",
            "OPENAI_BASE_URL": "https://o.example/v1/",
        }
    )
    assert models["providers"]["anthropic"]["baseUrl"] == "https://a.example"
    assert "apiKey" not in models["providers"]["anthropic"]
    assert models["providers"]["openai"]["baseUrl"] == "https://o.example/v1"
    bare, _ = models_json({})
    assert "baseUrl" not in bare["providers"]["anthropic"]


def test_model_and_effort_mapping():
    assert resolve_pi_model("anthropic/claude-opus-5-5").thinking_required
    assert resolve_pi_model("claude-sonnet-5").provider == "anthropic"
    assert resolve_pi_model("gpt-6.2-sol").provider == "openai"
    assert resolve_pi_model("anthropic/claude-haiku-4-5") is None
    assert [thinking_level(e) for e in ("none", "low", "medium", "high", "xhigh", "max")] == [
        "off",
        "low",
        "medium",
        "high",
        "xhigh",
        "xhigh",
    ]
    assert thinking_level(None) is None


def test_mcp_servers_translate_like_codex():
    servers = mcp_servers(
        (
            {"name": "local", "type": "local", "command": ["npx", "srv"], "env": {"A": "1"}},
            {"name": "remote", "url": "https://mcp.example/mcp", "headers": {"X": "y"}},
            {"name": "off", "url": "https://x.example", "enabled": False},
            {
                "name": "personal",
                "type": "remote",
                "url": "https://p.example",
                "headers": {"Authorization": "Bearer proxy"},
                "managed_proxy": {"version": MANAGED_MCP_VERSION, "auth_mode": "user_oauth"},
            },
        )
    )
    # A personal connector would outlive its turn in Pi, so it never starts.
    assert [server["name"] for server in servers] == ["local", "remote"]
    assert servers[0] == {"name": "local", "command": ["npx", "srv"], "env": {"A": "1"}}
    assert servers[1] == {"name": "remote", "url": "https://mcp.example/mcp", "headers": {"X": "y"}}
    with pytest.raises(HarnessStartError):
        mcp_servers(({"name": "oi", "command": ["x"]},))
    with pytest.raises(HarnessStartError):
        mcp_servers(({"name": "bad", "url": "file:///etc/passwd"},))


def test_the_runtime_tool_server_and_child_env(tmp_path):
    tools = ToolServerConfig(
        control_plane_url="https://cp.example",
        session_id="sess",
        auth_token="sandbox-token",
        repo_manifest_path=tmp_path / "repos.json",
        has_repository=True,
        slack_notify_enabled=False,
    )
    server = oi_mcp_server(tools)
    assert server["name"] == "oi" and server["bareToolNames"] is True
    assert server["command"][1:3] == ["-m", "sandbox_runtime.harness.oi_mcp_server"]
    assert "--has-repository" in server["command"]
    assert server["env"]["SANDBOX_AUTH_TOKEN"] == "sandbox-token"
    config = extension_config(turn_file=tmp_path / "turn.json", servers=[server])
    assert config["models"]["claude-opus-5-5"] == {
        "adaptiveThinking": True,
        "thinkingRequired": True,
    }
    env = child_env({"PATH": "/bin", "PI_CODING_AGENT_DIR": "/elsewhere"}, tmp_path, config)
    assert env["PI_CODING_AGENT_DIR"] == str(tmp_path)
    assert env["PI_OFFLINE"] == "1" and env["PATH"] == "/bin"
    assert json.loads(env["OPENINSPECT_PI_CONFIG"])["mcpServers"][0]["name"] == "oi"


# --- Harness lifecycle against a fake Pi -------------------------------------


@pytest.fixture
def fake_pi(tmp_path):
    bindir = tmp_path / "bin"
    bindir.mkdir()
    binary = bindir / "pi"
    binary.write_text(f'#!/bin/sh\nexec {sys.executable} {FAKE_PI} "$@"\n')
    binary.chmod(0o755)
    log = tmp_path / "pi-log.jsonl"
    workdir = tmp_path / "work"
    workdir.mkdir()

    def build(**overrides):
        config = PiHarnessConfig(
            workdir=workdir,
            state_dir=tmp_path / "agent",
            default_model=overrides.pop("default_model", "anthropic/claude-sonnet-5"),
        )
        environ = {
            "PATH": f"{bindir}:/usr/bin:/bin",
            "HOME": str(tmp_path),
            "FAKE_PI_LOG": str(log),
            "ANTHROPIC_BASE_URL": "https://anthropic.proxy.example",
            "OPENAI_BASE_URL": "https://openai.proxy.example",
        }
        return PiHarness(
            config=config,
            log=MagicMock(),
            limits=overrides.pop("limits", LIMITS),
            environ=environ,
            containment=False,
        )

    def commands():
        if not log.exists():
            return []
        return [json.loads(line) for line in log.read_text().splitlines()]

    return build, commands, tmp_path


def _prompt(text, **fields):
    return HarnessPrompt(message_id=fields.pop("message_id", "msg-1"), text=text, **fields)


async def _run(harness, prompt):
    events = []

    async def emit(event):
        events.append(event)

    outcome = await harness.run_prompt(prompt, emit)
    return outcome, events


async def test_a_turn_with_a_tool_call(fake_pi):
    build, commands, tmp_path = fake_pi
    harness = build()
    try:
        outcome, events = await _run(
            harness, _prompt("tool", model="anthropic/claude-opus-5-5", reasoning_effort="max")
        )
        assert outcome.success and outcome.message_cost_usd == 0.5
        kinds = [event["type"] for event in events]
        start = kinds.index("step_start")
        notices = [event["message"] for event in events[:start]]
        # The MCP failure Pi reported at startup surfaces with the turn, and
        # this sandbox has no price catalog.
        assert set(kinds[:start]) == {"warning"}
        assert any("github" in notice for notice in notices)
        assert any("No price is listed" in notice for notice in notices)
        assert kinds[-1] == "step_finish"
        tools = [event for event in events if event["type"] == "tool_call"]
        assert [tool["status"] for tool in tools] == ["running", "completed"]
        assert tools[1]["args"]["filePath"] == "a.txt" and tools[1]["output"] == "contents"
        text = [event for event in events if event["type"] == "token"][-1]["content"]
        assert text == "Line one\u2028still line one. Done."
        sent = commands()
        launch = sent[0]
        assert launch["has_config"] and launch["agent_dir"] == str(tmp_path / "agent")
        assert launch["args"][launch["args"].index("--model") + 1] == "anthropic/claude-sonnet-5"
        assert {
            "type": "set_model",
            "provider": "anthropic",
            "modelId": "claude-opus-5-5",
        }.items() <= next(c for c in sent if c["type"] == "set_model").items()
        assert next(c for c in sent if c["type"] == "set_thinking_level")["level"] == "xhigh"
        # Nobody answers an extension dialog in a sandbox.
        assert next(c for c in sent if c["type"] == "extension_ui_response")["cancelled"] is True
        turn = json.loads((tmp_path / "agent" / "openinspect-turn.json").read_text())
        assert turn == {"effort": "max"}
        models = json.loads((tmp_path / "agent" / "models.json").read_text())
        assert models["providers"]["openai"]["baseUrl"] == "https://openai.proxy.example/v1"
    finally:
        await harness.close()


async def test_a_model_error_fails_the_turn_with_its_message(fake_pi):
    build, _, _ = fake_pi
    harness = build()
    try:
        outcome, events = await _run(harness, _prompt("error"))
        assert not outcome.success and not outcome.cancelled
        assert "thinking.type.enabled is not supported" in outcome.error
        assert next(e for e in events if e["type"] == "error")["error"] == outcome.error
        retried, events = await _run(harness, _prompt("retry", message_id="msg-2"))
        assert retried.success
        assert any("retrying" in event.get("message", "") for event in events)
    finally:
        await harness.close()


async def test_abort_cancels_the_turn(fake_pi):
    build, _, _ = fake_pi
    harness = build()
    try:
        turn = asyncio.create_task(_run(harness, _prompt("hang")))
        for _ in range(100):
            if harness._running:
                break
            await asyncio.sleep(0.02)
        await asyncio.sleep(0.1)
        assert await harness.abort()
        outcome, _ = await turn
        assert outcome.cancelled and not outcome.success
    finally:
        await harness.close()


async def test_a_model_pi_cannot_run_is_refused(fake_pi):
    build, _, _ = fake_pi
    harness = build()
    try:
        outcome, events = await _run(harness, _prompt("hi", model="anthropic/claude-haiku-4-5"))
        assert not outcome.success and "cannot run" in outcome.error
        assert events == []
    finally:
        await harness.close()


async def test_sessions_resume_from_the_session_directory(fake_pi):
    build, commands, _ = fake_pi
    harness = build()
    try:
        await harness.create_session()
        first = harness.session_id
        assert first
        outcome, _ = await _run(harness, _prompt("hello"))
        assert outcome.success and harness.session_id == first
        # A stopped process reloads the conversation on the next turn.
        assert await harness.stop_execution(5)
        outcome, _ = await _run(harness, _prompt("again", message_id="msg-2"))
        assert outcome.success and harness.session_id == first
        assert any(c["type"] == "switch_session" for c in commands())
    finally:
        await harness.close()

    restarted = build()
    try:
        assert await restarted.resume_session(first)
        assert restarted.session_id == first
        assert not await restarted.resume_session("00000000-0000-0000-0000-000000000000")
    finally:
        await restarted.close()


async def test_a_missing_binary_is_a_start_error(tmp_path):
    harness = PiHarness(
        config=PiHarnessConfig(workdir=tmp_path, state_dir=tmp_path / "agent", default_model=""),
        log=MagicMock(),
        limits=LIMITS,
        environ={"PATH": str(tmp_path)},
        containment=False,
    )
    outcome, _ = await _run(harness, _prompt("hi"))
    assert not outcome.success and "not installed" in outcome.error
