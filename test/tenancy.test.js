'use strict';
// Tenancy (ADR-006): in hosted mode every browser session gets its own workspace. Two sessions on one server must not
// see, change or continue anything of each other's: settings, scan, jobs, credentials, ID map, demo orgs, sign-ins.
// Demo mode only: nothing here calls a real org. The sessions are two cookie jars against the real server, through the
// hosted request guard (test/lib/hosted.js).
process.env.MOCK_LATENCY_MS = '0';
process.env.HM_MODE = 'hosted';
process.env.HM_TEST = '1';
process.env.PUBLIC_URL = 'https://hm.example.invalid';
process.env.HM_MAX_WORKSPACES = '8';
// A value in the operator's environment must never prefill a visitor's settings (random, so no secret is a literal here)
const OPERATOR_SECRET = require('crypto').randomBytes(16).toString('hex');
process.env.SRC_ORG_ID = 'ORG_ID_SOURCE'; process.env.SRC_CLIENT_ID = 'operator-client'; process.env.SRC_CLIENT_SECRET = OPERATOR_SECRET;
const assert = require('assert');
const fs = require('fs');
const app = require('../server');
const engine = require('../lib/engine');
const mockMod = require('../lib/mock');
const { redact, register, setTtl } = require('../lib/auth/redact');
const { hostedBrowser, waitJob } = require('./lib/hosted');

const cases = [];
const test = (name, fn) => cases.push([name, fn]);

