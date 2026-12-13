# mcps

Self-host any MCP server. Give it a GitHub link; it builds a Podman pod with a
Tailscale sidecar and hands you an HTTPS URL.

## Quick start

Install and configure once (Podman must be running):

```sh
uv tool install .
mcps init
```

`init` asks for your Tailscale auth key. Create a reusable, ephemeral,
pre-approved key in [Tailscale settings](https://login.tailscale.com/admin/settings/keys).

Add a server and get its client configuration:

```sh
mcps add pypi:mcp-server-time --name time
mcps client time
```

`client` defaults to Codex. Copy its output into `~/.codex/config.toml`.
For Claude Code, `add` also prints the connection command.

For private access from hosted OpenAI clients, keep Tailscale and add an
OpenAI Secure MCP Tunnel:

```sh
mcps tunnel time
```

The guided setup opens OpenAI tunnel settings, explains the required workspace
association, asks for the tunnel ID and a hidden runtime API key, and starts an
outbound tunnel sidecar. See **Private OpenAI access** below.

For clients that need a public HTTPS endpoint, add `--public`:

```sh
mcps add pypi:mcp-server-time --name time --public
mcps client time --client openai
```

The token is generated and stored automatically. Retrieve it with
`mcps token time` when configuring the client. If `time` already exists,
add `--force` to the `add` command to replace it.

Everyday commands: `mcps ls`, `mcps logs time`, `mcps restart time`, `mcps rm time`.
If setup fails, run `mcps doctor`. On Windows/macOS, start Podman with
`podman machine start`.

## Commands

```
mcps add <target>   build a server and put it on your tailnet
mcps ls             what's running, and its URL
mcps logs <name>    server output (--tailscale, --tunnel or --companion for a sidecar, -f to follow)
mcps restart <name>
mcps token <name>   show the bearer token (--rotate replaces and applies it)
mcps client <name>  print OpenAI Codex config (--client openai for Responses API)
mcps tunnel <name>  guided private OpenAI tunnel setup (keeps Tailscale access)
mcps secrets        add / ls / rm a server's environment secrets
mcps autostart      bring servers back after a reboot (--enable / --disable)
mcps rm <name>      pod, tailnet node, image, secrets, sources, companion volumes (--keep-data keeps them)
mcps doctor
```

`<target>` is `owner/repo`, a full git URL, `npm:<package>` or `pypi:<package>`.

Common flags on `add` (everything else has a default):

| flag | why |
| --- | --- |
| `--public` | also publish it on the internet, for clients that aren't on your tailnet |
| `--subdir src/foo` | monorepos — the whole repo stays the build context, so shared tsconfig/workspace files resolve |
| `--cmd "node dist/x.js"` | the entrypoint guess was wrong |
| `-e KEY=VALUE`, `--env-file` | API keys the server needs |
| `--ref v1.2.0` | pin a branch or tag |
| `--name` | the tailnet hostname becomes `mcp-<name>` |
| `--companion IMAGE` | the server needs another program beside it; see **Companion containers** |

For optional token, IP and runtime controls, see `mcps add --help` under
**Advanced**. You do not need them for normal setup.

## Which clients can reach it

By default a server is **tailnet-only**. Local clients such as OpenAI Codex,
Claude Code and Claude Desktop can reach it from a device on your tailnet.
Hosted OpenAI clients can use Secure MCP Tunnel for private access. Hosted clients
using a direct HTTPS URL need public reachability; for that path, use `--public`:

```
mcps add pypi:mcp-server-time --name time --public
```

Public mode serves `https://mcp-time.your-tailnet.ts.net/mcp` on standard HTTPS
port 443 through [Tailscale Funnel](https://tailscale.com/kb/1223/funnel).
All requests, including those from your tailnet, then require a bearer token.
There is no separate 8443 endpoint. IP restrictions are optional and off by default.

Funnel is ACL-gated and Tailscale **ignores it silently** when the attribute is
missing: the local config reports "Funnel on" while the control plane publishes
no public DNS record, so the name resolves inside your tailnet and nowhere else.
`add --public` therefore checks the name against a public resolver over HTTPS (a
plain lookup from a tailnet machine is answered by MagicDNS and never leaves the
host) and prints the policy snippet you need at login.tailscale.com/admin/acls:

```jsonc
"nodeAttrs": [{ "target": ["autogroup:member"], "attr": ["funnel"] }]
```

### OpenAI Codex

Print a configuration entry without retrieving or embedding credentials:

```sh
mcps client time
```

Add its output to your Codex configuration (`~/.codex/config.toml`). For a public
server it includes `bearer_token_env_var = "MCPS_TIME_TOKEN"`. Set that variable
in the environment of the Codex process; for a private server no token is needed.

```powershell
$env:MCPS_TIME_TOKEN = mcps token time
codex
```

```sh
export MCPS_TIME_TOKEN="$(mcps token time)"
codex
```

Restart a desktop client from an environment containing the variable if needed.
The generated TOML never stores the credential. See the official
[Codex MCP configuration](https://learn.chatgpt.com/docs/extend/mcp?surface=cli).

### Private OpenAI access

```sh
mcps tunnel time
mcps tunnel time --status
mcps logs time --tunnel
```

`mcps tunnel` adds the official OpenAI `tunnel-client` container to the existing
pod. Local clients keep using the private Tailscale URL. OpenAI reaches the same
MCP bridge through the sidecar's outbound HTTPS connection. No new ports are
published; its health listener stays on pod loopback at port 8082.

The wizard opens [OpenAI tunnel settings](https://platform.openai.com/settings/organization/tunnels).
Create a tunnel associated with your Platform organization and the ChatGPT
workspace that will use it. Create a runtime API key restricted to **Tunnels Read
+ Use**; creating the tunnel itself requires **Read + Manage**. The CLI accepts
the key through a hidden prompt or `--key-stdin`, stores it in a per-server Podman
secret, and never saves it in server metadata. It reuses a stored key on retry.
Use a runtime key, not an admin key. The same Podman at-rest limitations described
below apply to this secret.

If you already have the ID, use `mcps tunnel time --tunnel-id tunnel_...`.
The first setup downloads the current stable official image and saves its immutable
digest. Rebuilds reuse that image, tunnel ID, and runtime secret. Restart and
autostart include the sidecar because it belongs to the same pod.

Setup adds the OpenAI sidecar without changing existing access. Public servers
keep Funnel, their URLs, bearer tokens, and IP policy so Anthropic and other
clients keep working. Private servers stay private. Setup checks local readiness
and a recent successful OpenAI poll without restarting Tailscale or the MCP app.
If readiness fails, inspect `--tunnel` logs, then remove the sidecar and retry.
A successful readiness check does not replace a tool-call test in the consuming
OpenAI product.

In ChatGPT developer mode, create an app, select **Tunnel**, and choose the
configured tunnel. Local Codex can continue using `mcps client time` over Tailscale.
The `--client openai` Python generator currently covers direct public endpoints;
it does not generate tunnel-based Responses API configuration.

`mcps tunnel time --remove` removes only the local sidecar and runtime secret.
It preserves existing public/private access and does not delete the OpenAI tunnel
record. `mcps rm time` also removes the sidecar and key. Funnel and the OpenAI
tunnel can coexist, including after a rebuild. Rebuilding with `add --force`
preserves public/private access, silent rejection, and the IP policy unless you
explicitly override them. Use `--private` to intentionally remove public access,
`--no-silent` to restore 401 responses, or `--allow any` to clear the IP policy.

See [OpenAI Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)
for permissions, workspace associations, and supported products. Private tunnels
do not support public plugin distribution.

### OpenAI Responses API

```sh
mcps client time --client openai
```

This prints runnable Python using the OpenAI SDK's MCP tool, the public HTTPS
endpoint, and `authorization` read from `MCPS_TIME_TOKEN`. Install `openai` in
your client environment and set `OPENAI_API_KEY` and `OPENAI_MODEL` as well.
The OpenAI API key belongs to the calling client; do not send it to the MCP gateway.
The command refuses private endpoints, and does not make a paid API request.

The example keeps `require_approval="always"` and prints the response items.
For tool execution, inspect each `mcp_approval_request` and submit an explicit
`mcp_approval_response` for the approved request, including the tool configuration
and token again. Follow the official
[MCP and Connectors guide](https://developers.openai.com/api/docs/guides/tools-connectors-mcp).
Do not automatically approve tool calls based on text returned by the server.

### ChatGPT

The generated Codex and Responses configurations are not ChatGPT connector
configuration. ChatGPT's custom MCP setup and authentication depend on the
account and current product UI; see
[Connect and test](https://developers.openai.com/plugins/deploy/connect-chatgpt).
This gateway implements shared bearer authentication, not OAuth discovery or
per-user authorization. If your ChatGPT setup requires OAuth, put a compatible
OAuth gateway in front; never disable bearer authentication to make it connect.
The token-in-URL compatibility form may work with clients accepting a URL and no
custom headers, but it is not a verified ChatGPT integration here.

### The bearer token

`mcps` generates it: 32 bytes from the OS CSPRNG (`secrets.token_urlsafe`).
It is not a password — nothing types it, so a password manager's generator adds
no strength. Generate your own only if you want your vault to be the system of
record, and pipe it in rather than passing it as an argument (argv is visible to
other processes and lands in shell history):

```
bw get password mcp-time | mcps add pypi:mcp-server-time --name time --public --token-stdin
```

The token is stored in a **podman secret**, not on disk in your home directory:
`podman inspect` shows it as `*******`, where a plain `-e` variable shows the
value. The same applies to your Tailscale auth key, which lives in the
`mcps-authkey` secret rather than in `config.json`. 
Rebuilds keep the token and the tailnet node, so the URL and the credential of a
connector you already configured both stay valid. The node is replaced only when
you switch a server between public and private, change the Tailscale flags given
to `mcps init --tags`, store a different auth key, or pass `--new-node` to ask for
one. If a server ever comes up as `mcp-<name>-1`, another
node still holds its name: `mcps` tries to take the name back, tells you when the
URL changed, and otherwise names the stale node to remove.
`mcps token <name>` prints it, `--rotate` replaces it and recreates the app container to apply it immediately;
`--new-token` on `add` does the same during a rebuild. `add` and `restart` do not
print credentials. For clients without headers, the compatibility URL is
`<public-url>/<token>`; treat it as a password and prefer header authentication.
Custom tokens must be 32-256 URL-safe letters, digits, underscores or hyphens.

Your own `-e` / `--env-file` variables get the same treatment — each becomes its
own podman secret, mounted into the container under its real name. Nothing you
pass ends up in a file under `MCPS_HOME`, and `podman inspect` shows every one
of them as `*******`:

```
mcps add owner/repo -e API_KEY=... -e API_SECRET=...
```

A rebuild with no `-e` keeps the variables the server already had, and `mcps rm`
deletes them with the server. To change one afterwards, use `mcps secrets` —
it recreates the app container so the new value takes effect:

```
mcps secrets ls bring                                  # names only, never values
mcps secrets add bring --name BRING_PASSWORD           # prompts, hidden input
bw get password bring | mcps secrets add bring --name BRING_PASSWORD --stdin
mcps secrets rm bring --name BRING_PASSWORD
```

`--value` exists for scripting, but the prompt and `--stdin` keep the value out
of your shell history and out of argv.

**On encryption:** podman's default file driver stores secrets unencrypted at
mode 0600 inside the podman machine. What you gain is that values never reach
your host filesystem and never appear in `podman inspect`, process arguments or
shell history. Real at-rest encryption needs an external secret driver
(`pass`/gopass) configured in `containers.conf`; this tool does not set one up.

A server running in a container also cannot reach your OS keychain — Windows
Credential Manager, macOS Keychain, or a Linux D-Bus keyring. MCP servers that
prefer a credential store fall back to environment variables; pass them here.

### The IP allowlist

The allowlist is **off by default**, so public OpenAI and Claude callers both
use bearer authentication without a provider-specific IP restriction. Opt in
only if your reverse proxy supplies a trustworthy original client address:

```
mcps add owner/repo --public --allow-file ./allowlist.txt
```

Copy `allowlist.example.txt` to `~/.mcps/allowlist.txt` (or `$MCPS_HOME/allowlist.txt`)
to use it automatically for new public servers. Put one IPv4/IPv6 address or CIDR
per line; blank lines and `#` comments are ignored. The example contains no active
ranges. Edit the file and rerun `mcps add` with `--force` to update an existing
server; running servers keep their saved policy until rebuilt. A server whose
policy you set with `--allow` or `--allow-file` keeps that choice on a rebuild
instead of following the default file.

For a one-off override, `--allow` accepts addresses or CIDRs and may be repeated.
`--allow any` disables the file policy for that server and must be used alone.
Use either `--allow-file` or `--allow`. Missing explicit files and invalid ranges
fail closed; an empty file adds no IP restriction. The gateway accepts a forwarded address
only from a loopback peer and uses the rightmost `X-Forwarded-For` entry. It binds
only to loopback inside the pod. Funnel may not expose the original source IP;
if it does not, an allowlist will block legitimate requests too. Tailscale
1.102 was observed to pass it, in `X-Forwarded-For` beside a
`Tailscale-Funnel-Request` header, but confirm it on your own setup first.

To admit only one provider plus your own tailnet, rebuild a server that already
works, giving the provider's published outbound range and the two Tailscale
ranges. The first range below is a documentation placeholder; Anthropic
publishes its real one at
[IP addresses](https://platform.claude.com/docs/en/api/ip-addresses):

```
mcps add owner/repo --force --allow 192.0.2.0/24 --allow 100.64.0.0/10 --allow fd7a:115c:a1e0::/48
```

An IP allowlist does not identify your account. Provider ranges are shared by
other users, and crawler ranges are not a substitute for verified MCP egress
ranges. The bearer token is the authentication control. Rejection logs omit
URLs, tokens, query strings and raw forwarding headers.

`--silent` drops unauthorised connections instead of answering, so a scanner
gets a reset rather than a 401 confirming something is listening. Turn it on
after a client is working: setup wizards often probe without credentials first,
and a silent drop is indistinguishable from an unreachable host. To make it the
default for every new public server, run `mcps init --silent-default`; a server's
own `--silent` or `--no-silent` still wins.

**Your URL is not a secret.** Tailscale obtains a Let's Encrypt certificate for
`mcp-<name>.<tailnet>.ts.net`, and every issued certificate is recorded in the
public [Certificate Transparency](https://tailscale.com/kb/1153/enabling-https)
ledger, hostname included — so don't put anything sensitive in a server name.
Tailnet-only names still do not resolve on public DNS (a public resolver returns
NXDOMAIN), but a `--public` server has to resolve publicly by definition. Assume
the address is discoverable and let the token do the work. Whether Funnel surfaces the real client address to the backend
is worth confirming on your first live request — if the gateway sees no
usable address, use `--allow any` and rely on the token.

## Companion containers

Some MCP servers are only a front for another program: a database, a desktop
app with an API, a headless browser. `--companion` runs that program's image as
one more container in the server's pod:

```sh
mcps add npm:example-mcp --name example \
  --companion ghcr.io/owner/service:1.4 \
  --companion-volume /data \
  --companion-env SERVICE_PASSWORD=... \
  -e SERVICE_URL=http://127.0.0.1:9000
```

Containers in a pod share one network namespace, so the server reaches the
companion on `127.0.0.1`. No host port is published and Funnel still carries
only the server's own HTTPS endpoint, so a companion is never on the public
internet. The bearer token, Funnel and the OpenAI tunnel behave exactly as before.

| flag | what it does |
| --- | --- |
| `--companion IMAGE` | a fully qualified image (`ghcr.io/...`, `localhost/...`); pulled if it is not present. Pin a digest if you need the same bytes on every rebuild |
| `--companion-volume PATH` | keeps that path in a named Podman volume, `mcps-companion-<name>--<path>`; repeatable |
| `--companion-env KEY=VALUE` | a Podman secret mounted into the companion only, like `-e` for the server; repeatable |
| `--no-companion` | removes the companion and its secrets on a rebuild |

A rebuild with no companion flags keeps the companion as it was. Passing
`--companion` again redefines its image and volumes from that command alone.
Environment secrets stay until `--no-companion`. Volumes are never removed by a
rebuild or by `--no-companion`; `mcps rm` deletes them with the server unless
you pass `--keep-data`.

**A companion's ports are reachable from your tailnet.** The pod's Tailscale
node runs in userspace mode, which hands a tailnet connection on any port to
the same port on the pod's loopback. Every port the companion listens on is
therefore open to the devices your tailnet ACLs allow, and `mcps` adds no
authentication to it. Turn on the companion's own login where it has one, or
narrow the ACL for these nodes from `tag:mcp:*` to `tag:mcp:443`.

`mcps logs <name> --companion` shows its output. `add` and `restart` report a
companion that exited or keeps restarting instead of calling the server live,
because the MCP handshake passes without it. The companion runs with
`no-new-privileges` but keeps Podman's default capabilities, since arbitrary
images often need them; treat its image as you would the server's own code.

## How it works

One pod per server, with containers sharing a network namespace:

- **tailscale** (userspace mode, no `/dev/net/tun` needed) joins your tailnet as
  `mcp-<name>` and serves HTTPS on 443 → the gateway on `127.0.0.1:8080`,
  with `AllowFunnel` for public servers.
- **app** runs a small node gateway on 8080 that spawns
  [supergateway](https://github.com/supercorp-ai/supergateway) on 8081 — which
  wraps the MCP server's stdio into streamable HTTP under a secret path — and fronts it
  with the allowlist and bearer checks, passing SSE straight through. Each MCP
  session gets its own server process, reaped after a day without requests. The
  bridge answers 404 for a session it no longer has, which is the MCP signal
  for a client to start a new one.
- **tunnel** (optional) runs OpenAI's tunnel client, forwarding outbound tunnel
  work to the bridge's secret path on 8081; local health and polling checks use port 8082.
- **companion** (optional) runs an image you name with `--companion`, for a
  program the MCP server talks to over the pod's loopback.

Private servers need no token at the gateway, since Tailscale ACLs already
gate them. Public mode sends all traffic through the gateway on 443, so it always requires
a token and applies any configured IP allowlist. The bridge on 8081 serves MCP
only under a random path that the gateway adds, because Tailscale forwards
tailnet connections on any port to the pod, 8081 included.

Both are built on one shared runtime image (`mcps-base`) carrying node, python,
uv and the bridge, so a repo needs no Dockerfile of its own. `add` detects the
ecosystem from `package.json`, `pyproject.toml` or `requirements.txt` and picks
the install and run commands; `--cmd` overrides the run command when the guess
misses. Before reporting success it runs a real MCP `initialize` handshake
against the published URL, so a server that started but can't answer — usually a
missing API key — is reported as broken instead of live.

Podman labels identify what exists; server metadata records current access and
tunnel settings, including an in-place switch from public to private access.

## Access control on a shared tailnet

Nodes are yours alone on a solo tailnet. If your tailnet has other members, tag
the servers and restrict them:

```
mcps init --tags "--advertise-tags=tag:mcp"
```

```jsonc
"tagOwners": { "tag:mcp": ["autogroup:admin"] },
"nodeAttrs": [{ "target": ["tag:mcp"], "attr": ["funnel"] }],
"acls": [{ "action": "accept", "src": ["you@example.com"], "dst": ["tag:mcp:*"] }]
```

Replace `you@example.com` with your Tailscale login; using `autogroup:member`
would allow every member of a shared tailnet.

The `acls` line matters even on a solo tailnet: a tagged node is owned by the
tailnet rather than by you, so without a rule granting access to the tag it
disappears from your own `tailscale status` and stops resolving in MagicDNS —
while still serving the public internet perfectly, because Funnel bypasses
tailnet ACLs.

## Surviving a reboot

Off by default. `mcps autostart --enable` turns on both halves it needs:

```
mcps autostart            # show the current state
mcps autostart --enable
mcps autostart --disable
```

Every pod already runs with `--restart always`, but rootless podman only replays
that at boot once the *user* `podman-restart.service` is enabled inside the
machine, and it ships disabled. On Windows and macOS the podman VM also has to
start at login, so `--enable` adds a logon entry for `podman machine start` —
a hidden script in your Startup folder on Windows (a scheduled `ONLOGON` task
would need admin), a LaunchAgent on macOS, a systemd user unit on Linux.

Servers come back with the same tailnet hostname and the same token, so
configured clients keep working.

## Configuration

Nothing is baked in. State lives outside the repo and every default is
overridable:

| variable | default |
| --- | --- |
| `MCPS_HOME` | `~/.mcps` — settings, server metadata and clones; no secrets |
| `TS_AUTHKEY` | read by `mcps init` so the key can be set non-interactively |
| `MCPS_TAILSCALE` | path to the host `tailscale` binary |
| `MCPS_BASE_IMAGE` | `localhost/mcps-base:4` |
| `MCPS_TS_IMAGE` | `docker.io/tailscale/tailscale:latest` |

The runtime image takes `--build-arg NODE_IMAGE=...`. Bridge dependencies live in
`src/mcps/runtime/package.json` and its lockfile; update and audit both together. Use `mcps init --http` if your tailnet
has no HTTPS certificates enabled; that mode is tailnet-only, since Funnel is
TLS-only.

## Security and development

Read [SECURITY.md](SECURITY.md) for the trust model, reporting and upgrade steps.
Server names use lowercase letters, digits and hyphens (maximum 59 characters).
The `env` name segment is reserved to prevent collisions with environment-secret
IDs; Windows device names are also rejected. Automatically generated server
names handle these restrictions for you. Older servers using reserved names
need an explicit rename/recreation before management with this release.
Environment names must be valid identifiers; names that map to the same Podman
secret (such as `FOO_BAR` and `FOO__BAR`) cannot be combined.

The hardened runtime uses a new base-image revision, so the next `mcps add --force`
builds it automatically unless `MCPS_BASE_IMAGE` overrides that default. Existing
running containers still need rebuilding; use `--rebuild-base` when refreshing
an explicitly configured runtime image.

```sh
python -m pip install -e '.[dev]'
make check
```

Use a repository-local virtual environment for development. Keep the everyday
`mcps` installation as a non-editable copy of a reviewed release or wheel; never
replace it with an editable checkout or reinstall it as part of a test run.
Editing files and running unit tests must not touch installed tools or running
servers. Installing a new CLI version does not require rebuilding existing pods.

The CLI entrypoint refuses to run from a source checkout except for help, unless
`MCPS_ALLOW_LIVE_CHANGES=1` is explicitly set for that process. This is an accident
guard, not a sandbox. Unit tests use temporary state and mocked Podman calls.
For live integration tests, first select a disposable Podman machine/connection
and a separate `MCPS_HOME`, then set the opt-in only in that test shell. A separate
`MCPS_HOME` alone does **not** isolate Podman pods, secrets, volumes, or image tags.
Never set the opt-in globally or use existing production servers as test fixtures.

`make check` runs Ruff, strict mypy, pytest, and the gateway tests; CI runs the
same command. Ruff and mypy currently cover the new tunnel/development modules
and their tests. Legacy CLI/configuration modules still have untyped metadata
and module-level state; this change does not claim repository-wide compliance
with the Python guidelines. The automated rule mapping is in `pyproject.toml`.
Without Make, run the commands in `Makefile` with your virtual environment's Python.

CI runs these tests and a Python dependency vulnerability audit. Fork workflows
require owner approval before execution. Hosted MCP packages and runtime image
contents need their own dependency review; tests do not certify arbitrary servers.
