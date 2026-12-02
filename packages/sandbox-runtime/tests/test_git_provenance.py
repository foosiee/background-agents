"""Provenance trailer hooks installed with the commit-signing configuration (prototype)."""

import os
import subprocess
import textwrap

import pytest

from sandbox_runtime.git_signing import GitSigningError
from sandbox_runtime.types import GitUser
from tests.test_git_signing import (
    ENABLED_CONFIGURATION,
    PUBLIC_KEY,
    create_manifest,
    create_remote_signer,
    create_repository,
    create_runtime,
    git,
)

TRAILERS = [
    {"key": "Requested-by", "value": "teleport:alice"},
    {"key": "Open-Inspect-Session", "value": "session-1"},
    {"key": "Open-Inspect-Sandbox", "value": "beams/beam-2"},
]
PROVENANCE_CONFIGURATION = {**ENABLED_CONFIGURATION, "provenanceTrailers": TRAILERS}
EXPECTED_TRAILERS = (
    "Requested-by: teleport:alice\n"
    "Open-Inspect-Session: session-1\n"
    "Open-Inspect-Sandbox: beams/beam-2"
)


def _env() -> dict[str, str]:
    return {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}


def trailers_of(repo, revision="HEAD") -> str:
    message = git(repo, "log", "-1", "--format=%B", revision).stdout
    parsed = subprocess.run(
        ["git", "interpret-trailers", "--parse"],
        input=message,
        capture_output=True,
        text=True,
        check=True,
    ).stdout.strip()
    return "\n".join(
        line for line in parsed.splitlines() if not line.lower().startswith("signed-off-by")
    )


def commit_file(repo, filename: str, message: str, *extra: str) -> None:
    (repo / filename).write_text(f"{filename}\n")
    git(repo, "add", filename)
    git(repo, "commit", "-m", message, *extra)


async def provenance_repository(tmp_path, configuration=PROVENANCE_CONFIGURATION):
    repo = create_repository(tmp_path / "repo")
    allowed_signers = tmp_path / "allowed_signers"
    allowed_signers.write_text(f"open-inspect@example.com {PUBLIC_KEY}\n")
    git(repo, "config", "gpg.ssh.allowedSignersFile", str(allowed_signers))
    runtime = create_runtime(
        tmp_path,
        create_manifest(tmp_path, [repo]),
        signer_path=create_remote_signer(tmp_path),
    )
    await runtime.apply_configuration(
        configuration, GitUser(name="Jane Dev", email="123+jane@users.noreply.github.com")
    )
    return repo, runtime


@pytest.mark.asyncio
async def test_signed_commits_carry_the_configured_trailers(tmp_path):
    repo, _runtime = await provenance_repository(tmp_path)

    commit_file(repo, "a.txt", "Add a\n\nWhy a matters.")

    assert trailers_of(repo) == EXPECTED_TRAILERS
    assert git(repo, "log", "-1", "--format=%s").stdout.strip() == "Add a"
    git(repo, "verify-commit", "HEAD")


@pytest.mark.asyncio
async def test_merges_amends_cherry_picks_and_rebases_are_restamped(tmp_path):
    repo, _runtime = await provenance_repository(tmp_path)
    main = git(repo, "branch", "--show-current").stdout.strip()
    commit_file(repo, "base.txt", "base")

    # A commit made in an earlier sandbox carries that sandbox's trailer.
    git(repo, "switch", "-c", "feature")
    (repo / "feature.txt").write_text("feature\n")
    git(repo, "add", "feature.txt")
    git(
        repo,
        "-c",
        "core.hooksPath=/dev/null",
        "commit",
        "-m",
        "feature\n\nRequested-by: teleport:alice\nOpen-Inspect-Session: session-1\n"
        "Open-Inspect-Sandbox: beams/beam-1",
    )
    git(repo, "switch", main)
    commit_file(repo, "main.txt", "main update")

    git(repo, "switch", "feature")
    git(repo, "rebase", main)
    assert trailers_of(repo) == EXPECTED_TRAILERS

    git(repo, "commit", "--amend", "--no-edit")
    assert trailers_of(repo) == EXPECTED_TRAILERS

    git(repo, "switch", main)
    commit_file(repo, "other.txt", "other")
    git(repo, "merge", "--no-ff", "--no-edit", "feature")
    assert git(repo, "rev-list", "--parents", "-n", "1", "HEAD").stdout.count(" ") == 2
    assert trailers_of(repo) == EXPECTED_TRAILERS

    git(repo, "switch", "-c", "pick-target", f"{main}~1")
    git(repo, "cherry-pick", "-x", "feature")
    assert trailers_of(repo) == EXPECTED_TRAILERS

    git(repo, "revert", "--no-edit", "HEAD")
    assert trailers_of(repo) == EXPECTED_TRAILERS

    for revision in ("HEAD", "HEAD~1", main, "feature"):
        git(repo, "verify-commit", revision)


