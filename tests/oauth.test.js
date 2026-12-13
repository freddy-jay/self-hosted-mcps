const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { createOAuth, isPublicAddress, redirectAllowed, validRedirectUri } = require('../src/mcps/runtime/oauth.js');

const HOST = 'mcp-time.tail1234.ts.net';
const ORIGIN = `https://${HOST}`;
const RESOURCE = `${ORIGIN}/mcp`;
const SECRET = 's'.repeat(43);
const CLAUDE_CB = 'https://claude.ai/api/mcp/auth_callback';
const CIMD_URL = 'https://claude.ai/oauth/mcp-client-metadata';

function request(method, url, { headers = {}, body = '' } = {}) {
  const req = Readable.from(body ? [Buffer.from(body)] : []);
  Object.assign(req, { method, url, headers: { host: HOST, ...headers } });
  return req;
}

async function call(oauth, method, url, options = {}) {
  const res = {
    status: 0, headers: {}, body: '', headersSent: false,
    writeHead(status, headers = {}) { this.status = status; this.headers = headers; this.headersSent = true; },
    end(body = '') { this.body += body; },
  };
  const handled = await oauth.handle(request(method, url, options), res);
  return { handled, ...res, json() { return JSON.parse(this.body); } };
}

const form = (data) => ({ headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(data).toString() });
const json = (data) => ({ headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
const pkce = () => {
  const verifier = crypto.randomBytes(32).toString('base64url');
  return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') };
};
const cookieOf = (res) => /mcps_oauth=([^;]+)/.exec(res.headers['Set-Cookie'])[1];
const hidden = (res) => /name="request" value="([^"]+)"/.exec(res.body)[1];

function local(extra = {}, deps = {}) {
  return createOAuth({ MCP_OAUTH_PROVIDER: 'local', MCP_TOKEN: SECRET, ...extra }, deps);
}

async function register(oauth, uris = [CLAUDE_CB]) {
  const res = await call(oauth, 'POST', '/register', json({ redirect_uris: uris, client_name: 'Claude' }));
  assert.equal(res.status, 201, res.body);
  return res.json().client_id;
}

async function startAuthorize(oauth, clientId, challenge, extra = {}) {
  const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: CLAUDE_CB,
    code_challenge: challenge, code_challenge_method: 'S256', state: 'st', resource: RESOURCE, ...extra });
  return call(oauth, 'GET', `/authorize?${q}`);
}

// Runs the local sign-in through to a token response.
async function signIn(oauth, clientId = null) {
  clientId = clientId || await register(oauth);
  const { verifier, challenge } = pkce();
  const consent = await startAuthorize(oauth, clientId, challenge);
  assert.equal(consent.status, 200, consent.body);
  const done = await call(oauth, 'POST', '/authorize', {
    ...form({ request: hidden(consent), secret: SECRET }),
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: `mcps_oauth=${cookieOf(consent)}` },
  });
  assert.equal(done.status, 302, done.body);
  const back = new URL(done.headers.Location);
  assert.equal(back.origin + back.pathname, CLAUDE_CB);
  assert.equal(back.searchParams.get('state'), 'st');
  assert.equal(back.searchParams.get('iss'), ORIGIN);
  const token = await call(oauth, 'POST', '/token', form({ grant_type: 'authorization_code', code: back.searchParams.get('code'),
    client_id: clientId, redirect_uri: CLAUDE_CB, code_verifier: verifier, resource: RESOURCE }));
  assert.equal(token.status, 200, token.body);
  return { clientId, tokens: token.json(), code: back.searchParams.get('code'), verifier };
}

function mcpAllowed(oauth, accessToken, host = HOST) {
  const res = { status: 0, headers: {}, writeHead(s, h) { this.status = s; this.headers = h; }, end() {} };
  const ok = oauth.authorize({ headers: { host, authorization: accessToken ? `Bearer ${accessToken}` : undefined } }, res);
  return { ok, res };
}