(async () => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const port = server.address().port;
  const registry = app.locals.registry;
  const browser = () => hostedBrowser(port);
  const wsOf = (b) => registry.byId.get(b.sid);
  const scan = async (b) => { const r = await b.call('POST', '/api/inventory'); await waitJob(b, r.json.jobId); return (await b.call('GET', '/api/inventory')).json; };

  test('public pages create no session; the page load sets a random __Host- cookie (HttpOnly, SameSite=Lax, Secure) that selects the same workspace', async () => {
    const a = browser();
    const r1 = await a.call('GET', '/api/capabilities'); const r2 = await a.call('GET', '/api/howto');
    assert.ok(r1.status === 200 && r2.status === 200 && !r1.setCookie.length && !r2.setCookie.length && registry.size === 0, 'documentation needs no workspace');
    const r3 = await a.boot();
    assert.strictEqual(r3.setCookie.length, 1);
    assert.ok(/^__Host-hm_sid=[A-Za-z0-9_-]{43};/.test(r3.setCookie[0]), 'a 256-bit random id');
    assert.ok(/HttpOnly/.test(r3.setCookie[0]) && /SameSite=Lax/.test(r3.setCookie[0]) && /Path=\//.test(r3.setCookie[0]) && /; Secure/.test(r3.setCookie[0]) && !/Domain=/i.test(r3.setCookie[0]), '__Host- needs Secure, Path=/ and no Domain');
    assert.strictEqual(r3.headers['cache-control'], 'no-store');
    const sid = a.sid; await a.call('GET', '/api/state');
    assert.strictEqual(a.sid, sid); assert.strictEqual(registry.size, 1, 'the cookie finds its workspace again');
    assert.ok(!app.locals.testState, 'the default workspace is not exposed in hosted mode');
  });

  test('the operator\'s environment never prefills a visitor\'s settings', async () => {
    const b = browser(); const st = (await b.boot()).json;
    assert.strictEqual(st.config.source.orgId, ''); assert.strictEqual(st.config.source.clientId, ''); assert.strictEqual(st.config.source.hasSecret, false);
    assert.ok(!JSON.stringify(st).includes(OPERATOR_SECRET));
  });

  const A = browser(); const B = browser();
  let invA; let migA;

  test('two sessions work side by side: A scans and migrates in demo mode, B sees none of it', async () => {
    await A.boot(); await B.boot();
    await A.call('POST', '/api/demo', { on: true }); invA = await scan(A);
    assert.ok(invA.items.length > 50);
    const bs = (await B.call('GET', '/api/state')).json;
    assert.strictEqual(bs.demo, false); assert.strictEqual(bs.inventory, null); assert.strictEqual(bs.status.source, null);
    assert.strictEqual((await B.call('GET', '/api/inventory')).status, 404, 'B has no scan');
    assert.notStrictEqual(A.sid, B.sid);
    const ids = invA.items.filter((i) => i.support !== 'advisory').map((i) => i.id);
    const r = await A.call('POST', '/api/migrate', { ids, dryRun: false, includeDeps: true }); assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    migA = r.json.jobId; const job = await waitJob(A, migA); assert.ok(['done', 'failed'].includes(job.status));
    assert.ok(job.results.some((x) => x.status === 'created'), 'A really migrated');
  });

  test('jobs belong to their workspace: B can neither read nor continue A\'s job', async () => {
    assert.strictEqual((await A.call('GET', `/api/jobs/${migA}`)).status, 200);
    assert.strictEqual((await B.call('GET', `/api/jobs/${migA}`)).status, 404);
    assert.strictEqual((await B.call('POST', `/api/jobs/${migA}/continue`, { action: 'stop' })).status, 404);
    wsOf(A).jobs.set('held', { kind: 'migrate', status: 'running', logs: [], results: [] });
    assert.ok(wsOf(A).busy() && !wsOf(B).busy(), 'one run at a time per workspace, not per server'); wsOf(A).jobs.delete('held');
  });

  test('new credentials are A\'s alone: B lists none and cannot reveal them; A reveals once', async () => {
    const list = (await A.call('GET', '/api/credentials')).json; assert.ok(list.length > 0, 'the migration created credentials');
    assert.deepStrictEqual((await B.call('GET', '/api/credentials')).json, []);
    assert.strictEqual((await B.call('POST', `/api/credentials/${list[0].id}/reveal`)).status, 410, 'B cannot reveal A\'s secret');
    assert.strictEqual((await A.call('POST', `/api/credentials/${list[0].id}/reveal`)).status, 200);
    assert.strictEqual((await A.call('POST', `/api/credentials/${list[0].id}/reveal`)).status, 410, 'and A only once');
    assert.strictEqual((await B.call('GET', '/api/kits')).status, 404, 'B has no runtime kits');
  });

  test('the ID map is per workspace and never written to disk in hosted mode', async () => {
    const f = engine.idmapStore.file; const before = fs.existsSync(f) ? fs.statSync(f).mtimeMs : null;
    const a = (await A.call('GET', '/api/state')).json.idmap; const b = (await B.call('GET', '/api/state')).json.idmap;
    assert.ok(a.bg > 0 && a.env > 0, 'A\'s map has entries'); assert.ok(Object.values(b).every((n) => n === 0), 'B\'s is empty');
    await B.call('POST', '/api/idmap/reset');
    assert.strictEqual((await A.call('GET', '/api/state')).json.idmap.bg, a.bg, 'B resetting its map leaves A\'s alone');
    await B.call('POST', '/api/idmap/import', { bg: { x: 'y' } }); assert.strictEqual((await A.call('GET', '/api/state')).json.idmap.bg, a.bg);
    assert.strictEqual(wsOf(A).idmap.file, null); assert.strictEqual(wsOf(B).idmap.file, null);
    assert.strictEqual(fs.existsSync(f) ? fs.statSync(f).mtimeMs : null, before, 'the saved ID map file is untouched');
    assert.ok(wsOf(A).idmap !== engine.idmapStore && wsOf(A).idmap !== wsOf(B).idmap);
  });

  test('demo orgs are per workspace: A\'s migration changed A\'s target and nobody else\'s', async () => {
    await B.call('POST', '/api/demo', { on: true });
    assert.ok(wsOf(A).mock !== wsOf(B).mock && wsOf(A).mock !== mockMod && wsOf(B).mock !== mockMod, 'three separate simulated org pairs');
    const orgs = (w) => Object.keys(w.mock.state('target').orgs).length;
    assert.ok(orgs(wsOf(A)) > orgs(wsOf(B)), 'A\'s target has the business groups A created; B\'s is still the seed');
    const invB = await scan(B); assert.strictEqual(invB.items.length, invA.items.length, 'B scans a fresh copy of the demo source');
    assert.ok(Object.keys(mockMod.state('target').orgs).length <= orgs(wsOf(B)), 'the default (local) demo orgs are untouched too');
  });

  test('a sign-in can only be completed by the workspace that started it', async () => {
    // In the demo both orgs are signed in at once; sign out of the target, then start the browser flow in A
    await A.call('POST', '/api/demo', { on: true }); await B.call('POST', '/api/demo', { on: true });
    await A.call('DELETE', '/api/auth/target'); await B.call('DELETE', '/api/auth/target');
    const started = (await A.call('POST', '/api/auth/target/start')).json; assert.ok(started.authorizeUrl, JSON.stringify(started));
    assert.strictEqual(started.redirectUri, 'https://hm.example.invalid/oauth/callback/target', 'the redirect URI is PUBLIC_URL\'s, not a port on this computer');
    const path = (u) => { const x = new URL(u); return x.pathname + x.search; };
    const refused = await B.raw('GET', path(started.authorizeUrl));
    assert.strictEqual(refused.status, 400, 'B cannot use A\'s sign-in request on the consent page');
    const consent = await A.raw('GET', path(started.authorizeUrl));
    assert.strictEqual(consent.status, 302); const back = path(consent.headers.location);
    const replay = await B.raw('GET', back);
    assert.strictEqual(replay.status, 400); assert.ok(/invalid, expired or was already used/.test(replay.text), 'A\'s code and state are useless in B\'s session');
    const nobody = browser(); await nobody.boot(); const stranger = await nobody.raw('GET', back); assert.strictEqual(stranger.status, 400, 'and in a session of its own');
    assert.strictEqual((await A.call('GET', '/api/state')).json.admin.target.status, 'none', 'A\'s sign-in is still unused');
    const done = await A.raw('GET', back); assert.strictEqual(done.status, 200);
    assert.strictEqual((await A.call('GET', '/api/state')).json.admin.target.status, 'active');
    assert.strictEqual((await B.call('GET', '/api/state')).json.admin.target.status, 'none', 'B is not signed in');
  });

  test('no response of B mentions anything of A', async () => {
    const seen = JSON.stringify([(await B.call('GET', '/api/state')).json, (await B.call('GET', '/api/credentials')).json, (await B.call('GET', '/api/redeploy/plans')).json, (await B.call('GET', '/api/cutover/apps')).json]);
    for (const c of (await A.call('GET', '/api/credentials')).json) assert.ok(!seen.includes(c.id));
    assert.ok(!seen.includes(A.sid) && !seen.includes(migA));
  });

  test('an id the server did not issue is never adopted (no session fixation by a planted cookie)', async () => {
    const planted = 'A'.repeat(43);
    for (const cookie of [`__Host-hm_sid=${planted}`, '__Host-hm_sid=', '__Host-hm_sid=%00%ff', 'x=1; __Host-hm_sid=short; y=2', `__Host-hm_sid=${'B'.repeat(5000)}`]) {
      const full = registry.size >= registry.max; // decided before the request, which may itself fill the last place
      const c = browser();
      const res = await c.raw('GET', '/api/state', undefined, { headers: { Cookie: cookie } });
      assert.strictEqual(res.status, full ? 503 : 200, cookie.slice(0, 30));
      if (res.status === 200) { const id = /__Host-hm_sid=([^;]*)/.exec(res.setCookie[0] || ''); assert.ok(id && id[1] !== planted && !cookie.includes(id[1]) && id[1].length === 43, 'a fresh server-chosen id'); }
    }
    assert.ok(!registry.byId.has(planted));
  });

  test('redeploy plans, secrets and uploads of one workspace are not reachable from another', async () => {
    const r = await B.call('GET', '/api/redeploy/plans'); assert.deepStrictEqual(r.json.plans, []);
    assert.strictEqual((await B.call('PUT', '/api/redeploy/plans/ch1App:x:y', { secrets: { k: 'v' } })).status, 404);
    assert.strictEqual((await B.call('POST', '/api/redeploy/run', { ids: ['ch1App:x:y'] })).status >= 400, true);
    assert.strictEqual((await B.call('GET', '/api/redeploy/script')).status, 400);
  });

  test('a capacity cap answers 503 instead of growing without limit', async () => {
    while (registry.size < registry.max) await browser().boot();
    const r = await browser().call('GET', '/api/state'); assert.strictEqual(r.status, 503); assert.strictEqual(registry.size, registry.max);
    assert.strictEqual((await A.call('GET', '/api/state')).status, 200, 'sessions that exist keep working');
  });

  test('deleting a workspace wipes it: its cookie is then refused, and a page load gets a new, empty session', async () => {
    const old = wsOf(A); const oldSid = A.sid;
    registry.delete(oldSid, 'wiped');
    assert.strictEqual(old.credentials.size, 0); assert.strictEqual(old.jobs.size, 0); assert.strictEqual(old.inventory, null);
    assert.ok(!old.admin.target.usable() && !old.admin.source.usable()); assert.ok(Object.values(old.idmap.counts()).every((n) => n === 0));
    assert.ok(old.disposed && !old.config.source.clientSecret && !old.config.target.clientSecret && !old.config.target.adminClientSecret, 'the settings\' secrets go with the workspace');
    const refused = await A.call('GET', '/api/inventory'); assert.strictEqual(refused.status, 401); assert.strictEqual(refused.json.code, 'session-ended');
    const r = await A.boot(); assert.notStrictEqual(A.sid, oldSid, 'a new session id was issued'); assert.strictEqual(r.json.demo, false); assert.strictEqual(r.json.inventory, null);
  });

  test('the redactor forgets shared values after the age limit, in hosted mode only', async () => {
    const v1 = `old-${require('crypto').randomBytes(8).toString('hex')}`; const v2 = `new-${require('crypto').randomBytes(8).toString('hex')}`;
    const real = Date.now; setTtl(1000);
    try {
      register(v1, null); assert.ok(!redact(`x ${v1} y`, null).includes(v1), 'masked while registered');
      Date.now = () => real() + 5 * 60 * 1000; register(v2, null); // later than the age limit and the sweep interval
      assert.ok(redact(`x ${v1} y`, null).includes(v1), 'swept after the age limit'); assert.ok(!redact(`x ${v2} y`, null).includes(v2), 'a fresh value stays masked');
    } finally { Date.now = real; setTtl(0); }
    register(v1, null); Date.now = () => real() + 365 * 24 * 3600 * 1000; register(v2, null); Date.now = real;
    assert.ok(!redact(`x ${v1} y`, null).includes(v1), 'with no age limit (local mode) nothing is ever forgotten');
  });

  console.log('TENANCY  Two browser sessions, one server');
  let failed = 0;
  for (const [name, fn] of cases) {
    try { await fn(); console.log(`  ok    ${name}`); } catch (e) { failed++; console.log(`  FAIL  ${name}\n        ${String(e.message).split('\n')[0]}`); if (process.env.VERBOSE) console.log(e.stack); }
  }
  server.close();
  if (failed) { console.log('TENANCY FAILED'); process.exit(1); }
  console.log('Tenancy checks passed ✔');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
