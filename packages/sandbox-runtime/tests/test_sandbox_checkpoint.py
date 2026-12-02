"""Runtime checkpoint capture, upload and restore (sandbox_checkpoint.py)."""

from __future__ import annotations

import json
import sqlite3
import subprocess
import tarfile
import time
from typing import TYPE_CHECKING
from unittest.mock import AsyncMock, MagicMock

import httpx
import pytest

from sandbox_runtime.harness.base import HarnessId
from sandbox_runtime.repo_config import RepoEntry
from sandbox_runtime.sandbox_checkpoint import (
    RESTORE_CHECKPOINT_ENV_VAR,
    CheckpointError,
    CheckpointRestorer,
    StateRoot,
    download_checkpoint,
    harness_state_roots,
    restore_checkpoint,
    upload_checkpoint,
    write_checkpoint,
)
from tests.test_bridge_shutdown_preparation import (
    ShutdownPreparationHarness,
    establish_generation,
    make_bridge,
    prepare_command,
)

if TYPE_CHECKING:
    from pathlib import Path


def git(repo: Path, *args: str) -> str:
    return subprocess.run(
        ["git", "-C", str(repo), *args],
        capture_output=True,
        text=True,
        check=True,
        env={
            "GIT_AUTHOR_NAME": "t",
            "GIT_AUTHOR_EMAIL": "t@example.com",
            "GIT_COMMITTER_NAME": "t",
            "GIT_COMMITTER_EMAIL": "t@example.com",
            "HOME": str(repo.parent),
            "PATH": "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin",
        },
    ).stdout.strip()


@pytest.fixture
def origin(tmp_path: Path) -> Path:
    seed = tmp_path / "seed"
    seed.mkdir()
    git(seed, "init", "-q", "-b", "main")
    (seed / "README.md").write_text("hello\n")
    (seed / "remove-me.txt").write_text("bye\n")
    (seed / ".gitignore").write_text("node_modules/\n")
    git(seed, "add", "-A")
    git(seed, "commit", "-q", "-m", "seed")
    bare = tmp_path / "origin.git"
    git(tmp_path, "clone", "-q", "--bare", str(seed), str(bare))
    return bare


def clone(origin: Path, path: Path) -> RepoEntry:
    git(origin.parent, "clone", "-q", str(origin), str(path))
    return RepoEntry(owner="acme", name="app", branch="main", path=path, base_sha=None)


def make_agent_work(repo: Path) -> str:
    """A local commit on a new branch plus every kind of uncommitted change."""
    git(repo, "checkout", "-q", "-b", "agent/work")
    (repo / "committed.txt").write_text("local commit\n")
    git(repo, "add", "committed.txt")
    git(repo, "commit", "-q", "-m", "local")
    (repo / "README.md").write_text("hello, edited\n")
    (repo / "staged.txt").write_text("staged\n")
    git(repo, "add", "staged.txt")
    (repo / "untracked.txt").write_text("remember: PELICAN\n")
    (repo / "remove-me.txt").unlink()
    (repo / "node_modules").mkdir()
    (repo / "node_modules" / "big.js").write_text("ignored\n")
    return git(repo, "rev-parse", "HEAD")


def opencode_home(home: Path) -> Path:
    data = home / ".local" / "share" / "opencode"
    (data / "storage").mkdir(parents=True)
    (data / "bin").mkdir()
    (data / "bin" / "rg").write_text("binary")
    with sqlite3.connect(data / "opencode.db") as db:
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("CREATE TABLE session (id TEXT)")
        db.execute("INSERT INTO session VALUES ('ses_123')")
    (data / "storage" / "message.json").write_text('{"word": "PELICAN"}')
    return data


