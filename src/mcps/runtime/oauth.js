// OAuth 2.1 authorization server for one MCP server, following the MCP
// authorization spec: protected resource metadata (RFC 9728), authorization
// server metadata (RFC 8414), Client ID Metadata Documents and Dynamic Client
// Registration (RFC 7591), PKCE S256, resource indicators (RFC 8707) and `iss`
// in the authorization response (RFC 9207).
//
// The gateway issues its own tokens. Who the user is comes from an upstream
// provider (MCP_OAUTH_PROVIDER):
//   oidc   - any OpenID Connect provider: Google, Pocket ID, Authentik, Keycloak...
//   github - a GitHub OAuth app
//   local  - no provider: the sign-in page asks for the server's secret
// oidc and github admit only identities in MCP_OAUTH_ALLOW (emails, GitHub
// logins, or sub:<subject>). Upstream tokens are dropped after the identity
// check and never reach the MCP process.
"use strict";

const crypto = require("node:crypto");
const dns = require("node:dns/promises");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");

const ACCESS_TTL_S = 60 * 60;
const REFRESH_TTL_S = 30 * 24 * 60 * 60;
const CODE_TTL_MS = 60 * 1000;
const PENDING_TTL_MS = 10 * 60 * 1000;
const CIMD_TTL_MS = 60 * 60 * 1000;
const MAX_CLIENTS = 500;
const MAX_PENDING = 500;
const MAX_BODY = 64 * 1024;
const SCOPE = "mcp";
const BAD_SCHEMES = new Set(["javascript", "data", "file", "vbscript", "about", "blob"]);

const sha256 = (value) => crypto.createHash("sha256").update(value).digest("base64url");
const random = (bytes = 32) => crypto.randomBytes(bytes).toString("base64url");

