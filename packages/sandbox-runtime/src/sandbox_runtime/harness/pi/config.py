"""Pi's native configuration: ``models.json``, settings, MCP and the launch.

Everything here is derived from the sandbox environment and the session's
configuration on every launch; nothing a repository or a previous session left
in Pi's agent directory is trusted for credentials or endpoints.
"""

from __future__ import annotations

import json
import os
import shutil
import sys
from collections.abc import Mapping
from pathlib import Path
from typing import Any, Final
from urllib.parse import urlsplit

from ...managed_mcp import managed_marker
from ...model_prices import Rates
from ..base import HarnessStartError
from ..tools import OI_TOOL_SERVER_NAME, ToolServerConfig
from .models import ANTHROPIC, OPENAI, PI_MODELS, PiModel

# The image's pinned install first (sandbox images link it here), then PATH
# (a Beams Phase installs it under ~/.openinspect/bin).
PI_BINARY_CANDIDATES: Final = ("/opt/openinspect/bin/pi",)
EXTENSION_PATH: Final = Path(__file__).with_name("openinspect-extension.ts")
CONFIG_ENV_VAR: Final = "OPENINSPECT_PI_CONFIG"
TURN_FILE_NAME: Final = "openinspect-turn.json"
SESSIONS_DIR_NAME: Final = "sessions"
MCP_STARTUP_TIMEOUT_MS: Final = 30_000
MCP_TOOL_TIMEOUT_MS: Final = 120_000


def resolve_pi_binary(environ: Mapping[str, str]) -> str:
    for candidate in PI_BINARY_CANDIDATES:
        if os.access(candidate, os.X_OK):
            return candidate
    found = shutil.which("pi", path=environ.get("PATH"))
    if not found:
        raise HarnessStartError("Pi is not installed in this sandbox image")
    return found


def _anthropic_base_url(value: str) -> str:
    # Pi's Anthropic SDK client appends /v1/messages itself, so a model proxy's
    # base URL (Teleport Beams sets it without the version) is used as is.
    base = value.strip().rstrip("/")
    return base.removesuffix("/v1")


def _openai_base_url(value: str) -> str:
    # The OpenAI SDK expects the versioned base; Beams sets it without /v1.
    base = value.strip().rstrip("/")
    return base if base.endswith("/v1") else f"{base}/v1"


def _rates(catalog: Mapping[str, Any] | None, model: PiModel) -> dict[str, float] | None:
    """Per-million-token prices from the models.dev catalog, for Pi's own cost accounting."""
    if not catalog:
        return None
    try:
        entry = catalog[model.provider]["models"][model.model_id]
    except (KeyError, TypeError):
        return None
    rates = Rates.parse(entry.get("cost")) if isinstance(entry, dict) else None
    if rates is None:
        return None
    return {
        "input": float(rates.input),
        "output": float(rates.output),
        "cacheRead": float(rates.cache_read),
        "cacheWrite": float(rates.cache_write),
    }


def read_price_catalog(path: Path | None) -> dict[str, Any] | None:
    if path is None:
        return None
    try:
        parsed = json.loads(path.read_bytes())
    except (OSError, ValueError):
        return None
    return parsed if isinstance(parsed, dict) else None


def models_json(
    environ: Mapping[str, str], catalog: Mapping[str, Any] | None = None
) -> tuple[dict[str, Any], set[str]]:
    """Pi's ``models.json`` and the models it could not price.

    The built-in ``anthropic`` and ``openai`` providers keep their own
    clients; only the base URL changes, and only when the sandbox routes model
    calls through a proxy (``ANTHROPIC_BASE_URL`` / ``OPENAI_BASE_URL``). Keys
    are never written: Pi reads them from the environment by name.
    """
    providers: dict[str, dict[str, Any]] = {
        ANTHROPIC: {"api": "anthropic-messages", "models": []},
        OPENAI: {"api": "openai-responses", "models": []},
    }
    if environ.get("ANTHROPIC_BASE_URL", "").strip():
        providers[ANTHROPIC]["baseUrl"] = _anthropic_base_url(environ["ANTHROPIC_BASE_URL"])
    if environ.get("OPENAI_BASE_URL", "").strip():
        providers[OPENAI]["baseUrl"] = _openai_base_url(environ["OPENAI_BASE_URL"])
    if not environ.get("ANTHROPIC_API_KEY") and environ.get("ANTHROPIC_AUTH_TOKEN"):
        # A model proxy's token (as Claude Code reads it): Pi sends it as both
        # x-api-key and a bearer token.
        providers[ANTHROPIC].update(apiKey="ANTHROPIC_AUTH_TOKEN", authHeader=True)
    unpriced: set[str] = set()
    for model in PI_MODELS.values():
        definition: dict[str, Any] = {
            "id": model.model_id,
            "name": model.name,
            "reasoning": True,
            "input": ["text", "image"],
            "contextWindow": model.context_window,
            "maxTokens": model.max_tokens,
        }
        if model.adaptive_thinking:
            definition["thinkingLevelMap"] = {"minimal": None}
        if model.thinking_required:
            definition["thinkingLevelMap"] = {"minimal": None, "off": None}
        rates = _rates(catalog, model)
        if rates is None:
            unpriced.add(model.key)
        else:
            definition["cost"] = rates
        providers[model.provider]["models"].append(definition)
    return {"providers": providers}, unpriced


