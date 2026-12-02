"""Pi's ``--mode rpc`` transport: strict JSONL over the child's stdin and stdout.

Records are split on LF only (Pi's protocol allows U+2028/U+2029 inside JSON
strings, which generic line readers treat as newlines), and stdout is read
continuously by one task so Pi never blocks on a full pipe. Responses are
matched to commands by ``id``; every other record is an event, queued for the
harness. No frame bodies are logged: they carry model and tool content.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import re
import signal
from typing import TYPE_CHECKING, Any

from ...process_output import wait_for_process_exit

if TYPE_CHECKING:
    from collections.abc import Mapping, Sequence
    from pathlib import Path

READ_CHUNK_BYTES = 64 * 1024
# A record above this is dropped, keeping only its ``type``: ``agent_end``
# repeats a whole run's messages and must still end the turn.
MAX_FRAME_BYTES = 16 * 1024 * 1024
MAX_QUEUED_EVENT_BYTES = 128 * 1024 * 1024
COMMAND_TIMEOUT_SECONDS = 30.0
_TYPE_PATTERN = re.compile(rb'"type"\s*:\s*"([A-Za-z0-9_]{1,64})"')


class PiTransportError(RuntimeError):
    """The pipe failed or Pi exited; a submitted command's outcome may be uncertain."""


class PiCommandError(RuntimeError):
    """Pi answered a command with ``success: false``."""


