"""Thin wrapper around the podman CLI. Podman labels are the source of truth."""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
from pathlib import Path
from typing import Any

from mcps import validation

RUNTIME = Path(__file__).parent / "runtime"
# An image that already carries this tag is reused as it is. Bump the tag with
# every change to what base.Containerfile copies in, or rebuilt servers keep the
# old gateway and bridge without a word (tests/test_runtime_image.py enforces it).
BASE_IMAGE = os.environ.get("MCPS_BASE_IMAGE", "localhost/mcps-base:10")
# Pinned so a rebuild never picks up a Tailscale release nobody has tried here.
# Raise it deliberately; MCPS_TS_IMAGE overrides it.
TS_IMAGE = os.environ.get("MCPS_TS_IMAGE", "docker.io/tailscale/tailscale:v1.106.5")
POD_PREFIX = "mcps-"


class PodmanError(RuntimeError):
    pass


def run(
    *args: str, check: bool = True, capture: bool = True, stdin: str | None = None
) -> str:
    proc = subprocess.run(
        ["podman", *args],
        input=stdin,
        capture_output=capture,
        text=True,
    )
    if check and proc.returncode != 0:
        err = (proc.stderr or proc.stdout or "").strip()
        raise PodmanError(f"podman {' '.join(args)} failed:\n{err}")
    return (proc.stdout or "").strip()


def exec_in(container: str, *command: str) -> subprocess.CompletedProcess[str]:
    """Run a command inside a container; the caller reads its result."""
    return subprocess.run(
        ["podman", "exec", container, *command], capture_output=True, text=True
    )


def container_exists(name: str) -> bool:
    return (
        subprocess.run(
            ["podman", "container", "exists", name], capture_output=True
        ).returncode
        == 0
    )


def stream(*args: str) -> int:
    return subprocess.run(["podman", *args]).returncode


def preflight() -> None:
    if not shutil.which("podman"):
        raise PodmanError(
            "podman is not on PATH. Install Podman Desktop, then run: podman machine start"
        )
    proc = subprocess.run(
        ["podman", "info", "--format", "{{.Host.OS}}"], capture_output=True, text=True
    )
    if proc.returncode != 0:
        raise PodmanError(
            "podman is not reachable. Start it with: podman machine start"
        )


def image_exists(ref: str) -> bool:
    return (
        subprocess.run(
            ["podman", "image", "exists", ref], capture_output=True
        ).returncode
        == 0
    )


def ensure_base_image(rebuild: bool = False) -> None:
    if image_exists(BASE_IMAGE) and not rebuild:
        return
    if (
        stream(
            "build",
            "-t",
            BASE_IMAGE,
            "-f",
            str(RUNTIME / "base.Containerfile"),
            str(RUNTIME),
        )
        != 0
    ):
        raise PodmanError("shared runtime image build failed")


def pod_name(name: str) -> str:
    validation.server_name(name)
    return f"{POD_PREFIX}{name}"


def pod_exists(name: str) -> bool:
    return (
        subprocess.run(
            ["podman", "pod", "exists", pod_name(name)], capture_output=True
        ).returncode
        == 0
    )


def list_pods() -> list[dict[str, Any]]:
    out = run("pod", "ps", "--format", "json")
    pods = json.loads(out) if out else []
    return [p for p in pods if (p.get("Labels") or {}).get("mcps.name")]


def destroy(name: str, *, keep_identity: bool = False) -> None:
    """Remove a server's pod, and its tailnet node unless a rebuild will reuse it.

    A rebuild keeps the Tailscale state volume, so the new pod comes back as the
    same node with the same name and URL. Logging out and registering again
    races the control plane: while the old node is still listed, the new one is
    named mcp-<name>-1 and every configured client points at a dead address.
    """
    if not keep_identity:
        # Log out so the control plane drops the node at once and frees its name.
        try:
            subprocess.run(
                ["podman", "exec", f"{pod_name(name)}-ts", "tailscale", "logout"],
                capture_output=True,
                timeout=30,
            )
        except subprocess.TimeoutExpired:
            # Best effort logout: an offline control plane must not prevent cleanup.
            pass
    subprocess.run(["podman", "pod", "rm", "-f", pod_name(name)], capture_output=True)
    if not keep_identity:
        subprocess.run(
            ["podman", "volume", "rm", "-f", f"mcps-ts-{name}"], capture_output=True
        )


