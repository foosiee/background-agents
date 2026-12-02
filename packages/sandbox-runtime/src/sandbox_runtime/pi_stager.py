"""Supervisor half of the Pi harness: staging only, no resident process.

Like ``CodexStager``, ``PiStager`` prepares the filesystem the bridge's
``pi --mode rpc`` child will see and writes a credential-free handoff
(``PI_HARNESS_FILE_PATH``):

- a per-sandbox Pi agent directory (``PI_CODING_AGENT_DIR``) outside every
  repository, which holds Pi's sessions and the ``models.json`` and
  ``settings.json`` the bridge rewrites on every launch;
- the bundled skills under it (Pi discovers ``<agent dir>/skills``; managed
  skills land there too through ``ManagedSkillsMaterializer``);
- the standalone bin scripts the agent calls from its shell.

MCP configuration, which can hold credentials, reaches the bridge through its
own ``SESSION_CONFIG`` and is never written here.
"""

from __future__ import annotations

from pathlib import Path
from typing import TYPE_CHECKING, Any

from .constants import PI_HARNESS_FILE_PATH
from .harness_stager import BUNDLED_SKILLS_PATH, HarnessHandoff, HarnessStager

if TYPE_CHECKING:
    from .mcp_packages import McpPackageInstaller
    from .runtime_config import PiStagerConfig


DEFAULT_PI_CONFIG_DIR_NAME = ".openinspect/pi"


def resolve_pi_config_dir() -> Path:
    """Per-sandbox Pi agent directory: outside every repository, never holding a credential."""
    return Path.home() / DEFAULT_PI_CONFIG_DIR_NAME


class PiHarnessHandoff(HarnessHandoff):
    default_path = Path(PI_HARNESS_FILE_PATH)


class PiStager(HarnessStager):
    """``HarnessProcessOwner`` for the Pi harness; ``exit_code()`` is always ``None``."""

    def __init__(
        self,
        config: PiStagerConfig,
        log: Any,
        *,
        mcp_packages: McpPackageInstaller,
        config_dir: Path | None = None,
        bundled_skills_path: Path = BUNDLED_SKILLS_PATH,
        handoff_path: Path = Path(PI_HARNESS_FILE_PATH),
    ) -> None:
        super().__init__(
            config,
            log,
            config_dir=config_dir or resolve_pi_config_dir(),
            bundled_skills_path=bundled_skills_path,
            handoff_path=handoff_path,
            mcp_packages=mcp_packages,
            log_prefix="pi",
        )

    def _prepare_config_dir(self) -> None:
        self.config_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.config_dir.chmod(0o700)
