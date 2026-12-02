"""Purpose-specific commit-signing broker client and Git runtime configuration."""

import asyncio
import contextlib
import os
import re
from pathlib import Path
from typing import Annotated, Literal
from urllib.parse import quote

import httpx
from pydantic import BaseModel, ConfigDict, Field, TypeAdapter, ValidationError, field_validator

from .constants import BIN_INSTALL_DIR_ENV_VAR, DEFAULT_BIN_INSTALL_DIR, REPO_MANIFEST_FILE_PATH
from .git_provenance import ProvenanceHooks, format_trailer
from .repo_config import RepoConfigError, read_repo_manifest
from .types import GitUser

GIT_SIGNER_COMMAND = "oi-git-sign"
GIT_CONFIG_TIMEOUT_SECONDS = 10.0
SIGNING_CONFIG_FETCH_TIMEOUT_SECONDS = 30.0
# Sent when fetching the signing configuration, so the control plane sends
# provenance trailers only to a runtime that can stamp them (mirrored in the
# control plane's commit-signing/provenance.ts).
SIGNING_CAPABILITIES_HEADER = "X-Open-Inspect-Signing-Capabilities"
SIGNING_CAPABILITIES = ("provenance-trailers",)
SIGNING_CONFIG_KEYS = (
    "author.name",
    "author.email",
    "committer.name",
    "committer.email",
    "gpg.format",
    "gpg.ssh.program",
    "user.signingkey",
    "commit.gpgsign",
)
UNSIGNED_GIT_USER = GitUser(name="OpenInspect", email="open-inspect@noreply.github.com")


class GitSigningError(RuntimeError):
    """Bounded runtime error that never includes secret configuration values."""

    def __init__(
        self,
        message: str,
        *,
        status_code: int | None = None,
        retryable: bool = False,
    ) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.retryable = retryable


