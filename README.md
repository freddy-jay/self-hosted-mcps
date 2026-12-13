# mcps

[![CI](https://github.com/freddy-jay/self-hosted-mcps/actions/workflows/ci.yml/badge.svg)](https://github.com/freddy-jay/self-hosted-mcps/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Python 3.11+](https://img.shields.io/badge/python-3.11%2B-blue.svg)

**Self-host any [MCP](https://modelcontextprotocol.io) server with one command.**
Point `mcps` at a GitHub repo, an npm package or a PyPI package. It builds the
server into a [Podman](https://podman.io) pod, puts it on your
[Tailscale](https://tailscale.com) network and gives you an HTTPS URL that
Claude, Codex and other MCP clients can use.

```console
$ mcps add pypi:mcp-server-time --name time
-> fetching pypi:mcp-server-time
-> command: uvx -- mcp-server-time
-> building image
-> starting pod
-> handshaking with the server

+ time is live (mcp-time)
  on your tailnet:  https://mcp-time.your-tailnet.ts.net/mcp
  claude mcp add --transport http time https://mcp-time.your-tailnet.ts.net/mcp
  ...
```

Most MCP servers are written to run over stdio on your own laptop. `mcps` runs
them somewhere that stays up instead, and you don't need to write a Dockerfile,
open a port or set up a reverse proxy.

## Why use it

- **Any server, no Dockerfile.** It detects Node and Python projects
  (`package.json`, `pyproject.toml`, `requirements.txt`) and picks the install
  and start commands. `--cmd` overrides the guess.
- **Private by default.** Each server is its own node on your tailnet, reachable
  only from your devices. Add `--public` to publish it through
  [Tailscale Funnel](https://tailscale.com/kb/1223/funnel), behind a generated
  bearer token.
- **Secrets stay out of files.** API keys, the bearer token and your Tailscale
  auth key are stored as Podman secrets, never in your home directory.
- **It checks the server actually works.** Before reporting success, `mcps`
  runs a real MCP handshake against the published URL. A server that started
  but can't answer (usually because of a missing API key) is reported as broken.
- **Stable across rebuilds.** Rebuilding keeps the URL, the tailnet node and the
  token, so clients you already set up keep working.

## How it works

```mermaid
flowchart LR
    subgraph clients[Clients]
        local["Claude Code, Codex,<br/>Claude Desktop<br/>(on your tailnet)"]
        hosted["claude.ai, ChatGPT,<br/>OpenAI API<br/>(public internet)"]
    end
    subgraph pod["One Podman pod per server"]
        ts["tailscale<br/>HTTPS :443"]
        gw["gateway :8080<br/>bearer token, IP allowlist"]
        bridge["supergateway :8081<br/>stdio to Streamable HTTP"]
        srv["your MCP server<br/>(stdio)"]
        ts -- "tailnet-only" --> bridge
        ts -- "public" --> gw --> bridge --> srv
    end
    local -- tailnet --> ts
    hosted -- Funnel --> ts
```

Each server gets its own pod. A Tailscale sidecar joins your tailnet as
`mcp-<name>` and serves HTTPS. For a tailnet-only server it forwards straight to
the bridge. For a public server, every request first goes through a small
gateway that checks the bearer token. See [docs/architecture.md](docs/architecture.md).

## Requirements

- [Podman](https://podman.io/docs/installation), running. On macOS and Windows,
  start it with `podman machine start`.
- A [Tailscale](https://tailscale.com) account with
  [MagicDNS and HTTPS certificates](https://tailscale.com/kb/1153/enabling-https)
  turned on, and the Tailscale client on this machine.
- Python 3.11+ and [uv](https://docs.astral.sh/uv/) (or pipx).
- git.

## Install

```sh
uv tool install git+https://github.com/freddy-jay/self-hosted-mcps
mcps init
```

`init` asks for a Tailscale auth key. Create a **reusable, ephemeral,
pre-approved** key under
[Settings > Keys](https://login.tailscale.com/admin/settings/keys).
Run `mcps doctor` at any point to check your setup.

## Quick start

Add a server and connect a client to it:

```sh
mcps add pypi:mcp-server-time --name time

# Claude Code
claude mcp add --transport http time https://mcp-time.<your-tailnet>.ts.net/mcp

# Codex: prints a block for ~/.codex/config.toml
mcps client time
```

`<target>` can be `owner/repo`, a full git URL, `npm:<package>` or
`pypi:<package>`. Pass the server's API keys with `-e KEY=VALUE` or
`--env-file`, and use `--subdir` for a server inside a monorepo.

For a client that runs outside your tailnet, such as claude.ai, publish the
server and fetch its token:

```sh
mcps add pypi:mcp-server-time --name time --public --force
mcps token time
```

Hosted OpenAI clients can also reach a private server through an
[OpenAI Secure MCP Tunnel](docs/openai-tunnel.md), without making it public.

## Commands

```
mcps init           store your Tailscale auth key and detect your tailnet
mcps add <target>   build a server and put it on your tailnet
mcps ls             what's running, and its URL
mcps logs <name>    server output (--tailscale, --tunnel or --companion for a sidecar, -f to follow)
mcps restart <name>
mcps token <name>   show the bearer token of a public server (--rotate replaces it)
mcps client <name>  print client configuration (Codex by default, --client openai)
mcps tunnel <name>  set up private access from hosted OpenAI clients
mcps secrets        add / ls / rm a server's environment secrets
mcps autostart      bring servers back after a reboot (--enable / --disable)
mcps rm <name>      remove the pod, tailnet node, image, secrets and sources
mcps doctor         check that Podman, Tailscale and the auth key are in place
```

Common flags on `add`:

| flag | what it is for |
| --- | --- |
| `--name` | the server's name; its tailnet hostname becomes `mcp-<name>` |
| `-e KEY=VALUE`, `--env-file` | API keys and settings the server needs |
| `--public` | also publish it on the internet, behind a bearer token |
| `--subdir src/foo` | a server inside a monorepo; the whole repo stays the build context |
| `--cmd "node dist/x.js"` | the detected start command was wrong |
| `--ref v1.2.0` | build a branch or tag |
| `--companion IMAGE` | run another program beside the server; see [companions](docs/companions.md) |
| `--force` | replace an existing server with the same name |

`mcps add --help` lists the advanced options (token, IP allowlist, silent mode,
runtime image).

## Documentation

- [Architecture](docs/architecture.md): what runs in a pod and how traffic reaches it
- [Clients](docs/clients.md): Claude Code, Claude Desktop, claude.ai, Codex, the OpenAI API and ChatGPT
- [Public access and security](docs/public-access.md): Funnel, bearer tokens, IP allowlists, secrets, tailnet ACLs
- [OpenAI Secure MCP Tunnel](docs/openai-tunnel.md): private access from hosted OpenAI clients
- [Companion containers](docs/companions.md): a database or another service beside the server
- [Configuration](docs/configuration.md): environment variables, autostart, naming rules
- [SECURITY.md](SECURITY.md): trust model and how to report a vulnerability
- [CONTRIBUTING.md](CONTRIBUTING.md): development setup and checks

## License

[MIT](LICENSE)