test('metadata advertises what Claude and ChatGPT need to pick CIMD and PKCE', async () => {
  const oauth = local();
  const prm = (await call(oauth, 'GET', '/.well-known/oauth-protected-resource/mcp')).json();
  assert.equal(prm.resource, RESOURCE);
  assert.deepEqual(prm.authorization_servers, [ORIGIN]);
  const as = (await call(oauth, 'GET', '/.well-known/oauth-authorization-server')).json();
  assert.equal(as.issuer, ORIGIN);
  assert.equal(as.client_id_metadata_document_supported, true);
  assert.deepEqual(as.token_endpoint_auth_methods_supported, ['none']);
  assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
  assert.equal(as.authorization_response_iss_parameter_supported, true);
});

test('an MCP request without a token gets a 401 that points at the metadata', () => {
  const { ok, res } = mcpAllowed(local(), null);
  assert.equal(ok, false);
  assert.equal(res.status, 401);
  assert.match(res.headers['WWW-Authenticate'], /resource_metadata="https:\/\/mcp-time\.tail1234\.ts\.net\/\.well-known\/oauth-protected-resource\/mcp"/);
});

test('hosts outside the tailnet suffix are refused', async () => {
  const oauth = local();
  const res = await call(oauth, 'GET', '/.well-known/oauth-authorization-server', { headers: { host: 'evil.example.com' } });
  assert.equal(res.status, 400);
  assert.equal(mcpAllowed(oauth, 'x', 'evil.example.com').ok, false);
});

test('local sign-in issues tokens that open MCP, bound to this server', async () => {
  const oauth = local();
  const { tokens } = await signIn(oauth);
  assert.equal(tokens.token_type, 'Bearer');
  assert.equal(mcpAllowed(oauth, tokens.access_token).ok, true);
  assert.equal(mcpAllowed(oauth, tokens.access_token, 'mcp-other.tail1234.ts.net').ok, false);
  assert.equal(mcpAllowed(oauth, 'forged').res.status, 401);
  assert.equal(mcpAllowed(oauth, SECRET).ok, false, 'the server secret is not a bearer token');
});

test('codes are single use and need the right PKCE verifier', async () => {
  const oauth = local();
  const { clientId, code, verifier } = await signIn(oauth);
  const again = await call(oauth, 'POST', '/token', form({ grant_type: 'authorization_code', code, client_id: clientId,
    redirect_uri: CLAUDE_CB, code_verifier: verifier }));
  assert.equal(again.status, 400);
  assert.equal(again.json().error, 'invalid_grant');
});

test('a wrong PKCE verifier is refused', async () => {
  const oauth = local();
  const clientId = await register(oauth);
  const { challenge } = pkce();
  const consent = await startAuthorize(oauth, clientId, challenge);
  const done = await call(oauth, 'POST', '/authorize', {
    ...form({ request: hidden(consent), secret: SECRET }),
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: `mcps_oauth=${cookieOf(consent)}` },
  });
  const code = new URL(done.headers.Location).searchParams.get('code');
  const res = await call(oauth, 'POST', '/token', form({ grant_type: 'authorization_code', code, client_id: clientId,
    redirect_uri: CLAUDE_CB, code_verifier: pkce().verifier }));
  assert.equal(res.json().error, 'invalid_grant');
});

test('wrong passwords are limited and a missing CSRF cookie blocks sign-in', async () => {
  const oauth = local();
  const clientId = await register(oauth);
  const consent = await startAuthorize(oauth, clientId, pkce().challenge);
  const id = hidden(consent);
  const csrf = cookieOf(consent);
  const noCookie = await call(oauth, 'POST', '/authorize', form({ request: id, secret: SECRET }));
  assert.equal(noCookie.status, 403);
  for (let i = 0; i < 5; i += 1) {
    const wrong = await call(oauth, 'POST', '/authorize', {
      ...form({ request: id, secret: 'nope' }),
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: `mcps_oauth=${csrf}` },
    });
    assert.equal(wrong.status, 401);
  }
  const locked = await call(oauth, 'POST', '/authorize', {
    ...form({ request: id, secret: SECRET }),
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: `mcps_oauth=${csrf}` },
  });
  assert.equal(locked.status, 429);
});