def write_serve_config(volume: str, serve_json: str) -> None:
    """Seed the tailscale state volume with a serve config, no host bind mounts."""
    run("volume", "create", volume, check=False)
    run(
        "run",
        "--rm",
        "-i",
        "-v",
        f"{volume}:/state",
        "--entrypoint",
        "sh",
        TS_IMAGE,
        "-c",
        "cat > /state/serve.json",
        stdin=serve_json,
    )


def secret_name(server: str, kind: str) -> str:
    validation.server_name(server)
    return f"mcps-{server}-{kind}"


def secret_set(name: str, value: str) -> None:
    """Create or replace a secret. Podman refuses to overwrite, so remove first."""
    _read_back.pop(name, None)
    subprocess.run(["podman", "secret", "rm", name], capture_output=True)
    run("secret", "create", name, "-", stdin=value)


# `podman secret inspect --showsecret` arrived in Podman 4.7. Older Podman, such
# as the 4.3 that Debian 12 ships, only hands a secret to a container, so there
# the value is read back through a short-lived container with no network.
_showsecret: bool | None = None  # unknown until the first read
_read_back: dict[str, str] = {}


def secret_exists(name: str) -> bool:
    """Whether the secret exists, without reading it: works on every Podman."""
    return (
        subprocess.run(
            ["podman", "secret", "inspect", name], capture_output=True
        ).returncode
        == 0
    )


def secret_get(name: str) -> str:
    """The secret's value, or "" when there is no such secret."""
    global _showsecret
    if _showsecret is not False:
        proc = subprocess.run(
            [
                "podman",
                "secret",
                "inspect",
                name,
                "--showsecret",
                "--format",
                "{{.SecretData}}",
            ],
            capture_output=True,
            text=True,
        )
        if proc.returncode == 0:
            _showsecret = True
            return proc.stdout.strip()
        if "--showsecret" not in (proc.stderr or ""):
            return ""  # no such secret
        _showsecret = False
    if name not in _read_back:
        if not secret_exists(name):
            return ""
        _read_back[name] = _read_through_container(name)
    return _read_back[name]


def _read_through_container(name: str) -> str:
    # The Tailscale image is already what mcps uses for small jobs on volumes.
    proc = subprocess.run(
        [
            "podman",
            "run",
            "--rm",
            "--network",
            "none",
            "--cap-drop",
            "ALL",
            "--security-opt",
            "no-new-privileges",
            "--secret",
            name,
            "--entrypoint",
            "cat",
            TS_IMAGE,
            f"/run/secrets/{name}",
        ],
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        # Never pass for "no secret": callers would make a new token or drop
        # an API key instead of keeping the one that exists.
        raise PodmanError(
            f"could not read podman secret {name}; this Podman has no "
            f"--showsecret (added in 4.7), and reading it through a container "
            f"failed:\n{(proc.stderr or proc.stdout or '').strip()}"
        )
    return proc.stdout.strip()


def secret_rm(name: str) -> None:
    _read_back.pop(name, None)
    subprocess.run(["podman", "secret", "rm", name], capture_output=True)


def machine_exists() -> bool:
    """Podman on Windows and macOS runs containers inside a VM that must be up first."""
    out = run("machine", "list", "--format", "json", check=False)
    try:
        return bool(json.loads(out)) if out else False
    except json.JSONDecodeError:
        return False


def machine_ssh(command: str, check: bool = True) -> str:
    return run("machine", "ssh", command, check=check)


def cli_path() -> str:
    return shutil.which("podman") or "podman"


def env_secret_name(server: str, key: str) -> str:
    validation.server_name(server)
    validation.env_name(key)
    slug = re.sub(r"[^a-z0-9]+", "-", key.lower()).strip("-")
    return f"mcps-{server}-env-{slug}"


def secret_names(prefix: str) -> list[str]:
    # `podman secret ls` has no json formatter; it reads --format as a Go template.
    out = run("secret", "ls", "--format", "{{.Name}}", check=False)
    return [
        line.strip() for line in out.splitlines() if line.strip().startswith(prefix)
    ]
