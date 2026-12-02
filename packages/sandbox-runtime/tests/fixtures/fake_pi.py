"""A scripted stand-in for ``pi --mode rpc``, for the Pi harness tests.

It speaks Pi's JSONL protocol (commands with ``id`` answered by ``response``
records, events without one), keeps session files under ``--session-dir`` the
way Pi names them, and logs every command it receives to ``$FAKE_PI_LOG``.
The prompt text picks the script: ``tool``, ``error``, ``retry``, ``hang``.
"""

from __future__ import annotations

import json
import os
import sys
import threading
import time
import uuid
from pathlib import Path

args = sys.argv[1:]


def flag(name: str) -> str | None:
    return args[args.index(name) + 1] if name in args else None


session_dir = Path(flag("--session-dir") or ".")
log_path = os.environ.get("FAKE_PI_LOG")
state = {
    "model": flag("--model"),
    "thinking": flag("--thinking") or "medium",
    "session_id": str(uuid.uuid4()),
}
lock = threading.Lock()
aborted = threading.Event()
ui_answers: dict[str, dict] = {}
ui_answered = threading.Condition()


def emit(record: dict) -> None:
    # ensure_ascii=False keeps U+2028 raw inside strings, as Pi does.
    with lock:
        sys.stdout.write(json.dumps(record, ensure_ascii=False) + "\n")
        sys.stdout.flush()


def log(record: dict) -> None:
    if log_path:
        with open(log_path, "a") as handle:
            handle.write(json.dumps(record) + "\n")


def session_file(session_id: str) -> Path:
    return session_dir / "--work--" / f"2026-12-02T00-00-00-000Z_{session_id}.jsonl"


def persist() -> None:
    path = session_file(state["session_id"])
    path.parent.mkdir(parents=True, exist_ok=True)
    if not path.exists():
        path.write_text(json.dumps({"type": "session", "id": state["session_id"]}) + "\n")


def usage(output: int) -> dict:
    return {
        "input": 10,
        "output": output,
        "cacheRead": 5,
        "cacheWrite": 2,
        "cost": {"total": 0.25},
    }


def assistant(content: list, stop: str, **extra) -> dict:
    return {
        "role": "assistant",
        "content": content,
        "stopReason": stop,
        "usage": usage(3),
        **extra,
    }


def text_message(text: str) -> None:
    emit({"type": "message_start", "message": assistant([], "stop")})
    for part in (text[: len(text) // 2], text[len(text) // 2 :]):
        emit(
            {
                "type": "message_update",
                "message": {},
                "assistantMessageEvent": {"type": "text_delta", "delta": part},
            }
        )
    emit({"type": "message_end", "message": assistant([{"type": "text", "text": text}], "stop")})


def ask_dialog() -> None:
    request_id = str(uuid.uuid4())
    emit({"type": "extension_ui_request", "id": request_id, "method": "confirm", "title": "?"})
    with ui_answered:
        ui_answered.wait_for(lambda: request_id in ui_answers, timeout=5)


def run(message: str) -> None:
    persist()
    emit({"type": "agent_start"})
    if message == "tool":
        call = {"type": "toolCall", "id": "call-1", "name": "read", "arguments": {"path": "a.txt"}}
        emit({"type": "message_start", "message": assistant([], "toolUse")})
        emit({"type": "message_end", "message": assistant([call], "toolUse")})
        ask_dialog()
        emit(
            {
                "type": "tool_execution_start",
                "toolCallId": "call-1",
                "toolName": "read",
                "args": {"path": "a.txt"},
            }
        )
        emit(
            {
                "type": "tool_execution_end",
                "toolCallId": "call-1",
                "toolName": "read",
                "result": {"content": [{"type": "text", "text": "contents"}]},
                "isError": False,
            }
        )
        text_message("Line one\u2028still line one. Done.")
    elif message == "error":
        emit({"type": "message_start", "message": assistant([], "error")})
        emit(
            {
                "type": "message_end",
                "message": assistant(
                    [],
                    "error",
                    errorMessage='400 {"message":"thinking.type.enabled is not supported"}',
                ),
            }
        )
    elif message == "retry":
        emit({"type": "message_end", "message": assistant([], "error", errorMessage="529 busy")})
        emit(
            {
                "type": "auto_retry_start",
                "attempt": 1,
                "maxAttempts": 3,
                "delayMs": 1,
                "errorMessage": "529 overloaded",
            }
        )
        emit({"type": "auto_retry_end", "success": True, "attempt": 2})
        text_message("Recovered.")
    elif message == "hang":
        emit({"type": "message_start", "message": assistant([], "stop")})
        aborted.wait(10)
        emit({"type": "message_end", "message": assistant([], "aborted")})
    else:
        text_message(f"echo {message}")
    emit({"type": "agent_end", "messages": []})


def respond(command: dict, data: dict | None = None, error: str | None = None) -> None:
    record = {"id": command.get("id"), "type": "response", "command": command["type"]}
    record.update({"success": False, "error": error} if error else {"success": True})
    if data is not None:
        record["data"] = data
    emit(record)


def get_state() -> dict:
    return {
        "sessionId": state["session_id"],
        "sessionFile": str(session_file(state["session_id"])),
        "model": {"id": state["model"]},
        "thinkingLevel": state["thinking"],
        "isStreaming": False,
    }


emit(
    {
        "type": "extension_ui_request",
        "id": "n-1",
        "method": "notify",
        "message": "MCP server github is unavailable: could not start",
        "notifyType": "warning",
    }
)
log(
    {
        "type": "launch",
        "args": args,
        "has_config": "OPENINSPECT_PI_CONFIG" in os.environ,
        "agent_dir": os.environ.get("PI_CODING_AGENT_DIR"),
    }
)
buffer = b""
while True:
    chunk = os.read(0, 65536)
    if not chunk:
        break
    buffer += chunk
    while b"\n" in buffer:
        line, buffer = buffer.split(b"\n", 1)
        command = json.loads(line)
        log(command)
        kind = command["type"]
        if kind == "extension_ui_response":
            with ui_answered:
                ui_answers[command["id"]] = command
                ui_answered.notify_all()
        elif kind == "get_state":
            respond(command, get_state())
        elif kind == "new_session":
            state["session_id"] = str(uuid.uuid4())
            respond(command, {"cancelled": False})
        elif kind == "switch_session":
            header = json.loads(Path(command["sessionPath"]).read_text().splitlines()[0])
            state["session_id"] = header["id"]
            respond(command, {"cancelled": False})
        elif kind == "set_model":
            if command["modelId"] == "unknown":
                respond(command, error="Model not found")
            else:
                state["model"] = f"{command['provider']}/{command['modelId']}"
                respond(command, {"id": command["modelId"]})
        elif kind == "set_thinking_level":
            state["thinking"] = command["level"]
            respond(command)
        elif kind == "abort":
            aborted.set()
            respond(command)
        elif kind == "prompt":
            aborted.clear()
            respond(command)
            threading.Thread(target=run, args=(command["message"],), daemon=True).start()
        else:
            respond(command, error=f"unknown command {kind}")
time.sleep(0.05)
