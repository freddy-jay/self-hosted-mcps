"""Read optional source-IP policy from data, and normalize it for the gateway."""

import ipaddress
from pathlib import Path

# Published ranges a line can name instead of copying addresses that change.
# Checked 2026-12-16 against https://platform.claude.com/docs/en/api/ip-addresses,
# "Outbound IP addresses": connectors and MCP tool calls come from these, and the
# page lists no IPv6 outbound range. Every Anthropic customer shares them, so
# they narrow who can try; the bearer token is what authenticates.
PRESETS: dict[str, tuple[str, ...]] = {
    "anthropic": ("160.79.104.0/21", "153.61.208.0/20"),
}


def entries(values: list[str], path: Path | None) -> list[str]:
    """The policy as written: CLI values, else the file's lines; presets unexpanded."""
    chosen = list(values)
    if not chosen and path is not None:
        chosen = [
            line.split("#", 1)[0].strip()
            for line in path.read_text(encoding="utf-8-sig").splitlines()
        ]
    return [entry.strip() for entry in chosen if entry.strip()]


def resolve(values: list[str], path: Path | None) -> str:
    # Explicit CLI values override the default file, including --allow any.
    chosen = entries(values, path)
    if any(entry.lower() == "any" for entry in chosen):
        if len(chosen) != 1:
            raise ValueError("'any' must be the only allowlist entry")
        return ""
    networks: list[str] = []
    for entry in chosen:
        preset = PRESETS.get(entry.lower())
        if preset:
            networks.extend(preset)
            continue
        try:
            networks.append(str(ipaddress.ip_network(entry, strict=False)))
        except ValueError:
            raise ValueError(
                f"invalid allowlist entry: {entry}; use an IP or CIDR such as "
                f"192.0.2.0/24, or a preset: {', '.join(PRESETS)}"
            ) from None
    return ",".join(dict.fromkeys(networks))