test('refresh tokens rotate, and a reused one ends the whole family', async () => {
  const oauth = local();
  const { clientId, tokens } = await signIn(oauth);
  const first = await call(oauth, 'POST', '/token', form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId }));
  assert.equal(first.status, 200);
  const rotated = first.json();
  assert.notEqual(rotated.refresh_token, tokens.refresh_token);
  const reuse = await call(oauth, 'POST', '/token', form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId }));
  assert.equal(reuse.json().error, 'invalid_grant');
  const after = await call(oauth, 'POST', '/token', form({ grant_type: 'refresh_token', refresh_token: rotated.refresh_token, client_id: clientId }));
  assert.equal(after.json().error, 'invalid_grant');
});

test('unregistered redirects and missing PKCE never get a code', async () => {
  const oauth = local();
  const clientId = await register(oauth);
  const bad = await startAuthorize(oauth, clientId, pkce().challenge, { redirect_uri: 'https://evil.example/cb' });
  assert.equal(bad.status, 400);
  assert.equal(bad.headers.Location, undefined);
  const plain = await startAuthorize(oauth, clientId, pkce().challenge, { code_challenge_method: 'plain' });
  assert.equal(new URL(plain.headers.Location).searchParams.get('error'), 'invalid_request');
  const other = await startAuthorize(oauth, clientId, pkce().challenge, { resource: 'https://other.example/mcp' });
  assert.equal(new URL(other.headers.Location).searchParams.get('error'), 'invalid_target');
});

test('registration refuses dangerous redirect URIs', async () => {
  const oauth = local();
  for (const uri of ['http://evil.example/cb', 'javascript:alert(1)', 'https://a.example/cb#frag', 'not a url']) {
    const res = await call(oauth, 'POST', '/register', json({ redirect_uris: [uri] }));
    assert.equal(res.status, 400, uri);
  }
});

test('loopback redirects match on any port, as Claude Code needs', () => {
  assert.ok(redirectAllowed(['http://localhost/callback'], 'http://localhost:51234/callback'));
  assert.ok(redirectAllowed(['http://127.0.0.1/callback'], 'http://127.0.0.1:3118/callback'));
  assert.ok(!redirectAllowed(['http://localhost/callback'], 'http://localhost:3118/other'));
  assert.ok(!redirectAllowed(['https://a.example/cb'], 'https://a.example:444/cb'));
  assert.ok(validRedirectUri('cursor://anysphere.cursor-retrieval/oauth/callback'));
});

test('client ID metadata documents are fetched once and validated', async () => {
  let fetches = 0;
  const deps = {
    lookup: async () => [{ address: '160.79.104.10' }],
    fetch: async (url) => {
      fetches += 1;
      assert.equal(url, CIMD_URL);
      return { ok: true, text: async () => JSON.stringify({ client_id: CIMD_URL, client_name: 'Claude', redirect_uris: [CLAUDE_CB], token_endpoint_auth_method: 'none' }) };
    },
  };
  const oauth = local({}, deps);
  const { tokens } = await signIn(oauth, CIMD_URL);
  assert.ok(tokens.access_token);
  await startAuthorize(oauth, CIMD_URL, pkce().challenge);
  assert.equal(fetches, 1);
});

test('client ID URLs that resolve to private or tailnet addresses are not fetched', async () => {
  for (const address of ['127.0.0.1', '10.1.2.3', '100.101.102.103', '169.254.169.254', '::1', 'fd7a:115c:a1e0::1']) {
    let fetched = false;
    const oauth = local({}, { lookup: async () => [{ address }], fetch: async () => { fetched = true; } });
    const res = await startAuthorize(oauth, CIMD_URL, pkce().challenge);
    assert.equal(res.status, 400, address);
    assert.equal(fetched, false, address);
  }
  assert.ok(isPublicAddress('160.79.104.10'));
});