def settings_json() -> dict[str, Any]:
    return {
        "quietStartup": True,
        "enableInstallTelemetry": False,
        "collapseChangelog": True,
        "defaultThinkingLevel": "medium",
    }


def oi_mcp_server(tools: ToolServerConfig) -> dict[str, Any]:
    """The runtime's own tool server, as OpenCode runs it (``oi_mcp_server``)."""
    command = [
        sys.executable,
        "-m",
        "sandbox_runtime.harness.oi_mcp_server",
        "--session-id",
        tools.session_id,
        "--repo-manifest",
        str(tools.repo_manifest_path),
    ]
    if tools.has_repository:
        command.append("--has-repository")
    return {
        "name": OI_TOOL_SERVER_NAME,
        "bareToolNames": True,
        "command": command,
        "env": {
            "CONTROL_PLANE_URL": tools.control_plane_url,
            "SANDBOX_AUTH_TOKEN": tools.auth_token,
            "AGENT_SLACK_NOTIFY_ENABLED": "true" if tools.slack_notify_enabled else "false",
        },
    }


def mcp_servers(servers: tuple[Mapping[str, Any], ...]) -> list[dict[str, Any]]:
    """Translate the session's MCP settings for the extension's MCP client.

    Pi starts its MCP servers with the process and keeps them for its life,
    so a personal (user OAuth) connector, which must not outlive its turn, is
    never started, as on Codex.
    """
    result: list[dict[str, Any]] = []
    names: set[str] = set()
    for index, server in enumerate(servers):
        if server.get("enabled") is False:
            continue
        marker = managed_marker(server)
        if marker and marker["auth_mode"] == "user_oauth":
            continue
        name = str(server.get("name") or f"external-{index}")
        if name == OI_TOOL_SERVER_NAME or name in names:
            raise HarnessStartError(
                "MCP server name conflicts with a reserved or duplicate namespace"
            )
        names.add(name)
        for field in ("environment", "env", "headers"):
            values = server.get(field)
            if values is not None and (
                not isinstance(values, Mapping)
                or not all(isinstance(k, str) and isinstance(v, str) for k, v in values.items())
            ):
                raise HarnessStartError("Invalid MCP environment or headers")
        command = server.get("command")
        if server.get("type") == "local" or command:
            if (
                not isinstance(command, list)
                or not command
                or not all(isinstance(part, str) for part in command)
            ):
                raise HarnessStartError("Local MCP server requires a command array")
            entry: dict[str, Any] = {"name": name, "command": list(command)}
            environment = server.get("env") or server.get("environment")
            if environment:
                entry["env"] = dict(environment)
        else:
            url = server.get("url")
            if not isinstance(url, str) or not url.strip():
                raise HarnessStartError("Remote MCP server requires a URL")
            if urlsplit(url).scheme not in {"http", "https"}:
                raise HarnessStartError("Remote MCP server URL must be http or https")
            entry = {"name": name, "url": url}
            headers = (
                server.get("headers") if marker else server.get("headers") or server.get("env")
            )
            if headers:
                entry["headers"] = dict(headers)
        result.append(entry)
    return result


def extension_config(
    *,
    turn_file: Path,
    servers: list[dict[str, Any]],
) -> dict[str, Any]:
    return {
        "models": {
            model.model_id: {
                "adaptiveThinking": model.adaptive_thinking,
                "thinkingRequired": model.thinking_required,
            }
            for model in PI_MODELS.values()
        },
        "turnFile": str(turn_file),
        "mcpServers": servers,
        "startupTimeoutMs": MCP_STARTUP_TIMEOUT_MS,
        "toolTimeoutMs": MCP_TOOL_TIMEOUT_MS,
    }


def child_env(
    parent: Mapping[str, str], state_dir: Path, extension: Mapping[str, Any]
) -> dict[str, str]:
    """Pi's environment: the sandbox's, with Pi pointed at its per-sandbox agent directory."""
    env = {
        key: value
        for key, value in parent.items()
        if not key.startswith("PI_") and key != CONFIG_ENV_VAR
    }
    env.update(
        {
            "PI_CODING_AGENT_DIR": str(state_dir),
            # No update checks, package installs or install telemetry.
            "PI_OFFLINE": "1",
            "PI_SKIP_VERSION_CHECK": "1",
            "PI_TELEMETRY": "0",
            # Read once by the extension, which removes it before any tool runs.
            CONFIG_ENV_VAR: json.dumps(extension, separators=(",", ":")),
        }
    )
    return env


def launch_arguments(
    *,
    state_dir: Path,
    model: PiModel,
    thinking: str | None,
    memory: str | None,
) -> tuple[str, ...]:
    arguments = [
        "--mode",
        "rpc",
        "--session-dir",
        str(state_dir / SESSIONS_DIR_NAME),
        "--model",
        model.key,
        "--extension",
        str(EXTENSION_PATH),
        "--offline",
    ]
    if thinking:
        arguments += ["--thinking", thinking]
    if memory:
        arguments += ["--append-system-prompt", memory]
    return tuple(arguments)


def write_private_json(path: Path, payload: Mapping[str, Any]) -> None:
    staging = path.with_name(path.name + ".tmp")
    descriptor = os.open(staging, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(descriptor, "w") as handle:
        json.dump(payload, handle)
    staging.replace(path)
