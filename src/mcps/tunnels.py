"""OpenAI's outbound tunnel sidecar; the MCP listener stays inside the pod."""

import json
import re
import time

from mcps import podman

SETTINGS_URL = "https://platform.openai.com/settings/organization/tunnels"
KEYS_URL = "https://platform.openai.com/settings/organization/api-keys"
IMAGE = "ghcr.io/openai/tunnel-client:latest"
PINNED_IMAGE = re.compile(r"ghcr\.io/openai/tunnel-client@sha256:[a-f0-9]{64}")


class TunnelConfigurationError(ValueError):
    """Tunnel identity or image cannot safely be used to start a sidecar."""


def validate_id(value: str) -> str:
    if not re.fullmatch(r"tunnel_[a-f0-9]{32}", value):
        raise TunnelConfigurationError(
            "invalid tunnel ID; copy the tunnel_... value from OpenAI tunnel settings"
        )
    return value


def validate_image(image: str) -> str:
    if not PINNED_IMAGE.fullmatch(image):
        raise TunnelConfigurationError(
            "invalid saved tunnel image digest; run mcps tunnel again"
        )
    return image


def pull_image() -> str:
    podman.run("pull", IMAGE)
    digest = podman.run(
        "image", "inspect", IMAGE, "--format", "{{index .RepoDigests 0}}"
    )
    if not PINNED_IMAGE.fullmatch(digest):
        raise TunnelConfigurationError("could not pin the official tunnel image digest")
    return digest


def start(name: str, *, tunnel_id: str, image: str) -> None:
    identity = validate_id(tunnel_id)
    validate_image(image)
    pod = podman.pod_name(name)
    # The bridge serves MCP under its secret path; a server built before that
    # existed has none and still serves /mcp.
    bridge = podman.secret_get(podman.secret_name(name, "bridge"))
    url_secret = podman.secret_name(name, "bridge-url")
    podman.secret_set(
        url_secret,
        f"http://127.0.0.1:8081/{bridge}/mcp"
        if bridge
        else "http://127.0.0.1:8081/mcp",
    )
    podman.run(
        "run",
        "-d",
        "--pod",
        pod,
        "--name",
        f"{pod}-tunnel",
        "--restart",
        "always",
        "--secret",
        f"{podman.secret_name(name, 'openai-key')},type=env,target=CONTROL_PLANE_API_KEY",
        "-e",
        f"CONTROL_PLANE_TUNNEL_ID={identity}",
        "--secret",
        f"{url_secret},type=env,target=MCP_SERVER_URL",
        "-e",
        "MCP_STARTUP_WAIT_TIMEOUT=60s",
        "-e",
        "HEALTH_LISTEN_ADDR=127.0.0.1:8082",
        "-e",
        "LOG_FORMAT=json",
        "-e",
        "LOG_LEVEL=info",
        image,
    )


def ready(name: str) -> bool:
    # Probe from the app, which shares loopback with the sidecar. Publish no ports.
    # The pod reports its own time too: the poll timestamp comes from the pod's
    # clock, which drifts from the host's when a Podman machine sleeps.
    script = (
        'Promise.all(["readyz","metrics"].map(async p=>{'
        'const r=await fetch("http://127.0.0.1:8082/"+p,{signal:AbortSignal.timeout(2000)});'
        'return p==="readyz"?r.status:await r.text()}))'
        ".then(v=>console.log(JSON.stringify([...v,Date.now()/1000])))"
        '.catch(()=>console.log("[]"))'
    )
    raw = podman.run(
        "exec", f"{podman.pod_name(name)}-app", "node", "-e", script, check=False
    )
    try:
        result: object = json.loads(raw)
    except ValueError:
        return False
    if not isinstance(result, list) or len(result) != 3:
        return False
    status, metrics, pod_now = result
    return (
        status == 200
        and isinstance(metrics, str)
        and isinstance(pod_now, int | float)
        and poll_is_recent(metrics, now=float(pod_now))
    )


def poll_is_recent(metrics: str, now: float | None = None) -> bool:
    now = time.time() if now is None else now
    for value in re.findall(
        r"^commands_poll_last_successful_timestamp_seconds(?:\{[^\n]*\})?\s+([\d.eE+-]+)$",
        metrics,
        re.MULTILINE,
    ):
        try:
            if 0 <= now - float(value) <= 120:
                return True
        except ValueError:
            pass
    return False


def wait_ready(name: str, timeout: float = 45) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if ready(name):
            return True
        time.sleep(1)
    return False


def remove(name: str) -> None:
    podman.run("rm", "-f", "--ignore", f"{podman.pod_name(name)}-tunnel")
    podman.secret_rm(podman.secret_name(name, "openai-key"))