def test_round_trip_restores_repository_and_harness_state(tmp_path: Path, origin: Path) -> None:
    old_home = tmp_path / "old-home"
    old_home.mkdir()
    repo = clone(origin, old_home / "app")
    repo = RepoEntry(repo.owner, repo.name, repo.branch, repo.path, base_sha="base-1")
    head = make_agent_work(repo.path)
    opencode_home(old_home)
    state = old_home / ".openinspect" / "state"
    state.mkdir(parents=True)
    (state / "agent-session-id").write_text("ses_123")
    roots = harness_state_roots(
        HarnessId.OPENCODE,
        home=old_home,
        environ={},
        state_files=(state / "agent-session-id", state / "opencode-session-id"),
    )
    archive = tmp_path / "checkpoint.tar.gz"
    manifest = write_checkpoint(
        archive,
        repositories=[repo],
        state_roots=roots,
        home=old_home,
        max_bytes=10_000_000,
        log=MagicMock(),
    )
    assert manifest["repositories"][0]["head"] == head
    assert manifest["repositories"][0]["branch"] == "agent/work"
    # The agent's own index is untouched by the checkpoint.
    assert git(repo.path, "diff", "--cached", "--name-only") == "staged.txt"
    assert "refs/open-inspect" not in git(repo.path, "for-each-ref")
    with tarfile.open(archive) as tar:
        names = tar.getnames()
    assert not any("/bin/" in name for name in names)
    assert not any(name.endswith("-wal") for name in names)

    new_home = tmp_path / "new-home"
    new_home.mkdir()
    fresh = clone(origin, new_home / "app")
    warn = MagicMock()
    restored = restore_checkpoint(
        archive, repositories=[fresh], home=new_home, warn=warn, log=MagicMock()
    )

    warn.assert_not_called()
    assert restored[0].base_sha == "base-1"
    path = fresh.path
    assert git(path, "rev-parse", "HEAD") == head
    assert git(path, "symbolic-ref", "--short", "HEAD") == "agent/work"
    assert (path / "README.md").read_text() == "hello, edited\n"
    assert (path / "untracked.txt").read_text() == "remember: PELICAN\n"
    assert (path / "staged.txt").exists()
    assert not (path / "remove-me.txt").exists()
    assert not (path / "node_modules").exists()
    status = git(path, "status", "--porcelain")
    assert "M README.md" in status
    assert " D remove-me.txt" in status
    assert "?? untracked.txt" in status
    assert "refs/open-inspect" not in git(path, "for-each-ref")
    data = new_home / ".local" / "share" / "opencode"
    with sqlite3.connect(data / "opencode.db") as db:
        assert db.execute("SELECT id FROM session").fetchall() == [("ses_123",)]
    assert json.loads((data / "storage" / "message.json").read_text()) == {"word": "PELICAN"}
    assert not (data / "bin").exists()
    assert (new_home / ".openinspect" / "state" / "agent-session-id").read_text() == "ses_123"


def test_restore_fetches_pushed_history_the_clone_lacks(tmp_path: Path, origin: Path) -> None:
    repo = clone(origin, tmp_path / "old")
    head = make_agent_work(repo.path)
    git(repo.path, "push", "-q", "origin", "agent/work")
    archive = tmp_path / "checkpoint.tar.gz"
    write_checkpoint(
        archive,
        repositories=[repo],
        state_roots=[],
        home=tmp_path,
        max_bytes=10_000_000,
        log=MagicMock(),
    )
    # The pushed commit is a prerequisite, not in the bundle.
    fresh = clone(origin, tmp_path / "new")
    git(fresh.path, "update-ref", "-d", "refs/remotes/origin/agent/work")
    git(fresh.path, "reflog", "expire", "--expire=now", "--all")
    git(fresh.path, "gc", "-q", "--prune=now")
    restore_checkpoint(
        archive, repositories=[fresh], home=tmp_path, warn=MagicMock(), log=MagicMock()
    )
    assert git(fresh.path, "rev-parse", "HEAD") == head
    assert (fresh.path / "untracked.txt").exists()


def test_checkpoint_over_the_size_limit_is_refused(tmp_path: Path, origin: Path) -> None:
    repo = clone(origin, tmp_path / "app")
    (repo.path / "untracked.bin").write_bytes(bytes(range(256)) * 4000)
    with pytest.raises(CheckpointError, match="limit"):
        write_checkpoint(
            tmp_path / "checkpoint.tar.gz",
            repositories=[repo],
            state_roots=[],
            home=tmp_path,
            max_bytes=1_000,
            log=MagicMock(),
        )


