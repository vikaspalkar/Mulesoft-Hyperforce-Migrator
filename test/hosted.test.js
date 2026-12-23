'use strict';
// Hosted mode (ADR-006, Phase 2): startup checks, the request guard, security headers, the session lifecycle (lazy
// creation, limits, expiry, wipe, cancelling a run), what a shared server does not offer, the outbound guard, per-workspace
// redaction, serialisation and the size limits. Demo mode only: nothing here calls a real org.
process.env.MOCK_LATENCY_MS = '0';
process.env.HM_MODE = 'hosted';
process.env.HM_TEST = '1';
process.env.PUBLIC_URL = 'https://hm.example.invalid';
process.env.HM_MAX_WORKSPACES = '60';
process.env.HM_NEW_SESSIONS_PER_IP_HOUR = '3';
process.env.HM_MAX_JAR_MB = '1'; process.env.HM_MAX_WS_JAR_MB = '2'; process.env.HM_MAX_TOTAL_JAR_MB = '3';
process.env.HM_MAX_RUNNING_JOBS = '1';
for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']) delete process.env[k]; // the outbound guard behaves differently behind a proxy: these tests are about the direct case
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const util = require('util');
const { spawnSync } = require('child_process');
const app = require('../server');
const { AnypointClient } = require('../lib/client');
const outbound = require('../lib/outbound');
const hosting = require('../lib/hosting');
const { WorkspaceRegistry, ipKey } = require('../lib/workspace');
const redactMod = require('../lib/auth/redact');
const { hostedBrowser, waitJob } = require('./lib/hosted');
const { deepHas } = require('./lib/deep');

const ROOT = path.join(__dirname, '..');
const cases = [];
const test = (name, fn) => cases.push([name, fn]);
const rnd = () => crypto.randomBytes(16).toString('hex');

