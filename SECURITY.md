# Security

Report vulnerabilities privately through this repository's Security tab using
**Report a vulnerability**. Do not put credentials or exploit details in public
issues. Rotate any exposed bearer token with `mcps token NAME --rotate` and
rotate upstream API keys at their provider.

## Trust boundaries

- Only install repositories and packages you trust. Their install scripts execute
  during image builds, and their tools execute with the API credentials you give
  them. Containers do not make arbitrary code safe. Use rootless Podman; do not
  mount the host filesystem or container socket into hosted servers.
- Tailnet-only servers rely on Tailscale ACLs and have no application bearer
  check. Restrict access to your identity on shared tailnets. Public mode routes
  all traffic on port 443 through the bearer gateway, including tailnet callers.
  Tailscale's userspace mode forwards a tailnet connection on any port to pod
  loopback, so a device allowed `tag:mcp:*` can reach the bridge on 8081. The
  bridge therefore serves MCP only under a random secret path, kept as a Podman
  secret and known to the gateway and the OpenAI tunnel; every route on 443 or
  80 goes through the gateway. Servers built before this change serve `/mcp` on
  8081 until rebuilt with `mcps add --force`. Granting only `tag:mcp:443` (see
  docs/public-access.md) remains the stronger control. Funnel carries 443 only.
- Public servers use a shared bearer credential by default: anyone holding the
  token can invoke the server's tools. With `--oauth`, the gateway is an OAuth
  server instead and the bearer token is deleted. Users sign in through tsidp,
  which identifies the browser's tailnet device, and only the logins given to
  `mcps tsidp --allow` get tokens. tsidp signs in without asking, so the
  gateway's consent page is the user's only confirmation. Every host on a
  tailnet shares one site under `ts.net`, so the consent cookie is a `__Host-`
  cookie, which no other host can set, and the consent form is accepted only
  from the server's own origin. There are no per-tool scopes. Keep client
  approvals enabled, especially for write tools; server output can contain
  prompt injection.
- OAuth trusts tsidp's `email` claim without `email_verified`, which tsidp does
  not send; it is the Tailscale login. That is why the gateway accepts no issuer
  but a `*.ts.net` tsidp origin. tsidp must run with Funnel so the gateway can
  reach its token endpoint: its token, userinfo, introspection, discovery and
  key endpoints are then on the internet. tsidp refuses authorization and client
  registration over Funnel, so sign-in itself needs the tailnet. tsidp is
  experimental software; keep it updated.
- OAuth state (registered clients and hashed refresh tokens) is kept in the
  `mcps-oauth-NAME` volume. Access tokens live in memory for an hour. Removing a
  login from the allowlist and rebuilding ends its access tokens and refresh
  tokens at once.
- Prefer Authorization headers. Token-in-path compatibility is supported, but
  URLs can leak into client history, proxy logs and screenshots. The gateway does
  not log request URLs or pass its authorization header to the MCP process.
  The child environment omits the gateway token, but this is environment scoping,
  not isolation from malicious server code: processes sharing a user may inspect
  each other's environment through the operating system.
- The optional IP allowlist is defense in depth, never user authentication.
  It is off by default because Funnel may not provide a trustworthy original
  source IP. Do not use crawler IP lists as MCP egress allowlists.
- Podman secrets are not encrypted by this project. Container and host
  administrators can retrieve them. Values supplied on the command line can
  appear in shell history; prefer hidden prompts, stdin, or a protected env file.
- Server code shares a pod network namespace with Tailscale. Capability dropping
  and `no-new-privileges` reduce risk, but this is not a hostile multi-tenant
  sandbox. This project does not enforce outbound-network or per-tool policy.
- A companion image runs in that same namespace with `no-new-privileges` but
  with Podman's default capabilities. It shares pod loopback with the bridge
  and can read the server's processes, so trust it as much as the server code. Tailscale's userspace mode
  forwards a tailnet connection on any port to the same port on pod loopback,
  so every port a companion listens on is reachable from the tailnet devices
  your ACLs allow, with no authentication from this project. Funnel never
  carries those ports. Use the companion's own login, or grant only port 443
  on these nodes in your ACLs.

## Maintenance and upgrades

Reinstall the CLI and rebuild each hosted server with `--force --rebuild-base`
to apply gateway changes. Existing containers are not updated by pulling source.
Preserve the server's original flags, especially `--public`, environment and
allowlist settings. Rotation recreates the app container and interrupts sessions.

The bridge and its transitive npm dependencies are locked; `cross-spawn` and `qs`
are overridden in `package.json` to versions that clear npm audit. Bridge traffic logging
is disabled to avoid persisting tool arguments/results; idle sessions expire
after a day. The Tailscale and uv images are pinned to versions and raised
deliberately. The Node base image, OS packages and third-party server
dependencies still need regular updates and scanning; pin image digests in
deployments that need reproducibility. A passed test suite is not a security certification.

## Repository controls

All files have one code owner: `@freddy-jay`. Default-branch rules require PRs,
successful CI, resolved review conversations, and block force pushes/deletion.
A separate rule restricts merges to the owner through PRs and requires code-owner
review. Only that user may bypass the review rule to merge their own PR, since
GitHub prohibits self-approval. The separate PR/CI rule has no bypass actors.
These protections are GitHub settings; this document and CODEOWNERS only
describe them.

CI uses read-only permissions, no saved checkout credentials, and no secrets for
fork PR tests. GitHub Actions cannot approve PRs. Dependabot checks Python, bridge npm, runtime
image and Actions dependencies weekly. Review third-party code and dependency changes
before running them with production credentials.
