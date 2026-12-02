"""Provenance trailer hooks (prototype).

When the control plane requires provenance trailers, every commit it signs
must end with trailers naming the session's requester, the session and the
sandbox. These hooks stamp them so the agent never has to:

- ``prepare-commit-msg`` runs on ``commit -m/-F``, amend, merge, revert,
  cherry-pick and rebase picks (Git's sequencer runs it with no editor), so
  rewritten commits are re-stamped with the current session's values.
- ``commit-msg`` re-stamps after an editor closes, where the message did not
  exist yet when ``prepare-commit-msg`` ran.

The hooks live in ``<git-dir>/open-inspect/hooks``, which becomes
``core.hooksPath``. The repository's own hooks keep running: every hook found
in the previously effective hooks directory gets a stub that delegates to it,
and the two stamping hooks run the repository's hook of the same name first.
The values come from ``openinspect.provenanceTrailer`` (multi-valued
``Key: value`` entries) so a refresh can update them without rewriting hooks.
"""

from __future__ import annotations

import os
import re
import shutil
from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable, Sequence

TRAILER_CONFIG_KEY = "openinspect.provenanceTrailer"
CHAINED_HOOKS_CONFIG_KEY = "openinspect.chainedHooksPath"
RESTORE_HOOKS_CONFIG_KEY = "openinspect.restoreHooksPath"
HOOKS_PATH_CONFIG_KEY = "core.hooksPath"
OWNED_DIRECTORY = "open-inspect"
STAMPING_HOOKS = ("prepare-commit-msg", "commit-msg")
HOOK_NAME = re.compile(r"[a-z0-9-]+")

_CHAIN = f"""\
chained=$(git config --get {CHAINED_HOOKS_CONFIG_KEY})
if [ -n "$chained" ] && [ -x "$chained/$hook_name" ]; then
  "$chained/$hook_name" "$@" || exit $?
fi
"""

_STAMP = f"""\
stamp_provenance() {{
  msg_file=$1
  set -f
  old_ifs=$IFS
  IFS='
'
  set --
  for trailer in $(git config --get-all {TRAILER_CONFIG_KEY}); do
    set -- "$@" --trailer "$trailer"
  done
  IFS=$old_ifs
  set +f
  [ "$#" -gt 0 ] || return 0
  git interpret-trailers --in-place --no-divider --if-exists replace --if-missing add \\
    "$@" "$msg_file"
}}
"""

_HEADER = """\
#!/bin/sh
# Installed by Open-Inspect (provenance trailers prototype); rewritten on
# every prompt. Edit the repository's own hook instead: this one runs it.
"""

PREPARE_COMMIT_MSG_HOOK = (
    _HEADER
    + "hook_name=prepare-commit-msg\n"
    + _CHAIN
    + _STAMP
    + """\
case "${2:-}" in
  # An editor opens next on an empty message: commit-msg stamps the result.
  "" | template) exit 0 ;;
esac
stamp_provenance "$1"
"""
)

COMMIT_MSG_HOOK = _HEADER + "hook_name=commit-msg\n" + _CHAIN + _STAMP + 'stamp_provenance "$1"\n'


def delegating_hook(name: str) -> str:
    return (
        _HEADER
        + f"chained=$(git config --get {CHAINED_HOOKS_CONFIG_KEY})\n"
        + f'if [ -n "$chained" ] && [ -x "$chained/{name}" ]; then\n'
        + f'  exec "$chained/{name}" "$@"\n'
        + "fi\n"
        + "exit 0\n"
    )


def format_trailer(key: str, value: str) -> str:
    return f"{key}: {value}"