class PiRpcClient:
    def __init__(
        self,
        *,
        command: Sequence[str],
        cwd: Path,
        env: Mapping[str, str],
        containment_owner: bool = False,
    ) -> None:
        self._command = tuple(command)
        self._cwd = cwd
        self._env = dict(env)
        self._containment_owner = containment_owner
        self._process: asyncio.subprocess.Process | None = None
        self._reader: asyncio.Task[None] | None = None
        self._stderr: asyncio.Task[None] | None = None
        self._pending: dict[str, asyncio.Future[dict[str, Any]]] = {}
        self._events: asyncio.Queue[tuple[dict[str, Any], int] | None] = asyncio.Queue()
        self._queued_bytes = 0
        self._write_lock = asyncio.Lock()
        self._sequence = 0
        self._failure: str | None = None
        self._close_task: asyncio.Task[bool] | None = None

    @property
    def running(self) -> bool:
        return self._process is not None and self._process.returncode is None and not self._failure

    async def open(self) -> None:
        if self._process is not None:
            raise PiTransportError("Pi client is already open")
        self._process = await asyncio.create_subprocess_exec(
            *self._command,
            cwd=self._cwd,
            env=self._env,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            start_new_session=True,
        )
        self._reader = asyncio.create_task(self._read(), name="pi-jsonl-reader")
        self._stderr = asyncio.create_task(self._drain_stderr(), name="pi-stderr-drain")

    async def command(
        self,
        command_type: str,
        fields: Mapping[str, Any] | None = None,
        *,
        timeout_seconds: float = COMMAND_TIMEOUT_SECONDS,
    ) -> dict[str, Any]:
        """Send one command and return its response (``success: true``)."""
        self._sequence += 1
        request_id = f"oi-{self._sequence}"
        future: asyncio.Future[dict[str, Any]] = asyncio.get_running_loop().create_future()
        self._pending[request_id] = future
        try:
            async with asyncio.timeout(timeout_seconds):
                await self.send({"id": request_id, "type": command_type, **(fields or {})})
                response = await future
        except TimeoutError:
            raise PiTransportError(
                f"Pi {command_type} response timed out; outcome uncertain"
            ) from None
        finally:
            self._pending.pop(request_id, None)
            if not future.done():
                future.cancel()
            elif not future.cancelled():
                future.exception()
        if response.get("success") is not True:
            error = response.get("error")
            raise PiCommandError(error if isinstance(error, str) else f"Pi refused {command_type}")
        return response

    async def send(self, frame: Mapping[str, Any]) -> None:
        """Write one record without waiting for a response."""
        encoded = json.dumps(frame, separators=(",", ":")).encode() + b"\n"
        async with self._write_lock:
            process = self._process
            if self._failure or process is None or process.stdin is None:
                raise PiTransportError(self._failure or "Pi transport is not open")
            try:
                process.stdin.write(encoded)
                await process.stdin.drain()
            except (ConnectionError, BrokenPipeError):
                raise PiTransportError("Pi input pipe closed") from None

    async def next_event(self) -> dict[str, Any]:
        if self._failure and self._events.empty():
            raise PiTransportError(self._failure)
        item = await self._events.get()
        if item is None:
            raise PiTransportError(self._failure or "Pi transport closed")
        event, size = item
        self._queued_bytes -= size
        return event

    def drain_events(self) -> list[dict[str, Any]]:
        """Events already queued (between turns), without waiting."""
        drained: list[dict[str, Any]] = []
        while not self._events.empty():
            item = self._events.get_nowait()
            if item is None:
                # Keep the closed marker for the next reader.
                self._events.put_nowait(None)
                break
            event, size = item
            self._queued_bytes -= size
            drained.append(event)
        return drained

    async def _read(self) -> None:
        assert self._process is not None and self._process.stdout is not None
        stdout = self._process.stdout
        buffer = bytearray()
        # The head of a record that outgrew the frame limit, while it is skipped.
        oversized: bytes | None = None
        try:
            while chunk := await stdout.read(READ_CHUNK_BYTES):
                start = 0
                while (newline := chunk.find(b"\n", start)) >= 0:
                    piece = chunk[start:newline]
                    start = newline + 1
                    if oversized is not None:
                        self._accept_oversized(oversized)
                        oversized = None
                        continue
                    buffer += piece
                    record = bytes(buffer)
                    buffer.clear()
                    self._accept(record)
                rest = chunk[start:]
                if oversized is None:
                    buffer += rest
                    if len(buffer) > MAX_FRAME_BYTES:
                        oversized = bytes(buffer[:4096])
                        buffer.clear()
            if buffer:
                self._accept(bytes(buffer))
            self._fail("Pi exited")
        except asyncio.CancelledError:
            raise
        except Exception:
            self._fail("Pi emitted an invalid or excessive protocol record")

    def _accept(self, record: bytes) -> None:
        record = record.removesuffix(b"\r")
        if not record.strip():
            return
        try:
            frame = json.loads(record)
        except ValueError:
            # Pi guards stdout; a stray line is not worth failing the session.
            return
        if not isinstance(frame, dict):
            return
        if frame.get("type") == "response" and isinstance(frame.get("id"), str):
            future = self._pending.get(frame["id"])
            if future is not None and not future.done():
                future.set_result(frame)
            return
        self._enqueue(frame, len(record))

    def _accept_oversized(self, head: bytes) -> None:
        match = _TYPE_PATTERN.search(head)
        if match:
            self._enqueue({"type": match.group(1).decode(), "oversized": True}, len(head))

    def _enqueue(self, frame: dict[str, Any], size: int) -> None:
        if self._queued_bytes + size > MAX_QUEUED_EVENT_BYTES:
            raise ValueError("event backlog")
        self._queued_bytes += size
        self._events.put_nowait((frame, size))

    async def _drain_stderr(self) -> None:
        assert self._process is not None and self._process.stderr is not None
        # Drained without retention: Pi's diagnostics can include model or tool content.
        while await self._process.stderr.read(8192):
            pass

    def _fail(self, message: str) -> None:
        self._failure = self._failure or message
        for future in self._pending.values():
            if not future.done():
                future.set_exception(PiTransportError(self._failure))
        self._events.put_nowait(None)

    async def close(self, *, timeout_seconds: float = 5.0) -> bool:
        """Stop Pi and every process it started; ``True`` once that is confirmed."""
        if self._close_task is None or self._close_task.done():
            self._close_task = asyncio.create_task(self._close_owned(timeout_seconds))
        try:
            async with asyncio.timeout(max(0, timeout_seconds)):
                return await asyncio.shield(self._close_task)
        except TimeoutError:
            return False

    async def _close_owned(self, timeout_seconds: float) -> bool:
        deadline = asyncio.get_running_loop().time() + max(0, timeout_seconds)
        self._fail("Pi transport closed")
        if self._reader:
            self._reader.cancel()
        process = self._process
        stopped = process is None
        if process is not None:
            if process.stdin:
                process.stdin.close()
            if process.returncode is None:
                with contextlib.suppress(ProcessLookupError):
                    os.killpg(process.pid, signal.SIGTERM)
                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(
                        wait_for_process_exit(process), max(0, timeout_seconds * 0.85)
                    )
            # A successful subreaper exit proves containment; never signal a
            # group that may no longer be ours.
            if process.returncode is None or not self._containment_owner:
                with contextlib.suppress(ProcessLookupError):
                    os.killpg(process.pid, signal.SIGKILL)
            try:
                await asyncio.wait_for(
                    wait_for_process_exit(process),
                    max(0.001, deadline - asyncio.get_running_loop().time()),
                )
                stopped = not self._containment_owner or process.returncode == 0
            except TimeoutError:
                stopped = False
        tasks = [task for task in (self._reader, self._stderr) if task]
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        return stopped
