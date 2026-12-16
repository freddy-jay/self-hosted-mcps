const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const { EventEmitter } = require('node:events');

const BRIDGE = 'b'.repeat(43);

// Isolate process/network side effects, exercising the actual gateway handler.
function gateway(env = {}) {
  const state = { logs: [], forwarded: [], child: null };
  const http = {
    createServer(handler) {
      state.handler = handler;
      return { listen(port, host, ready) { state.host = host; if (ready) ready(); } };
    },
    request(options) {
      state.forwarded.push(options);
      state.upstream = new EventEmitter();
      state.upstream.destroy = () => { state.upstreamDestroyed = true; };
      return state.upstream;
    },
  };
  const context = {
    __dirname: '/usr/local/lib',
    require(name) {
      if (name === '/usr/local/lib/mcps-oauth.js') return require('../src/mcps/runtime/oauth.js');
      if (name === 'node:http') return http;
      if (name === 'node:child_process') return { spawn(cmd, args, opts) {
        state.child = { cmd, args, opts }; return new EventEmitter();
      } };
      return require(name);
    },
    Buffer,
    process: { env: { MCP_CMD: 'test-server', MCP_TOKEN: 'test-token', MCP_BRIDGE_PATH: BRIDGE, ...env },
      exit(code) { throw new Error(`exit ${code}`); }, on() {}, },
    console: { log(s) { state.logs.push(s); }, error(s) { state.logs.push(s); } },
  };
  vm.runInNewContext(fs.readFileSync('src/mcps/runtime/gateway.js', 'utf8'), context);
  state.request = (url, headers = {}) => {
    const res = Object.assign(new EventEmitter(), { status: 0, headers: {}, writeHead(status, headers = {}) { this.status = status; this.headers = headers; }, end() {} });
    state.response = res;
    state.handler({ url, method: 'POST', headers,
      socket: { remoteAddress: '127.0.0.1', destroy() { state.socketDestroyed = true; } }, pipe() {}, on() {} }, res);
    return res.status;
  };
  return state;
}

test('invalid configured CIDRs fail closed at startup', () => {
  for (const cidr of ['garbage', '10.0.0.0/33', '::/129', '10.0.0.1/abc']) {
    assert.throws(() => gateway({ MCP_ALLOW_CIDRS: cidr }), undefined, cidr);
  }
});

test('silent mode also drops allowlist rejections', () => {
  const g = gateway({ MCP_ALLOW_CIDRS: '192.0.2.0/24', MCP_SILENT: '1' });
  assert.equal(g.request('/mcp'), 0);
  assert.equal(g.socketDestroyed, true);
});
test('client disconnect destroys upstream connection', () => {
  const g = gateway();
  g.request('/mcp', { authorization: 'Bearer test-token' });
  g.response.emit('close');
  assert.equal(g.upstreamDestroyed, true);
});
test('malformed source cannot crash the gateway or match an allowlist', () => {
  const g = gateway({ MCP_ALLOW_CIDRS: '160.79.104.0/21' });
  for (const ip of ['x.y.z.q', '160.79.104.256', ':::::', '::gggg']) {
    assert.equal(g.request('/mcp', { 'x-forwarded-for': ip }), 403);
  }
});
test('rejected requests never log URL credentials or query strings', () => {
  const g = gateway({ MCP_ALLOW_CIDRS: '192.0.2.0/24' });
  g.request('/mcp/test-token?secret=private');
  assert.ok(!g.logs.join('\n').includes('test-token'));
  assert.ok(!g.logs.join('\n').includes('private'));
});
test('credentials are consumed at the gateway, not passed to the MCP process', () => {
  const g = gateway();
  g.request('/mcp/test-token', { authorization: 'Bearer test-token' });
  assert.equal(g.forwarded[0].path, `/${BRIDGE}/mcp`);
  assert.equal(g.forwarded[0].headers.authorization, undefined);
  assert.equal(g.child.opts.env.MCP_TOKEN, undefined);
});
test('public mode refuses startup without a token', () => {
  assert.throws(() => gateway({ MCP_TOKEN: '', MCP_REQUIRE_TOKEN: '1' }));
});
test('valid bearer and URL tokens work; bad tokens and health probes require auth', () => {
  const g = gateway();
  assert.equal(g.request('/mcp'), 401);
  assert.equal(g.request('/healthz'), 401);
  g.request('/mcp', { authorization: 'Bearer test-token' });
  g.request('/mcp/test-token');
  assert.equal(g.forwarded.length, 2);
  assert.equal(g.forwarded[1].path, `/${BRIDGE}/mcp`);
});
test('the bearer scheme is case-insensitive but the token is not', () => {
  const g = gateway();
  g.request('/mcp', { authorization: 'bearer test-token' });
  assert.equal(g.forwarded.length, 1);
  assert.equal(g.request('/mcp', { authorization: 'Bearer TEST-TOKEN' }), 401);
});
test('the trusted rightmost address wins; gateway binds only loopback', () => {
  const g = gateway({ MCP_ALLOW_CIDRS: '192.0.2.0/24' });
  assert.equal(g.request('/mcp', { 'x-forwarded-for': '192.0.2.3, 203.0.113.1' }), 403);
  g.request('/mcp', { 'x-forwarded-for': '203.0.113.1, 192.0.2.3', authorization: 'Bearer test-token' });
  assert.equal(g.forwarded.length, 1);
  assert.equal(g.host, '127.0.0.1');
});
test('idle sessions are kept for a day, set explicitly rather than left to the bridge default', () => {
  const args = gateway().child.args;
  assert.ok(args.includes('--stateful'));
  assert.equal(args[args.indexOf('--sessionTimeout') + 1], String(24 * 60 * 60 * 1000));
});