class ProvenanceHooks:
    """Install or remove the stamping hooks in one repository.

    ``read_config(repository, *args)`` returns a config value (None when
    unset); ``write_config(repository, *args, allow_missing=False)`` runs a
    local ``git config`` write.
    """

    def __init__(
        self,
        *,
        git_dir: Callable[[Path], Awaitable[Path]],
        read_config: Callable[..., Awaitable[str | None]],
        write_config: Callable[..., Awaitable[None]],
    ) -> None:
        self._git_dir = git_dir
        self._read_config = read_config
        self._write_config = write_config

    async def install(self, repository: Path, trailers: Sequence[str]) -> None:
        git_dir = await self._git_dir(repository)
        hooks_dir = git_dir / OWNED_DIRECTORY / "hooks"
        current = await self._read_config(repository, "--get", HOOKS_PATH_CONFIG_KEY)
        current_local = await self._read_config(
            repository, "--local", "--get", HOOKS_PATH_CONFIG_KEY
        )

        if current and _resolve_hooks_path(repository, current) == hooks_dir:
            chained_value = await self._read_config(repository, "--get", CHAINED_HOOKS_CONFIG_KEY)
            chained = Path(chained_value) if chained_value else git_dir / "hooks"
            restore = await self._read_config(repository, "--get", RESTORE_HOOKS_CONFIG_KEY)
        else:
            # First install, or something (a hook manager) repointed
            # core.hooksPath since: chain to whatever is effective now.
            chained = _resolve_hooks_path(repository, current) if current else git_dir / "hooks"
            restore = current_local
        if chained == hooks_dir:
            chained = git_dir / "hooks"

        _write_hooks(hooks_dir, chained)

        await self._write_config(
            repository, "--replace-all", CHAINED_HOOKS_CONFIG_KEY, str(chained)
        )
        if restore:
            await self._write_config(repository, "--replace-all", RESTORE_HOOKS_CONFIG_KEY, restore)
        else:
            await self._write_config(
                repository, "--unset-all", RESTORE_HOOKS_CONFIG_KEY, allow_missing=True
            )
        await self._write_config(repository, "--unset-all", TRAILER_CONFIG_KEY, allow_missing=True)
        for trailer in trailers:
            await self._write_config(repository, "--add", TRAILER_CONFIG_KEY, trailer)
        await self._write_config(repository, "--replace-all", HOOKS_PATH_CONFIG_KEY, str(hooks_dir))

    async def remove(self, repository: Path) -> None:
        git_dir = await self._git_dir(repository)
        hooks_dir = git_dir / OWNED_DIRECTORY / "hooks"
        installed = (git_dir / OWNED_DIRECTORY).exists() or await self._read_config(
            repository, "--get", CHAINED_HOOKS_CONFIG_KEY
        )
        if not installed:
            return
        current_local = await self._read_config(
            repository, "--local", "--get", HOOKS_PATH_CONFIG_KEY
        )
        if current_local and _resolve_hooks_path(repository, current_local) == hooks_dir:
            restore = await self._read_config(repository, "--get", RESTORE_HOOKS_CONFIG_KEY)
            if restore:
                await self._write_config(
                    repository, "--replace-all", HOOKS_PATH_CONFIG_KEY, restore
                )
            else:
                await self._write_config(
                    repository, "--unset-all", HOOKS_PATH_CONFIG_KEY, allow_missing=True
                )
        for key in (TRAILER_CONFIG_KEY, CHAINED_HOOKS_CONFIG_KEY, RESTORE_HOOKS_CONFIG_KEY):
            await self._write_config(repository, "--unset-all", key, allow_missing=True)
        shutil.rmtree(git_dir / OWNED_DIRECTORY, ignore_errors=True)


def _resolve_hooks_path(repository: Path, value: str) -> Path:
    # Git resolves a relative core.hooksPath against the worktree root, where
    # hooks run.
    path = Path(value).expanduser()
    return Path(os.path.normpath(path if path.is_absolute() else repository / path))


def _write_hooks(hooks_dir: Path, chained: Path) -> None:
    hooks_dir.mkdir(parents=True, exist_ok=True)
    desired: dict[str, str] = {
        "prepare-commit-msg": PREPARE_COMMIT_MSG_HOOK,
        "commit-msg": COMMIT_MSG_HOOK,
    }
    if chained.is_dir():
        for entry in chained.iterdir():
            name = entry.name
            if name in desired or not HOOK_NAME.fullmatch(name):
                continue
            if entry.is_file() and os.access(entry, os.X_OK):
                desired[name] = delegating_hook(name)
    for existing in hooks_dir.iterdir():
        if existing.name not in desired:
            existing.unlink(missing_ok=True)
    for name, content in desired.items():
        path = hooks_dir / name
        if not path.exists() or path.read_text() != content:
            path.write_text(content)
        path.chmod(0o755)
