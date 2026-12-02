"""The models Pi may run, as Pi's own client needs them described.

Pi 0.73 predates these models, so each one is declared in Pi's ``models.json``
under its built-in ``anthropic`` or ``openai`` provider. The set mirrors the
catalog entries marked ``pi: true`` in ``packages/shared/src/models.ts``;
control-plane admission refuses every other model before a prompt gets here.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Final

PI_VERSION: Final = "0.73.1"

ANTHROPIC: Final = "anthropic"
OPENAI: Final = "openai"


@dataclass(frozen=True)
class PiModel:
    provider: str
    model_id: str
    name: str
    context_window: int
    max_tokens: int
    # Claude 5 takes only adaptive thinking (``thinking.type: "adaptive"`` with
    # ``output_config.effort``); budget thinking is rejected.
    adaptive_thinking: bool = False
    # Claude Opus 5.5 also rejects ``thinking.type: "disabled"``.
    thinking_required: bool = False

    @property
    def key(self) -> str:
        return f"{self.provider}/{self.model_id}"


def _claude(model_id: str, name: str, *, thinking_required: bool = False) -> PiModel:
    return PiModel(
        ANTHROPIC,
        model_id,
        name,
        context_window=200_000,
        max_tokens=64_000,
        adaptive_thinking=True,
        thinking_required=thinking_required,
    )


def _gpt(model_id: str, name: str) -> PiModel:
    return PiModel(OPENAI, model_id, name, context_window=400_000, max_tokens=128_000)


PI_MODELS: Final[dict[str, PiModel]] = {
    model.key: model
    for model in (
        _claude("claude-sonnet-5", "Claude Sonnet 5"),
        _claude("claude-sonnet-5-5", "Claude Sonnet 5.5"),
        _claude("claude-opus-5", "Claude Opus 5", thinking_required=True),
        _claude("claude-opus-5-5", "Claude Opus 5.5", thinking_required=True),
        _gpt("gpt-6-astra", "GPT-6 Astra"),
        _gpt("gpt-6-sol", "GPT-6 Sol"),
        _gpt("gpt-6.1-sol", "GPT-6.1 Sol"),
        _gpt("gpt-6.1-terra", "GPT-6.1 Terra"),
        _gpt("gpt-6.2-astra", "GPT-6.2 Astra"),
        _gpt("gpt-6.2-sol", "GPT-6.2 Sol"),
        _gpt("gpt-6-luna", "GPT-6 Luna"),
    )
}

DEFAULT_PI_MODEL: Final = "anthropic/claude-sonnet-5"

# Open-Inspect reasoning effort -> Pi thinking level. Pi's levels stop at
# ``xhigh``, so ``max`` runs at ``xhigh`` and the runtime's extension pins the
# exact provider effort (``output_config.effort`` / ``reasoning.effort``).
EFFORT_THINKING_LEVELS: Final[dict[str, str]] = {
    "none": "off",
    "low": "low",
    "medium": "medium",
    "high": "high",
    "xhigh": "xhigh",
    "max": "xhigh",
}


def resolve_pi_model(value: str | None) -> PiModel | None:
    """The Pi model for a catalog id (``anthropic/claude-sonnet-5`` or a bare Claude id)."""
    if not value:
        return None
    key = (
        value if "/" in value else f"{ANTHROPIC if value.startswith('claude-') else OPENAI}/{value}"
    )
    return PI_MODELS.get(key)


def thinking_level(effort: str | None) -> str | None:
    """Pi's thinking level for an Open-Inspect effort; ``None`` keeps Pi's current level."""
    return EFFORT_THINKING_LEVELS.get(effort) if effort else None
