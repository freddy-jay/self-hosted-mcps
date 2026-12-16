# Clients

A server is **tailnet-only** by default. Clients running on a device in your
tailnet can reach it directly. Hosted clients run on someone else's servers, so
they need either a public URL (`--public`) or, for OpenAI products, a
[Secure MCP Tunnel](openai-tunnel.md).

| client | tailnet-only server | public server |
| --- | --- | --- |
| Claude Code, Claude Desktop | yes | yes, with the token |
| Codex (CLI and desktop) | yes | yes, with the token |
| claude.ai custom connectors | no | yes, with the token |
| OpenAI Responses API | no | yes, with the token |
| ChatGPT | through an [OpenAI tunnel](openai-tunnel.md) | see [ChatGPT](#chatgpt) |

## Claude Code and Claude Desktop

`mcps add` prints the command for Claude Code:

```sh
claude mcp add --transport http time https://mcp-time.<your-tailnet>.ts.net/mcp
```

It also prints an `mcpServers` JSON block for clients configured that way.

## claude.ai

Publish the server with `--public`, then add a custom connector on its public
URL. Paste the bearer token from `mcps token <name>` into the header field if
your account has one. Otherwise use the token-in-URL form,
`<public-url>/<token>`, and treat that URL as a password.

A server added with `--oauth` needs no token: add the URL as a connector and
sign in when claude.ai asks, from a device on your tailnet. See
[OAuth sign-in through tsidp](public-access.md#oauth-sign-in-through-tsidp).

## OpenAI Codex

Print a configuration entry. Credentials are never retrieved or embedded:

```sh
mcps client time
```

Add the output to `~/.codex/config.toml`. For a public server with a bearer
token it includes `bearer_token_env_var = "MCPS_TIME_TOKEN"`; a server added
with `--oauth` has no token to set. Set that variable in the environment
Codex runs in. A tailnet-only server needs no token.

```sh
export MCPS_TIME_TOKEN="$(mcps token time)"
codex
```

```powershell
$env:MCPS_TIME_TOKEN = mcps token time
codex
```

Restart a desktop client from an environment containing the variable if
needed. See the official
[Codex MCP configuration](https://learn.chatgpt.com/docs/extend/mcp?surface=cli).

## OpenAI Responses API

```sh
mcps client time --client openai
```

This prints runnable Python that uses the OpenAI SDK's MCP tool with the public
HTTPS endpoint, reading `authorization` from `MCPS_TIME_TOKEN`. Install `openai`
in your client environment and set `OPENAI_API_KEY` and `OPENAI_MODEL` too. The
OpenAI API key belongs to the calling client; never send it to the MCP gateway.
The command refuses private endpoints and makes no paid API request.

The example keeps `require_approval="always"` and prints the response items.
To run tools, inspect each `mcp_approval_request` and submit an explicit
`mcp_approval_response` for the request you approve, including the tool
configuration and token again. Do not approve tool calls automatically based on
text returned by the server. See the official
[MCP and Connectors guide](https://developers.openai.com/api/docs/guides/tools-connectors-mcp).

## ChatGPT

The generated Codex and Responses configurations are not ChatGPT connector
configuration. For private access, use an [OpenAI tunnel](openai-tunnel.md):
create a developer-mode app, select **Tunnel**, and choose the tunnel.

For a direct public URL, ChatGPT's setup and authentication depend on your
account and the current product UI; see
[Connect and test](https://developers.openai.com/plugins/deploy/connect-chatgpt).
If your ChatGPT setup requires OAuth, add the server with `--public --oauth`
(see [OAuth sign-in through tsidp](public-access.md#oauth-sign-in-through-tsidp)).
Never disable authentication to make it connect.
