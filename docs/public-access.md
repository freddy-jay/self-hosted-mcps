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
- Prefer the `Authorization: Bearer` header. For clients that can't send
  headers, `<public-url>/<token>` also works; treat that URL as a password, since
  URLs end up in history, logs and screenshots.

## OAuth sign-in through tsidp

With `--oauth`, a public server asks MCP clients such as claude.ai and ChatGPT
to sign in, instead of taking a bearer token. The gateway is the OAuth server
the clients talk to. Who you are comes from
[tsidp](https://github.com/tailscale/tsidp), the Tailscale OpenID Connect
provider, which identifies the browser by its tailnet device. Only the logins
you allow get in. The server's bearer token is deleted; `--no-oauth` on a
rebuild goes back to a new one.

**1. Run tsidp with Funnel and a state directory.** The gateway calls tsidp's
token endpoint from the pod, over the internet, so tsidp needs `-funnel`
(`TSIDP_USE_FUNNEL=1`). tsidp refuses sign-in and client registration over
Funnel, so signing in still needs a device on your tailnet. Give it a
persistent `-dir`, or it forgets its clients and signing key on restart.

**2. Create a client in tsidp's admin UI.** Opening the UI needs the
`allow_admin_ui` capability in your tailnet policy (see tsidp's README). Add the
redirect URI `https://mcp-<name>.<tailnet>.ts.net/oauth/callback` for each
server; `mcps add --oauth` prints it. One client serves every server.

**3. Store the settings once:**

```sh
mcps tsidp --issuer https://idp.<tailnet>.ts.net --client-id <client-id> --allow you@example.com
```

It asks for the client secret with hidden input (or reads it with
`--secret-stdin`) and keeps it as a Podman secret. `--allow` takes a Tailscale
login or `sub:<user ID>` (the number tsidp sends as `userid:<n>`), and repeats.
For a GitHub or passkey login, give it as Tailscale shows it, such as
`you@github`: tsidp sends it as `you@github.<tsidp host>`, and the gateway
accepts both forms.

**4. Add or rebuild the server:**

```sh
mcps add owner/repo --public --oauth
```

`add` checks that the public URL answers 401 with OAuth metadata for itself and
that the pod can fetch tsidp's discovery document. It cannot sign in for you, so
it does not call the tools: connect a client to finish the check. Rebuilds keep
OAuth. Silent mode cannot be combined with it, since clients find sign-in from
the 401.

**5. Connect a client** with the URL and no token, then sign in from a device on
your tailnet. tsidp refuses devices with tags: use a device that belongs to you.

- Access tokens last an hour, refresh tokens 30 days, and both are bound to one
  server. To remove someone, run `mcps tsidp` again without their login and
  rebuild the server with `mcps add <source> --force`: their tokens stop working
  at once.
- Registered clients and hashed refresh tokens live in the `mcps-oauth-<name>`
  volume. `mcps rm` deletes it unless you pass `--keep-data`.
- With an IP allowlist, OAuth servers also admit the Tailscale ranges, because
  your browser reaches the sign-in pages over the tailnet. Include every
  outbound range your client's provider lists: Anthropic's
  [IP addresses](https://platform.claude.com/docs/en/api/ip-addresses) page lists
  more than one, and connectors can come from either.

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
control. Opt in only if the proxy in front supplies a trustworthy original
client address.

```sh
mcps add owner/repo --public --allow-file ./allowlist.txt
mcps add owner/repo --public --allow 192.0.2.0/24 --allow 2001:db8::/64
```

- Copy [`allowlist.example.txt`](../allowlist.example.txt) to
  `~/.mcps/allowlist.txt` to apply it to every new public server. One address or
  CIDR per line; blank lines and `#` comments are ignored.
- A running server keeps its saved policy until you rebuild it with `--force`.
  A policy set with `--allow` or `--allow-file` survives rebuilds instead of
  following the default file.
- `--allow any` clears the policy for that server and must be used alone.
- Missing explicit files and invalid ranges fail closed; an empty file adds no
  restriction.
- The gateway binds only to loopback inside the pod and trusts
  `X-Forwarded-For` only from a loopback peer, using its rightmost entry.

Funnel may not pass the original client address. Tailscale 1.102 was observed to
pass it in `X-Forwarded-For` beside a `Tailscale-Funnel-Request` header, but
confirm it on your own setup first: if the gateway sees no usable address, an
allowlist blocks legitimate requests too, and you should use `--allow any`.

To admit one provider plus your own tailnet, give the provider's published
outbound range and the two Tailscale ranges. The first range below is a
documentation placeholder; Anthropic publishes its real one at
[IP addresses](https://platform.claude.com/docs/en/api/ip-addresses):

```sh
mcps add owner/repo --force --allow 192.0.2.0/24 --allow 100.64.0.0/10 --allow fd7a:115c:a1e0::/48
```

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
