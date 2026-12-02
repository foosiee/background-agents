from pathlib import Path

from sandbox_runtime import web_terminal


def test_prefers_the_image_copy_when_present(tmp_path, monkeypatch):
    image_copy = tmp_path / "server.ts"
    image_copy.write_text("// image copy")
    monkeypatch.setattr(web_terminal, "_IMAGE_PROXY_SCRIPT", image_copy)
    assert web_terminal.proxy_script_path() == image_copy


def test_falls_back_to_the_packaged_proxy_without_an_image_copy(tmp_path, monkeypatch):
    # Teleport Beams install the runtime as a package; there is no /app.
    monkeypatch.setattr(web_terminal, "_IMAGE_PROXY_SCRIPT", tmp_path / "missing.ts")
    path = web_terminal.proxy_script_path()
    assert path == Path(web_terminal.__file__).resolve().parent / "ttyd_proxy" / "server.ts"
    assert path.is_file()
