// Runs supergateway on 8081 and fronts it on 8080 with two gates:
//   MCP_ALLOW_CIDRS - source IP allowlist, for servers published over Funnel
//   MCP_TOKEN       - bearer token, as a header or as a path segment
// Both are what make `mcps add --public` safe: a Funnel URL is public and guessable.
//
// Tailscale's userspace mode forwards a tailnet connection on any port to the
// same port on pod loopback, so 8081 is reachable from the tailnet too. The
// bridge therefore serves MCP only under a secret path (MCP_BRIDGE_PATH, or a
// random one per start) that only the gateway and the OpenAI tunnel know.
const http = require("node:http");
const crypto = require("node:crypto");
const net = require("node:net");
const { spawn } = require("node:child_process");

const TOKEN = process.env.MCP_TOKEN || "";
// MCP_AUTH=oauth replaces the bearer check with OAuth sign-in (see oauth.js);
// in local sign-in mode MCP_TOKEN becomes the password on the sign-in page.
const OAUTH = process.env.MCP_AUTH === "oauth"
  ? require(require("node:path").join(__dirname, "mcps-oauth.js")).createOAuth(process.env)
  : null;
// Silent mode drops unauthorised connections instead of answering them, so a
// scanner gets a reset rather than a 401 confirming something is listening.
const SILENT = process.env.MCP_SILENT === "1";
const UPSTREAM = 8081;
const PORT = Number(process.env.MCP_PORT || 8080);
const BRIDGE_PATH = process.env.MCP_BRIDGE_PATH || crypto.randomBytes(32).toString("base64url");
if (!/^[A-Za-z0-9_-]{32,256}$/.test(BRIDGE_PATH)) {
  throw new Error("MCP_BRIDGE_PATH must be 32-256 URL-safe characters");
}
const BRIDGE_PREFIX = `/${BRIDGE_PATH}`;
// Each MCP session holds one server process. A hosted client keeps its session
// ID while its user is away and fails the next call if the session is gone, so
// an idle one is reaped after a day rather than minutes.
const SESSION_TIMEOUT_MS = 24 * 60 * 60 * 1000;
if (OAUTH && SILENT) {
  throw new Error("silent mode cannot be used with OAuth: clients discover sign-in from the 401");
}
if (process.env.MCP_REQUIRE_TOKEN === "1" && !TOKEN && !OAUTH) {
  throw new Error("MCP_TOKEN is required for a public server");
}

// The hosted process needs its own API keys, not the gateway's credentials.
const childEnv = { ...process.env };
for (const key of Object.keys(childEnv)) {
  if (/^MCP_(TOKEN|REQUIRE_TOKEN|ALLOW_CIDRS|SILENT|BRIDGE_PATH|AUTH|OAUTH_.*)$/.test(key)) delete childEnv[key];
}

const child = spawn(
  "supergateway",
  [
    "--stdio", process.env.MCP_CMD,
    "--outputTransport", "streamableHttp",
    "--port", String(UPSTREAM),
    "--streamableHttpPath", `${BRIDGE_PREFIX}/mcp`,
    "--healthEndpoint", "/healthz",
    "--stateful",
    "--sessionTimeout", String(SESSION_TIMEOUT_MS),
    "--logLevel", "none",
  ],
  { stdio: "inherit", env: childEnv },
);
child.on("error", () => { console.error("[mcps] bridge failed to start"); process.exit(1); });
child.on("exit", (code) => process.exit(code === null ? 1 : code));

// --- source IP allowlist ---------------------------------------------------

function ipToBigInt(ip) {
  if (!net.isIP(ip)) return null;
  // Convert an embedded IPv4 suffix to two IPv6 groups before expanding ::.
  if (ip.includes(":") && ip.includes(".")) {
    const split = ip.lastIndexOf(":");
    const octets = ip.slice(split + 1).split(".").map(Number);
    ip = ip.slice(0, split + 1) + ((octets[0] << 8) | octets[1]).toString(16) +
      ":" + ((octets[2] << 8) | octets[3]).toString(16);
  }
  if (ip.includes(":")) {
    const [head, tail] = ip.split("::");
    const left = head ? head.split(":") : [];
    const right = tail ? tail.split(":") : [];
    const groups = ip.includes("::")
      ? [...left, ...Array(8 - left.length - right.length).fill("0"), ...right]
      : ip.split(":");
    if (groups.length !== 8) return null;
    return groups.reduce((acc, g) => (acc << 16n) + BigInt(parseInt(g || "0", 16)), 0n);
  }
  const octets = ip.split(".");
  if (octets.length !== 4) return null;
  return octets.reduce((acc, o) => (acc << 8n) + BigInt(Number(o)), 0n);
}

function parseCidr(entry) {
  if (entry.split("/").length > 2) throw new Error("Invalid MCP_ALLOW_CIDRS");
  const [addr, bitsRaw] = entry.split("/");
  const value = ipToBigInt(addr);
  if (value === null) throw new Error("Invalid MCP_ALLOW_CIDRS address");
  const width = addr.includes(":") ? 128 : 32;
  const bits = bitsRaw === undefined ? width : Number(bitsRaw);
  if ((bitsRaw !== undefined && !/^\d+$/.test(bitsRaw)) ||
      !Number.isInteger(bits) || bits < 0 || bits > width) {
    throw new Error("Invalid MCP_ALLOW_CIDRS prefix");
  }
  const mask = ((1n << BigInt(bits)) - 1n) << BigInt(width - bits);
  return { network: value & mask, mask, width };
}

