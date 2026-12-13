# Companion containers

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
companion on `127.0.0.1`. No host port is published, and Funnel carries only the
server's own HTTPS endpoint, so a companion is never on the public internet.
The bearer token, Funnel and the OpenAI tunnel behave exactly as before.

| flag | what it does |
| --- | --- |
| `--companion IMAGE` | a fully qualified image (`ghcr.io/...`, `localhost/...`), pulled if it is not present. Pin a digest to get the same bytes on every rebuild |
| `--companion-volume PATH` | keeps that path in a named Podman volume, `mcps-companion-<name>--<path>`; repeatable |
| `--companion-env KEY=VALUE` | a Podman secret mounted into the companion only, like `-e` for the server; repeatable |
| `--no-companion` | removes the companion and its secrets on a rebuild |

A rebuild without companion flags keeps the companion as it was. Passing
`--companion` again redefines its image and volumes from that command alone.
Environment secrets stay until `--no-companion`. Volumes are never removed by a
rebuild or by `--no-companion`; `mcps rm` deletes them with the server unless
you pass `--keep-data`.

**A companion's ports are reachable from your tailnet.** The pod's Tailscale
node runs in userspace mode, which hands a tailnet connection on any port to the
same port on the pod's loopback. Every port the companion listens on is
therefore open to the devices your tailnet ACLs allow, and `mcps` adds no
authentication to it. Turn on the companion's own login where it has one, and
grant only `tag:mcp:443` in your ACLs (see
[public-access.md](public-access.md#other-ports-on-the-node)).

`mcps logs <name> --companion` shows its output. `add` and `restart` report a
companion that exited or keeps restarting instead of calling the server live,
because the MCP handshake passes without it. The companion runs with
`no-new-privileges` but keeps Podman's default capabilities, since arbitrary
images often need them; trust its image as you would the server's own code.