def test_state_outside_home_and_traversal_are_never_written(tmp_path: Path) -> None:
    home = tmp_path / "home"
    (home / "sessions").mkdir(parents=True)
    (home / "sessions" / "a.jsonl").write_text("{}")
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret").write_text("x")
    archive = tmp_path / "c.tar.gz"
    manifest = write_checkpoint(
        archive,
        repositories=[],
        state_roots=[StateRoot(home / "sessions"), StateRoot(outside)],
        home=home,
        max_bytes=1_000_000,
        log=MagicMock(),
    )
    assert manifest["state"] == [str(home / "sessions")]

    evil = tmp_path / "evil.tar.gz"
    with tarfile.open(evil, "w:gz") as tar:
        manifest_path = tmp_path / "manifest.json"
        manifest_path.write_text(json.dumps({"version": 1, "repositories": [], "state": []}))
        tar.add(manifest_path, "manifest.json")
        tar.add(outside / "secret", "home/../../escaped")
    target = tmp_path / "target-home"
    target.mkdir()
    with pytest.raises((tarfile.TarError, CheckpointError)):
        restore_checkpoint(evil, repositories=[], home=target, warn=MagicMock(), log=MagicMock())
    assert not (tmp_path / "escaped").exists()


def test_unknown_format_is_refused(tmp_path: Path) -> None:
    archive = tmp_path / "c.tar.gz"
    manifest = tmp_path / "manifest.json"
    manifest.write_text(json.dumps({"version": 99}))
    with tarfile.open(archive, "w:gz") as tar:
        tar.add(manifest, "manifest.json")
    with pytest.raises(CheckpointError, match="format"):
        restore_checkpoint(
            archive, repositories=[], home=tmp_path, warn=MagicMock(), log=MagicMock()
        )