function constantEquals(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

class OAuthError extends Error {
  constructor(code, description, status = 400) {
    super(description);
    this.code = code;
    this.status = status;
  }
}

// --- configuration -----------------------------------------------------------

function loadConfig(env) {
  const provider = env.MCP_OAUTH_PROVIDER || "";
  if (!["oidc", "github", "local"].includes(provider)) {
    throw new Error("MCP_OAUTH_PROVIDER must be oidc, github or local");
  }
  const allow = (env.MCP_OAUTH_ALLOW || "")
    .split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const config = {
    provider,
    allow,
    clientId: env.MCP_OAUTH_CLIENT_ID || "",
    clientSecret: env.MCP_OAUTH_CLIENT_SECRET || "",
    issuer: (env.MCP_OAUTH_ISSUER || "").replace(/\/+$/, ""),
    localSecret: env.MCP_TOKEN || "",
    // Hosts the gateway answers for. Tailscale serve forwards only its own
    // certificate name, but the gateway port is reachable from the tailnet
    // too, so a Host header is trusted only when it matches this suffix.
    hostSuffix: (env.MCP_OAUTH_HOST_SUFFIX || ".ts.net").toLowerCase(),
    statePath: env.MCP_OAUTH_STATE || "",
  };
  if (provider === "local") {
    if (config.localSecret.length < 32) throw new Error("local sign-in needs MCP_TOKEN");
  } else {
    // An empty allowlist would admit every account the provider knows.
    if (!allow.length) throw new Error("MCP_OAUTH_ALLOW is required for oidc and github");
    if (!config.clientId || !config.clientSecret) {
      throw new Error("MCP_OAUTH_CLIENT_ID and MCP_OAUTH_CLIENT_SECRET are required");
    }
  }
  if (provider === "oidc" && !/^https:\/\/[^/?#]+(\/[^?#]*)?$/.test(config.issuer)) {
    throw new Error("MCP_OAUTH_ISSUER must be an https URL");
  }
  if (!/^\.[a-z0-9.-]+$/.test(config.hostSuffix)) throw new Error("invalid MCP_OAUTH_HOST_SUFFIX");
  return config;
}

// --- persistent state: registered clients and refresh tokens ------------------

function createStore(statePath, now) {
  let state = { clients: {}, refresh: {} };
  if (statePath && fs.existsSync(statePath)) {
    try {
      const loaded = JSON.parse(fs.readFileSync(statePath, "utf8"));
      if (loaded && typeof loaded === "object") {
        state = { clients: loaded.clients || {}, refresh: loaded.refresh || {} };
      }
    } catch {
      console.error("[mcps] oauth state unreadable; starting empty");
    }
  }
  function save() {
    if (!statePath) return;
    const seconds = now() / 1000;
    for (const [key, grant] of Object.entries(state.refresh)) {
      if (grant.exp < seconds) delete state.refresh[key];
    }
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    const tmp = `${statePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(tmp, statePath);
  }
  return { state, save };
}

// --- outbound fetches: CIMD documents and the upstream provider ---------------

function isPublicAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168));
  }
  const lower = ip.toLowerCase();
  if (lower.startsWith("::ffff:")) return isPublicAddress(lower.slice(7));
  return !(lower === "::" || lower === "::1" || /^f[cd]/.test(lower) ||
    /^fe[89ab]/.test(lower) || lower.startsWith("ff"));
}

// A client ID URL is attacker-chosen, so its host must not point into the pod,
// the tailnet or a private network.
async function fetchClientDocument(url, { fetchImpl, lookup }) {
  const parsed = new URL(url);
  const addresses = await lookup(parsed.hostname, { all: true });
  if (!addresses.length || !addresses.every((a) => isPublicAddress(a.address))) {
    throw new OAuthError("invalid_client", "client metadata host is not public");
  }
  const response = await fetchImpl(url, {
    redirect: "error",
    signal: AbortSignal.timeout(5000),
    headers: { accept: "application/json" },
  });
  if (!response.ok) throw new OAuthError("invalid_client", "client metadata not available");
  const text = await response.text();
  if (text.length > MAX_BODY) throw new OAuthError("invalid_client", "client metadata too large");
  return JSON.parse(text);
}

async function postForm(fetchImpl, url, form, headers = {}) {
  const response = await fetchImpl(url, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(10000),
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json", ...headers },
    body: new URLSearchParams(form).toString(),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.error) throw new OAuthError("access_denied", "sign-in with the provider failed");
  return data;
}

function decodeJwtPayload(jwt) {
  const parts = String(jwt || "").split(".");
  if (parts.length !== 3) throw new OAuthError("access_denied", "provider returned no ID token");
  return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
}

// --- request helpers ------------------------------------------------------------

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) { reject(new OAuthError("invalid_request", "body too large", 413)); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { "Cache-Control": "no-store", ...headers });
  res.end(body);
}

function sendJson(res, status, data, headers = {}) {
  send(res, status, JSON.stringify(data), { "Content-Type": "application/json", ...headers });
}

const PAGE_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
};

function page(res, status, title, inner, headers = {}) {
  send(res, status, `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">` +
    `<title>${escapeHtml(title)}</title><style>body{font:16px system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#222}` +
    `button{font:inherit;padding:.5rem 1rem}input{font:inherit;width:100%;padding:.4rem;box-sizing:border-box}code{word-break:break-all}</style>` +
    `<h1>${escapeHtml(title)}</h1>${inner}`, { ...PAGE_HEADERS, ...headers });
}

function cookie(req, name) {
  for (const part of (req.headers.cookie || "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return "";
}

// Exact match, except that a loopback redirect matches on any port (RFC 8252 7.3).
function redirectAllowed(registered, requested) {
  if (registered.includes(requested)) return true;
  let want;
  try { want = new URL(requested); } catch { return false; }
  if (want.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(want.hostname)) return false;
  return registered.some((uri) => {
    try {
      const reg = new URL(uri);
      return reg.protocol === "http:" && reg.hostname === want.hostname &&
        reg.pathname === want.pathname && reg.search === want.search;
    } catch { return false; }
  });
}

function validRedirectUri(uri) {
  let parsed;
  try { parsed = new URL(uri); } catch { return false; }
  if (parsed.hash || parsed.username || parsed.password) return false;
  const scheme = parsed.protocol.slice(0, -1);
  if (scheme === "https") return true;
  if (scheme === "http") return ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname);
  return /^[a-z][a-z0-9+.-]*$/.test(scheme) && !BAD_SCHEMES.has(scheme);
}

function validClientIdUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.pathname !== "/" && !url.hash && !url.username && !url.password;
  } catch { return false; }
}

// --- the server -------------------------------------------------------------------

function createOAuth(env, deps = {}) {
  const config = loadConfig(env);
  const now = deps.now || Date.now;
  const fetchImpl = deps.fetch || globalThis.fetch;
  const lookup = deps.lookup || dns.lookup;
  const store = createStore(config.statePath, now);
  const access = new Map(); // hash -> { sub, client_id, resource, exp }
  const codes = new Map(); // hash -> grant
  const pending = new Map(); // id -> authorization request
  const cimdCache = new Map(); // url -> { client, until }
  const failures = []; // local sign-in failures, for rate limiting
  let discovery = null;

  const seconds = () => Math.floor(now() / 1000);

  function originOf(req) {
    const host = String(req.headers.host || "").toLowerCase().replace(/:443$/, "");
    if (!/^[a-z0-9.-]+$/.test(host) || !host.endsWith(config.hostSuffix)) return null;
    return `https://${host}`;
  }

  const resourceOf = (origin) => `${origin}/mcp`;
  const metadataUrl = (origin) => `${origin}/.well-known/oauth-protected-resource/mcp`;

  function challenge(res, origin, error) {
    const parts = [`resource_metadata="${metadataUrl(origin)}"`, `scope="${SCOPE}"`];
    if (error) parts.unshift(`error="${error}"`);
    send(res, 401, "unauthorized", { "Content-Type": "text/plain", "WWW-Authenticate": `Bearer ${parts.join(", ")}` });
  }

  function allowed(identities) {
    return identities.some((id) => id && config.allow.includes(String(id).toLowerCase()));
  }

  function prune() {
    const t = now();
    for (const [key, value] of pending) if (value.until < t) pending.delete(key);
    for (const [key, value] of codes) if (value.until < t) codes.delete(key);
    const s = seconds();
    for (const [key, value] of access) if (value.exp < s) access.delete(key);
    while (failures.length && failures[0] < t - 10 * 60 * 1000) failures.shift();
  }

  async function resolveClient(clientId) {
    if (typeof clientId !== "string" || !clientId) throw new OAuthError("invalid_client", "unknown client");
    if (validClientIdUrl(clientId)) {
      const cached = cimdCache.get(clientId);
      if (cached && cached.until > now()) return cached.client;
      const doc = await fetchClientDocument(clientId, { fetchImpl, lookup });
      if (!doc || doc.client_id !== clientId || !Array.isArray(doc.redirect_uris) ||
          !doc.redirect_uris.length || !doc.redirect_uris.every((u) => typeof u === "string" && validRedirectUri(u)) ||
          (doc.token_endpoint_auth_method && doc.token_endpoint_auth_method !== "none")) {
        throw new OAuthError("invalid_client", "client metadata document is invalid");
      }
      const client = { client_id: clientId, redirect_uris: doc.redirect_uris, client_name: String(doc.client_name || "").slice(0, 100) };
      if (cimdCache.size > MAX_CLIENTS) cimdCache.clear();
      cimdCache.set(clientId, { client, until: now() + CIMD_TTL_MS });
      return client;
    }
    const client = store.state.clients[clientId];
    if (!client) throw new OAuthError("invalid_client", "unknown client");
    return client;
  }

  // --- endpoints

  function resourceMetadata(res, origin) {
    sendJson(res, 200, {
      resource: resourceOf(origin),
      authorization_servers: [origin],
      scopes_supported: [SCOPE],
      bearer_methods_supported: ["header"],
    }, { "Access-Control-Allow-Origin": "*" });
  }

  function serverMetadata(res, origin) {
    sendJson(res, 200, {
      issuer: origin,
      authorization_endpoint: `${origin}/authorize`,
      token_endpoint: `${origin}/token`,
      registration_endpoint: `${origin}/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: [SCOPE],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    }, { "Access-Control-Allow-Origin": "*" });
  }

  async function register(req, res) {
    let body;
    try { body = JSON.parse(await readBody(req)); } catch { throw new OAuthError("invalid_client_metadata", "body must be JSON"); }
    const uris = body && body.redirect_uris;
    if (!Array.isArray(uris) || !uris.length || uris.length > 10 ||
        !uris.every((u) => typeof u === "string" && u.length < 2000 && validRedirectUri(u))) {
      throw new OAuthError("invalid_redirect_uri", "redirect_uris must be https, loopback http or an app scheme");
    }
    const clients = store.state.clients;
    const ids = Object.keys(clients);
    if (ids.length >= MAX_CLIENTS) {
      ids.sort((a, b) => clients[a].created - clients[b].created);
      delete clients[ids[0]];
    }
    const client = {
      client_id: `dcr-${random(16)}`,
      redirect_uris: uris,
      client_name: String(body.client_name || "").slice(0, 100),
      created: seconds(),
    };
    clients[client.client_id] = client;
    store.save();
    sendJson(res, 201, {
      client_id: client.client_id,
      client_id_issued_at: client.created,
      redirect_uris: client.redirect_uris,
      client_name: client.client_name || undefined,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    });
  }

  function redirectWithError(res, request, origin, code, description) {
    const target = new URL(request.redirect_uri);
    target.searchParams.set("error", code);
    if (description) target.searchParams.set("error_description", description);
    if (request.state) target.searchParams.set("state", request.state);
    target.searchParams.set("iss", origin);
    send(res, 302, "", { Location: target.toString() });
  }

  async function authorize(req, res, origin, url) {
    const q = url.searchParams;
    let client;
    try { client = await resolveClient(q.get("client_id")); } catch (error) {
      page(res, 400, "Unknown application", `<p>${escapeHtml(error.message || "The application could not be identified.")}</p>`);
      return;
    }
    const redirectUri = q.get("redirect_uri") || (client.redirect_uris.length === 1 ? client.redirect_uris[0] : "");
    if (!redirectAllowed(client.redirect_uris, redirectUri)) {
      page(res, 400, "Invalid redirect", "<p>The application asked to return to an address it did not register.</p>");
      return;
    }
    const request = { client_id: client.client_id, redirect_uri: redirectUri, state: q.get("state") || "" };
    if (q.get("response_type") !== "code") return redirectWithError(res, request, origin, "unsupported_response_type");
    const challengeValue = q.get("code_challenge") || "";
    if (q.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(challengeValue)) {
      return redirectWithError(res, request, origin, "invalid_request", "PKCE with S256 is required");
    }
    const resource = q.get("resource") || resourceOf(origin);
    if (![origin, resourceOf(origin)].includes(resource.replace(/\/$/, ""))) {
      return redirectWithError(res, request, origin, "invalid_target", "resource is not this server");
    }
    prune();
    if (pending.size >= MAX_PENDING) return redirectWithError(res, request, origin, "temporarily_unavailable");
    const id = random();
    const csrf = random();
    pending.set(id, { ...request, client_name: client.client_name, code_challenge: challengeValue,
      resource: resource.replace(/\/$/, ""), csrf, origin, attempts: 0, until: now() + PENDING_TTL_MS });
    consentPage(res, id, csrf, client, redirectUri, origin);
  }

  // Every client gets an explicit consent step on this server before the user
  // is sent upstream, so a registered client cannot ride an earlier sign-in.
  function consentPage(res, id, csrf, client, redirectUri, origin, message = "") {
    let target;
    try { target = new URL(redirectUri); } catch { target = { protocol: "", host: redirectUri }; }
    const where = target.host ? `${target.protocol}//${target.host}` : target.protocol;
    const name = client.client_name || client.client_id;
    const secretField = config.provider === "local"
      ? `<p><label>Server password<br><input type="password" name="secret" autocomplete="current-password" required autofocus></label></p>` : "";
    const button = config.provider === "local" ? "Allow" :
      config.provider === "github" ? "Continue to GitHub" : "Continue to sign in";
    page(res, message ? 401 : 200, "Allow access to this MCP server?",
      `<p><strong>${escapeHtml(name)}</strong> wants to use the MCP server at <code>${escapeHtml(origin)}</code>.</p>` +
      `<p>After you allow it, you will be sent back to <code>${escapeHtml(where)}</code>. Continue only if you started this from that application.</p>` +
      (message ? `<p><strong>${escapeHtml(message)}</strong></p>` : "") +
      `<form method="post" action="/authorize"><input type="hidden" name="request" value="${escapeHtml(id)}">` +
      `${secretField}<button type="submit">${button}</button></form>`,
      { "Set-Cookie": `mcps_oauth=${csrf}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600` });
  }

  async function authorizeSubmit(req, res, origin) {
    const form = new URLSearchParams(await readBody(req));
    const id = form.get("request") || "";
    const request = pending.get(id);
    if (!request || request.until < now() || request.origin !== origin) {
      page(res, 400, "Sign-in expired", "<p>Start again from the application.</p>");
      return;
    }
    if (!constantEquals(cookie(req, "mcps_oauth"), request.csrf)) {
      page(res, 403, "Sign-in blocked", "<p>This sign-in did not start in this browser. Start again from the application.</p>");
      return;
    }
    if (config.provider === "local") {
      prune();
      if (failures.length >= 20 || request.attempts >= 5) {
        pending.delete(id);
        page(res, 429, "Too many attempts", "<p>Wait a few minutes, then start again from the application.</p>");
        return;
      }
      if (!constantEquals(form.get("secret") || "", config.localSecret)) {
        request.attempts += 1;
        failures.push(now());
        console.log("[mcps] oauth: wrong server password");
        consentPage(res, id, request.csrf, { client_name: request.client_name, client_id: request.client_id },
          request.redirect_uri, origin, "That password is not right.");
        return;
      }
      return complete(res, id, { sub: "local", identities: [] });
    }
    // Upstream sign-in, with its own PKCE and nonce, bound to this request.
    request.upstream_verifier = random();
    request.nonce = random();
    const callback = `${origin}/oauth/callback`;
    let target;
    if (config.provider === "github") {
      target = new URL("https://github.com/login/oauth/authorize");
      target.searchParams.set("allow_signup", "false");
    } else {
      const meta = await oidcDiscovery();
      target = new URL(meta.authorization_endpoint);
      target.searchParams.set("response_type", "code");
      target.searchParams.set("scope", "openid email");
      target.searchParams.set("nonce", request.nonce);
    }
    target.searchParams.set("client_id", config.clientId);
    target.searchParams.set("redirect_uri", callback);
    target.searchParams.set("state", id);
    target.searchParams.set("code_challenge", sha256(request.upstream_verifier));
    target.searchParams.set("code_challenge_method", "S256");
    send(res, 302, "", { Location: target.toString() });
  }

  async function oidcDiscovery() {
    if (discovery && discovery.until > now()) return discovery.meta;
    const response = await fetchImpl(`${config.issuer}/.well-known/openid-configuration`, {
      redirect: "error", signal: AbortSignal.timeout(10000), headers: { accept: "application/json" },
    });
    const meta = await response.json();
    if (!response.ok || meta.issuer !== config.issuer || !meta.authorization_endpoint || !meta.token_endpoint) {
      throw new OAuthError("server_error", "the identity provider's discovery document is invalid", 502);
    }
    discovery = { meta, until: now() + 60 * 60 * 1000 };
    return meta;
  }

  async function upstreamIdentities(code, request, callback) {
    if (config.provider === "github") {
      const token = await postForm(fetchImpl, "https://github.com/login/oauth/access_token", {
        client_id: config.clientId, client_secret: config.clientSecret, code,
        redirect_uri: callback, code_verifier: request.upstream_verifier,
      });
      const response = await fetchImpl("https://api.github.com/user", {
        redirect: "error", signal: AbortSignal.timeout(10000),
        headers: { authorization: `Bearer ${token.access_token}`, accept: "application/vnd.github+json", "user-agent": "mcps-gateway" },
      });
      const user = await response.json();
      if (!response.ok || typeof user.login !== "string") throw new OAuthError("access_denied", "GitHub did not return a user");
      return { sub: `github:${user.login.toLowerCase()}`, identities: [user.login] };
    }
    const meta = await oidcDiscovery();
    const token = await postForm(fetchImpl, meta.token_endpoint, {
      grant_type: "authorization_code", code, redirect_uri: callback,
      client_id: config.clientId, client_secret: config.clientSecret, code_verifier: request.upstream_verifier,
    });
    // The ID token came straight from the token endpoint over TLS, which OIDC
    // Core 3.1.3.7 accepts in place of checking its signature.
    const claims = decodeJwtPayload(token.id_token);
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (claims.iss !== config.issuer || !audience.includes(config.clientId) ||
        typeof claims.exp !== "number" || claims.exp < seconds() || claims.nonce !== request.nonce ||
        typeof claims.sub !== "string") {
      throw new OAuthError("access_denied", "the ID token did not validate");
    }
    const identities = [`sub:${claims.sub}`];
    if (typeof claims.email === "string" && claims.email_verified === true) identities.push(claims.email);
    return { sub: `oidc:${claims.sub}`, identities };
  }

  async function callback(req, res, origin, url) {
    const id = url.searchParams.get("state") || "";
    const request = pending.get(id);
    if (!request || request.until < now() || request.origin !== origin || !request.upstream_verifier) {
      page(res, 400, "Sign-in expired", "<p>Start again from the application.</p>");
      return;
    }
    if (!constantEquals(cookie(req, "mcps_oauth"), request.csrf)) {
      page(res, 403, "Sign-in blocked", "<p>This sign-in did not start in this browser. Start again from the application.</p>");
      return;
    }
    const code = url.searchParams.get("code");
    if (!code) {
      pending.delete(id);
      return redirectWithError(res, request, origin, "access_denied", "sign-in was cancelled");
    }
    let who;
    try {
      who = await upstreamIdentities(code, request, `${origin}/oauth/callback`);
    } catch (error) {
      pending.delete(id);
      console.log(`[mcps] oauth: upstream sign-in failed (${error.code || "error"})`);
      return redirectWithError(res, request, origin, "access_denied", "sign-in with the provider failed");
    }
    if (!allowed(who.identities)) {
      pending.delete(id);
      console.log("[mcps] oauth: signed-in account is not on the allowlist");
      page(res, 403, "Not allowed", "<p>This account is not allowed to use this server. Ask its owner to add it.</p>");
      return;
    }
    complete(res, id, who);
  }

  function complete(res, id, who) {
    const request = pending.get(id);
    pending.delete(id);
    const code = random();
    codes.set(sha256(code), {
      client_id: request.client_id, redirect_uri: request.redirect_uri, code_challenge: request.code_challenge,
      resource: request.resource, sub: who.sub, identities: who.identities, until: now() + CODE_TTL_MS,
    });
    const target = new URL(request.redirect_uri);
    target.searchParams.set("code", code);
    if (request.state) target.searchParams.set("state", request.state);
    target.searchParams.set("iss", request.origin);
    console.log("[mcps] oauth: authorization granted");
    send(res, 302, "", { Location: target.toString(), "Set-Cookie": "mcps_oauth=; Path=/; Max-Age=0" });
  }

  function issue(grant, family) {
    const accessToken = random();
    const refreshToken = random();
    const s = seconds();
    const { sub, identities, client_id: clientId, resource } = grant;
    access.set(sha256(accessToken), { sub, identities, client_id: clientId, resource, exp: s + ACCESS_TTL_S });
    store.state.refresh[sha256(refreshToken)] = { sub, identities, client_id: clientId, resource, family, exp: s + REFRESH_TTL_S };
    store.save();
    return { access_token: accessToken, token_type: "Bearer", expires_in: ACCESS_TTL_S, refresh_token: refreshToken, scope: SCOPE };
  }

  // The allowlist is checked again on every use, so removing someone (and
  // restarting the gateway with the new list) ends their access at once.
  function stillAllowed(grant) {
    if (config.provider === "local") return grant.sub === "local";
    const prefix = config.provider === "github" ? "github:" : "oidc:";
    return grant.sub.startsWith(prefix) && allowed(grant.identities || []);
  }

  async function token(req, res, origin) {
    const form = new URLSearchParams(await readBody(req));
    const grantType = form.get("grant_type");
    const clientId = form.get("client_id") || "";
    const resource = (form.get("resource") || "").replace(/\/$/, "");
    if (resource && ![origin, resourceOf(origin)].includes(resource)) throw new OAuthError("invalid_target", "resource is not this server");
    prune();
    if (grantType === "authorization_code") {
      const key = sha256(form.get("code") || "");
      const grant = codes.get(key);
      codes.delete(key); // single use, whatever happens next
      const verifier = form.get("code_verifier") || "";
      if (!grant || grant.until < now() || grant.client_id !== clientId ||
          grant.redirect_uri !== (form.get("redirect_uri") || grant.redirect_uri) ||
          !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !constantEquals(sha256(verifier), grant.code_challenge) ||
          (resource && resource !== grant.resource)) {
        throw new OAuthError("invalid_grant", "the code is invalid or expired");
      }
      return sendJson(res, 200, issue(grant, random(16)));
    }
    if (grantType === "refresh_token") {
      const key = sha256(form.get("refresh_token") || "");
      const grant = store.state.refresh[key];
      if (!grant || grant.exp < seconds() || grant.client_id !== clientId) {
        throw new OAuthError("invalid_grant", "the refresh token is invalid or expired");
      }
      if (grant.used) {
        // A rotated token came back: assume it was stolen and end the whole family.
        for (const [k, g] of Object.entries(store.state.refresh)) if (g.family === grant.family) delete store.state.refresh[k];
        store.save();
        throw new OAuthError("invalid_grant", "the refresh token was already used");
      }
      if (!stillAllowed(grant)) {
        delete store.state.refresh[key];
        store.save();
        throw new OAuthError("invalid_grant", "access was withdrawn");
      }
      grant.used = true;
      return sendJson(res, 200, issue(grant, grant.family));
    }
    throw new OAuthError("unsupported_grant_type", "use authorization_code or refresh_token");
  }

  // --- public interface

  // Returns true when the request was an OAuth endpoint and has been answered.
  async function handle(req, res) {
    const url = new URL(req.url, "http://gateway");
    const route = `${req.method} ${url.pathname}`;
    const routes = new Set([
      "GET /.well-known/oauth-protected-resource", "GET /.well-known/oauth-protected-resource/mcp",
      "GET /.well-known/oauth-authorization-server", "POST /register", "GET /authorize", "POST /authorize",
      "GET /oauth/callback", "POST /token",
    ]);
    if (!routes.has(route)) return false;
    const origin = originOf(req);
    if (!origin) { send(res, 400, "unknown host", { "Content-Type": "text/plain" }); return true; }
    try {
      if (route.startsWith("GET /.well-known/oauth-protected-resource")) resourceMetadata(res, origin);
      else if (route === "GET /.well-known/oauth-authorization-server") serverMetadata(res, origin);
      else if (route === "POST /register") await register(req, res);
      else if (route === "GET /authorize") await authorize(req, res, origin, url);
      else if (route === "POST /authorize") await authorizeSubmit(req, res, origin);
      else if (route === "GET /oauth/callback") await callback(req, res, origin, url);
      else if (route === "POST /token") await token(req, res, origin);
    } catch (error) {
      if (res.headersSent) { res.end(); return true; }
      if (error instanceof OAuthError) {
        sendJson(res, error.status, { error: error.code, error_description: error.message });
      } else {
        console.error("[mcps] oauth: internal error");
        sendJson(res, 500, { error: "server_error" });
      }
    }
    return true;
  }

  // For an MCP request: true if it carries a valid access token for this
  // server; otherwise answers 401 with the discovery pointer and returns false.
  function authorize_request(req, res) {
    const origin = originOf(req);
    if (!origin) { send(res, 400, "unknown host", { "Content-Type": "text/plain" }); return false; }
    const header = req.headers.authorization || "";
    if (!/^bearer /i.test(header)) { challenge(res, origin); return false; }
    const grant = access.get(sha256(header.slice(7).trim()));
    const valid = grant && grant.exp >= seconds() && [origin, resourceOf(origin)].includes(grant.resource) && stillAllowed(grant);
    if (!valid) { challenge(res, origin, "invalid_token"); return false; }
    return true;
  }

  return { handle, authorize: authorize_request, config };
}

module.exports = { createOAuth, isPublicAddress, redirectAllowed, validRedirectUri };
