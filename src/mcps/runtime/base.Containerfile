# Universal MCP runtime: node + python + uv + the stdio->HTTP bridge.
ARG NODE_IMAGE=docker.io/library/node:22-bookworm-slim
FROM ${NODE_IMAGE}

RUN apt-get update && apt-get install -y --no-install-recommends \
      git ca-certificates curl python3 python3-venv \
    && rm -rf /var/lib/apt/lists/*

COPY --from=ghcr.io/astral-sh/uv:0.13.15 /uv /uvx /usr/local/bin/

COPY package.json package-lock.json /opt/mcps-bridge/
RUN npm ci --prefix /opt/mcps-bridge --omit=dev --ignore-scripts

COPY gateway.js /usr/local/lib/mcps-gateway.js
COPY oauth.js /usr/local/lib/mcps-oauth.js

# Servers run as this unprivileged user (see mcp.Containerfile.tmpl); installs
# at build time still run as root. Everything installed goes under /opt or
# /usr/local, readable by the user, not in root's home, which it cannot read.
ARG MCP_UID=10001
RUN groupadd --gid ${MCP_UID} mcp \
    && useradd --uid ${MCP_UID} --gid mcp --home-dir /home/mcp --create-home --shell /usr/sbin/nologin mcp \
    && install -d -o mcp -g mcp /app \
    && install -d -o mcp -g mcp -m 700 /var/lib/mcps-oauth

ENV UV_LINK_MODE=copy \
    UV_PYTHON_INSTALL_DIR=/opt/uv-python \
    UV_TOOL_DIR=/opt/uv-tools \
    UV_TOOL_BIN_DIR=/opt/uv-tools/bin \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    MCP_PORT=8080 \
    PATH=/opt/mcps-bridge/node_modules/.bin:/opt/uv-tools/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

WORKDIR /app
