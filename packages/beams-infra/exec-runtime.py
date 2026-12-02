#!/usr/bin/env python3
"""Validate a kept Beams session environment and exec the runtime from it; see README.md.

Unlike the EC2 launcher this runs as the beam's own login user: a beam has
one user, and its home is the only place a Phase snapshot keeps.
"""

from __future__ import annotations

import argparse
import os
import shutil
import sys
from pathlib import Path

from pydantic import BaseModel, ConfigDict, Field, ValidationError

HOME = Path.home()
OI_HOME = HOME / ".openinspect"
PYTHON = OI_HOME / "python" / "bin" / "python"
WORKSPACE = Path("/workspace")
RUNTIME_STATE_DIR = OI_HOME / "state"
BOOT_COMPLETE_MARKER = OI_HOME / "boot-complete"
SUPERVISOR_LOG = OI_HOME / "supervisor.log"
# Written by install.sh from the runtime manifest the Phase was built with.
RUNTIME_VERSION_FILE = OI_HOME / "runtime-version"
# Outside /home, like the session environment: no Phase snapshot keeps it.
RUN_DIR = Path(f"/tmp/openinspect-{os.getuid()}")
SCM_CREDENTIAL_CACHE_DIR = RUN_DIR / "scm"
USER_DIRECTORIES = (
    RUNTIME_STATE_DIR,
    SCM_CREDENTIAL_CACHE_DIR,
    Path("/tmp/opencode"),
    HOME / ".cache" / "openinspect" / "scm",
)
# Installed by install.sh; head the PATH so a copy in the base image never shadows them.
TOOL_PATHS = (
    OI_HOME / "bin",
    OI_HOME / "node" / "bin",
    OI_HOME / "tools" / "node_modules" / ".bin",
    OI_HOME / "python" / "bin",
)
LIFETIME_KEY = "SANDBOX_TIMEOUT_SECONDS"
FALLBACK_PATH = "/usr/local/bin:/usr/bin:/bin"
LOG_MODE = 0o600


class SessionEnvironmentError(ValueError):
    """The kept file is not a session environment the control plane returned."""


class SessionEnvironment(BaseModel):
    model_config = ConfigDict(strict=True)

    sandbox_id: str = Field(alias="sandboxId", min_length=1)
    env: dict[str, str]


def load_environment(path: Path) -> dict[str, str]:
    try:
        session = SessionEnvironment.model_validate_json(path.read_text())
    except ValidationError as error:
        # Locations only: pydantic's own message would echo the secret values.
        fields = ", ".join(".".join(map(str, issue["loc"])) or "<root>" for issue in error.errors())
        raise SessionEnvironmentError(f"invalid session environment fields: {fields}") from None
    read_lifetime_seconds(session.env)
    return session.env


def read_lifetime_seconds(environment: dict[str, str]) -> int:
    value = int(environment[LIFETIME_KEY])
    if value <= 0:
        raise SessionEnvironmentError(f"{LIFETIME_KEY} must be positive")
    return value


def read_runtime_version() -> str | None:
    try:
        return RUNTIME_VERSION_FILE.read_text().strip() or None
    except FileNotFoundError:
        return None


def launch_environment(
    session: dict[str, str], inherited: dict[str, str], runtime_version: str | None = None
) -> dict[str, str]:
    """The beam's own environment, overlaid by the session's.

    The beam's login environment carries what Teleport provides, such as the
    model proxy (ANTHROPIC_BASE_URL); a value the session sets wins. The
    runtime version is the one installed in this Phase, which is what image
    selection and the build callback must report.
    """
    environment = dict(inherited)
    environment.update(session)
    base_path = session.get("PATH") or inherited.get("PATH") or FALLBACK_PATH
    environment.update(
        {
            "OPENINSPECT_STATE_DIR": str(RUNTIME_STATE_DIR),
            "OI_SCM_CRED_CACHE_DIR": str(SCM_CREDENTIAL_CACHE_DIR),
            "OI_BOOT_COMPLETE_MARKER": str(BOOT_COMPLETE_MARKER),
            "RESTORED_FROM_SNAPSHOT": "false",
            "HOME": str(HOME),
            "PATH": os.pathsep.join([*map(str, TOOL_PATHS), base_path]),
        }
    )
    if runtime_version:
        environment["SANDBOX_VERSION"] = runtime_version
    return environment


def exec_runtime(path: Path) -> None:
    environment = launch_environment(
        load_environment(path), dict(os.environ), read_runtime_version()
    )
    for directory in USER_DIRECTORIES:
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    if SUPERVISOR_LOG.exists():
        shutil.move(SUPERVISOR_LOG, SUPERVISOR_LOG.with_suffix(".log.1"))
    log = os.open(SUPERVISOR_LOG, os.O_WRONLY | os.O_CREAT | os.O_APPEND, LOG_MODE)
    os.dup2(log, sys.stdout.fileno())
    os.dup2(log, sys.stderr.fileno())
    os.close(log)
    os.chdir(WORKSPACE)
    os.execve(str(PYTHON), [str(PYTHON), "-m", "sandbox_runtime.entrypoint"], environment)


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--check", type=Path)
    mode.add_argument("--lifetime-seconds", type=Path)
    mode.add_argument("--run", type=Path)
    args = parser.parse_args(argv)

    try:
        if args.check:
            load_environment(args.check)
        elif args.lifetime_seconds:
            print(read_lifetime_seconds(load_environment(args.lifetime_seconds)))
        else:
            exec_runtime(args.run)
    except (OSError, ValueError, KeyError) as error:
        # Names the problem, never a value from the file.
        print(f"exec-runtime: {type(error).__name__}: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
