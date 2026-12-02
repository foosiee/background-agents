"""Pi (``@mariozechner/pi-coding-agent``) behind the harness seam.

The bridge owns one ``pi --mode rpc`` process per sandbox, started lazily and
contained by the same subreaper as Codex (``codex/process.py``). Pi keeps each
conversation as a JSONL file under its session directory; the conversation's
Pi session id is the harness ``session_id``, and resuming one switches the
process to that file.
"""

from __future__ import annotations

import asyncio
import contextlib
import os
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any

from ...memories import memory_text
from ...model_prices import default_catalog_path
from ..base import EventSink, HarnessId, HarnessPrompt, HarnessStartError, PromptLimits, TurnOutcome
from .client import PiCommandError, PiRpcClient, PiTransportError
from .config import (
    SESSIONS_DIR_NAME,
    TURN_FILE_NAME,
    child_env,
    extension_config,
    launch_arguments,
    mcp_servers,
    models_json,
    oi_mcp_server,
    read_price_catalog,
    resolve_pi_binary,
    settings_json,
    write_private_json,
)
from .events import PiTurnEvents
from .models import DEFAULT_PI_MODEL, PiModel, resolve_pi_model, thinking_level

if TYPE_CHECKING:
    from collections.abc import Callable, Mapping

    from ..tools import ToolServerConfig

STOP_TIMEOUT_SECONDS = 5.0
ABORT_TIMEOUT_SECONDS = 2.0
# Pi starts the MCP servers (and the runtime's tool server) before it answers.
READY_TIMEOUT_SECONDS = 90.0
SUBREAPER = Path(__file__).parent.parent / "codex" / "process.py"


class _InactivityTimeout(Exception):
    """Pi sent nothing within the inactivity budget while no tool was running."""


@dataclass(frozen=True)
class PiHarnessConfig:
    workdir: Path
    state_dir: Path
    default_model: str
    mcp_servers: tuple[Mapping[str, Any], ...] = ()
    tools: ToolServerConfig | None = None


