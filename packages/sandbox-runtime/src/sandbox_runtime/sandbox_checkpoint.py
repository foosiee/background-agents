"""Runtime checkpoints, for providers that keep nothing across a stop (Teleport Beams).

On graceful shutdown the control plane may ask for a checkpoint in
``prepare_preservation``. The bridge then writes one gzipped tar holding:

- for each session repository, a git bundle with a work-in-progress commit on
  top of HEAD (tracked changes plus untracked, non-ignored files), the local
  branches, and the HEAD, branch and base SHA needed to put them back;
- the active harness's own session state (OpenCode's data directory, Pi's
  session directory) and the runtime's persisted agent session id.

It uploads the tar to the control plane with the sandbox token and reports
the id. A new sandbox gets the id in ``OPENINSPECT_RESTORE_CHECKPOINT``,
downloads it the same way and restores it after cloning, before setup hooks
and before the harness starts. Anything it cannot restore is a boot warning;
the session carries on from the clone.
"""

from __future__ import annotations

import asyncio
import io
import json
import os
import shutil
import sqlite3
import subprocess
import tarfile
import tempfile
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import TYPE_CHECKING, Any
from urllib.parse import quote

import httpx

from .harness.base import HarnessId

if TYPE_CHECKING:
    from collections.abc import Callable, Iterable, Mapping, Sequence

    from .repo_config import RepoEntry

FORMAT_VERSION = 1
RESTORE_CHECKPOINT_ENV_VAR = "OPENINSPECT_RESTORE_CHECKPOINT"
# Matches SANDBOX_CHECKPOINT_MAX_BYTES (control-plane src/sandbox/checkpoint-storage.ts).
DEFAULT_MAX_BYTES = 100 * 1024 * 1024
MANIFEST_NAME = "manifest.json"
HOME_PREFIX = "home"
CHECKPOINT_REF = "refs/open-inspect/checkpoint"
RESTORE_REF_PREFIX = "refs/open-inspect/restore"
GIT_TIMEOUT_SECONDS = 120
# OpenCode's caches: downloaded binaries, logs and its per-step git snapshots,
# which can be large and are not needed to resume a conversation.
OPENCODE_EXCLUDED = frozenset({"bin", "log", "snapshot", "tool-output"})
SQLITE_SIDECAR_SUFFIXES = ("-wal", "-shm", "-journal")
_GIT_IDENTITY = {
    "GIT_AUTHOR_NAME": "Open-Inspect",
    "GIT_AUTHOR_EMAIL": "checkpoint@open-inspect.invalid",
    "GIT_COMMITTER_NAME": "Open-Inspect",
    "GIT_COMMITTER_EMAIL": "checkpoint@open-inspect.invalid",
}


class CheckpointError(RuntimeError):
    """A checkpoint could not be written, uploaded, fetched or read."""


@dataclass(frozen=True)
class StateRoot:
    """A directory or file of harness state, saved relative to the home directory."""

    path: Path
    excluded: frozenset[str] = frozenset()


def harness_state_roots(
    harness: HarnessId,
    *,
    home: Path,
    environ: Mapping[str, str],
    state_files: Iterable[Path] = (),
) -> list[StateRoot]:
    """What the harness needs to resume its conversation, plus the runtime's session id files."""
    roots: list[StateRoot] = []
    if harness is HarnessId.OPENCODE:
        data_home = Path(environ.get("XDG_DATA_HOME") or home / ".local" / "share")
        roots.append(StateRoot(data_home / "opencode", OPENCODE_EXCLUDED))
    elif harness is HarnessId.PI:
        from .harness.pi.config import SESSIONS_DIR_NAME
        from .pi_stager import resolve_pi_config_dir

        roots.append(StateRoot(resolve_pi_config_dir() / SESSIONS_DIR_NAME))
    roots.extend(StateRoot(path) for path in state_files)
    return roots


def _git(repo: Path, *args: str, env: Mapping[str, str] | None = None) -> str:
    result = subprocess.run(
        ["git", "-C", str(repo), *args],
        capture_output=True,
        text=True,
        timeout=GIT_TIMEOUT_SECONDS,
        env={**os.environ, **_GIT_IDENTITY, **(env or {})},
        check=False,
    )
    if result.returncode != 0:
        raise CheckpointError(f"git {args[0]} failed: {result.stderr.strip()[:500]}")
    return result.stdout.strip()