test('oidc and github refuse to start without an allowlist or client', () => {
  assert.throws(() => createOAuth({ MCP_OAUTH_PROVIDER: 'github', MCP_OAUTH_CLIENT_ID: 'a', MCP_OAUTH_CLIENT_SECRET: 'b' }));
  assert.throws(() => createOAuth({ MCP_OAUTH_PROVIDER: 'oidc', MCP_OAUTH_ALLOW: 'a@b.c', MCP_OAUTH_ISSUER: 'https://idp.example' }));
  assert.throws(() => createOAuth({ MCP_OAUTH_PROVIDER: 'local', MCP_TOKEN: '' }));
  assert.throws(() => createOAuth({ MCP_OAUTH_PROVIDER: 'nope' }));
});

// --- upstream providers -------------------------------------------------------

const ISSUER = 'https://accounts.example.com';

function oidcProvider({ email = 'me@example.com', verified = true, nonceOverride = null } = {}) {
  const state = {};
  const fetch = async (url, init = {}) => {
    if (url === `${ISSUER}/.well-known/openid-configuration`) {
      return { ok: true, json: async () => ({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/auth`, token_endpoint: `${ISSUER}/token` }) };
    }
    if (url === `${ISSUER}/token`) {
      const body = new URLSearchParams(init.body);
      state.tokenRequest = body;
      const claims = { iss: ISSUER, aud: 'client-1', sub: 'u-42', exp: Math.floor(Date.now() / 1000) + 300,
        nonce: nonceOverride || state.nonce, email, email_verified: verified };
      const idToken = ['e30', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'sig'].join('.');
      return { ok: true, json: async () => ({ access_token: 'upstream', id_token: idToken }) };
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  return { state, fetch };
}

async function oidcSignIn(oauth, provider) {
  const clientId = await register(oauth);
  const { verifier, challenge } = pkce();
  const consent = await startAuthorize(oauth, clientId, challenge);
  const csrf = cookieOf(consent);
  const go = await call(oauth, 'POST', '/authorize', {
    ...form({ request: hidden(consent) }),
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: `mcps_oauth=${csrf}` },
  });
  assert.equal(go.status, 302, go.body);
  const upstream = new URL(go.headers.Location);
  assert.equal(upstream.origin + upstream.pathname, `${ISSUER}/auth`);
  assert.equal(upstream.searchParams.get('redirect_uri'), `${ORIGIN}/oauth/callback`);
  assert.equal(upstream.searchParams.get('code_challenge_method'), 'S256');
  provider.state.nonce = upstream.searchParams.get('nonce');
  const back = await call(oauth, 'GET', `/oauth/callback?code=up-code&state=${upstream.searchParams.get('state')}`,
    { headers: { cookie: `mcps_oauth=${csrf}` } });
  return { back, clientId, verifier };
}

function oidc(provider, allow = 'me@example.com') {
  return createOAuth({ MCP_OAUTH_PROVIDER: 'oidc', MCP_OAUTH_ISSUER: ISSUER, MCP_OAUTH_CLIENT_ID: 'client-1',
    MCP_OAUTH_CLIENT_SECRET: 'secret-1', MCP_OAUTH_ALLOW: allow }, { fetch: provider.fetch });
}

test('OIDC sign-in admits an allowlisted verified email', async () => {
  const provider = oidcProvider();
  const oauth = oidc(provider);
  const { back, clientId, verifier } = await oidcSignIn(oauth, provider);
  assert.equal(back.status, 302, back.body);
  assert.equal(provider.state.tokenRequest.get('client_secret'), 'secret-1');
  assert.ok(provider.state.tokenRequest.get('code_verifier'));
  const code = new URL(back.headers.Location).searchParams.get('code');
  const token = await call(oauth, 'POST', '/token', form({ grant_type: 'authorization_code', code, client_id: clientId,
    redirect_uri: CLAUDE_CB, code_verifier: verifier }));
  assert.equal(mcpAllowed(oauth, token.json().access_token).ok, true);
});

test('OIDC sign-in refuses other accounts, unverified emails and a wrong nonce', async () => {
  for (const [options, allow] of [[{ email: 'stranger@example.com' }, 'me@example.com'],
    [{ verified: false }, 'me@example.com'], [{ nonceOverride: 'forged' }, 'me@example.com']]) {
    const provider = oidcProvider(options);
    const { back } = await oidcSignIn(oidc(provider, allow), provider);
    assert.ok(back.status === 403 || new URL(back.headers.Location).searchParams.get('error') === 'access_denied', JSON.stringify(options));
    assert.ok(!back.headers.Location || !new URL(back.headers.Location).searchParams.get('code'));
  }
});

test('removing someone from the allowlist ends their tokens', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcps-oauth-'));
  const statePath = path.join(dir, 'state.json');
  const provider = oidcProvider();
  const env = { MCP_OAUTH_PROVIDER: 'oidc', MCP_OAUTH_ISSUER: ISSUER, MCP_OAUTH_CLIENT_ID: 'client-1',
    MCP_OAUTH_CLIENT_SECRET: 'secret-1', MCP_OAUTH_STATE: statePath };
  const oauth = createOAuth({ ...env, MCP_OAUTH_ALLOW: 'me@example.com' }, { fetch: provider.fetch });
  const { back, clientId, verifier } = await oidcSignIn(oauth, provider);
  const code = new URL(back.headers.Location).searchParams.get('code');
  const tokens = (await call(oauth, 'POST', '/token', form({ grant_type: 'authorization_code', code, client_id: clientId,
    redirect_uri: CLAUDE_CB, code_verifier: verifier }))).json();
  assert.ok(!fs.readFileSync(statePath, 'utf8').includes(tokens.refresh_token), 'refresh tokens are stored hashed');
  // The gateway restarts with a new list: the client and refresh token survive, access does not.
  const restarted = createOAuth({ ...env, MCP_OAUTH_ALLOW: 'someone-else@example.com' }, { fetch: provider.fetch });
  const refresh = await call(restarted, 'POST', '/token', form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId }));
  assert.equal(refresh.json().error, 'invalid_grant');
  const kept = createOAuth({ ...env, MCP_OAUTH_ALLOW: 'me@example.com' }, { fetch: provider.fetch });
  assert.equal((await call(kept, 'POST', '/token', form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId }))).status, 400,
    'the refresh token was already withdrawn');
});

test('GitHub sign-in admits an allowlisted login', async () => {
  const fetch = async (url) => {
    if (url === 'https://github.com/login/oauth/access_token') return { ok: true, json: async () => ({ access_token: 'gho_x' }) };
    if (url === 'https://api.github.com/user') return { ok: true, json: async () => ({ login: 'Freddy-Jay' }) };
    throw new Error(url);
  };
  const oauth = createOAuth({ MCP_OAUTH_PROVIDER: 'github', MCP_OAUTH_CLIENT_ID: 'gh-1', MCP_OAUTH_CLIENT_SECRET: 'gh-s', MCP_OAUTH_ALLOW: 'freddy-jay' }, { fetch });
  const clientId = await register(oauth);
  const consent = await startAuthorize(oauth, clientId, pkce().challenge);
  const csrf = cookieOf(consent);
  const go = await call(oauth, 'POST', '/authorize', { ...form({ request: hidden(consent) }),
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: `mcps_oauth=${csrf}` } });
  const upstream = new URL(go.headers.Location);
  assert.equal(upstream.host, 'github.com');
  const back = await call(oauth, 'GET', `/oauth/callback?code=c&state=${upstream.searchParams.get('state')}`, { headers: { cookie: `mcps_oauth=${csrf}` } });
  assert.ok(new URL(back.headers.Location).searchParams.get('code'));
});