@pytest.mark.asyncio
async def test_editor_messages_get_trailers_after_the_subject_paragraph(tmp_path):
    repo, _runtime = await provenance_repository(tmp_path)
    editor = tmp_path / "editor.py"
    editor.write_text(
        textwrap.dedent(
            """\
            import pathlib, sys
            path = pathlib.Path(sys.argv[1])
            path.write_text("Edited subject\\n\\nEdited body.\\n" + path.read_text())
            """
        )
    )
    (repo / "e.txt").write_text("e\n")
    git(repo, "add", "e.txt")

    subprocess.run(
        ["git", "commit"],
        cwd=repo,
        check=True,
        capture_output=True,
        env={**_env(), "GIT_EDITOR": f"python3 {editor}"},
    )

    assert git(repo, "log", "-1", "--format=%s").stdout.strip() == "Edited subject"
    assert trailers_of(repo) == EXPECTED_TRAILERS


@pytest.mark.asyncio
async def test_existing_repository_hooks_keep_running(tmp_path):
    repo = create_repository(tmp_path / "repo")
    log = tmp_path / "hook.log"
    for name in ("pre-commit", "prepare-commit-msg", "post-commit"):
        hook = repo / ".git" / "hooks" / name
        hook.write_text(f'#!/bin/sh\necho {name} >> "{log}"\n')
        hook.chmod(0o755)
    runtime = create_runtime(
        tmp_path, create_manifest(tmp_path, [repo]), signer_path=create_remote_signer(tmp_path)
    )
    await runtime.apply_configuration(PROVENANCE_CONFIGURATION, None)

    commit_file(repo, "a.txt", "a")

    assert log.read_text().split() == ["pre-commit", "prepare-commit-msg", "post-commit"]
    assert trailers_of(repo) == EXPECTED_TRAILERS


@pytest.mark.asyncio
async def test_a_hook_manager_path_is_chained_and_restored(tmp_path):
    repo = create_repository(tmp_path / "repo")
    managed = repo / ".husky"
    managed.mkdir()
    log = tmp_path / "hook.log"
    (managed / "commit-msg").write_text(f'#!/bin/sh\necho managed >> "{log}"\n')
    (managed / "commit-msg").chmod(0o755)
    git(repo, "config", "core.hooksPath", ".husky")
    runtime = create_runtime(
        tmp_path, create_manifest(tmp_path, [repo]), signer_path=create_remote_signer(tmp_path)
    )

    await runtime.apply_configuration(PROVENANCE_CONFIGURATION, None)
    # A second refresh must keep chaining to the hook manager, not to itself.
    await runtime.apply_configuration(PROVENANCE_CONFIGURATION, None)
    commit_file(repo, "a.txt", "a")

    assert log.read_text().split() == ["managed"]
    assert trailers_of(repo) == EXPECTED_TRAILERS
    # Nothing is written into the hook manager's tracked directory.
    assert sorted(path.name for path in managed.iterdir()) == ["commit-msg"]

    await runtime.apply_configuration(ENABLED_CONFIGURATION, None)

    assert git(repo, "config", "--local", "core.hooksPath").stdout.strip() == ".husky"
    assert not (repo / ".git" / "open-inspect").exists()
    assert (
        git(repo, "config", "--get-all", "openinspect.provenanceTrailer", check=False).returncode
        == 1
    )


@pytest.mark.asyncio
async def test_refresh_updates_values_and_disabling_removes_the_hooks(tmp_path):
    repo, runtime = await provenance_repository(tmp_path)
    moved = {
        **PROVENANCE_CONFIGURATION,
        "provenanceTrailers": [
            *TRAILERS[:2],
            {"key": "Open-Inspect-Sandbox", "value": "beams/beam-3"},
        ],
    }

    await runtime.apply_configuration(moved, None)
    commit_file(repo, "a.txt", "a")
    assert trailers_of(repo).endswith("Open-Inspect-Sandbox: beams/beam-3")

    await runtime.apply_configuration({"enabled": False}, None)

    assert git(repo, "config", "--local", "--get", "core.hooksPath", check=False).returncode == 1
    assert not (repo / ".git" / "open-inspect").exists()
    commit_file(repo, "b.txt", "b")
    assert trailers_of(repo) == ""


@pytest.mark.asyncio
async def test_configuration_without_trailers_installs_no_hooks(tmp_path):
    repo, _runtime = await provenance_repository(tmp_path, ENABLED_CONFIGURATION)

    assert git(repo, "config", "--get", "core.hooksPath", check=False).returncode == 1
    assert not (repo / ".git" / "open-inspect").exists()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "trailer",
    [
        {"key": "Requested-by", "value": "alice\nRequested-by: mallory"},
        {"key": "Requested by", "value": "alice"},
        {"key": "Requested-by", "value": " alice"},
        {"key": "Requested-by", "value": "alice", "extra": True},
    ],
)
async def test_unsafe_trailers_are_rejected(tmp_path, trailer):
    repo = create_repository(tmp_path / "repo")
    runtime = create_runtime(tmp_path, create_manifest(tmp_path, [repo]))

    with pytest.raises(GitSigningError):
        await runtime.apply_configuration(
            {**ENABLED_CONFIGURATION, "provenanceTrailers": [trailer]}, None
        )