const ALLOW = (process.env.MCP_ALLOW_CIDRS || "")
  .split(",")
  .map((entry) => entry.trim())
  .filter(Boolean)
  .map(parseCidr);

function normalise(ip) {
  return (ip || "").replace(/^::ffff:/, "").replace(/^\[|\]$/g, "").split("%")[0];
}

// tailscaled proxies from inside the pod, so a loopback peer means the real
// client address can only come from the header - and only its rightmost entry,
// because anything a client sends itself is appended to the left of that.
function clientIp(req) {
  const peer = normalise(req.socket.remoteAddress);
  if (peer !== "127.0.0.1" && peer !== "::1") return peer;
  const forwarded = (req.headers["x-forwarded-for"] || "").split(",").map((s) => s.trim()).filter(Boolean);
  return forwarded.length ? normalise(forwarded[forwarded.length - 1]) : peer;
}

function allowed(ip) {
  if (!ALLOW.length) return true; // no allowlist configured
  const value = ipToBigInt(ip);
  if (value === null) return false;
  return ALLOW.some((cidr) => {
    const sameFamily = (ip.includes(":") ? 128 : 32) === cidr.width;
    return sameFamily && (value & cidr.mask) === cidr.network;
  });
}

// --- bearer token ----------------------------------------------------------

function constantEquals(a, b) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

// Returns the upstream path, or null when the request is not authorised.
function authorise(req) {
  if (!TOKEN) return req.url;
  const match = /^\/mcp\/([^/?]+)(.*)$/.exec(req.url);
  if (match && constantEquals(match[1], TOKEN)) return `/mcp${match[2]}`;
  // The auth scheme name is case-insensitive (RFC 9110), the token is not.
  const header = req.headers.authorization || "";
  if (/^bearer /i.test(header) && constantEquals(header.slice(7).trim(), TOKEN)) {
    return req.url;
  }
  return null;
}

// MCP lives under the bridge's secret prefix; anything else (the health
// endpoint, unknown paths) is passed through unchanged.
function bridgePath(path) {
  return /^\/mcp(?:[/?]|$)/.test(path) ? BRIDGE_PREFIX + path : path;
}

// --- proxy -----------------------------------------------------------------

function forward(req, res, path) {
  const headers = { ...req.headers };
  delete headers.host;
  delete headers.connection;
  delete headers.authorization;
  delete headers.cookie;
  // Never forward hop-by-hop headers, including headers named by Connection.
  for (const key of (req.headers.connection || "").split(",")) delete headers[key.trim().toLowerCase()];
  for (const key of ["proxy-authorization", "proxy-authenticate", "keep-alive", "upgrade", "te", "trailer", "transfer-encoding"]) delete headers[key];

  const upstream = http.request(
    { host: "127.0.0.1", port: UPSTREAM, method: req.method, path: bridgePath(path), headers },
    (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode, upstreamRes.headers);
      res.flushHeaders(); // SSE: get the headers out before the first event
      upstreamRes.pipe(res);
    },
  );
  upstream.on("error", () => {
    if (!res.headersSent) res.writeHead(502, { "Content-Type": "text/plain" });
    res.end("upstream unavailable");
  });
  res.on("close", () => upstream.destroy());
  req.on("aborted", () => upstream.destroy());
  req.pipe(upstream);
}

http
  .createServer((req, res) => {
    const source = clientIp(req);
    if (!allowed(source)) {
      // URLs and forwarding headers can contain credentials or attacker input.
      console.log(`[mcps] blocked request from ${net.isIP(source) ? source : "invalid address"}`);
      if (SILENT) { req.socket.destroy(); return; }
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("forbidden\n");
      return;
    }

    if (OAUTH) {
      OAUTH.handle(req, res).then((handled) => {
        if (!handled && OAUTH.authorize(req, res)) forward(req, res, req.url);
      }, () => {
        if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain" });
        res.end("internal error");
      });
      return;
    }

    const path = authorise(req);
    if (path === null) {
      console.log("[mcps] rejected request: bad or missing token");
      if (SILENT) {
        req.socket.destroy();
        return;
      }
      res.writeHead(401, {
        "Content-Type": "text/plain",
        "WWW-Authenticate": 'Bearer realm="mcp"',
      });
      res.end("unauthorized");
      return;
    }
    forward(req, res, path);
  })
  .listen(PORT, "127.0.0.1", () => {
    console.log(
      `[mcps] gateway on ${PORT} -> supergateway ${UPSTREAM}` +
        `${OAUTH ? ` (oauth: ${OAUTH.config.provider})` : TOKEN ? " (bearer required)" : ""}` +
        `${ALLOW.length ? ` (allowlist: ${process.env.MCP_ALLOW_CIDRS})` : ""}` +
        `${SILENT ? " (silent)" : ""}`,
    );
  });
