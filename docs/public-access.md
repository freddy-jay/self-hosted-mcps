# Public access and security

## Tailnet-only servers

By default a server is reachable only from your tailnet, and Tailscale ACLs are
its only access control: there is no bearer token. On a tailnet with other
members, tag the servers and restrict them (see
[Shared tailnets](#shared-tailnets)).

## Public servers

```sh
mcps add pypi:mcp-server-time --name time --public
```

Public mode serves `https://mcp-time.<your-tailnet>.ts.net/mcp` on port 443
through [Tailscale Funnel](https://tailscale.com/kb/1223/funnel). Every request
that arrives on 443, from the internet or from your tailnet, goes through the
gateway and needs the bearer token.

### Funnel must be allowed in your tailnet policy

Funnel is gated by an ACL attribute, and Tailscale **ignores it silently** when
the attribute is missing: the node reports "Funnel on", but no public DNS record
is published, so the name resolves only inside your tailnet. `add --public`
therefore checks the name against a public DNS-over-HTTPS resolver (a plain
lookup from a tailnet machine would be answered by MagicDNS) and, if needed,
prints the policy to add at
[login.tailscale.com/admin/acls](https://login.tailscale.com/admin/acls):

```jsonc
"nodeAttrs": [{ "target": ["autogroup:member"], "attr": ["funnel"] }]
```

### Other ports on the node

Tailscale runs in userspace mode inside the pod, and in that mode it forwards a
tailnet connection on **any** port to the same port on the pod's loopback. The
token check lives on the 443 path only. A device your ACLs allow to reach every
port of the node, for example with `tag:mcp:*`, can therefore also connect to
the bridge on port 8081 and to any port a [companion](companions.md) listens on.

The bridge answers MCP only under a random path that the gateway adds, so a
direct call to `8081/mcp` gets 404. Servers built before this protection keep
the old `/mcp` path until rebuilt with `mcps add --force`. Companion ports have
no such protection.

The internet cannot reach either: Funnel carries only 443. To close the tailnet
side completely, grant only port 443 on these nodes:

```jsonc
"acls": [{ "action": "accept", "src": ["you@example.com"], "dst": ["tag:mcp:443"] }]
```

Use port 80 instead if you chose `mcps init --http`.

## The bearer token

`mcps` generates the token from 32 bytes of the OS random generator
(`secrets.token_urlsafe`). Nothing types it, so a password manager's generator
adds no strength. Supply your own only if you want your vault to be the system
of record, and pipe it in rather than passing it as an argument:

```sh
bw get password mcp-time | mcps add pypi:mcp-server-time --name time --public --token-stdin
```

- `mcps token <name>` prints it; `--rotate` replaces it and recreates the app
  container so it applies at once. `add --new-token` does the same on a rebuild.
- `add` and `restart` never print it.
- Rebuilds keep it, so a client you already configured keeps working.
- Custom tokens must be 32 to 256 URL-safe letters, digits, underscores or
  hyphens.
- Send it in the `Authorization: Bearer` header. New public servers accept
  only that (`--header-only`), because URLs end up in history, logs and
  screenshots.
- Servers made public before this setting existed keep accepting
  `<public-url>/<token>` as well, so their clients keep working. Move those
  clients to the header, then turn the URL form off with
  `mcps add <source> --force --header-only`. `--url-token` turns it back on
  for a client that can't send headers; treat that URL as a password.

## Secrets

The token, your Tailscale auth key and every `-e` / `--env-file` variable are
stored as **Podman secrets**, each mounted into the container under its real
name. Nothing you pass is written under `~/.mcps`, and `podman inspect` shows
each value as `*******`.

```sh
mcps add owner/repo -e API_KEY=... -e API_SECRET=...
```

A rebuild without `-e` keeps the variables the server already had, and `mcps rm`
deletes them with the server. To change one later, use `mcps secrets`, which
recreates the app container so the new value applies:

```sh
mcps secrets ls example                                   # names only, never values
mcps secrets add example --name SERVICE_PASSWORD          # prompts, hidden input
bw get password example | mcps secrets add example --name SERVICE_PASSWORD --stdin
mcps secrets rm example --name SERVICE_PASSWORD
```

`--value` exists for scripting, but the prompt and `--stdin` keep the value out
of your shell history and process list.

**On encryption:** Podman's default file driver stores secrets unencrypted, at
mode 0600, inside the Podman machine. What you gain is that values never reach
your host filesystem and never appear in `podman inspect`, process arguments or
shell history. Real at-rest encryption needs an external secret driver
(`pass`/gopass) configured in `containers.conf`; `mcps` does not set one up.

A server running in a container cannot reach your OS keychain (Windows
Credential Manager, macOS Keychain or a Linux D-Bus keyring). Servers that
prefer a credential store fall back to environment variables; pass them here.

## The IP allowlist

The allowlist is **off by default**: the bearer token is the authentication
control. It applies only to requests from the internet, through Funnel. Devices
in your tailnet skip it: your Tailscale ACLs decide which of them can connect,
and they still need the token.

```sh
mcps add owner/repo --public --allow anthropic          # only claude.ai
mcps add owner/repo --public --allow-file ./allowlist.txt
mcps add owner/repo --public --allow 192.0.2.0/24 --allow 2001:db8::/64
```

- Copy [`allowlist.example.txt`](../allowlist.example.txt) to
  `~/.mcps/allowlist.txt` to apply it to every new public server. One address,
  CIDR or preset per line; blank lines and `#` comments are ignored.
- A running server keeps its saved policy until you rebuild it with `--force`.
  A policy set with `--allow` or `--allow-file` survives rebuilds instead of
  following the default file.
- `--allow any` clears the policy for that server and must be used alone.
- Missing explicit files and invalid ranges fail closed; an empty file adds no
  restriction.
- The gateway binds only to loopback inside the pod and trusts
  `X-Forwarded-For` only from a loopback peer, using its rightmost entry.

A request counts as tailnet traffic only when both of these hold; anything else
goes through the allowlist:

- Its source address is in the ranges Tailscale assigns, `100.64.0.0/10` or
  `fd7a:115c:a1e0::/48`.
- It has no `Tailscale-Funnel-Request` header, which Tailscale adds to every
  request that came through Funnel.

A client can't forge either one: Tailscale drops the copies a client sends and
sets its own (checked in the source of 1.106.5, the version `mcps` runs). If you
override the image with `MCPS_TS_IMAGE`, stay on 1.72 or later, which set the
header.

A tailnet device that resolves the server through public DNS instead of MagicDNS
arrives through Funnel with its internet address, so the allowlist applies to it.

Servers built before this behavior apply the allowlist to tailnet devices too.
Rebuild them with `mcps add <source> --name <name> --force`. The saved policy is
kept, and Tailscale ranges you added to it by hand are no longer needed.

`anthropic` stands for the outbound ranges Anthropic publishes at
[IP addresses](https://platform.claude.com/docs/en/api/ip-addresses):
`160.79.104.0/21` and `153.61.208.0/20` (checked 2026-12-16; no IPv6 range is
listed). Connectors and MCP tool calls come from these. A preset works in the
allowlist file too, and the server's saved policy keeps it by name: when a
release of `mcps` updates the ranges, the next `mcps add --force` applies them.
A server saved before presets existed keeps the addresses it has.

An IP allowlist does not identify your account: provider ranges are shared by
other customers. Rejection logs omit URLs, tokens, query strings and raw
forwarding headers.

## Silent mode

`--silent` drops unauthorized connections instead of answering 401, so a scanner
gets a reset rather than confirmation that something is listening. Turn it on
after a client works: setup wizards often probe without credentials first, and
a silent drop looks exactly like an unreachable host. `mcps init
--silent-default` makes it the default for new public servers; a server's own
`--silent` or `--no-silent` still wins.

## Your URL is not a secret

Tailscale obtains a Let's Encrypt certificate for `mcp-<name>.<tailnet>.ts.net`,
and every issued certificate is recorded in the public
[Certificate Transparency](https://tailscale.com/kb/1153/enabling-https) logs,
hostname included. Don't put anything sensitive in a server name. Tailnet-only
names still don't resolve on public DNS, but a public server has to. Assume the
address is discoverable and let the token do the work.

## Shared tailnets

On a tailnet with other members, tag the servers and restrict them:

```sh
mcps init --tags "--advertise-tags=tag:mcp"
```

```jsonc
"tagOwners": { "tag:mcp": ["autogroup:admin"] },
"nodeAttrs": [{ "target": ["tag:mcp"], "attr": ["funnel"] }],
"acls": [{ "action": "accept", "src": ["you@example.com"], "dst": ["tag:mcp:443"] }]
```

Replace `you@example.com` with your Tailscale login; `autogroup:member` would
admit every member of the tailnet.

The `acls` rule matters on a solo tailnet too. A tagged node is owned by the
tailnet rather than by you, so without a rule granting access to the tag it
disappears from your own `tailscale status` and stops resolving in MagicDNS,
while still serving the internet through Funnel, which bypasses tailnet ACLs.
