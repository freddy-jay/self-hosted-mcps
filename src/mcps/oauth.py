"""OAuth sign-in through tsidp: its settings and what the app container needs.

The gateway (runtime/oauth.js) is the OAuth server MCP clients talk to; tsidp,
the Tailscale OpenID Connect provider, says who the user is. Settings are
shared by every OAuth server: the tsidp URL, one tsidp client and the allowed
logins live in config.json, the client secret in a Podman secret.
"""

from __future__ import annotations

import re
from collections.abc import Iterable
from typing import Any

from mcps import podman, validation

CLIENT_SECRET = "mcps-tsidp-client-secret"
STATE_DIR = "/var/lib/mcps-oauth"
# Browsers on the tailnet reach the sign-in pages over the tailnet, so an IP
# allowlist made for Funnel callers must not shut them out.
TAILNET_CIDRS = ("100.64.0.0/10", "fd7a:115c:a1e0::/48")

# Same rule as runtime/oauth.js: tsidp's issuer is its tailnet HTTPS origin.
_ISSUER = re.compile(r"https://[a-z0-9-]+(\.[a-z0-9-]+)*\.ts\.net")
_LOGIN = re.compile(r"[^\s,@]+@[^\s,@]+")
_USER_ID = re.compile(r"sub:[0-9]+")
_CLIENT_ID = re.compile(r"[A-Za-z0-9._-]{1,128}")


def issuer(value: str) -> str:
    url = value.strip().lower().rstrip("/")
    if not _ISSUER.fullmatch(url):
        raise ValueError(
            "the tsidp URL must be https://<name>.<tailnet>.ts.net, with no path"
        )
    return url


def allowlist(values: Iterable[str]) -> str:
    entries: list[str] = []
    for value in values:
        entry = value.strip().lower()
        if not (_LOGIN.fullmatch(entry) or _USER_ID.fullmatch(entry)):
            raise ValueError(
                f"{value!r} is not a Tailscale login (user@domain) or sub:<user ID>"
            )
        if entry not in entries:
            entries.append(entry)
    if not entries:
        raise ValueError("allow at least one Tailscale login")
    return ",".join(entries)


def client_id(value: str) -> str:
    if not _CLIENT_ID.fullmatch(value):
        raise ValueError("the tsidp client ID must be 1-128 letters, digits, . _ or -")
    return value


def settings(cfg: dict[str, Any]) -> dict[str, str]:
    """The stored tsidp settings, validated; ValueError when missing or bad."""
    saved = cfg.get("tsidp") or {}
    if not saved:
        raise ValueError("OAuth is not set up yet. Run: mcps tsidp --help")
    return {
        "issuer": issuer(str(saved.get("issuer", ""))),
        "client_id": client_id(str(saved.get("client_id", ""))),
        "allow": allowlist(str(saved.get("allow", "")).split(",")),
    }


def volume(name: str) -> str:
    validation.server_name(name)
    return f"mcps-oauth-{name}"


def callback_url(server_url: str) -> str:
    origin = server_url.split("://", 1)
    host = origin[1].split("/", 1)[0] if len(origin) == 2 else ""
    return f"{origin[0]}://{host}/oauth/callback"


def with_tailnet(allow_cidrs: str) -> str:
    if not allow_cidrs:
        return ""
    cidrs = [c for c in allow_cidrs.split(",") if c]
    return ",".join(cidrs + [c for c in TAILNET_CIDRS if c not in cidrs])


def app_args(name: str, cfg: dict[str, Any]) -> list[str]:
    """Gateway settings for OAuth sign-in. The client secret stays in Podman."""
    tsidp = settings(cfg)
    if not podman.secret_get(CLIENT_SECRET):
        raise ValueError("the tsidp client secret is missing. Run: mcps tsidp --help")
    env = {
        "MCP_AUTH": "oauth",
        "MCP_OAUTH_ISSUER": tsidp["issuer"],
        "MCP_OAUTH_CLIENT_ID": tsidp["client_id"],
        "MCP_OAUTH_ALLOW": tsidp["allow"],
        "MCP_OAUTH_STATE": f"{STATE_DIR}/state.json",
    }
    tailnet = str(cfg.get("tailnet", "")).strip(".").lower()
    if tailnet:
        # Only this tailnet's names are answered, not every *.ts.net.
        env["MCP_OAUTH_HOST_SUFFIX"] = f".{tailnet}"
    args = [arg for key, value in env.items() for arg in ("-e", f"{key}={value}")]
    args += ["--secret", f"{CLIENT_SECRET},type=env,target=MCP_OAUTH_CLIENT_SECRET"]
    # Registered clients and refresh tokens outlive the container.
    args += ["-v", f"{volume(name)}:{STATE_DIR}"]
    return args