(async () => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const port = server.address().port;
  const registry = app.locals.registry;
  const browser = (o) => hostedBrowser(port, o);
  const wsOf = (b) => registry.byId.get(b.sid);
  const demoScan = async (b) => { await b.boot(); await b.call('POST', '/api/demo', { on: true }); const r = await b.call('POST', '/api/inventory'); await waitJob(b, r.json.jobId); return (await b.call('GET', '/api/inventory')).json; };

  /* ---------------- startup ---------------- */
  const child = (env, script = "require('./server')") => spawnSync(process.execPath, ['-e', script], { cwd: ROOT, env: { PATH: process.env.PATH, ...env }, encoding: 'utf8', timeout: 20000 });
  test('startup refuses what would silently be unsafe, and says why', async () => {
    let r = child({ HM_MODE: 'hosted' }); assert.notStrictEqual(r.status, 0); assert.ok(/PUBLIC_URL/.test(r.stderr), 'hosted needs PUBLIC_URL');
    r = child({ HM_MODE: 'hosted', PUBLIC_URL: 'http://hm.example.invalid' }); assert.notStrictEqual(r.status, 0); assert.ok(/PUBLIC_URL/.test(r.stderr), 'and it must be https');
    r = child({ HM_MODE: 'hosted', PUBLIC_URL: 'https://hm.example.invalid/app' }); assert.notStrictEqual(r.status, 0, 'and have no path');
    r = child({ HM_MODE: 'Hosted', PUBLIC_URL: 'https://hm.example.invalid' }); assert.notStrictEqual(r.status, 0); assert.ok(/HM_MODE must be/.test(r.stderr), 'a typo is not a quiet fallback to local');
    r = child({ HOST: '0.0.0.0' }); assert.notStrictEqual(r.status, 0); assert.ok(/HM_ALLOW_REMOTE_LOCAL/.test(r.stderr), 'local mode has no login: not on a network address');
    r = child({ HOST: '0.0.0.0', HM_ALLOW_REMOTE_LOCAL: '1' }); assert.strictEqual(r.status, 0, 'unless the person says they accept that');
    r = child({}); assert.strictEqual(r.status, 0, 'plain local mode starts');
    const probe = "process.stdout.write(String(Boolean(require('./server').locals.registry)))";
    const base = { HM_MODE: 'hosted', PUBLIC_URL: 'https://hm.example.invalid', HM_TEST: '1' };
    const last = (r) => r.stdout.trim().split('\n').pop(); // the server may log a line first
    assert.strictEqual(last(child(base, probe)), 'true', 'test hooks exist when asked for');
    assert.strictEqual(last(child({ ...base, NODE_ENV: 'production' }, probe)), 'false', 'a production server never offers them');
  });

  /* ---------------- request guard and headers ---------------- */
  test('the request guard: Host, HTTPS and same-site writes', async () => {
    const b = browser(); await b.boot();
    assert.strictEqual((await b.raw('GET', '/api/state', undefined, { headers: { Host: 'evil.example.invalid' } })).status, 421, 'another Host');
    const plainGet = await b.raw('GET', '/api/state', undefined, { headers: { 'X-Forwarded-Proto': null } });
    assert.strictEqual(plainGet.status, 308); assert.strictEqual(plainGet.headers.location, 'https://hm.example.invalid/api/state', 'plain http is sent to https');
    assert.strictEqual((await b.raw('POST', '/api/idmap/reset', undefined, { headers: { 'X-Forwarded-Proto': null } })).status, 400, 'a write over plain http is refused');
    assert.strictEqual((await b.raw('POST', '/api/idmap/reset', undefined, { noOrigin: true })).status, 403, 'a write without Origin');
    assert.strictEqual((await b.raw('POST', '/api/idmap/reset', undefined, { headers: { Origin: 'https://evil.example.invalid' } })).status, 403, 'a write from another site');
    assert.strictEqual((await b.raw('POST', '/api/idmap/reset', undefined, { noHeader: true })).status, 403, 'a write without the page\'s custom header');
    assert.strictEqual((await b.raw('POST', '/api/idmap/reset')).status, 200, 'the page\'s own write');
    assert.strictEqual((await b.raw('GET', '/api/state', undefined, { headers: { Origin: 'https://evil.example.invalid' } })).status, 200, 'reads are not writes');
  });

  test('security headers and a policy that matches the page\'s own inline scripts', async () => {
    const b = browser(); const r = await b.raw('GET', '/');
    const h = r.headers; const csp = h['content-security-policy'];
    assert.ok(csp, 'a Content-Security-Policy'); assert.ok(/max-age=\d+/.test(h['strict-transport-security']));
    assert.strictEqual(h['x-content-type-options'], 'nosniff'); assert.strictEqual(h['referrer-policy'], 'no-referrer'); assert.strictEqual(h['x-frame-options'], 'DENY');
    const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
    const inline = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => `'sha256-${crypto.createHash('sha256').update(m[1], 'utf8').digest('base64')}'`);
    assert.ok(inline.length >= 2, 'the page has inline scripts');
    for (const hash of inline) assert.ok(csp.includes(hash), `the policy allows ${hash.slice(0, 20)}…`);
    const scriptSrc = /script-src ([^;]*)/.exec(csp)[1];
    assert.ok(!/unsafe-inline|unsafe-eval/.test(scriptSrc), 'scripts: this origin and the page\'s own hashes only');
    assert.ok(/frame-ancestors 'none'/.test(csp) && /object-src 'none'/.test(csp) && /base-uri 'none'/.test(csp) && /connect-src 'self'/.test(csp));
    // Nothing the policy would block: no inline event handler, javascript: URL or eval in what the browser loads
    const app_js = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
    for (const [name, src] of [['index.html', html.replace(/<script>[\s\S]*?<\/script>/g, '')], ['app.js', app_js], ['mirror.js', fs.readFileSync(path.join(ROOT, 'public', 'mirror.js'), 'utf8')]]) {
      assert.ok(!/\son[a-z]+\s*=\s*["']/.test(src), `${name}: no inline event handler attribute`);
      assert.ok(!/javascript:/i.test(src), `${name}: no javascript: URL`);
      assert.ok(!/\beval\s*\(|new Function\s*\(/.test(src), `${name}: no eval`);
    }
  });

  test('the sign-in callback page has its own policy with a nonce that matches its inline script', async () => {
    const b = browser(); await b.boot();
    const r = await b.raw('GET', '/oauth/callback/target?error=access_denied&error_description=nope');
    const csp = r.headers['content-security-policy']; const nonce = /script-src 'nonce-([^']+)'/.exec(csp || '');
    assert.ok(nonce, csp); assert.ok(r.text.includes(`<script nonce="${nonce[1]}">`), 'its script carries the nonce'); assert.ok(!/<script>/.test(r.text));
    const again = await b.raw('GET', '/oauth/callback/target?error=access_denied'); assert.notStrictEqual(/nonce-([^']+)/.exec(again.headers['content-security-policy'])[1], nonce[1], 'a new nonce each time');
  });

  /* ---------------- lifecycle ---------------- */
  test('a session is made only when the page loads: a 404, a cookie-less script or a stray callback makes none', async () => {
    const before = registry.size; const c = browser();
    for (const [m, u] of [['GET', '/api/nope'], ['GET', '/api/inventory'], ['POST', '/api/demo'], ['GET', '/api/credentials'], ['GET', '/api/jobs/x']]) {
      const r = await c.call(m, u, m === 'POST' ? { on: true } : undefined);
      assert.strictEqual(r.status, 401, `${m} ${u}`); assert.strictEqual(r.json.code, 'session-required'); assert.ok(!r.setCookie.length);
    }
    const cb = await c.raw('GET', '/oauth/callback/target?code=a&state=b'); assert.strictEqual(cb.status, 400); assert.ok(/no session/i.test(cb.text));
    assert.strictEqual(registry.size, before, 'nothing was created');
    assert.strictEqual((await c.call('GET', '/api/howto')).status, 200, 'documentation still needs no session');
  });

  test('new sessions are limited per address', async () => {
    const ip = '10.77.77.7'; const results = [];
    for (let i = 0; i < 4; i++) results.push((await browser({ ip }).call('GET', '/api/state')).status);
    assert.deepStrictEqual(results, [200, 200, 200, 429], 'three an hour from one address (HM_NEW_SESSIONS_PER_IP_HOUR)');
    assert.strictEqual((await browser({ ip: '10.77.77.8' }).call('GET', '/api/state')).status, 200, 'another address is not affected');
  });

  test('an idle or old session ends, the page is told why, and nothing ends under a running job', async () => {
    const idle = browser(); await idle.boot(); const idleSid = idle.sid;
    registry.sweep(Date.now() + 60 * 1000); assert.ok(registry.byId.has(idleSid), 'still there a minute later');
    registry.sweep(Date.now() + registry.idleMs + 1000); assert.ok(!registry.byId.has(idleSid), 'gone after the idle limit');
    const r = await idle.call('GET', '/api/inventory'); assert.strictEqual(r.status, 401); assert.strictEqual(r.json.code, 'session-ended'); assert.strictEqual(r.json.reason, 'idle'); assert.ok(/120 minutes/.test(r.json.error));
    const old = browser(); await old.boot(); const w = wsOf(old); w.lastSeen = Date.now() + 20 * 3600 * 1000;
    registry.sweep(Date.now() + 13 * 3600 * 1000); assert.ok(!registry.byId.has(old.sid), 'gone after the absolute limit even though it was active');
    const r2 = await old.call('GET', '/api/inventory'); assert.strictEqual(r2.json.reason, 'age'); assert.ok(/12 hour/.test(r2.json.error));
    const busy = browser(); await busy.boot(); wsOf(busy).jobs.set('r', { kind: 'migrate', status: 'running', logs: [], results: [] });
    registry.sweep(Date.now() + 100 * 3600 * 1000); assert.ok(registry.byId.has(busy.sid), 'a running job keeps its session');
    wsOf(busy).jobs.delete('r'); registry.sweep(Date.now() + 100 * 3600 * 1000); assert.ok(!registry.byId.has(busy.sid), 'and it ends once the job is done');
    assert.strictEqual((await idle.boot()).status, 200, 'a page load after the end starts a new session');
  });

  test('wiping a session clears the cookie and the old id is refused', async () => {
    const b = browser(); await b.boot(); await b.call('POST', '/api/demo', { on: true }); const oldSid = b.sid; const ws = wsOf(b);
    const r = await b.call('POST', '/api/session/wipe'); assert.strictEqual(r.status, 200); assert.ok(r.setCookie.some((c) => /Max-Age=0/.test(c)));
    assert.ok(!registry.byId.has(oldSid) && ws.disposed);
    const stale = browser(); stale.jar['__Host-hm_sid'] = oldSid;
    const s = await stale.call('GET', '/api/state/../inventory'); assert.strictEqual(s.status, 401); assert.strictEqual(s.json.reason, 'wiped');
    assert.strictEqual((await b.boot()).status, 200, 'the next page load is a fresh session');
    assert.strictEqual((await b.call('GET', '/api/state')).json.demo, false);
  });

  test('wiping during a run stops it at the next item', async () => {
    process.env.MOCK_LATENCY_MS = '15';
    try {
      const b = browser(); const inv = await demoScan(b);
      const ids = inv.items.filter((i) => i.support !== 'advisory').map((i) => i.id);
      const r = await b.call('POST', '/api/migrate', { ids, dryRun: false }); assert.strictEqual(r.status, 200, JSON.stringify(r.json));
      const job = wsOf(b).jobs.get(r.json.jobId);
      for (let i = 0; i < 400 && job.results.length < 3; i++) await new Promise((x) => setTimeout(x, 20));
      assert.ok(job.results.length >= 3 && job.status === 'running', 'the run is under way');
      assert.strictEqual((await b.call('POST', '/api/session/wipe')).status, 200);
      for (let i = 0; i < 500 && job.status === 'running'; i++) await new Promise((x) => setTimeout(x, 20));
      assert.notStrictEqual(job.status, 'running', 'the run ended'); assert.ok(job.cancelled);
      assert.ok(job.results.length < job.total, `it stopped early (${job.results.length} of ${job.total})`);
      assert.ok(job.logs.some((l) => /session was ended/.test(l.msg)), 'and says why');
    } finally { process.env.MOCK_LATENCY_MS = '0'; }
  });

  test('finished jobs are pruned', async () => {
    const b = browser(); await b.boot(); const ws = wsOf(b);
    for (let i = 0; i < 30; i++) { const j = ws.newJob('migrate'); j.status = 'done'; }
    const running = ws.newJob('migrate'); for (let i = 0; i < 5; i++) { const j = ws.newJob('migrate'); j.status = 'done'; }
    const finished = [...ws.jobs.values()].filter((j) => j.status !== 'running');
    assert.ok(finished.length <= 21, `${finished.length} finished jobs kept`); // 20 older ones and the one that has just finished
    assert.ok(ws.jobs.has(running.id), 'a running job is never pruned');
    ws.jobs.delete(running.id); // it would count against the server-wide limit of running jobs for the tests that follow
  });

  /* ---------------- what a shared server doesn't offer ---------------- */
  test('only "Sign in with Anypoint", with PKCE, and only to allowed control planes', async () => {
    const b = browser(); const st = (await b.boot()).json;
    assert.deepStrictEqual(st.hosted, { uptimeHours: st.hosted.uptimeHours, idleMinutes: 120, maxHours: 12, maxJarMb: 1, expiresAt: st.hosted.expiresAt }); assert.ok(st.hosted.expiresAt > Date.now());
    assert.ok(Number.isInteger(st.hosted.uptimeHours) && st.hosted.uptimeHours >= 0, 'how long the server has been up, for the daily-restart note');
    const put = (side, body) => b.call('PUT', `/api/config/${side}`, body);
    assert.strictEqual((await put('source', { authMode: 'service' })).status, 400);
    assert.strictEqual((await put('source', { allowPasswordLogin: true })).status, 400);
    assert.strictEqual((await put('source', { usePkce: false })).status, 400);
    assert.strictEqual((await b.call('POST', '/api/auth/target/password', { username: 'a', password: 'b' })).status, 403);
    assert.strictEqual((await b.call('POST', '/api/demo', { on: true, authMode: 'service' })).status, 400);
    for (const bad of ['https://evil.example.invalid', 'http://anypoint.mulesoft.com', 'https://anypoint.mulesoft.com.evil.invalid', 'https://evilmulesoft.com', 'https://user:pw@anypoint.mulesoft.com', 'https://localhost', 'https://127.0.0.1', 'https://169.254.169.254']) {
      const r = await put('target', { baseUrl: bad }); assert.strictEqual(r.status, 400, bad); assert.ok(/control plane|https/i.test(r.json.error), r.json.error);
    }
    assert.strictEqual((await put('target', { mavenBaseUrl: 'https://maven.evil.example.invalid' })).status, 400, 'the Maven URL too');
    const ok = await put('target', { baseUrl: 'https://eu1.anypoint.mulesoft.com', mavenBaseUrl: 'https://maven.eu1.anypoint.mulesoft.com' }); assert.strictEqual(ok.status, 200, JSON.stringify(ok.json));
    assert.strictEqual(ok.json.config.authMode, 'user'); assert.strictEqual(ok.json.config.usePkce, true); assert.strictEqual(ok.json.config.allowPasswordLogin, false);
    // and again just before a request, for a setting that got past the first check some other way
    const evil = new AnypointClient('source', { baseUrl: 'https://evil.example.invalid', clientId: 'x', clientSecret: rnd(), authMode: 'service' }, { guard: outbound.createGuard({ allowed: ['mulesoft.com'] }) });
    await assert.rejects(evil.request('GET', '/accounts/api/me'), /allowed control planes/);
  });

  /* ---------------- outbound guard ---------------- */
  test('the outbound guard refuses private and internal addresses, however they are written', async () => {
    const no = ['127.0.0.1', '127.8.8.8', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255', '::1', '::', 'fd00::1', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:a9fe:a9fe', 'not an address'];
    const yes = ['8.8.8.8', '172.32.0.1', '100.63.0.1', '2606:4700:4700::1111', '::ffff:8.8.8.8'];
    for (const ip of no) assert.strictEqual(outbound.isPublicAddress(ip), false, ip);
    for (const ip of yes) assert.strictEqual(outbound.isPublicAddress(ip), true, ip);
    const err = await new Promise((resolve) => outbound.guardedLookup('localhost', {}, (e) => resolve(e)));
    assert.strictEqual(err && err.code, 'BLOCKED_ADDRESS');
    const local = http.createServer((q, r) => r.end('internal')).listen(0, '127.0.0.1'); await new Promise((r) => local.once('listening', r));
    try {
      const { fetch: ufetch } = require('undici');
      await assert.rejects(ufetch(`http://localhost:${local.address().port}/`, { dispatcher: outbound.createGuard({}).agent() }), (e) => /not allowed/.test(String((e.cause && e.cause.message) || e.message)) && !/127\.0\.0\.1/.test(String((e.cause && e.cause.message) || e.message)), 'a connection to an internal address is refused, without saying what the name resolved to');
      // an address written as an IP is not looked up at all: it is judged when connecting (decimal, hex and bracketed forms become one before that)
      const ag = outbound.createGuard({}).agent();
      for (const u of [`http://127.0.0.1:${local.address().port}/`, `http://2130706433:${local.address().port}/`, `http://0x7f.1:${local.address().port}/`, 'http://[::1]:18999/', 'http://[::ffff:7f00:1]:18999/', 'http://10.1.2.3:18999/', 'http://169.254.169.254/']) {
        await assert.rejects(ufetch(u, { dispatcher: ag }), (e) => /not allowed/.test(String((e.cause && e.cause.message) || e.message)), u);
      }
    } finally { local.close(); }
    const g = outbound.createGuard({ allowed: ['Example.com', '*.mulesoft.com'] });
    assert.ok(g.hostOk('example.com') && g.hostOk('a.b.example.com') && g.hostOk('anypoint.mulesoft.com') && g.hostOk('mulesoft.com'));
    assert.ok(!g.hostOk('badexample.com') && !g.hostOk('example.com.evil.invalid') && !g.hostOk('') && !g.hostOk(undefined));
  });

  /* ---------------- redaction and serialisation ---------------- */
  test('what one session registers for masking cannot be probed or abused by another', async () => {
    const A = browser(); const B = browser(); await A.boot(); await B.boot();
    const X = rnd(); const Y = rnd();
    await A.call('PUT', '/api/config/target', { adminClientSecret: X });
    await B.call('PUT', '/api/config/target', { clientSecret: Y });
    const cb = (b, v) => b.raw('GET', `/oauth/callback/target?error=access_denied&error_description=${encodeURIComponent(v)}`);
    assert.ok(!(await cb(A, X)).text.includes(X), 'A\'s own secret is masked for A');
    assert.ok((await cb(B, X)).text.includes(X), 'B can not learn whether A registered it: it comes back as typed');
    assert.ok((await cb(A, Y)).text.includes(Y), 'a word B registered is not masked in A\'s messages');
    assert.ok(!(await cb(B, Y)).text.includes(Y), 'but it is in B\'s own');
  });

  test('a full run leaks no registered secret into any response, and a session is never dumped by accident', async () => {
    const b = browser(); const seen = [];
    const call = async (...a) => { const r = await b.call(...a); seen.push(r.text); return r; };
    await b.boot(); await call('POST', '/api/demo', { on: true });
    const r = await call('POST', '/api/inventory'); await waitJob(b, r.json.jobId);
    const inv = (await call('GET', '/api/inventory')).json; const ids = inv.items.filter((i) => i.support !== 'advisory').map((i) => i.id);
    const m = await call('POST', '/api/migrate', { ids, dryRun: false }); const job = await waitJob(b, m.json.jobId); seen.push(JSON.stringify(job));
    for (const u of ['/api/export/report', '/api/export/idmap', '/api/export/inventory', '/api/credentials', '/api/state', '/api/kits/list']) await call('GET', u);
    const ws = wsOf(b);
    const secrets = [ws.config.source.adminClientSecret, ws.config.target.adminClientSecret, ws.admin.source._access, ws.admin.source._refresh, ws.admin.target._access, ws.admin.target._refresh].filter((s) => typeof s === 'string' && s.length >= 8);
    assert.ok(secrets.length >= 4, 'there are secrets to look for');
    for (const s of secrets) assert.ok(!seen.some((t) => t.includes(s)), 'no response carries a registered secret');
    // never dumped by accident
    for (const dump of [JSON.stringify(ws), util.inspect(ws, { depth: 8 }), JSON.stringify(ws.admin.target), util.inspect(ws.admin.target, { depth: 8 }), JSON.stringify(ws.client('target')), util.inspect(ws.client('target'), { depth: 8 }), String(util.format('%o', ws))]) {
      for (const s of secrets) assert.ok(!dump.includes(s), 'a dump of the workspace, a session or a client holds no secret');
    }
    // and the search helper really sees what is there (a positive control, hidden fields included)
    assert.ok(deepHas(ws, secrets[0]) || deepHas(ws, secrets[2]), 'the secrets ARE in memory: that is the design');
    const planted = rnd(); const o = {}; Object.defineProperty(o, 'hidden', { value: new Map([['k', [planted]]]), enumerable: false });
    assert.ok(deepHas(o, planted), 'deepHas finds a secret in a hidden field, a Map and an array'); assert.ok(!deepHas(o, rnd()));
  });

  /* ---------------- limits ---------------- */
  test('size limits: JSON bodies, one jar, a session\'s jars and the server\'s jars', async () => {
    const A = browser(); const B = browser();
    const big = `{"a":"${'x'.repeat(3 * 1024 * 1024)}"}`; // the JSON limit is 2 MB
    await A.boot();
    // A server that refuses a large body early may answer 413 or reset the connection first: either way it was refused, and not applied
    const r = await A.call('POST', '/api/idmap/import', big).catch((e) => ({ status: 'reset', json: { error: `too large (${e.code})` } }));
    assert.ok(r.status === 413 || r.status === 'reset', `the body was refused (${r.status})`);
    assert.ok(Object.values((await A.call('GET', '/api/state')).json.idmap).every((n) => n === 0), 'and nothing was stored'); assert.ok(/too large/.test(r.json.error));
    const bad = await A.call('POST', '/api/idmap/import', '{not json'); assert.strictEqual(bad.status, 400); assert.ok(/not valid JSON/.test(bad.json.error));
    await demoScan(A); await demoScan(B);
    const planIds = async (b) => { await b.call('POST', '/api/redeploy/prepare'); return (await b.call('GET', '/api/redeploy/plans')).json.plans.map((p) => p.id); };
    const upload = (b, id, bytes) => b.raw('POST', `/api/redeploy/plans/${encodeURIComponent(id)}/artifact?name=a.jar`, Buffer.alloc(bytes, 1), { headers: { 'Content-Type': 'application/octet-stream' } });
    // A jar that should be refused is declared (Content-Length) with only a few bytes sent: the gate judges the declared size, and a client
    // that sent the whole body would race the server closing the connection
    const refused = (b, id, declared) => b.raw('POST', `/api/redeploy/plans/${encodeURIComponent(id)}/artifact?name=a.jar`, Buffer.alloc(10, 1), { headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(declared) } });
    const a = await planIds(A); const b2 = await planIds(B); const KB = 1024;
    assert.ok(a.length >= 4 && b2.length >= 2, 'the demo has apps to redeploy');
    const tooBig = await refused(A, a[0], 1100 * KB); assert.strictEqual(tooBig.status, 413, 'one jar over the file limit (1 MB here)');
    assert.ok(!wsOf(A).redeploy.artifacts.has(a[0]), 'and not kept');
    assert.strictEqual((await upload(A, a[0], 900 * KB)).status, 200); assert.strictEqual((await upload(A, a[1], 900 * KB)).status, 200);
    assert.strictEqual((await upload(A, a[0], 950 * KB)).status, 200, 'replacing a jar counts the new size, not both');
    const over = await refused(A, a[2], 900 * KB); assert.strictEqual(over.status, 413); assert.ok(/per session/.test(over.json.error), 'a session is limited to 2 MB here');
    assert.strictEqual((await upload(B, b2[0], 900 * KB)).status, 200, 'another session has its own allowance');
    const total = await refused(B, b2[1], 900 * KB); assert.strictEqual(total.status, 413); assert.ok(/server is holding/.test(total.json.error), 'and the server as a whole is limited to 3 MB here');
  });

  test('a run is refused while the server runs as many as it should, and a second scan in one session is refused', async () => {
    const A = browser(); const B = browser();
    await demoScan(A); await demoScan(B);
    const real = browser(); await real.boot(); // not in demo mode: its run would use the server's connection to the platform
    wsOf(real).jobs.set('held', { kind: 'migrate', status: 'running', logs: [], results: [] });
    const r = await B.call('POST', '/api/inventory'); assert.strictEqual(r.status, 503); assert.ok(/as many jobs/.test(r.json.error));
    wsOf(real).jobs.set('held', { kind: 'migrate', status: 'running', pause: { resolve: () => {} }, logs: [], results: [] });
    assert.strictEqual(registry.runningJobs(), 0, 'a run waiting for a decision takes no slot');
    wsOf(A).jobs.set('demo', { kind: 'migrate', status: 'running', logs: [], results: [] });
    assert.strictEqual(registry.runningJobs(), 0, 'and neither does a demo run, which makes no outside call'); wsOf(A).jobs.delete('demo');
    wsOf(real).jobs.delete('held');
    wsOf(B).jobs.set('scan', { kind: 'inventory', status: 'running', logs: [], results: [] });
    assert.strictEqual((await B.call('POST', '/api/inventory')).status, 409, 'one scan at a time per session');
    wsOf(B).jobs.delete('scan');
    assert.strictEqual((await B.call('POST', '/api/inventory')).status, 200, 'and it works again once the others are done');
  });

  /* ---------------- findings of the Phase 2 audit ---------------- */
  test('a run waiting for a decision does not keep a session alive', async () => {
    const b = browser(); await b.boot(); const ws = wsOf(b); let stopped = null;
    const waiting = ws.newJob('migrate'); waiting.pause = { reason: 'scopes', resolve: (a) => { stopped = a; } };
    assert.ok(!ws.active(), 'a waiting run is not running');
    registry.sweep(Date.now() + registry.idleMs + 1000);
    assert.ok(!registry.byId.has(b.sid), 'so the idle limit applies'); assert.strictEqual(stopped, 'stop', 'and the waiting run is let go, not left hanging');
  });

  test('a download is checked before the token is sent, and an address written as an IP is refused', async () => {
    const guard = outbound.createGuard({ allowed: ['mulesoft.com'] });
    const evil = new AnypointClient('source', { baseUrl: 'https://evil.example.invalid', clientId: 'x', clientSecret: rnd(), authMode: 'service' }, { guard });
    await assert.rejects(evil.download('https://evil.example.invalid/file'), /allowed control planes/, 'the token never goes to a host that is not allowed');
    const ok = new AnypointClient('source', { baseUrl: 'https://anypoint.mulesoft.com', clientId: 'x', clientSecret: rnd(), authMode: 'service' }, { guard });
    for (const u of ['https://127.0.0.1:18999/x', 'https://[::1]:18999/x', 'https://localhost:18999/x', 'https://10.0.0.5/x', 'https://169.254.169.254/latest']) {
      await assert.rejects(ok.download(u), /not allowed/, `${u} is not fetched (this process uses the guarded dispatcher)`);
    }
    process.env.HTTPS_PROXY = 'http://proxy.example.invalid:3128';
    try { await assert.rejects(ok.download('https://cdn.example.invalid/x'), /allowed control planes/, 'behind a proxy, which resolves addresses itself, a download may only come from an allowed host'); } finally { delete process.env.HTTPS_PROXY; }
    assert.strictEqual(guard.proxied, false);
  });

  test('"demo" cannot be used to slip a control-plane address past the allowlist', async () => {
    const b = browser(); await b.boot();
    assert.strictEqual((await b.call('PUT', '/api/config/target', { mock: true, baseUrl: 'https://evil.example.invalid' })).status, 200, 'a demo setting is never contacted');
    const r = await b.call('PUT', '/api/config/target', { mock: false }); assert.strictEqual(r.status, 400, 'but turning demo off judges the address that would be used'); assert.ok(/allowed control planes/.test(r.json.error));
    assert.strictEqual((await b.call('PUT', '/api/config/target', { mock: false, baseUrl: 'https://eu1.anypoint.mulesoft.com' })).status, 200);
    assert.strictEqual((await b.call('PUT', '/api/config/target', { adminClientSecret: 'x'.repeat(9000) })).status, 400, 'a settings value has a length limit');
  });

  test('registered redaction values are bounded', async () => {
    const scope = redactMod.createScope(); const first = rnd();
    redactMod.register(first, scope); for (let i = 0; i < 600; i++) redactMod.register(rnd(), scope);
    assert.ok(scope.known.size <= 500 && !scope.known.has(first), 'the oldest go first');
    const huge = 'h'.repeat(9000); redactMod.register(huge, scope); assert.ok(!scope.known.has(huge), 'a value longer than any secret is not kept');
  });

  test('one address can\'t hold more than its share of sessions, and an IPv6 address counts by its /64', async () => {
    assert.strictEqual(ipKey('::ffff:10.1.2.3'), '10.1.2.3'); assert.strictEqual(ipKey('10.1.2.3'), '10.1.2.3');
    assert.strictEqual(ipKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd'), ipKey('2001:db8:1:2::9')); assert.notStrictEqual(ipKey('2001:db8:1:2::1'), ipKey('2001:db8:1:3::1'));
    const reg = new WorkspaceRegistry({ hosted: true, settings: { maxSessionsPerIp: 2, newSessionsPerIpPerHour: 100, maxWorkspaces: 50 } });
    assert.ok(reg.create('2001:db8:1:2::1').ws && reg.create('2001:db8:1:2:ffff::2').ws, 'two from one /64');
    assert.strictEqual(reg.create('2001:db8:1:2:1234::3').error, 'rate', 'the third, from another address in it, is refused');
    assert.ok(reg.create('2001:db8:1:3::1').ws, 'another network is not affected');
    for (const id of [...reg.byId.keys()]) reg.delete(id);
    assert.ok(reg.create('2001:db8:1:2::1').ws, 'and a place frees up when a session ends');
  });

  test('an upload that cannot fit is refused before it is read, one at a time per session', async () => {
    const b = browser(); await demoScan(b); await b.call('POST', '/api/redeploy/prepare');
    const id = (await b.call('GET', '/api/redeploy/plans')).json.plans[0].id; const url = `/api/redeploy/plans/${encodeURIComponent(id)}/artifact?name=a.jar`; const OCT = { 'Content-Type': 'application/octet-stream' }; // as the page sends a jar
    const small = await b.raw('POST', url, Buffer.alloc(10, 1), { headers: { ...OCT, 'Content-Length': String(5 * 1024 * 1024) } });
    assert.strictEqual(small.status, 413, 'the declared size is judged first'); assert.ok(/at most 1 MB/.test(small.json.error));
    // No declared size (a chunked body): sent on a raw socket, because Node's HTTP client resets the connection when a server answers before it has finished sending
    const reply = await new Promise((resolve) => {
      const sock = require('net').connect(port, '127.0.0.1'); let out = '';
      sock.on('data', (d) => { out += d; if (/\r\n\r\n/.test(out)) { sock.destroy(); resolve(out); } }); sock.on('error', () => resolve(out)); sock.on('close', () => resolve(out));
      const cookie = Object.entries(b.jar).map(([k, v]) => `${k}=${v}`).join('; ');
      sock.write(`POST ${url} HTTP/1.1\r\nHost: hm.example.invalid\r\nX-Forwarded-Proto: https\r\nOrigin: https://hm.example.invalid\r\nX-HM-Request: 1\r\nContent-Type: application/octet-stream\r\nCookie: ${cookie}\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n`);
    });
    assert.ok(/^HTTP\/1\.1 411 /.test(reply), `no size, no upload (got: ${reply.slice(0, 40)})`);
    wsOf(b).uploading = true; assert.strictEqual((await b.raw('POST', url, Buffer.alloc(10, 1), { headers: OCT })).status, 409, 'one at a time'); wsOf(b).uploading = false;
    assert.strictEqual((await b.raw('POST', url, Buffer.alloc(10, 1), { headers: OCT })).status, 200, 'and a small one goes through');
    assert.strictEqual(wsOf(b).uploading, false, 'the gate lets go');
  });

  test('a rejected async handler gives an error response, not a dead server', async () => {
    const script = `const app = require('./server'); app.get('/boom', async () => { throw new Error('boom'); });
      const s = app.listen(0, '127.0.0.1', async () => { const base = 'http://127.0.0.1:' + s.address().port;
        const a = await fetch(base + '/boom'); const b = await fetch(base + '/api/capabilities');
        process.stdout.write(a.status + ' ' + b.status); s.close(); process.exit(0); });`;
    const r = child({}, script); assert.strictEqual(r.stdout, '500 200', r.stderr.slice(0, 300));
  });

  test('HM_ALLOWED_HOSTS: another name for the same server is accepted by the Host check only, and a refused Host is logged safely', async () => {
    const cfg = hosting.hostedSettings({ PUBLIC_URL: 'https://hm.example.invalid', HM_ALLOWED_HOSTS: 'Gateway.Example.invalid, other.example.invalid:8443' });
    assert.deepStrictEqual(cfg.aliasHosts, ['gateway.example.invalid', 'other.example.invalid:8443']); assert.strictEqual(cfg.publicUrl, 'https://hm.example.invalid', 'everything else stays tied to PUBLIC_URL');
    const lines = []; let clock = 1000000; const guard = hosting.hostedGuard(cfg, { log: (m) => lines.push(m), now: () => clock });
    const run = (headers, method = 'GET') => { const out = {}; const res = { status(c) { out.status = c; return this; }, type() { return this; }, send(x) { out.body = x; return this; }, json(x) { out.body = x; return this; }, redirect(c, u) { out.status = c; out.location = u; return this; } }; let nexted = false; guard({ headers, method, secure: true, originalUrl: '/', }, res, () => { nexted = true; }); return { ...out, nexted }; };
    assert.ok(run({ host: 'gateway.example.invalid' }).nexted, 'an alias passes the Host check');
    assert.ok(run({ host: 'hm.example.invalid' }).nexted); assert.strictEqual(lines.length, 0, 'nothing is logged for an accepted host');
    // A write through an alias still needs PUBLIC_URL as its Origin
    assert.strictEqual(run({ host: 'gateway.example.invalid', origin: 'https://gateway.example.invalid', 'x-hm-request': '1' }, 'POST').status, 403, 'an alias is not an accepted Origin');
    assert.ok(run({ host: 'gateway.example.invalid', origin: 'https://hm.example.invalid', 'x-hm-request': '1' }, 'POST').nexted);
    assert.strictEqual(run({ host: 'evil.example.invalid' }).status, 421);
    assert.strictEqual(run({ host: 'evil.example.invalid\r\nfake log line', 'x-forwarded-host': 'x'.repeat(500) }).status, 421, 'a second refusal inside a minute');
    assert.strictEqual(lines.length, 1, 'one line a minute at most'); assert.ok(/Host="evil\.example\.invalid"/.test(lines[0]) && /HM_ALLOWED_HOSTS/.test(lines[0]));
    clock += 61000; run({ host: 'evil2.example.invalid\r\nfake log line: ok', 'x-forwarded-host': 'x'.repeat(500) });
    assert.strictEqual(lines.length, 2); assert.ok(!/[\r\n]/.test(lines[1]), 'no new line can be planted'); assert.ok(lines[1].length < 400, 'a long value is cut'); assert.ok(/1 more since the last line/.test(lines[1]));
    for (const bad of ['*.example.invalid', 'https://x.example.invalid', 'x.example.invalid/path', '10.0.0.1', 'localhost', 'a b.example.invalid', 'a.invalid,b.invalid,c.invalid,d.invalid,e.invalid,f.invalid']) {
      assert.throws(() => hosting.hostedSettings({ PUBLIC_URL: 'https://hm.example.invalid', HM_ALLOWED_HOSTS: bad }), /HM_ALLOWED_HOSTS/, `refused: ${bad}`);
    }
    assert.deepStrictEqual(hosting.hostedSettings({ PUBLIC_URL: 'https://hm.example.invalid' }).aliasHosts, [], 'nothing by default');
  });

  test('short of memory: a session in progress carries on and can wipe, new work is refused, rollback and restart are not, and it recovers', async () => {
    const b = browser(); await b.boot(); await b.call('POST', '/api/demo', { on: true });
    const real = process.memoryUsage;
    process.memoryUsage = Object.assign(() => ({ ...real(), rss: 1e15 }), real); // the process looks enormous
    try {
      assert.strictEqual((await b.call('GET', '/api/state')).status, 200, 'a session already there carries on');
      assert.strictEqual((await browser().raw('GET', '/api/state')).status, 503, 'no new session');
      assert.strictEqual((await b.call('POST', '/api/inventory')).status, 503, 'no new scan');
      assert.strictEqual((await b.call('POST', '/api/cutover/run', { action: 'cutover', ids: [] })).status, 503, 'no new cutover');
      for (const action of ['rollback', 'restart']) {
        const r = await b.call('POST', '/api/cutover/run', { action, ids: [], dryRun: false });
        assert.strictEqual(r.status, 400, `${action} is not refused for memory (it reaches its own check): ${r.status}`); assert.ok(/Select at least one/.test(r.json.error));
      }
      assert.strictEqual((await b.call('POST', '/api/session/wipe')).status, 200, 'wiping frees memory, so it must work');
    } finally { process.memoryUsage = real; }
    const c = browser(); assert.strictEqual((await c.raw('GET', '/api/state')).status, 200, 'once memory is back to normal, a new session starts');
  });

  test('the memory guard counts bodies still being read, and says where its limit came from', async () => {
    const runtime = require('../lib/runtime');
    const g = runtime.memoryGuard({ limitMb: 1000, percent: 50 });
    assert.strictEqual(g.source, 'HM_MEMORY_LIMIT_MB'); assert.ok(!g.pressure()); assert.ok(g.pressure(600 * 1048576), 'a 600 MB upload on its way counts');
    assert.ok(!g.pressure(-5) && !g.pressure(NaN), 'nonsense does not count');
    assert.ok(['the container', 'the machine'].includes(runtime.memoryGuard().source));
  });

  test('a signal-time create is answered as "restarting", not as a server error', async () => {
    const reg = app.locals.registry; const was = reg.draining;
    reg.draining = true;
    try { const r = await browser().raw('GET', '/api/state'); assert.strictEqual(r.status, 503); assert.strictEqual(r.json.draining, true); assert.strictEqual(r.headers['cache-control'], 'no-store'); } finally { reg.draining = was; }
  });

  console.log('HOSTED  Startup, guard, lifecycle, restrictions, outbound guard, redaction, limits');
  let failed = 0;
  for (const [name, fn] of cases) {
    try { await fn(); console.log(`  ok    ${name}`); } catch (e) { failed++; console.log(`  FAIL  ${name}\n        ${String(e.message).split('\n')[0]}`); if (process.env.VERBOSE) console.log(e.stack); }
  }
  server.close();
  void hosting;
  if (failed) { console.log('HOSTED FAILED'); process.exit(1); }
  console.log('Hosted checks passed ✔');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