def test_pi_state_root_is_its_session_directory(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("HOME", str(tmp_path))
    roots = harness_state_roots(HarnessId.PI, home=tmp_path, environ={})
    assert [root.path for root in roots] == [tmp_path / ".openinspect" / "pi" / "sessions"]
    assert harness_state_roots(HarnessId.CLAUDE, home=tmp_path, environ={}) == []


@pytest.mark.asyncio
async def test_upload_and_download_use_the_sandbox_token(tmp_path: Path) -> None:
    stored: dict[str, bytes] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.headers["Authorization"] == "Bearer sandbox-token"
        if request.method == "POST":
            assert request.url.raw_path == b"/sessions/session%2F1/sandbox-checkpoints"
            stored["ckpt12345"] = request.content
            return httpx.Response(201, json={"checkpointId": "ckpt12345", "sizeBytes": 5})
        assert request.url.raw_path == b"/sessions/session%2F1/sandbox-checkpoints/ckpt12345"
        return httpx.Response(200, content=stored["ckpt12345"])

    def client(**kwargs):
        return httpx.AsyncClient(transport=httpx.MockTransport(handler), **kwargs)

    source = tmp_path / "in"
    source.write_bytes(b"bytes")
    common = {
        "control_plane_url": "https://cp.example.com/",
        "session_id": "session/1",
        "auth_token": "sandbox-token",
        "client_factory": client,
    }
    result = await upload_checkpoint(source, timeout_seconds=5, **common)
    assert result == {"id": "ckpt12345", "sizeBytes": 5}
    out = tmp_path / "out"
    await download_checkpoint("ckpt12345", out, **common)
    assert out.read_bytes() == b"bytes"
    with pytest.raises(CheckpointError, match="size limit"):
        await download_checkpoint("ckpt12345", tmp_path / "small", max_bytes=2, **common)


@pytest.mark.asyncio
async def test_restorer_failure_warns_and_keeps_the_clone(tmp_path: Path, monkeypatch) -> None:
    restorer = CheckpointRestorer.from_env(
        {RESTORE_CHECKPOINT_ENV_VAR: "ckpt12345"},
        control_plane_url="https://cp.example.com",
        session_id="s",
        auth_token="t",
        log=MagicMock(),
    )
    assert restorer is not None
    monkeypatch.setattr(
        "sandbox_runtime.sandbox_checkpoint.download_checkpoint",
        AsyncMock(side_effect=CheckpointError("checkpoint download refused (HTTP 404)")),
    )
    repo = RepoEntry("acme", "app", "main", tmp_path)
    warn = MagicMock()
    assert await restorer.restore([repo], warn) == [repo]
    assert "could not be restored" in warn.call_args.args[0]
    assert (
        CheckpointRestorer.from_env(
            {}, control_plane_url="https://cp", session_id="s", auth_token="t", log=None
        )
        is None
    )


@pytest.mark.asyncio
async def test_prepare_reports_the_checkpoint_only_when_asked() -> None:
    bridge = make_bridge(ShutdownPreparationHarness())
    bridge._capture_checkpoint = AsyncMock(return_value={"id": "ckpt12345", "sizeBytes": 9})
    await establish_generation(bridge)
    await bridge._handle_command(
        prepare_command(stopByMs=time.time() * 1000 + 30_000, checkpoint={"maxBytes": 100})
    )
    result = bridge._send_event.await_args_list[-1].args[0]
    assert result["executionStopped"] is True
    assert result["checkpoint"] == {"id": "ckpt12345", "sizeBytes": 9}
    bridge._capture_checkpoint.assert_awaited_once_with(100)

    other = make_bridge(ShutdownPreparationHarness())
    other._capture_checkpoint = AsyncMock()
    await establish_generation(other)
    await other._handle_command(prepare_command(stopByMs=time.time() * 1000 + 30_000))
    assert "checkpoint" not in other._send_event.await_args_list[-1].args[0]
    other._capture_checkpoint.assert_not_awaited()


@pytest.mark.asyncio
async def test_failed_checkpoint_still_confirms_the_stop() -> None:
    bridge = make_bridge(ShutdownPreparationHarness())
    bridge._capture_checkpoint = AsyncMock(side_effect=CheckpointError("too big"))
    await establish_generation(bridge)
    await bridge._handle_command(
        prepare_command(stopByMs=time.time() * 1000 + 30_000, checkpoint={"maxBytes": 100})
    )
    result = bridge._send_event.await_args_list[-1].args[0]
    assert result["executionStopped"] is True
    assert "error" not in result
    assert "checkpoint" not in result


@pytest.mark.asyncio
async def test_boot_restores_after_sync_and_before_setup(tmp_path: Path) -> None:
    from dataclasses import replace

    from sandbox_runtime.repository_sync import RepositorySyncResult
    from sandbox_runtime.runtime_config import BootMode
    from tests.runtime_helpers import make_repository_boot
    from tests.test_restored_boot_keeps_base_sha import ENVIRONMENT, _stub_boot_steps

    boot = make_repository_boot(ENVIRONMENT, workspace_path=tmp_path)
    _stub_boot_steps(boot)
    order: list[str] = []

    def sync(repos, _mode):
        order.append("sync")
        return RepositorySyncResult(repositories=tuple(repos), outcomes=())

    boot.synchronizer.sync.side_effect = sync

    async def restore(repos, warn):
        order.append("restore")
        warn("partial", None)
        return [replace(repos[0], base_sha="c" * 40)]

    async def setup(repo, _mode):
        order.append("setup")
        return True

    restorer = MagicMock()
    restorer.restore = AsyncMock(side_effect=restore)
    boot.checkpoint_restorer = restorer
    boot.hooks.run_setup = AsyncMock(side_effect=setup)
    boot.warnings.record = MagicMock()

    result = await boot.boot(BootMode.FRESH, [])

    assert order == ["sync", "restore", "setup"]
    assert result.repositories[0].base_sha == "c" * 40
    boot.warnings.record.assert_called_once_with("sync", "partial", None)
    # Only once per sandbox, even if boot ran again.
    assert boot.checkpoint_restorer is None