test('the bridge serves MCP only under its secret path', () => {
  const g = gateway();
  const args = g.child.args;
  assert.equal(args[args.indexOf('--streamableHttpPath') + 1], `/${BRIDGE}/mcp`);
  assert.equal(args[args.indexOf('--port') + 1], '8081');
  assert.equal(g.child.opts.env.MCP_BRIDGE_PATH, undefined);
});
test('tailnet-only servers reach the bridge through the gateway, with the path added', () => {
  const g = gateway({ MCP_TOKEN: '' });
  g.request('/mcp');
  g.request('/mcp?session=1');
  g.request('/healthz');
  g.request('/mcpx');
  assert.deepEqual(g.forwarded.map((o) => o.path),
    [`/${BRIDGE}/mcp`, `/${BRIDGE}/mcp?session=1`, '/healthz', '/mcpx']);
});
test('without a configured path the bridge gets a random one per start', () => {
  const pathOf = (g) => g.child.args[g.child.args.indexOf('--streamableHttpPath') + 1];
  const a = pathOf(gateway({ MCP_BRIDGE_PATH: '' }));
  const b = pathOf(gateway({ MCP_BRIDGE_PATH: '' }));
  assert.match(a, /^\/[A-Za-z0-9_-]{43}\/mcp$/);
  assert.notEqual(a, b);
});
test('an unsafe bridge path is refused at startup', () => {
  for (const bad of ['short', 'x'.repeat(40) + '/../', 'x'.repeat(40) + '?q']) {
    assert.throws(() => gateway({ MCP_BRIDGE_PATH: bad }), undefined, bad);
  }
});

// --- OAuth mode (sign-in through tsidp) -----------------------------------------

const OAUTH_ENV = {
  MCP_AUTH: 'oauth',
  MCP_OAUTH_ISSUER: 'https://idp.tail1234.ts.net',
  MCP_OAUTH_CLIENT_ID: 'client-1',
  MCP_OAUTH_CLIENT_SECRET: 'secret-1',
  MCP_OAUTH_ALLOW: 'me@example.com',
};
const HOSTED = { host: 'mcp-time.tail1234.ts.net' };
const settle = () => new Promise((resolve) => setImmediate(resolve));

test('with OAuth on, the old bearer token no longer opens MCP', async () => {
  const g = gateway(OAUTH_ENV);
  g.request('/mcp', { ...HOSTED, authorization: 'Bearer test-token' });
  await settle();
  assert.equal(g.response.status, 401);
  assert.match(g.response.headers['WWW-Authenticate'], /resource_metadata=/);
  g.request('/mcp/test-token', HOSTED);
  await settle();
  assert.equal(g.response.status, 401);
  assert.equal(g.forwarded.length, 0);
});
test('OAuth settings never reach the MCP process', () => {
  const env = gateway(OAUTH_ENV).child.opts.env;
  for (const key of Object.keys(OAUTH_ENV)) assert.equal(env[key], undefined, key);
});
test('the startup log names the tsidp issuer', () => {
  const g = gateway(OAUTH_ENV);
  assert.ok(g.logs.some((line) => line.includes('(oauth via https://idp.tail1234.ts.net)')), g.logs.join('\n'));
});