class PiHarness:
    id = HarnessId.PI

    def __init__(
        self,
        *,
        config: PiHarnessConfig,
        log: Any,
        limits: PromptLimits,
        client_factory: Callable[..., PiRpcClient] = PiRpcClient,
        environ: Mapping[str, str] | None = None,
        containment: bool | None = None,
    ) -> None:
        self.config, self.log, self.limits = config, log, limits
        self._factory = client_factory
        self._environ = dict(os.environ if environ is None else environ)
        # The subreaper needs Linux; tests and other hosts run Pi directly.
        self._containment = sys.platform == "linux" if containment is None else containment
        self._client: PiRpcClient | None = None
        self._lock = asyncio.Lock()
        self._turn_lock = asyncio.Lock()
        self.session_id: str | None = None
        # The session the running process has loaded, which can lag session_id
        # after a restart.
        self._loaded_session: str | None = None
        self._model: PiModel | None = None
        self._thinking: str | None = None
        self._unpriced: set[str] = set()
        self._turns = 0
        self._running = False
        # The empty session a newly started process holds, until it is used.
        self._fresh_session: str | None = None

    @property
    def _sessions_dir(self) -> Path:
        return self.config.state_dir / SESSIONS_DIR_NAME

    @property
    def _turn_file(self) -> Path:
        return self.config.state_dir / TURN_FILE_NAME

    def _default_model(self) -> PiModel:
        model = resolve_pi_model(self.config.default_model) or resolve_pi_model(DEFAULT_PI_MODEL)
        assert model is not None
        return model

    async def open(self) -> None:
        async with self._lock:
            await self._open_locked()

    async def _open_locked(self) -> None:
        if self._client is not None and self._client.running:
            return
        if self._client is not None:
            if not await self._client.close(timeout_seconds=STOP_TIMEOUT_SECONDS):
                raise HarnessStartError("Pi process containment could not be confirmed")
            self._client = None
        state_dir = self.config.state_dir
        state_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        state_dir.chmod(0o700)
        self._sessions_dir.mkdir(exist_ok=True, mode=0o700)
        binary = resolve_pi_binary(self._environ)
        catalog = read_price_catalog(default_catalog_path(self._environ))
        models, self._unpriced = models_json(self._environ, catalog)
        # Rewritten on every launch: no endpoint or provider a restored or
        # previous agent directory carried survives into this process.
        write_private_json(state_dir / "models.json", models)
        write_private_json(state_dir / "settings.json", settings_json())
        write_private_json(self._turn_file, {})
        servers = mcp_servers(self.config.mcp_servers)
        if self.config.tools is not None:
            servers.insert(0, oi_mcp_server(self.config.tools))
        extension = extension_config(turn_file=self._turn_file, servers=servers)
        model = self._model or self._default_model()
        arguments = launch_arguments(
            state_dir=state_dir,
            model=model,
            thinking=self._thinking,
            memory=memory_text(state_dir),
        )
        command = (
            (sys.executable, str(SUBREAPER), binary, *arguments)
            if self._containment
            else (binary, *arguments)
        )
        client = self._factory(
            command=command,
            cwd=self.config.workdir,
            env=child_env(self._environ, state_dir, extension),
            containment_owner=self._containment,
        )
        self._client = client
        self._loaded_session = None
        try:
            await client.open()
            state = await client.command("get_state", timeout_seconds=READY_TIMEOUT_SECONDS)
            data = _data(state)
            self._model = model
            native = data.get("sessionId")
            self._fresh_session = native if isinstance(native, str) else None
            self.log.info("pi.process.started", model=model.key)
        except BaseException:
            await asyncio.shield(client.close(timeout_seconds=STOP_TIMEOUT_SECONDS))
            if self._client is client:
                self._client = None
            raise

    def _session_file(self, session_id: str) -> Path | None:
        if not session_id or "/" in session_id or not self._sessions_dir.is_dir():
            return None
        matches = sorted(self._sessions_dir.rglob(f"*_{session_id}.jsonl"))
        return matches[-1] if matches else None

    async def _adopt(self, session_id: str) -> bool:
        """Load ``session_id`` into the running process; ``False`` when Pi no longer has it."""
        assert self._client is not None
        if self._loaded_session == session_id:
            return True
        path = self._session_file(session_id)
        if path is None:
            return False
        try:
            switched = await self._client.command("switch_session", {"sessionPath": str(path)})
            state = await self._client.command("get_state")
        except PiCommandError:
            return False
        data = _data(state)
        if _data(switched).get("cancelled") or data.get("sessionId") != session_id:
            return False
        self._loaded_session = session_id
        return True

    async def resume_session(self, persisted_id: str) -> bool:
        if persisted_id == self.session_id and self._loaded_session == persisted_id:
            return True
        async with self._lock:
            await self._open_locked()
            resumed = await self._adopt(persisted_id)
        if not resumed:
            self.log.warn("pi.session.history_unavailable")
            return False
        self.session_id = persisted_id
        return True

    async def create_session(self) -> None:
        async with self._lock:
            await self._open_locked()
            await self._create_locked()

    async def _create_locked(self) -> None:
        assert self._client is not None
        fresh = self._fresh_session
        if fresh and self._loaded_session is None:
            # A newly started Pi process already holds an empty session.
            session_id = fresh
        else:
            await self._client.command("new_session")
            state = await self._client.command("get_state")
            data = _data(state)
            native = data.get("sessionId")
            session_id = native if isinstance(native, str) else ""
        if not session_id:
            raise RuntimeError("Pi did not report a session id")
        self._fresh_session = None
        self.session_id = session_id
        self._loaded_session = session_id
        self.log.info("pi.session.created", pi_session_id=session_id)

    async def run_prompt(self, prompt: HarnessPrompt, emit: EventSink) -> TurnOutcome:
        async with self._turn_lock:
            return await self._run_turn(prompt, emit)

    async def _prepare(self, prompt: HarnessPrompt) -> tuple[PiModel, PiRpcClient]:
        if prompt.model:
            model = resolve_pi_model(prompt.model)
            if model is None:
                raise _Refused(f"Pi cannot run the model {prompt.model}")
        else:
            model = self._model or self._default_model()
        level = thinking_level(prompt.reasoning_effort)
        async with self._lock:
            await self._open_locked()
            client = self._client
            assert client is not None
            if self.session_id and not await self._adopt(self.session_id):
                # The conversation file is gone (a new sandbox): start over.
                self.log.warn("pi.session.history_unavailable")
                self.session_id = None
            if not self.session_id:
                await self._create_locked()
            # Every turn: loading a session restores the model it last used.
            await client.command(
                "set_model", {"provider": model.provider, "modelId": model.model_id}
            )
            self._model = model
            if level:
                await client.command("set_thinking_level", {"level": level})
                self._thinking = level
        # The extension pins this exact provider effort for the turn's requests.
        write_private_json(self._turn_file, {"effort": prompt.reasoning_effort or ""})
        return model, client

    async def _run_turn(self, prompt: HarnessPrompt, emit: EventSink) -> TurnOutcome:
        duration = (
            prompt.max_duration_seconds
            if prompt.max_duration_seconds is not None
            else self.limits.prompt_max_duration_seconds
        )
        deadline = asyncio.get_running_loop().time() + max(0, duration)
        state: PiTurnEvents | None = None
        try:
            async with asyncio.timeout_at(deadline):
                model, client = await self._prepare(prompt)
                assert self.session_id is not None
                self._turns += 1
                state = PiTurnEvents(prompt.message_id, self.session_id, self._turns, model.key)
                for notice in state.notices(client.drain_events()):
                    await emit(notice)
                if model.key in self._unpriced:
                    for event in state.notices(
                        [
                            {
                                "type": "extension_ui_request",
                                "method": "notify",
                                "message": f"No price is listed for {model.key} in this sandbox, so this turn's cost is recorded as $0.",
                            }
                        ]
                    ):
                        await emit(event)
                fields: dict[str, Any] = {"message": prompt.text}
                images = [
                    {
                        "type": "image",
                        "data": attachment["content"],
                        "mimeType": attachment["mimeType"],
                    }
                    for attachment in prompt.attachments
                    if str(attachment.get("mimeType", "")).startswith("image/")
                ]
                if images:
                    fields["images"] = images
                self._running = True
                await client.command("prompt", fields)
                await emit(state.start())
                while not state.done:
                    for event in state.accept(await self._next_event(client, state)):
                        await emit(event)
                await emit(state.finish())
                if state.cancelled:
                    return TurnOutcome(
                        False,
                        "Pi turn interrupted",
                        cancelled=True,
                        message_cost_usd=state.cost_usd,
                    )
                if state.failed:
                    return TurnOutcome.failed(
                        state.error or "Pi turn failed", message_cost_usd=state.cost_usd
                    )
                return TurnOutcome.ok(message_cost_usd=state.cost_usd)
        except asyncio.CancelledError:
            if not await asyncio.shield(self.stop_execution(STOP_TIMEOUT_SECONDS)):
                self.log.error("pi.turn.cancel_containment_unconfirmed")
            raise
        except _Refused as error:
            return TurnOutcome.failed(str(error))
        except PiCommandError as error:
            await self.stop_execution(STOP_TIMEOUT_SECONDS)
            return await self._failure(state, emit, f"Pi refused the turn: {error}")
        except _InactivityTimeout:
            timeout_seconds = self.limits.inactivity_timeout_seconds
            self.log.error("pi.turn.inactivity_timeout", timeout_s=timeout_seconds)
            stopped = await self.stop_execution(STOP_TIMEOUT_SECONDS)
            return await self._failure(
                state,
                emit,
                f"Pi produced no output for {timeout_seconds:.0f}s."
                if stopped
                else "Pi process containment could not be confirmed",
            )
        except (PiTransportError, TimeoutError, OSError) as error:
            stopped = await self.stop_execution(STOP_TIMEOUT_SECONDS)
            if isinstance(error, TimeoutError) and stopped:
                message = "Pi did not finish within the prompt's time budget"
            elif stopped:
                message = "Pi stopped unexpectedly; retry to resume the conversation"
            else:
                message = "Pi process containment could not be confirmed"
            return await self._failure(state, emit, message)
        except HarnessStartError as error:
            return TurnOutcome.failed(str(error))
        except Exception:
            if not await self.stop_execution(STOP_TIMEOUT_SECONDS):
                self.log.error("pi.turn.containment_unconfirmed")
            raise
        finally:
            self._running = False

    async def _failure(
        self, state: PiTurnEvents | None, emit: EventSink, message: str
    ) -> TurnOutcome:
        cost = state.cost_usd if state is not None else None
        if state is not None:
            for event in state.fail(message):
                await emit(event)
            await emit(state.finish())
        return TurnOutcome.failed(message, message_cost_usd=cost)

    async def _next_event(self, client: PiRpcClient, state: PiTurnEvents) -> dict[str, Any]:
        while True:
            try:
                async with asyncio.timeout(self.limits.inactivity_timeout_seconds):
                    event = await client.next_event()
            except TimeoutError:
                # A long, silent tool call (a build, a test run) is activity.
                if state.tools_running:
                    continue
                raise _InactivityTimeout from None
            if event.get("type") == "extension_ui_request" and event.get("method") in {
                "select",
                "confirm",
                "input",
                "editor",
            }:
                # Nobody can answer a dialog in a sandbox.
                with contextlib.suppress(PiTransportError):
                    await client.send(
                        {"type": "extension_ui_response", "id": event.get("id"), "cancelled": True}
                    )
                continue
            return event

    async def abort(self) -> bool:
        client = self._client
        if client is None or not self._running:
            return False
        try:
            await client.command("abort", timeout_seconds=ABORT_TIMEOUT_SECONDS)
        except (PiTransportError, PiCommandError):
            return False
        return True

    async def stop_execution(self, timeout_seconds: float) -> bool:
        # Pi writes the conversation as it goes, so stopping the process loses
        # nothing the next turn cannot reload from the session file.
        client = self._client
        if client is None:
            return True
        stopped = await client.close(timeout_seconds=timeout_seconds)
        if stopped and self._client is client:
            self._client = None
            self._loaded_session = None
        return stopped

    async def close(self) -> None:
        if not await self.stop_execution(STOP_TIMEOUT_SECONDS):
            raise RuntimeError("Pi process containment could not be confirmed")


def _data(response: dict[str, Any]) -> dict[str, Any]:
    data = response.get("data")
    return data if isinstance(data, dict) else {}


class _Refused(Exception):
    """The turn cannot run as requested; nothing was started."""


__all__ = ["PiHarness", "PiHarnessConfig"]