class DisabledCommitSigningConfiguration(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    enabled: Literal[False]


class ProvenanceTrailer(BaseModel):
    """One trailer the control plane will hold every signed commit to."""

    model_config = ConfigDict(extra="forbid", strict=True)

    key: str = Field(pattern=r"^[A-Za-z0-9-]{1,64}$")
    # Printable ASCII with no leading or trailing space: safe on one hook line.
    value: str = Field(pattern=r"^[\x21-\x7e](?:[\x20-\x7e]{0,510}[\x21-\x7e])?$")


class EnabledCommitSigningConfiguration(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    enabled: Literal[True]
    committerName: str = Field(min_length=1, max_length=256)
    committerEmail: str = Field(min_length=3, max_length=320)
    publicKey: str = Field(min_length=1)
    # Present only when the deployment requires provenance trailers (prototype).
    provenanceTrailers: list[ProvenanceTrailer] | None = Field(default=None, max_length=16)

    @classmethod
    def _non_blank(cls, value: str, field_name: str) -> str:
        if not value.strip():
            raise ValueError(f"{field_name} must not be blank")
        return value

    @field_validator("committerName")
    @classmethod
    def validate_committer_name(cls, value: str) -> str:
        return cls._non_blank(value, "committerName")

    @field_validator("committerEmail")
    @classmethod
    def validate_committer_email(cls, value: str) -> str:
        if not re.fullmatch(r"[^\s@]+@[^\s@]+\.[^\s@]+", value):
            raise ValueError("invalid committer email")
        return value

    @field_validator("publicKey")
    @classmethod
    def validate_public_key(cls, value: str) -> str:
        if not re.fullmatch(r"ssh-ed25519 [A-Za-z0-9+/]+={0,2}", value):
            raise ValueError("invalid Ed25519 public key")
        return value


CommitSigningConfiguration = Annotated[
    DisabledCommitSigningConfiguration | EnabledCommitSigningConfiguration,
    Field(discriminator="enabled"),
]
CONFIGURATION_ADAPTER: TypeAdapter[CommitSigningConfiguration] = TypeAdapter(
    CommitSigningConfiguration
)


def parse_commit_signing_configuration(payload: object) -> CommitSigningConfiguration:
    try:
        return CONFIGURATION_ADAPTER.validate_python(payload)
    except ValidationError:
        raise GitSigningError("Invalid commit signing configuration") from None


class GitSigningRuntime:
    def __init__(
        self,
        *,
        control_plane_url: str,
        session_id: str,
        auth_token: str,
        repo_manifest_path: str | Path = REPO_MANIFEST_FILE_PATH,
        signer_path: str | Path | None = None,
    ) -> None:
        self.control_plane_url = control_plane_url.rstrip("/")
        self.session_id = session_id
        self.auth_token = auth_token
        self.repo_manifest_path = Path(repo_manifest_path)
        self.signer_path = (
            Path(signer_path)
            if signer_path is not None
            else Path(os.environ.get(BIN_INSTALL_DIR_ENV_VAR, DEFAULT_BIN_INSTALL_DIR))
            / GIT_SIGNER_COMMAND
        )
        self.provenance_hooks = ProvenanceHooks(
            git_dir=self._git_dir,
            read_config=self._read_git_config,
            write_config=self._run_git_config,
        )

    async def initialize(self, author: GitUser | None) -> None:
        await self.refresh(author)

    async def refresh(self, author: GitUser | None) -> None:
        configuration = await self._fetch_configuration()
        await self._apply_configuration(configuration, author)

    async def _fetch_configuration(self) -> CommitSigningConfiguration:
        url = f"{self.control_plane_url}/sessions/{quote(self.session_id, safe='')}/commit-signing"
        try:
            async with httpx.AsyncClient(timeout=SIGNING_CONFIG_FETCH_TIMEOUT_SECONDS) as client:
                response = await client.get(
                    url,
                    headers={
                        "Authorization": f"Bearer {self.auth_token}",
                        SIGNING_CAPABILITIES_HEADER: ",".join(SIGNING_CAPABILITIES),
                    },
                )
                response.raise_for_status()
                payload = response.json()
        except httpx.HTTPStatusError as error:
            status_code = error.response.status_code
            raise GitSigningError(
                "Commit signing configuration unavailable",
                status_code=status_code,
                retryable=status_code in {408, 429} or status_code >= 500,
            ) from None
        except httpx.HTTPError:
            raise GitSigningError(
                "Commit signing configuration unavailable", retryable=True
            ) from None
        except ValueError:
            raise GitSigningError("Commit signing configuration unavailable") from None

        return parse_commit_signing_configuration(payload)

    async def apply_configuration(self, configuration: object, author: GitUser | None) -> None:
        """Validate and apply a configuration without fetching it."""
        await self._apply_configuration(parse_commit_signing_configuration(configuration), author)

    async def _apply_configuration(
        self,
        configuration: CommitSigningConfiguration,
        author: GitUser | None,
    ) -> None:
        try:
            repositories = read_repo_manifest(self.repo_manifest_path)
        except RepoConfigError:
            raise GitSigningError("Invalid repository manifest") from None

        if isinstance(configuration, DisabledCommitSigningConfiguration):
            effective_author = author or UNSIGNED_GIT_USER
            for repository in repositories:
                await self._remove_signing_git_config(repository.path)
                await self._remove_provenance_hooks(repository.path)
                await self._set_git_config(repository.path, "user.name", effective_author.name)
                await self._set_git_config(repository.path, "user.email", effective_author.email)
            return

        effective_author = author or GitUser(
            name=configuration.committerName,
            email=configuration.committerEmail,
        )
        signing_values = (
            ("committer.name", configuration.committerName),
            ("committer.email", configuration.committerEmail),
            ("gpg.format", "ssh"),
            ("gpg.ssh.program", str(self.signer_path)),
            ("user.signingkey", f"key::{configuration.publicKey}"),
            ("commit.gpgsign", "true"),
        )
        author_values = (
            ("author.name", effective_author.name),
            ("author.email", effective_author.email),
            ("user.name", effective_author.name),
            ("user.email", effective_author.email),
        )
        trailers = [
            format_trailer(trailer.key, trailer.value)
            for trailer in configuration.provenanceTrailers or ()
        ]
        for repository in repositories:
            for key, value in signing_values:
                await self._set_git_config(repository.path, key, value)
            for key, value in author_values:
                await self._set_git_config(repository.path, key, value)
            if trailers:
                await self._install_provenance_hooks(repository.path, trailers)
            else:
                await self._remove_provenance_hooks(repository.path)

    async def _install_provenance_hooks(self, repository: Path, trailers: list[str]) -> None:
        try:
            await self.provenance_hooks.install(repository, trailers)
        except OSError:
            raise GitSigningError("Git provenance hook installation failed") from None

    async def _remove_provenance_hooks(self, repository: Path) -> None:
        try:
            await self.provenance_hooks.remove(repository)
        except OSError:
            raise GitSigningError("Git provenance hook removal failed") from None

    async def _git_dir(self, repository: Path) -> Path:
        output = await self._run_git_read(repository, "rev-parse", "--absolute-git-dir")
        if not output:
            raise GitSigningError("Session repository is unavailable for Git configuration")
        return Path(output)

    async def _read_git_config(self, repository: Path, *args: str) -> str | None:
        return await self._run_git_read(repository, "config", *args, missing_ok=True)

    async def _run_git_read(
        self, repository: Path, *args: str, missing_ok: bool = False
    ) -> str | None:
        if not (repository / ".git").exists():
            raise GitSigningError("Session repository is unavailable for Git configuration")
        process = await asyncio.create_subprocess_exec(
            "git",
            *args,
            cwd=repository,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
        try:
            stdout, _stderr = await asyncio.wait_for(
                process.communicate(), timeout=GIT_CONFIG_TIMEOUT_SECONDS
            )
        except TimeoutError:
            process.kill()
            with contextlib.suppress(ProcessLookupError):
                await process.wait()
            raise GitSigningError("Git signing configuration timed out") from None
        if process.returncode == 0:
            return stdout.decode("utf-8", errors="replace").strip() or None
        if missing_ok and process.returncode == 1:
            return None
        raise GitSigningError("Git signing configuration failed")

    async def _remove_signing_git_config(self, repository: Path) -> None:
        for key in SIGNING_CONFIG_KEYS:
            await self._run_git_config(repository, "--unset-all", key, allow_missing=True)

    async def _set_git_config(self, repository: Path, key: str, value: str) -> None:
        await self._run_git_config(repository, "--replace-all", key, value)

    async def _run_git_config(
        self,
        repository: Path,
        *args: str,
        allow_missing: bool = False,
    ) -> None:
        if not (repository / ".git").exists():
            raise GitSigningError("Session repository is unavailable for Git configuration")

        command = ["git", "config", "--local", *args]
        process = await asyncio.create_subprocess_exec(
            *command,
            cwd=repository,
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            _stdout, _stderr = await asyncio.wait_for(
                process.communicate(), timeout=GIT_CONFIG_TIMEOUT_SECONDS
            )
        except TimeoutError:
            process.kill()
            with contextlib.suppress(ProcessLookupError):
                await process.wait()
            raise GitSigningError("Git signing configuration timed out") from None

        if process.returncode == 0 or (allow_missing and process.returncode in {1, 5}):
            return
        raise GitSigningError("Git signing configuration failed")
