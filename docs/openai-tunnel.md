# OpenAI Secure MCP Tunnel

An [OpenAI Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)
lets hosted OpenAI products reach a server privately, without `--public`.

```sh
mcps tunnel time            # guided setup
mcps tunnel time --status   # local readiness
mcps logs time --tunnel
mcps tunnel time --remove
```

`mcps tunnel` adds OpenAI's official `tunnel-client` container to the existing
pod. Local clients keep using the private Tailscale URL, and OpenAI reaches the
same MCP bridge through the sidecar's outbound HTTPS connection. No port is
published; the sidecar's health listener stays on pod loopback at port 8082.

## Setup

The wizard opens [OpenAI tunnel settings](https://platform.openai.com/settings/organization/tunnels).

1. Create a tunnel associated with your Platform organization and the ChatGPT
   workspace that will use it. Creating a tunnel requires **Read + Manage**.
2. Create a **runtime** API key (not an admin key) restricted to
   **Tunnels Read + Use**.
3. Give `mcps` the tunnel ID and the key. The key is read through a hidden
   prompt, or from stdin with `--key-stdin`, and stored as a per-server Podman
   secret. It is never written to server metadata, and a retry reuses it.

If you already have the ID, pass `--tunnel-id tunnel_...`.

The first setup pulls the current stable official image and saves its
immutable digest. Rebuilds reuse that image, the tunnel ID and the key.
`restart` and autostart include the sidecar because it belongs to the pod.

Setup checks local readiness and waits for a recent successful OpenAI poll.
That is not a substitute for a tool-call test in the OpenAI product you use.
In ChatGPT developer mode, create an app, select **Tunnel**, and choose the
configured tunnel.

## What it does not change

Adding a tunnel never removes another way in. Public servers keep Funnel, their
URL, bearer token and IP policy, so Claude and other clients keep working.
Private servers stay private. Setup restarts neither Tailscale nor the MCP app.

`--remove` deletes only the local sidecar and its key; the tunnel record in
your OpenAI organization stays until you delete it there. `mcps rm` also removes
the sidecar and key.

A rebuild with `add --force` keeps public or private access, silent mode and
the IP policy unless you override them: `--private` removes public access,
`--no-silent` restores 401 responses and `--allow any` clears the IP policy.

`mcps client --client openai` covers direct public endpoints only; it does not
generate tunnel-based Responses API configuration. Private tunnels do not
support public plugin distribution.