def _bundle_repository(repo: RepoEntry, bundle_path: Path, scratch: Path) -> dict[str, Any]:
    path = repo.path
    head = _git(path, "rev-parse", "--verify", "HEAD^{commit}")
    try:
        branch: str | None = _git(path, "symbolic-ref", "-q", "--short", "HEAD") or None
    except CheckpointError:
        branch = None
    # A private index, so the agent's own staging area is left as it was.
    index = scratch / f"{bundle_path.stem}.index"
    index_env = {"GIT_INDEX_FILE": str(index)}
    _git(path, "read-tree", "HEAD", env=index_env)
    _git(path, "add", "-A", env=index_env)
    tree = _git(path, "write-tree", env=index_env)
    wip = _git(
        path, "commit-tree", "--no-gpg-sign", tree, "-p", head, "-m", "Open-Inspect checkpoint"
    )
    _git(path, "update-ref", CHECKPOINT_REF, wip)
    try:
        _git(
            path,
            "bundle",
            "create",
            str(bundle_path),
            CHECKPOINT_REF,
            "--branches",
            "--not",
            "--remotes",
        )
    finally:
        _git(path, "update-ref", "-d", CHECKPOINT_REF)
    return {
        "owner": repo.owner,
        "name": repo.name,
        "head": head,
        "branch": branch,
        "wip": wip,
        "baseSha": repo.base_sha,
        "bundle": f"repos/{bundle_path.name}",
    }


def _add_state_root(archive: tarfile.TarFile, root: StateRoot, home: Path, scratch: Path) -> bool:
    source = root.path
    if not source.exists() or source.is_symlink():
        return False
    try:
        relative = source.resolve().relative_to(home.resolve())
    except ValueError:
        return False
    arcroot = Path(HOME_PREFIX) / relative
    if source.is_file():
        archive.add(source, str(arcroot), recursive=False)
        return True
    for directory, dirnames, filenames in os.walk(source):
        current = Path(directory)
        if current == source:
            dirnames[:] = [name for name in dirnames if name not in root.excluded]
        dirnames[:] = [name for name in dirnames if not (current / name).is_symlink()]
        for filename in filenames:
            file = current / filename
            if file.is_symlink() or filename.endswith(SQLITE_SIDECAR_SUFFIXES):
                continue
            if current == source and filename in root.excluded:
                continue
            arcname = str(arcroot / file.relative_to(source))
            if filename.endswith(".db"):
                # A consistent copy of a live SQLite database, WAL included.
                copy = scratch / f"db-{abs(hash(arcname))}.db"
                with sqlite3.connect(file) as src, sqlite3.connect(copy) as dst:
                    src.backup(dst)
                archive.add(copy, arcname, recursive=False)
            else:
                archive.add(file, arcname, recursive=False)
    return True


def write_checkpoint(
    destination: Path,
    *,
    repositories: Sequence[RepoEntry],
    state_roots: Sequence[StateRoot],
    home: Path,
    max_bytes: int,
    log: Any,
) -> dict[str, Any]:
    """Write the checkpoint tar to ``destination``; returns its manifest."""
    with tempfile.TemporaryDirectory(prefix="oi-checkpoint-") as scratch_name:
        scratch = Path(scratch_name)
        (scratch / "repos").mkdir()
        manifest: dict[str, Any] = {"version": FORMAT_VERSION, "repositories": [], "state": []}
        for index, repo in enumerate(repositories):
            if not (repo.path / ".git").exists():
                continue
            try:
                manifest["repositories"].append(
                    _bundle_repository(repo, scratch / "repos" / f"{index}.bundle", scratch)
                )
            except (CheckpointError, OSError, subprocess.SubprocessError) as error:
                # One repository failing must not cost the others.
                log.warn(
                    "checkpoint.repository_failed",
                    repo_owner=repo.owner,
                    repo_name=repo.name,
                    exc=error,
                )
        with tarfile.open(destination, "w:gz") as archive:
            for entry in manifest["repositories"]:
                archive.add(scratch / entry["bundle"], entry["bundle"], recursive=False)
            for root in state_roots:
                try:
                    if _add_state_root(archive, root, home, scratch):
                        manifest["state"].append(str(root.path))
                except (OSError, sqlite3.Error) as error:
                    log.warn("checkpoint.state_failed", path=str(root.path), exc=error)
            data = json.dumps(manifest).encode()
            info = tarfile.TarInfo(MANIFEST_NAME)
            info.size = len(data)
            info.mode = 0o600
            archive.addfile(info, io.BytesIO(data))
    size = destination.stat().st_size
    if size > max_bytes:
        raise CheckpointError(f"checkpoint is {size} bytes; the limit is {max_bytes}")
    if not manifest["repositories"] and not manifest["state"]:
        raise CheckpointError("nothing to checkpoint")
    return manifest


def _checkpoints_url(control_plane_url: str, session_id: str) -> str:
    return (
        f"{control_plane_url.rstrip('/')}/sessions/{quote(session_id, safe='')}/sandbox-checkpoints"
    )


