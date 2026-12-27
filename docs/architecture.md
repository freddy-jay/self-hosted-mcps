# Architecture

```mermaid
flowchart LR
    local["Tailnet clients"] -- "HTTPS 443" --> ts
    hosted["Internet clients"] -- "Funnel, HTTPS 443" --> ts
    openai["OpenAI products"] -. "outbound tunnel" .- tunnel
    subgraph pod["Podman pod mcps-NAME"]
        ts["tailscale<br/>serves :443"]
        gw["gateway :8080<br/>bearer token, IP allowlist"]
        bridge["supergateway :8081<br/>Streamable HTTP at a secret path"]
        srv["MCP server process<br/>stdio, one per session"]
        tunnel["tunnel (optional)"]
        comp["companion (optional)"]
        ts --> gw --> bridge --> srv
        tunnel --> bridge
        srv -. "127.0.0.1" .-> comp
    end
```

One pod per server. Its containers share a network namespace, so they reach
each other on `127.0.0.1`, and no host port is ever published.

| container | what it does |
| --- | --- |
| **tailscale** | Joins your tailnet as `mcp-<name>` in userspace mode (no `/dev/net/tun` needed) and serves HTTPS on 443. Every server is proxied to the gateway on `127.0.0.1:8080`; a public server also has Funnel allowed. |
| **app** | A small Node gateway on 8080 starts [supergateway](https://github.com/supercorp-ai/supergateway) on 8081, which wraps the MCP server's stdio as Streamable HTTP under a random secret path. The gateway adds that path to `/mcp`, applies the bearer token (public servers) and optional IP allowlist (internet requests only), and passes SSE straight through. The path keeps tailnet devices from calling 8081 directly, since Tailscale forwards every port to the pod. |
| **tunnel** (optional) | OpenAI's tunnel client, forwarding tunnel traffic to the bridge's secret path on `127.0.0.1:8081`, passed to it as a secret. Its health listener stays on pod loopback at 8082. See [openai-tunnel.md](openai-tunnel.md). |
| **companion** (optional) | An image you name with `--companion`, for a program the server talks to over loopback. See [companions.md](companions.md). |

Each MCP session gets its own server process, reaped after a day without
requests. The bridge answers 404 for a session it no longer has, which is the
MCP signal for a client to start a new one.

## Building

Every server is built on one shared runtime image, `mcps-base`, which carries
Node, Python, uv and the bridge, so a repository needs no Dockerfile of its own.
`add` detects the ecosystem from `package.json`, `pyproject.toml` or
`requirements.txt` and picks the install and start commands. `--cmd` overrides
the start command when the guess is wrong.

A Python project with a `uv.lock` is installed with `uv sync --locked`: exactly
the versions the author locked, on the Python its `.python-version` names. A
lock that no longer matches `pyproject.toml` fails the build. Without a lock,
`add` still takes the Python version from `.python-version` when there is one,
and otherwise the newest that `requires-python` allows.

## Checking

Before reporting success, `add` runs a real MCP `initialize` handshake and a
`tools/list` call against the published URL. A server that started but can't
answer, usually because of a missing API key, is reported as broken and left
running so you can inspect it with `mcps logs`.

## State

Podman labels say which pods exist. Per-server metadata in `~/.mcps/servers/`
records the URL, access mode, IP policy and tunnel settings. No secret is ever
written there: tokens, API keys and the Tailscale auth key are Podman secrets.

## Rebuilds

`mcps add --force` rebuilds a server as the same tailnet node, so its name, URL
and token survive. The node is replaced only when you switch between public and
private, change the flags given to `mcps init --tags`, store a different auth
key, or pass `--new-node`.

If a server ever comes up as `mcp-<name>-1`, another node still holds its name.
`mcps` tries to take the name back, tells you when the URL changed, and
otherwise names the stale node for you to remove.
