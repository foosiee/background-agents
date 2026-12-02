"""Pure projection of one Pi run's RPC events onto bridge events.

A run is everything Pi emits between accepting a prompt and ``agent_end``
(``agent_settled`` in newer Pi): assistant messages streamed as
``message_update`` deltas, tool executions, automatic retries and compaction.
The bridge receives the same vocabulary the other harnesses emit:
``step_start``, cumulative ``token`` text, ``tool_call`` upserts,
``context_compacted``, ``warning``, ``error`` and ``step_finish``.
"""

from __future__ import annotations

import json
import time
from typing import Any

from ..codex.events import _clip as clip_diagnostic

MAX_ASSISTANT_TEXT_CHARS = 64 * 1024
TEXT_UPDATE_INTERVAL_SECONDS = 0.1
TEXT_TRUNCATION_NOTICE = "\n\n[Response exceeds the display limit; remaining text omitted.]"
TURN_FAILED_MESSAGE = "Pi turn failed"
TERMINAL_EVENTS = frozenset({"agent_end", "agent_settled"})

# Pi's built-in tools under the names (and argument keys) the web formats.
TOOL_NAMES = {"find": "glob", "ls": "list"}
PATH_TOOLS = frozenset({"read", "edit", "write"})


def _text_of(content: Any) -> str:
    """Text blocks of a Pi message or tool result, joined."""
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return ""
    parts = []
    for block in content:
        if isinstance(block, dict) and block.get("type") == "text":
            text = block.get("text")
            if isinstance(text, str):
                parts.append(text)
    return "".join(parts)


def tool_args(tool: str, args: Any) -> dict[str, Any]:
    if not isinstance(args, dict):
        return {}
    projected = dict(args)
    if tool in PATH_TOOLS and isinstance(args.get("path"), str):
        # The web reads OpenCode's filePath; Pi's tools take path.
        projected.setdefault("filePath", args["path"])
    return projected


def tool_result_output(result: Any) -> str:
    if isinstance(result, dict):
        text = _text_of(result.get("content"))
        if text or "content" in result:
            return text
        return json.dumps(result)
    if isinstance(result, str):
        return result
    return "" if result is None else json.dumps(result)