async def upload_checkpoint(
    path: Path,
    *,
    control_plane_url: str,
    session_id: str,
    auth_token: str,
    timeout_seconds: float,
    client_factory: Callable[..., httpx.AsyncClient] = httpx.AsyncClient,
) -> dict[str, Any]:
    """Upload through the control plane with the sandbox token; returns ``{id, sizeBytes}``."""
    size = path.stat().st_size
    async with client_factory(timeout=max(timeout_seconds, 1.0)) as client:
        with path.open("rb") as stream:
            response = await client.post(
                _checkpoints_url(control_plane_url, session_id),
                content=stream.read(),
                headers={
                    "Authorization": f"Bearer {auth_token}",
                    "Content-Type": "application/gzip",
                },
            )
    if response.status_code != 201:
        raise CheckpointError(f"checkpoint upload refused (HTTP {response.status_code})")
    body = response.json()
    checkpoint_id = body.get("checkpointId") if isinstance(body, dict) else None
    if not isinstance(checkpoint_id, str) or body.get("sizeBytes") != size:
        raise CheckpointError("checkpoint upload answer is malformed")
    return {"id": checkpoint_id, "sizeBytes": size}


async def download_checkpoint(
    checkpoint_id: str,
    destination: Path,
    *,
    control_plane_url: str,
    session_id: str,
    auth_token: str,
    max_bytes: int = DEFAULT_MAX_BYTES,
    timeout_seconds: float = 300.0,
    client_factory: Callable[..., httpx.AsyncClient] = httpx.AsyncClient,
) -> None:
    url = f"{_checkpoints_url(control_plane_url, session_id)}/{quote(checkpoint_id, safe='')}"
    written = 0
    async with (
        client_factory(timeout=timeout_seconds) as client,
        client.stream("GET", url, headers={"Authorization": f"Bearer {auth_token}"}) as response,
    ):
        if response.status_code != 200:
            raise CheckpointError(f"checkpoint download refused (HTTP {response.status_code})")
        with destination.open("wb") as stream:
            async for chunk in response.aiter_bytes():
                written += len(chunk)
                if written > max_bytes:
                    raise CheckpointError("checkpoint exceeds the size limit")
                stream.write(chunk)


def _bundle_prerequisites(bundle: Path) -> list[str]:
    prerequisites: list[str] = []
    with bundle.open("rb") as stream:
        header = stream.readline()
        if not header.startswith(b"# v2 git bundle") and not header.startswith(b"# v3 git bundle"):
            raise CheckpointError("not a git bundle")
        for raw in stream:
            line = raw.rstrip(b"\n")
            if not line:
                break
            if line.startswith(b"-"):
                prerequisites.append(line[1:].split(b" ", 1)[0].decode())
    return prerequisites


def _restore_repository(entry: Mapping[str, Any], repo: RepoEntry, staging: Path) -> None:
    path = repo.path
    bundle = (staging / str(entry["bundle"])).resolve()
    if not bundle.is_relative_to(staging.resolve()) or not bundle.is_file():
        raise CheckpointError("bundle is missing")
    for sha in _bundle_prerequisites(bundle):
        try:
            _git(path, "cat-file", "-e", f"{sha}^{{commit}}")
        except CheckpointError:
            # Pushed history the clone did not fetch, such as another branch.
            _git(path, "fetch", "--no-tags", "origin", sha)
    _git(path, "fetch", "--no-tags", str(bundle), f"+refs/*:{RESTORE_REF_PREFIX}/*")
    try:
        head = str(entry["head"])
        wip = str(entry["wip"])
        branch = entry.get("branch")
        _git(path, "checkout", "-q", "--detach")
        listing = _git(
            path, "for-each-ref", "--format=%(refname) %(objectname)", f"{RESTORE_REF_PREFIX}/heads"
        )
        for line in listing.splitlines():
            ref, sha = line.split(" ", 1)
            _git(
                path,
                "update-ref",
                "refs/heads/" + ref.removeprefix(f"{RESTORE_REF_PREFIX}/heads/"),
                sha,
            )
        if isinstance(branch, str) and branch:
            _git(path, "update-ref", f"refs/heads/{branch}", head)
            _git(path, "checkout", "-q", "-f", branch)
        else:
            _git(path, "checkout", "-q", "-f", "--detach", head)
        # Worktree and index to the saved state, then the index back to HEAD:
        # changes and new files return as unstaged, deletions as deletions.
        _git(path, "read-tree", "-u", "--reset", wip)
        _git(path, "reset", "-q")
    finally:
        listing = _git(path, "for-each-ref", "--format=%(refname)", RESTORE_REF_PREFIX)
        for ref in listing.splitlines():
            _git(path, "update-ref", "-d", ref)


