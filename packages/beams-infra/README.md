# beams-infra

The in-beam half of the `beams` sandbox provider. See
[docs/BEAMS_SANDBOX_PROVIDER.md](../../docs/BEAMS_SANDBOX_PROVIDER.md) for how the provider works
and how to set it up.

| File                  | Runs                              | Does                                                                                                                                                                   |
| --------------------- | --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `build-base-phase.sh` | on your machine                   | Creates the base Phase, uploads the runtime sources, runs `install.sh` in the build beam, takes the final snapshot                                                     |
| `install.sh`          | in the Phase's build beam         | Installs Node, uv, Python, the sandbox runtime and OpenCode under `~/.openinspect`, with checksums from the toolchain                                                  |
| `launcher.sh`         | `tsh beams exec`, per beam        | Keeps the bootstrap URL and token (or, with `--image-build`, the build environment) from stdin, starts `start-runtime.sh` as the `openinspect-runtime` beamctl service |
| `start-runtime.sh`    | the beamctl service               | Redeems the bootstrap, links the paths the runtime expects outside `/home`, arms the lifetime backstop, execs the runtime                                              |
| `exec-runtime.py`     | the beamctl service               | Validates the session environment and execs `sandbox_runtime.entrypoint` with the beam's environment overlaid                                                          |
| `finalize-image.sh`   | `tsh beams exec`, per image build | Stops the build runtime, clears its state and logs, takes the Phase's final snapshot                                                                                   |

Paths inside the beam:

- `~/.openinspect/bin` heads the runtime's `PATH` (node, uv, opencode, bun, pnpm)
- `~/.openinspect/python` is the runtime's virtualenv
- `~/.openinspect/beams` holds the launcher scripts
- `~/.openinspect/supervisor.log` is the runtime's log
- `~/.openinspect/runtime-version` is the runtime version the Phase was built with, reported as
  `SANDBOX_VERSION`
- `~/workspace` is the checkout, which an image build's snapshot keeps; `/workspace` links to it
- `/opt/openinspect/python` links to the virtualenv, for the runtime's git credential shim
- `/tmp/openinspect-<uid>` holds the session environment, the bootstrap token and the git credential
  cache, outside every snapshot

The links outside `/home` are made with passwordless `sudo` on every boot, since no Phase keeps
them.

The runtime's log can be read with `tsh beams exec <beam> -- cat .openinspect/supervisor.log`.
