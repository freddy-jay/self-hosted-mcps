const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { createOAuth, isPublicAddress, redirectAllowed, tsidpIdentities, validRedirectUri } = require('../src/mcps/runtime/oauth.js');

const HOST = 'mcp-time.tail1234.ts.net';
const ORIGIN = `https://${HOST}`;
const RESOURCE = `${ORIGIN}/mcp`;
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
const COOKIE = '__Host-mcps_oauth';
const cookieOf = (res) => new RegExp(`^${COOKIE}=([^;]+)`).exec(res.headers['Set-Cookie'])[1];
// What a browser sends when the user submits the consent form on this server.
const submitted = (csrf, extra = {}) => ({ 'content-type': 'application/x-www-form-urlencoded',
  cookie: `${COOKIE}=${csrf}`, 'sec-fetch-site': 'same-origin', ...extra });
const hidden = (res) => /name="request" value="([^"]+)"/.exec(res.body)[1];

// A fake tsidp: discovery, then a token endpoint that returns an ID token
// carrying what tsidp puts in it (no email_verified claim).
const ISSUER = 'https://idp.tail1234.ts.net';

function tsidpProvider({ email = 'me@example.com', verified, nonceOverride = null, extra = {} } = {}) {
  const state = {};
  const fetch = async (url, init = {}) => {
    if (url === `${ISSUER}/.well-known/openid-configuration`) {
      return { ok: true, json: async () => ({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/authorize`, token_endpoint: `${ISSUER}/token` }) };
    }
    if (url === `${ISSUER}/token`) {
      state.tokenRequest = new URLSearchParams(init.body);
      const claims = { iss: ISSUER, aud: 'client-1', sub: 'userid:1234567890', exp: Math.floor(Date.now() / 1000) + 300,
        nonce: nonceOverride || state.nonce, email, ...extra };
      if (verified !== undefined) claims.email_verified = verified;
      const idToken = ['e30', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'sig'].join('.');
      return { ok: true, json: async () => ({ access_token: 'upstream', id_token: idToken }) };
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  return { state, fetch };
}

const TSIDP_ENV = { MCP_OAUTH_ISSUER: ISSUER, MCP_OAUTH_CLIENT_ID: 'client-1', MCP_OAUTH_CLIENT_SECRET: 'secret-1' };

function tsidp({ allow = 'me@example.com', provider = tsidpProvider(), env = {}, deps = {} } = {}) {
  const oauth = createOAuth({ ...TSIDP_ENV, MCP_OAUTH_ALLOW: allow, ...env }, { fetch: provider.fetch, ...deps });
  oauth.provider = provider;
  return oauth;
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

// Consent, then the round trip through tsidp, up to the redirect back to the client.
async function upstreamSignIn(oauth, clientId, challenge) {
  const consent = await startAuthorize(oauth, clientId, challenge);
  assert.equal(consent.status, 200, consent.body);
  const csrf = cookieOf(consent);
  const go = await call(oauth, 'POST', '/authorize', {
    ...form({ request: hidden(consent) }),
    headers: submitted(csrf),
  });
  assert.equal(go.status, 302, go.body);
  const upstream = new URL(go.headers.Location);
  assert.equal(upstream.origin + upstream.pathname, `${ISSUER}/authorize`);
  assert.equal(upstream.searchParams.get('redirect_uri'), `${ORIGIN}/oauth/callback`);
  assert.equal(upstream.searchParams.get('code_challenge_method'), 'S256');
  oauth.provider.state.nonce = upstream.searchParams.get('nonce');
  return call(oauth, 'GET', `/oauth/callback?code=up-code&state=${upstream.searchParams.get('state')}`,
    { headers: { cookie: `${COOKIE}=${csrf}` } });
}

// Runs the whole sign-in through to a token response.
async function signIn(oauth, clientId = null) {
  clientId = clientId || await register(oauth);
  const { verifier, challenge } = pkce();
  const done = await upstreamSignIn(oauth, clientId, challenge);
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
  const oauth = tsidp();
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
  const { ok, res } = mcpAllowed(tsidp(), null);
  assert.equal(ok, false);
  assert.equal(res.status, 401);
  assert.match(res.headers['WWW-Authenticate'], /resource_metadata="https:\/\/mcp-time\.tail1234\.ts\.net\/\.well-known\/oauth-protected-resource\/mcp"/);
});

test('hosts outside the tailnet suffix are refused', async () => {
  const oauth = tsidp();
  const res = await call(oauth, 'GET', '/.well-known/oauth-authorization-server', { headers: { host: 'evil.example.com' } });
  assert.equal(res.status, 400);
  assert.equal(mcpAllowed(oauth, 'x', 'evil.example.com').ok, false);
});


test('tsidp sign-in issues tokens that open MCP, bound to this server', async () => {
  const oauth = tsidp();
  const { tokens } = await signIn(oauth);
  assert.equal(tokens.token_type, 'Bearer');
  assert.equal(oauth.provider.state.tokenRequest.get('client_secret'), 'secret-1');
  assert.ok(oauth.provider.state.tokenRequest.get('code_verifier'));
  assert.equal(mcpAllowed(oauth, tokens.access_token).ok, true);
  assert.equal(mcpAllowed(oauth, tokens.access_token, 'mcp-other.tail1234.ts.net').ok, false);
  assert.equal(mcpAllowed(oauth, 'forged').res.status, 401);
  assert.equal(mcpAllowed(oauth, 'up-code').ok, false, 'the upstream code is not a bearer token');
});

test('codes are single use and need the right PKCE verifier', async () => {
  const oauth = tsidp();
  const { clientId, code, verifier } = await signIn(oauth);
  const again = await call(oauth, 'POST', '/token', form({ grant_type: 'authorization_code', code, client_id: clientId,
    redirect_uri: CLAUDE_CB, code_verifier: verifier }));
  assert.equal(again.status, 400);
  assert.equal(again.json().error, 'invalid_grant');
});


test('a wrong PKCE verifier is refused', async () => {
  const oauth = tsidp();
  const clientId = await register(oauth);
  const done = await upstreamSignIn(oauth, clientId, pkce().challenge);
  const code = new URL(done.headers.Location).searchParams.get('code');
  const res = await call(oauth, 'POST', '/token', form({ grant_type: 'authorization_code', code, client_id: clientId,
    redirect_uri: CLAUDE_CB, code_verifier: pkce().verifier }));
  assert.equal(res.json().error, 'invalid_grant');
});

test('a sign-in that did not start in this browser is blocked', async () => {
  const oauth = tsidp();
  const clientId = await register(oauth);
  const consent = await startAuthorize(oauth, clientId, pkce().challenge);
  const noCookie = await call(oauth, 'POST', '/authorize', form({ request: hidden(consent) }));
  assert.equal(noCookie.status, 403);
  assert.equal(noCookie.headers.Location, undefined);
});

test('refresh tokens rotate, and a reused one ends the whole family', async () => {
  const oauth = tsidp();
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
  const oauth = tsidp();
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
  const oauth = tsidp();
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
  const provider = tsidpProvider();
  const deps = {
    lookup: async () => [{ address: '160.79.104.10' }],
    fetch: async (url, init) => {
      if (url !== CIMD_URL) return provider.fetch(url, init);
      fetches += 1;
      return { ok: true, text: async () => JSON.stringify({ client_id: CIMD_URL, client_name: 'Claude', redirect_uris: [CLAUDE_CB], token_endpoint_auth_method: 'none' }) };
    },
  };
  const oauth = tsidp({ provider, deps });
  const { tokens } = await signIn(oauth, CIMD_URL);
  assert.ok(tokens.access_token);
  await startAuthorize(oauth, CIMD_URL, pkce().challenge);
  assert.equal(fetches, 1);
});

test('client ID URLs that resolve to private or tailnet addresses are not fetched', async () => {
  for (const address of ['127.0.0.1', '10.1.2.3', '100.101.102.103', '169.254.169.254', '::1', 'fd7a:115c:a1e0::1']) {
    let fetched = false;
    const oauth = tsidp({ deps: { lookup: async () => [{ address }], fetch: async () => { fetched = true; } } });
    const res = await startAuthorize(oauth, CIMD_URL, pkce().challenge);
    assert.equal(res.status, 400, address);
    assert.equal(fetched, false, address);
  }
  assert.ok(isPublicAddress('160.79.104.10'));
});


test('sign-in needs a tsidp issuer on the tailnet, a client and an allowlist', () => {
  assert.ok(tsidp().config, 'a tsidp issuer, client and allowlist are enough');
  assert.throws(() => tsidp({ allow: '' }), /MCP_OAUTH_ALLOW/);
  assert.throws(() => tsidp({ env: { MCP_OAUTH_CLIENT_SECRET: '' } }), /CLIENT_SECRET/);
  for (const issuer of ['https://accounts.google.com', 'http://idp.tail1234.ts.net', 'https://idp.tail1234.ts.net/x?y', '']) {
    assert.throws(() => tsidp({ env: { MCP_OAUTH_ISSUER: issuer } }), /MCP_OAUTH_ISSUER/, issuer);
  }
});

test('the GitHub provider and password sign-in are gone', () => {
  assert.throws(() => createOAuth({ MCP_OAUTH_PROVIDER: 'local', MCP_TOKEN: 's'.repeat(43) }), /MCP_OAUTH_ISSUER/);
  assert.throws(() => createOAuth({ MCP_OAUTH_PROVIDER: 'github', MCP_OAUTH_CLIENT_ID: 'a', MCP_OAUTH_CLIENT_SECRET: 'b',
    MCP_OAUTH_ALLOW: 'me' }), /MCP_OAUTH_ISSUER/);
});

test("tsidp's email counts without an email_verified claim", async () => {
  const oauth = tsidp();
  const { tokens } = await signIn(oauth);
  assert.equal(mcpAllowed(oauth, tokens.access_token).ok, true);
});

test('the numeric tsidp user ID can be allowlisted instead of the email', async () => {
  const oauth = tsidp({ allow: 'sub:1234567890', provider: tsidpProvider({ email: 'other@example.com' }) });
  const { tokens } = await signIn(oauth);
  assert.equal(mcpAllowed(oauth, tokens.access_token).ok, true);
});

test('sign-in refuses other accounts, an email marked unverified and a wrong nonce', async () => {
  for (const options of [{ email: 'stranger@example.com' }, { verified: false }, { nonceOverride: 'forged' }]) {
    const oauth = tsidp({ provider: tsidpProvider(options) });
    const back = await upstreamSignIn(oauth, await register(oauth), pkce().challenge);
    assert.ok(back.status === 403 || new URL(back.headers.Location).searchParams.get('error') === 'access_denied', JSON.stringify(options));
    assert.ok(!back.headers.Location || !new URL(back.headers.Location).searchParams.get('code'));
  }
});

test('removing someone from the allowlist ends their tokens', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcps-oauth-'));
  const statePath = path.join(dir, 'state.json');
  const provider = tsidpProvider();
  const oauth = tsidp({ provider, env: { MCP_OAUTH_STATE: statePath } });
  const { clientId, tokens } = await signIn(oauth);
  assert.ok(!fs.readFileSync(statePath, 'utf8').includes(tokens.refresh_token), 'refresh tokens are stored hashed');
  // The gateway restarts with a new list: the client and refresh token survive, access does not.
  const restarted = tsidp({ provider, allow: 'someone-else@example.com', env: { MCP_OAUTH_STATE: statePath } });
  const refresh = await call(restarted, 'POST', '/token', form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId }));
  assert.equal(refresh.json().error, 'invalid_grant');
  const kept = tsidp({ provider, env: { MCP_OAUTH_STATE: statePath } });
  assert.equal((await call(kept, 'POST', '/token', form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId }))).status, 400,
    'the refresh token was already withdrawn');
});

// --- the consent step cannot be driven from another host on the tailnet ---------

async function consentFor(oauth) {
  const consent = await startAuthorize(oauth, await register(oauth), pkce().challenge);
  return { id: hidden(consent), csrf: cookieOf(consent), consent };
}

test('the sign-in cookie is host-only and cannot be set by a sibling host', async () => {
  const { consent } = await consentFor(tsidp());
  const header = consent.headers['Set-Cookie'];
  assert.match(header, /^__Host-mcps_oauth=[^;]+; Path=\/; HttpOnly; Secure; SameSite=Lax/);
  assert.doesNotMatch(header, /Domain=/i);
});

test('a cookie under any other name does not count', async () => {
  const oauth = tsidp();
  const { id, csrf } = await consentFor(oauth);
  // A sibling host can toss `mcps_oauth=...; Domain=<tailnet>.ts.net`, not a __Host- cookie.
  const res = await call(oauth, 'POST', '/authorize', { ...form({ request: id }),
    headers: submitted(csrf, { cookie: `mcps_oauth=${csrf}` }) });
  assert.equal(res.status, 403);
});

test('the consent form is accepted only from this server', async () => {
  for (const [extra, status] of [
    [{}, 302],
    [{ 'sec-fetch-site': 'same-site', origin: 'https://evil.tail1234.ts.net' }, 403],
    [{ 'sec-fetch-site': 'cross-site' }, 403],
    [{ 'sec-fetch-site': undefined, origin: ORIGIN }, 302],
    [{ 'sec-fetch-site': undefined, origin: 'https://evil.tail1234.ts.net' }, 403],
    [{ 'sec-fetch-site': undefined, origin: 'null' }, 403],
    [{ 'sec-fetch-site': undefined }, 403],
  ]) {
    const oauth = tsidp();
    const { id, csrf } = await consentFor(oauth);
    const headers = submitted(csrf, extra);
    for (const key of Object.keys(headers)) if (headers[key] === undefined) delete headers[key];
    const res = await call(oauth, 'POST', '/authorize', { ...form({ request: id }), headers });
    assert.equal(res.status, status, JSON.stringify(extra));
  }
});

test('pages send their origin on a same-origin POST but no referrer elsewhere', async () => {
  const { consent } = await consentFor(tsidp());
  // no-referrer would make browsers send `Origin: null` on the consent POST.
  assert.equal(consent.headers['Referrer-Policy'], 'same-origin');
});

// --- what tsidp's ID token claims become -------------------------------------

const TSIDP_TOKEN = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'tsidp-id-token.json'), 'utf8'));
const IDP_HOST = new URL(TSIDP_TOKEN.issuer).hostname;

for (const { name, claims, identities } of TSIDP_TOKEN.cases) {
  test(`tsidp claims: ${name}`, () => {
    assert.deepEqual(tsidpIdentities(claims, IDP_HOST), identities);
  });
}

test('a sub that is not a tsidp user ID stops sign-in', () => {
  for (const sub of ['1234567890', 'userid:', 'userid:12ab', 'nodeid:5', undefined, 7]) {
    assert.throws(() => tsidpIdentities({ sub, email: 'me@example.com' }, IDP_HOST), /not a tsidp user ID/, String(sub));
  }
});

test('an email marked unverified is not an identity', () => {
  assert.deepEqual(tsidpIdentities({ sub: 'userid:1', email: 'me@example.com', email_verified: false }, IDP_HOST), ['sub:1']);
});

test('a GitHub login is shortened only when the suffix is this tsidp', () => {
  assert.deepEqual(
    tsidpIdentities({ sub: 'userid:1', email: 'me@github.other.tail1234.ts.net' }, IDP_HOST),
    ['sub:1', 'me@github.other.tail1234.ts.net'],
  );
  assert.deepEqual(tsidpIdentities({ sub: 'userid:1', email: 'me@example.com.idp.tail1234.ts.net' }, IDP_HOST),
    ['sub:1', 'me@example.com.idp.tail1234.ts.net']);
});

test('the allowlist matches a GitHub login as Tailscale shows it', async () => {
  const provider = tsidpProvider({ email: 'Me@github.idp.tail1234.ts.net' });
  const oauth = tsidp({ allow: 'me@github', provider });
  const { tokens } = await signIn(oauth);
  assert.ok(mcpAllowed(oauth, tokens.access_token).ok);
});