class PiTurnEvents:
    def __init__(self, message_id: str, session_id: str, turn: int, model: str) -> None:
        self.message_id = message_id
        self.model = model
        self.step_id = f"pi:{session_id}:{turn}"
        # Text of each assistant message in this run, in order.
        self._segments: list[str] = []
        self._open_segment = False
        self._text_length = 0
        self._text_truncated = False
        self._text_dirty = False
        self._last_text_at: float | None = None
        self._last_text = ""
        self._tools: dict[str, tuple[str, dict[str, Any]]] = {}
        self._warned: set[str] = set()
        self.tokens = {"input": 0, "output": 0, "cache_read": 0, "cache_write": 0}
        self.cost_usd = 0.0
        self.has_usage = False
        # The last assistant message decides the outcome: a retried error is not final.
        self.stop_reason: str | None = None
        self.error: str | None = None
        self._error_reported = False
        self.done = False

    @property
    def tools_running(self) -> bool:
        """A tool is executing: its silence is not inactivity."""
        return bool(self._tools)

    def start(self) -> dict[str, Any]:
        return {
            "type": "step_start",
            "messageId": self.message_id,
            "stepId": self.step_id,
            "model": self.model,
        }

    def finish(self) -> dict[str, Any]:
        tokens: dict[str, Any] = {
            "input": self.tokens["input"],
            "output": self.tokens["output"],
            "cache": {"read": self.tokens["cache_read"], "write": self.tokens["cache_write"]},
        }
        return {
            "type": "step_finish",
            "messageId": self.message_id,
            "stepId": self.step_id,
            "model": self.model,
            **({"tokens": tokens} if self.has_usage else {}),
            "cost": self.cost_usd,
            "messageCostUsd": self.cost_usd,
            "reason": self.stop_reason or "unknown",
        }

    @property
    def cancelled(self) -> bool:
        return self.stop_reason == "aborted"

    @property
    def failed(self) -> bool:
        return self.stop_reason == "error"

    def accept(self, event: dict[str, Any]) -> list[dict[str, Any]]:
        kind = event.get("type")
        if kind in TERMINAL_EVENTS:
            self.done = True
            events = self._text_event(force=True)
            if self.failed:
                events.extend(self._failed(self.error or TURN_FAILED_MESSAGE))
            return events
        if kind == "message_update":
            delta = event.get("assistantMessageEvent")
            if isinstance(delta, dict) and delta.get("type") == "text_delta":
                self._append_text(str(delta.get("delta") or ""))
                return self._text_event()
            return []
        if kind == "message_start":
            message = event.get("message")
            if isinstance(message, dict) and message.get("role") == "assistant":
                self._segments.append("")
                self._open_segment = True
            return []
        if kind == "message_end":
            message = event.get("message")
            if isinstance(message, dict) and message.get("role") == "assistant":
                return self._assistant_end(message)
            return []
        if kind == "tool_execution_start":
            call_id, tool, args = self._tool_identity(event)
            self._tools[call_id] = (tool, args)
            return [self._tool_event(call_id, tool, args, "running", "")]
        if kind == "tool_execution_end":
            call_id, tool, args = self._tool_identity(event)
            tool, args = self._tools.pop(call_id, (tool, args))
            status = "error" if event.get("isError") is True else "completed"
            return [
                self._tool_event(
                    call_id, tool, args, status, tool_result_output(event.get("result"))
                )
            ]
        if kind == "auto_retry_start":
            attempt, limit = event.get("attempt"), event.get("maxAttempts")
            summary = "Pi hit a model error and is retrying"
            if isinstance(attempt, int) and isinstance(limit, int):
                summary += f" (attempt {attempt} of {limit})"
            detail = event.get("errorMessage")
            return self._warning(f"{summary}: {detail}" if isinstance(detail, str) else summary)
        if kind == "auto_retry_end":
            if event.get("success") is False and isinstance(event.get("finalError"), str):
                self.error = clip_diagnostic(event["finalError"])
            return []
        if kind == "compaction_end":
            if isinstance(event.get("result"), dict):
                events = self._text_event(force=True)
                events.append({"type": "context_compacted", "messageId": self.message_id})
                return events
            if isinstance(event.get("errorMessage"), str):
                return self._warning(
                    f"Pi could not compact the conversation: {event['errorMessage']}"
                )
            return []
        if kind == "extension_error":
            return self._warning(f"Pi extension error: {event.get('error')}")
        if kind == "extension_ui_request" and event.get("method") == "notify":
            if event.get("notifyType") in {"warning", "error"}:
                return self._warning(event.get("message"))
        return []

    def notices(self, events: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """Warnings among events Pi emitted between turns (an MCP server that failed to start)."""
        return [notice for event in events for notice in self._between_turns(event)]

    def _between_turns(self, event: dict[str, Any]) -> list[dict[str, Any]]:
        if event.get("type") == "extension_ui_request" and event.get("method") == "notify":
            return self._warning(event.get("message"))
        if event.get("type") == "extension_error":
            return self._warning(f"Pi extension error: {event.get('error')}")
        return []

    def fail(self, message: str) -> list[dict[str, Any]]:
        """Report a failure the run itself did not (transport loss, timeout)."""
        self.stop_reason = "error"
        self.error = message
        return [*self._text_event(force=True), *self._failed(message)]

    def _assistant_end(self, message: dict[str, Any]) -> list[dict[str, Any]]:
        text = _text_of(message.get("content"))
        if self._open_segment and self._segments:
            self._replace_last(text)
        elif text:
            self._segments.append("")
            self._replace_last(text)
        self._open_segment = False
        usage = message.get("usage")
        if isinstance(usage, dict):
            for key, native in (
                ("input", "input"),
                ("output", "output"),
                ("cache_read", "cacheRead"),
                ("cache_write", "cacheWrite"),
            ):
                value = usage.get(native)
                if isinstance(value, int) and value >= 0:
                    self.tokens[key] += value
                    self.has_usage = True
            cost = usage.get("cost")
            total = cost.get("total") if isinstance(cost, dict) else None
            if isinstance(total, int | float) and total >= 0:
                self.cost_usd += float(total)
        reason = message.get("stopReason")
        self.stop_reason = reason if isinstance(reason, str) else None
        if self.stop_reason == "error":
            detail = message.get("errorMessage")
            self.error = clip_diagnostic(detail) if isinstance(detail, str) else TURN_FAILED_MESSAGE
        elif self.stop_reason != "aborted":
            self.error = None
        return self._text_event(force=True)

    def _tool_identity(self, event: dict[str, Any]) -> tuple[str, str, dict[str, Any]]:
        native = str(event.get("toolName") or "tool")
        tool = TOOL_NAMES.get(native, native)
        return str(event.get("toolCallId") or ""), tool, tool_args(tool, event.get("args"))

    def _tool_event(
        self, call_id: str, tool: str, args: dict[str, Any], status: str, output: str
    ) -> dict[str, Any]:
        # Transport sizing belongs to EventForwarder (event_size.truncate_tool_call).
        return {
            "type": "tool_call",
            "messageId": self.message_id,
            "callId": f"pi:{call_id}",
            "tool": tool,
            "args": args,
            "status": status,
            "output": output,
        }

    def _failed(self, message: str) -> list[dict[str, Any]]:
        if self._error_reported:
            return []
        self._error_reported = True
        return [{"type": "error", "error": message, "messageId": self.message_id}]

    def _warning(self, message: Any) -> list[dict[str, Any]]:
        if not isinstance(message, str) or not message.strip():
            return []
        message = clip_diagnostic(message)
        if message in self._warned:
            return []
        self._warned.add(message)
        return [{"type": "warning", "scope": "provider", "message": message}]

    def _append_text(self, text: str) -> None:
        if not self._open_segment:
            self._segments.append("")
            self._open_segment = True
        self._replace_last(self._segments[-1] + text)

    def _replace_last(self, text: str) -> None:
        previous = self._segments[-1]
        separator = 2 if len(self._segments) > 1 else 0
        used = self._text_length - len(previous)
        remaining = max(0, MAX_ASSISTANT_TEXT_CHARS - used - separator)
        if len(text) > remaining:
            self._text_truncated = True
        retained = text[:remaining]
        self._segments[-1] = retained
        self._text_length = used + len(retained)
        self._text_dirty = True

    def _text_event(self, *, force: bool = False) -> list[dict[str, Any]]:
        if not self._text_dirty:
            return []
        now = time.monotonic()
        if (
            not force
            and self._last_text_at is not None
            and now - self._last_text_at < TEXT_UPDATE_INTERVAL_SECONDS
        ):
            return []
        text = "\n\n".join(segment for segment in self._segments if segment)
        if self._text_truncated:
            text += TEXT_TRUNCATION_NOTICE
        self._text_dirty = False
        if text == self._last_text:
            return []
        self._last_text_at = now
        self._last_text = text
        return [{"type": "token", "messageId": self.message_id, "content": text}]
