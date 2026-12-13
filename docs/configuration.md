# Configuration

Nothing is baked in. State lives outside the repository and every default can
be overridden:

| variable | default |
| --- | --- |
| `MCPS_HOME` | `~/.mcps`: settings, server metadata and cloned sources; no secrets |
| `TS_AUTHKEY` | read by `mcps init`, so the key can be set non-interactively |
| `MCPS_TAILSCALE` | path to the host `tailscale` binary |
| `MCPS_BASE_IMAGE` | `localhost/mcps-base:8` |
| `MCPS_TS_IMAGE` | `docker.io/tailscale/tailscale:v1.106.5` |

`mcps init` options:

- `--http` serves plain HTTP for a tailnet without HTTPS certificates. That
  mode is tailnet-only, since Funnel requires TLS.
- `--tags "--advertise-tags=tag:mcp"` passes extra flags to each server's
  `tailscaled`; see [shared tailnets](public-access.md#shared-tailnets).
- `--silent-default` makes new public servers drop unauthorized requests.

The runtime image accepts `--build-arg NODE_IMAGE=...`. Bridge dependencies
live in `src/mcps/runtime/package.json` and its lockfile; update and audit both
together.

## Surviving a reboot

Off by default. `mcps autostart --enable` turns on both halves it needs:

```sh
mcps autostart            # show the current state
mcps autostart --enable
mcps autostart --disable
```

Every pod already runs with `--restart always`, but rootless Podman replays that
at boot only once the user `podman-restart.service` is enabled inside the
machine, and it ships disabled. On Windows and macOS the Podman VM also has to
start at login, so `--enable` adds a logon entry for `podman machine start`: a
hidden script in your Startup folder on Windows (a scheduled `ONLOGON` task
would need admin rights), a LaunchAgent on macOS, a systemd user unit on Linux.

Servers come back with the same tailnet hostname and token, so configured
clients keep working.

## Names

Server names use lowercase letters, digits and hyphens, up to 59 characters.
The `env` segment is reserved, to avoid collisions with environment-secret IDs,
and Windows device names are rejected. Names generated from a target handle
these rules for you.

Environment variable names must be valid identifiers. Names that map to the
same Podman secret, such as `FOO_BAR` and `FOO__BAR`, cannot be combined.

## Upgrading

Installing a new CLI version does not touch running servers. To apply gateway
or runtime changes, rebuild each server with `mcps add <target> --name <name>
--force`, keeping its original flags. A new release that changes the runtime
image bumps its tag, so the next rebuild builds it automatically; pass
`--rebuild-base` when you override `MCPS_BASE_IMAGE` yourself.
