"""Credential-free setup for OpenAI clients of the existing MCP transport."""

import json
from typing import Any
from urllib.parse import urlsplit

from mcps.validation import server_name


def render(name: str, meta: dict[str, Any], client: str) -> str:
    server_name(name)
    url = meta.get("url", "")
    parsed = urlsplit(url)
    if (
        parsed.scheme not in {"http", "https"}
        or not parsed.hostname
        or parsed.username
        or parsed.password
    ):
        raise ValueError("server has no valid HTTP endpoint; run mcps add first")
    public = bool(meta.get("public"))
    # An OAuth server has no static token: clients sign in through tsidp.
    signed_in = meta.get("auth") == "oauth"
    variable = "MCPS_" + name.upper().replace("-", "_") + "_TOKEN"
    if client == "codex":
        lines = [f"[mcp_servers.{json.dumps(name)}]", f"url = {json.dumps(url)}"]
        if public and not signed_in:
            lines.append(f"bearer_token_env_var = {json.dumps(variable)}")
        return "\n".join(lines)
    if client == "openai":
        if not public or parsed.scheme != "https":
            raise ValueError(
                "this direct-URL API example needs --public; for private OpenAI access use mcps tunnel NAME and the Secure MCP Tunnel guide"
            )
        if signed_in:
            raise ValueError(
                "this server signs users in with OAuth, so the API example has no token to send; "
                "connect it in ChatGPT, or use mcps tunnel NAME"
            )
        tool = {
            "type": "mcp",
            "server_label": name.replace("-", "_"),
            "server_url": url,
            "require_approval": "always",
        }
        payload = json.dumps(tool, indent=4)
        payload = (
            payload[:-2]
            + f',\n    "authorization": os.environ[{json.dumps(variable)}]\n}}'
        )
        return (
            "import os\nfrom openai import OpenAI\n\n"
            "# Install: pip install openai\n"
            "# Set OPENAI_API_KEY, OPENAI_MODEL, and the MCP token environment variable.\n"
            "client = OpenAI()\n"
            f"mcp_tool = {payload}\n\n"
            "response = client.responses.create(\n"
            '    model=os.environ["OPENAI_MODEL"],\n'
            '    input="List the tools available from this MCP server.",\n'
            "    tools=[mcp_tool],\n    store=False,\n)\n"
            "# Review mcp_approval_request items before submitting an mcp_approval_response.\n"
            "print(response.output)"
        )
    raise ValueError("--client must be codex or openai")