def _restore_state(staging: Path, home: Path) -> int:
    source_root = staging / HOME_PREFIX
    if not source_root.is_dir():
        return 0
    restored = 0
    home_resolved = home.resolve()
    for directory, _dirnames, filenames in os.walk(source_root):
        for filename in filenames:
            source = Path(directory) / filename
            target = home / source.relative_to(source_root)
            if not target.resolve().is_relative_to(home_resolved):
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            for suffix in SQLITE_SIDECAR_SUFFIXES:
                Path(f"{target}{suffix}").unlink(missing_ok=True)
            shutil.copyfile(source, target)
            target.chmod(0o600)
            restored += 1
    return restored


def restore_checkpoint(
    archive_path: Path,
    *,
    repositories: Sequence[RepoEntry],
    home: Path,
    warn: Callable[[str, RepoEntry | None], None],
    log: Any,
) -> list[RepoEntry]:
    """Put the checkpoint back; returns the repositories with their saved base SHAs."""
    with tempfile.TemporaryDirectory(prefix="oi-restore-") as staging_name:
        staging = Path(staging_name)
        with tarfile.open(archive_path, "r:gz") as archive:
            archive.extractall(staging, filter="data")
        try:
            manifest = json.loads((staging / MANIFEST_NAME).read_text())
        except (OSError, ValueError) as error:
            raise CheckpointError("checkpoint has no manifest") from error
        if not isinstance(manifest, dict) or manifest.get("version") != FORMAT_VERSION:
            raise CheckpointError("checkpoint format is not supported by this runtime")
        by_name = {(repo.owner.lower(), repo.name.lower()): repo for repo in repositories}
        updated = list(repositories)
        for entry in manifest.get("repositories") or []:
            if not isinstance(entry, dict):
                continue
            key = (str(entry.get("owner", "")).lower(), str(entry.get("name", "")).lower())
            repo = by_name.get(key)
            if repo is None or not (repo.path / ".git").exists():
                continue
            try:
                _restore_repository(entry, repo, staging)
            except (CheckpointError, OSError, subprocess.SubprocessError, KeyError) as error:
                log.warn("checkpoint.restore_repository_failed", repo_owner=repo.owner, exc=error)
                warn(
                    f"Could not restore the saved changes of {repo.owner}/{repo.name}; "
                    "it starts from the repository.",
                    repo,
                )
                continue
            log.info("checkpoint.repository_restored", repo_owner=repo.owner, repo_name=repo.name)
            base_sha = entry.get("baseSha")
            if isinstance(base_sha, str) and base_sha:
                updated[updated.index(repo)] = replace(repo, base_sha=base_sha)
        restored = _restore_state(staging, home)
        log.info("checkpoint.state_restored", files=restored)
        return updated


@dataclass
class CheckpointRestorer:
    """Restores the checkpoint a new sandbox was started with, once, after cloning."""

    checkpoint_id: str
    control_plane_url: str
    session_id: str
    auth_token: str
    log: Any
    home: Path = field(default_factory=Path.home)

    @classmethod
    def from_env(
        cls,
        environ: Mapping[str, str],
        *,
        control_plane_url: str,
        session_id: str,
        auth_token: str,
        log: Any,
    ) -> CheckpointRestorer | None:
        checkpoint_id = environ.get(RESTORE_CHECKPOINT_ENV_VAR, "").strip()
        if not checkpoint_id or not (control_plane_url and session_id and auth_token):
            return None
        return cls(checkpoint_id, control_plane_url, session_id, auth_token, log)

    async def restore(
        self,
        repositories: Sequence[RepoEntry],
        warn: Callable[[str, RepoEntry | None], None],
    ) -> list[RepoEntry]:
        self.log.info("checkpoint.restore_start", checkpoint_id=self.checkpoint_id)
        try:
            with tempfile.TemporaryDirectory(prefix="oi-restore-in-") as directory:
                archive = Path(directory) / "checkpoint.tar.gz"
                await download_checkpoint(
                    self.checkpoint_id,
                    archive,
                    control_plane_url=self.control_plane_url,
                    session_id=self.session_id,
                    auth_token=self.auth_token,
                )
                restored = await asyncio.to_thread(
                    restore_checkpoint,
                    archive,
                    repositories=repositories,
                    home=self.home,
                    warn=warn,
                    log=self.log,
                )
        except (CheckpointError, OSError, httpx.HTTPError, tarfile.TarError) as error:
            self.log.warn("checkpoint.restore_failed", checkpoint_id=self.checkpoint_id, exc=error)
            warn(
                "The saved sandbox state could not be restored; this sandbox starts from "
                "the repository. Pushed commits and the conversation are kept.",
                None,
            )
            return list(repositories)
        self.log.info("checkpoint.restore_complete", checkpoint_id=self.checkpoint_id)
        return restored
