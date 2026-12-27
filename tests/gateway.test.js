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
    require(name) {
      if (name === 'node:http') return http;
      if (name === 'node:child_process') return { spawn(cmd, args, opts) {
        const proc = new EventEmitter();
        proc.stderr = Object.assign(new EventEmitter(), { setEncoding() {} });
        state.child = { cmd, args, opts, proc }; return proc;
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
    const res = Object.assign(new EventEmitter(), { status: 0, writeHead(status) { this.status = status; }, end() {} });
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
test('tailnet requests skip the allowlist but still need the token', () => {
  const g = gateway({ MCP_ALLOW_CIDRS: '192.0.2.0/24' });
  for (const ip of ['100.64.0.1', '100.127.255.254', '::ffff:100.64.0.1', 'fd7a:115c:a1e0::4130:db25']) {
    g.forwarded.length = 0;
    assert.equal(g.request('/mcp', { 'x-forwarded-for': ip }), 401, ip);
    g.request('/mcp', { 'x-forwarded-for': ip, authorization: 'Bearer test-token' });
    assert.equal(g.forwarded.length, 1, ip);
  }
});
test('Funnel and unclear requests stay behind the allowlist', () => {
  const g = gateway({ MCP_ALLOW_CIDRS: '192.0.2.0/24' });
  const authorization = 'Bearer test-token';
  const tailnet = '100.64.0.1';
  for (const headers of [
    { 'x-forwarded-for': '203.0.113.1', 'tailscale-funnel-request': '?1' },
    { 'x-forwarded-for': '203.0.113.1' }, // no Funnel mark, as from an old tailscaled
    { 'x-forwarded-for': tailnet, 'tailscale-funnel-request': '?1' },
    { 'x-forwarded-for': tailnet, 'tailscale-funnel-request': '' },
    { 'x-forwarded-for': `${tailnet}, 203.0.113.1` }, // forged entry on the left
    { 'x-forwarded-for': '100.63.255.255' },
    { 'x-forwarded-for': '100.128.0.0' },
    { 'x-forwarded-for': 'fd7a:115c:a1e1::1' },
    { 'tailscale-user-login': 'me@example.com' },
    {},
  ]) {
    assert.equal(g.request('/mcp', { ...headers, authorization }), 403, JSON.stringify(headers));
  }
  assert.equal(g.forwarded.length, 0);
  g.request('/mcp', { 'x-forwarded-for': '192.0.2.3', 'tailscale-funnel-request': '?1', authorization });
  assert.equal(g.forwarded.length, 1);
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
test('header-only mode refuses the token in the URL but accepts the header', () => {
  const g = gateway({ MCP_TOKEN_HEADER_ONLY: '1' });
  assert.equal(g.request('/mcp/test-token'), 401);
  assert.equal(g.request('/mcp/test-token/'), 401);
  g.request('/mcp', { authorization: 'Bearer test-token' });
  assert.equal(g.forwarded.length, 1);
  assert.equal(g.forwarded[0].path, `/${BRIDGE}/mcp`);
  assert.equal(g.child.opts.env.MCP_TOKEN_HEADER_ONLY, undefined);
  assert.match(g.logs.join('\n'), /bearer required, header only/);
});

// supergateway's JSON log line, as its jsonLogger writes it.
const sgLine = (level, msg, data) => JSON.stringify({ time: '2026-12-16T00:00:00.000Z', level, msg, ...(data ? { data } : {}) });

test('the hosted server stderr and failures reach the log; MCP traffic and the bridge path do not', () => {
  const g = gateway();
  const { args, opts, proc } = g.child;
  assert.equal(args[args.indexOf('--logLevel') + 1], 'info');
  assert.equal(args[args.indexOf('--logFormat') + 1], 'json');
  assert.equal(JSON.stringify(opts.stdio), '["inherit","ignore","pipe"]'); // info lines go to stdout: dropped
  g.logs.length = 0;
  proc.stderr.emit('data', [
    sgLine('error', 'Child stderr: icloud-mail-mcp: set ICLOUD_MAIL_ACCOUNT\nsecond line\n'),
    sgLine('error', 'Child exited: code=1, signal=null'),
    sgLine('error', 'Child process failure:', { name: 'Error', message: 'spawn ENOENT' }),
    sgLine('error', 'Dropped a client message sent before the server connected:', { secret: 'mail body' }),
    sgLine('error', `No API key is set ... /${BRIDGE}/mcp`),
    sgLine('info', `StreamableHttp → Child: {"params":"mail body"} /${BRIDGE}/mcp`),
  ].join('\n') + '\n');
  assert.deepEqual(g.logs, [
    '[server] icloud-mail-mcp: set ICLOUD_MAIL_ACCOUNT',
    '[server] second line',
    '[server] exited: code=1, signal=null',
    '[server] process failure: spawn ENOENT',
  ]);
});

test('server lines split across reads are joined; non-JSON output such as a crash trace is kept', () => {
  const g = gateway();
  const { proc } = g.child;
  g.logs.length = 0;
  const line = sgLine('error', 'Child stderr: boom');
  proc.stderr.emit('data', line.slice(0, 10));
  assert.deepEqual(g.logs, []);
  proc.stderr.emit('data', line.slice(10) + '\nTypeError: crash\n');
  proc.stderr.emit('data', sgLine('error', 'Child exited: code=1, signal=null'));
  proc.stderr.emit('end');
  assert.deepEqual(g.logs, ['[server] boom', 'TypeError: crash', '[server] exited: code=1, signal=null']);
});
