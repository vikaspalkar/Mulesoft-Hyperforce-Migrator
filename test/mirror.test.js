'use strict';
// Saved work (ADR-006, Phase 3, lib/mirror.js): the server signs copies of a session's non-secret state, takes back only what it
// signed, checks them against the organizations connected, and never lets a secret into one. Demo mode only.
process.env.MOCK_LATENCY_MS = '0';
process.env.HM_MODE = 'hosted';
process.env.HM_TEST = '1';
process.env.PUBLIC_URL = 'https://hm.example.invalid';
process.env.HM_MAX_WORKSPACES = '40';
process.env.HM_NEW_SESSIONS_PER_IP_HOUR = '50';
process.env.HM_RESTORE_MAX_MB = '1';
const KEY = require('crypto').randomBytes(24).toString('hex'); // 48 characters, random: no secret is a literal here
process.env.HM_MIRROR_KEY = KEY;
for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']) delete process.env[k];
const assert = require('assert');
const crypto = require('crypto');
const path = require('path');
const { spawnSync } = require('child_process');
const app = require('../server');
const { createMirror, canon } = require('../lib/mirror');
const { hostedBrowser, waitJob } = require('./lib/hosted');

const ROOT = path.join(__dirname, '..');
const DEPLOY = 'https://hm.example.invalid';
const cases = [];
const test = (name, fn) => cases.push([name, fn]);
const sealed = (body, key = KEY) => ({ ...body, sig: crypto.createHmac('sha256', key).update(canon(body)).digest('base64url') });
const item = (o = {}) => ({ id: 'bg:1', type: 'businessGroup', name: 'Retail', location: 'Acme', summary: '', support: 'auto', capability: 'org', deps: [], meta: { id: '1' }, ...o });
const scanBody = (items, extra = {}) => ({ v: 1, kind: 'scan', deployment: DEPLOY, savedAt: 1, orgs: { source: 'ORG_ID_SOURCE' }, data: { items, warnings: [], coverage: {}, adminSkipped: [], takenAt: 5, orgId: 'ORG_ID_SOURCE' }, ...extra });

(async () => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const port = server.address().port;
  const registry = app.locals.registry;
  const browser = () => hostedBrowser(port);
  const wsOf = (b) => registry.byId.get(b.sid);
  const m = createMirror({ key: KEY, deployment: DEPLOY });
  const refused = (fn, re) => assert.throws(fn, (e) => e.status === 400 && re.test(e.message), String(re));

  /* ---------------- the envelope ---------------- */
  test('a signed copy round-trips; the same data always signs the same', async () => {
    const e = m.seal('idmap', { orgs: { source: 'A', target: 'B' }, data: { bg: { x: 'y' }, env: {} } });
    assert.deepStrictEqual(Object.keys(e).sort(), ['data', 'deployment', 'kind', 'orgs', 'savedAt', 'sig', 'v']);
    assert.deepStrictEqual(m.open(e).data.bg, { x: 'y' });
    assert.strictEqual(canon({ b: 1, a: [2, { d: 1, c: 2 }] }), canon({ a: [2, { c: 2, d: 1 }], b: 1 }), 'key order does not matter');
    const again = JSON.parse(JSON.stringify(e)); assert.deepStrictEqual(m.open(again).orgs, { source: 'A', target: 'B' }, 'and it survives being stored as text');
  });

  test('a copy that was changed, forged, from another server or key, or malformed is refused', async () => {
    const e = m.seal('idmap', { orgs: { source: 'A', target: 'B' }, data: { bg: { x: 'y' } } });
    const change = (f) => { const c = JSON.parse(JSON.stringify(e)); f(c); return c; };
    for (const [label, c] of [['an ID', change((x) => { x.data.bg.x = 'z'; })], ['an added entry', change((x) => { x.data.env.k = 'v'; })], ['the time', change((x) => { x.savedAt += 1; })], ['the organizations', change((x) => { x.orgs.target = 'C'; })], ['the kind', change((x) => { x.kind = 'run'; })], ['the server', change((x) => { x.deployment = 'https://other.example.invalid'; })]]) {
      refused(() => m.open(c), /not made by this server|another server|understands/, label);
    }
    refused(() => createMirror({ key: crypto.randomBytes(24).toString('hex'), deployment: DEPLOY }).open(e), /not made by this server/);
    refused(() => createMirror({ key: KEY, deployment: 'https://other.example.invalid' }).open(e), /not made by this server|another server/);
    for (const junk of [null, 'x', [], {}, { v: 2 }, { ...e, v: 2 }, { ...e, sig: 5 }, { ...e, sig: 'short' }, { ...e, sig: '' }, { ...e, kind: 'other' }]) refused(() => m.open(junk), /saved copy/);
    assert.throws(() => createMirror({ key: 'short', deployment: DEPLOY }), /32 characters/);
  });

  test('what is inside is checked even when the signature is good', async () => {
    const ok = [item()];
    assert.strictEqual(m.open(sealed(scanBody(ok))).data.items.length, 1);
    refused(() => m.open(sealed(scanBody([item({ type: 'nonsense' })]))), /unknown type/);
    refused(() => m.open(sealed(scanBody([item(), item()]))), /repeats an id/);
    refused(() => m.open(sealed(scanBody([item({ name: 'x'.repeat(5000) })]))), /not valid/);
    refused(() => m.open(sealed(scanBody([item({ meta: { a: { b: { c: { d: { e: { f: { g: 1 } } } } } } } })]))), /nested too deeply/);
    refused(() => m.open(sealed(scanBody([item({ meta: { n: Infinity } })]))), /not finite|not valid/);
    refused(() => m.open(sealed(scanBody([item({ meta: { clientSecret: 'x' } })]))), /named like a secret/);
    refused(() => m.open(sealed(scanBody([item({ meta: { nested: { accessToken: 'x' } } })]))), /named like a secret/);
    refused(() => m.open(sealed(scanBody(Array.from({ length: 20001 }, (_, i) => item({ id: `bg:${i}` }))))), /too many items/);
    refused(() => m.open(sealed(scanBody([item({ deps: 'bg:1' })]))), /dependencies/);
    const dropped = m.open(sealed(scanBody([item({ extra: 'dropped', password: 'x' })]))).data.items[0]; assert.ok(!('extra' in dropped) && !('password' in dropped), 'unknown item fields are dropped');
    const idmap = (data) => sealed({ v: 1, kind: 'idmap', deployment: DEPLOY, savedAt: 1, orgs: { source: 'A', target: 'B' }, data });
    assert.deepStrictEqual(m.open(idmap({ bg: { a: 'DRYRUN:bg:x', b: 'real' } })).data.bg, { b: 'real' }, 'a dry run\'s placeholder is never restored');
    refused(() => m.open(idmap({ nothing: {} })), /unknown part/); refused(() => m.open(idmap({ bg: { a: 5 } })), /not valid/); refused(() => m.open(idmap([])), /not valid/);
    refused(() => m.open(sealed({ v: 1, kind: 'run', deployment: DEPLOY, savedAt: 1, orgs: { source: 'A', target: 'B' }, data: { at: 1, results: [{ type: 'nonsense' }] } })), /not valid/);
    refused(() => m.open(sealed({ v: 1, kind: 'scan', deployment: DEPLOY, savedAt: 1, data: { items: [] } })), /no organization/);
  });

  test('a copy with a secret-looking field can\'t even be made', async () => {
    assert.throws(() => m.seal('scan', { orgs: { source: 'A' }, data: { items: [item({ meta: { apiKey: 'x' } })], orgId: 'A' } }), (e) => /named like a secret/.test(e.message));
    assert.throws(() => m.seal('nonsense', { orgs: {}, data: {} }), /Unknown kind/);
  });

  test('keys that set a prototype, identifiers that would climb out of a path, other spellings of a signature and weak keys are refused', async () => {
    const withMeta = (meta) => sealed(scanBody([item({ meta })]));
    refused(() => m.open(withMeta(JSON.parse('{"__proto__": {"bgId": "attacker"}}'))), /not allowed/); // parsed, so __proto__ is a real own key
    refused(() => m.open(withMeta({ nested: JSON.parse('{"constructor": {"x": 1}}') })), /not allowed/);
    refused(() => m.open(sealed({ v: 1, kind: 'idmap', deployment: DEPLOY, savedAt: 1, orgs: { source: 'A', target: 'B' }, data: { bg: JSON.parse('{"__proto__": "x"}') } })), /not valid/);
    for (const bad of ['../x', 'a/b', 'a?b', 'a#b', 'a%2e%2e', 'a\\b', 'a\u0000b', 'x:..:y']) {
      refused(() => m.open(sealed(scanBody([item({ id: `bg:${bad}`, meta: { id: '1' } })]))), /not a valid identifier/);
      refused(() => m.open(withMeta({ bgId: bad })), /not a valid identifier/);
    }
    assert.ok(m.open(withMeta({ bgId: 'a1b2-c3', assetId: 'my.asset_v2', version: '1.0.0-rc1+b2', domain: 'my-app' })), 'ordinary identifiers pass');
    for (const key of ['cookie', 'sessionId', 'bearerValue', 'signingKey', 'encryptionKey', 'accessKey', 'pwd', 'jwt', 'otp']) refused(() => m.open(withMeta({ [key]: 'x' })), /named like a secret/);
    assert.ok(m.open(withMeta({ endpointUri: 'https://x', domain: 'd', queueId: 'q1.fifo' })), 'and ordinary names pass');
    const e = m.seal('idmap', { orgs: { source: 'A', target: 'B' }, data: { bg: { x: 'y' } } });
    for (const respelled of [`${e.sig}=`, `${e.sig}==`, e.sig.replace(/-/g, '+').replace(/_/g, '/') + '=']) { if (respelled !== e.sig) refused(() => m.open({ ...e, sig: respelled }), /not made by this server/); }
    for (const weak of ['a'.repeat(40), 'abababababababababababababababababab', '1234567812345678123456781234567812345678']) assert.throws(() => createMirror({ key: weak, deployment: DEPLOY }), /look random/);
    assert.ok(createMirror({ key: crypto.randomBytes(24).toString('hex'), deployment: DEPLOY }));
  });

  /* ---------------- through the server ---------------- */
  const SRC = 'DEMO-US-ROOT';
  let envScan; let envIdmap; let envRun; let secrets;
  test('a scan, an ID map and a run are signed by the server; no secret is in any of them', async () => {
    const a = browser(); await a.boot(); await a.call('POST', '/api/demo', { on: true });
    const r = await a.call('POST', '/api/inventory'); await waitJob(a, r.json.jobId);
    const inv = (await a.call('GET', '/api/inventory')).json; const ids = inv.items.filter((i) => i.support !== 'advisory').map((i) => i.id);
    const mj = await a.call('POST', '/api/migrate', { ids, dryRun: false }); await waitJob(a, mj.json.jobId);
    const st = (await a.call('GET', '/api/state')).json;
    assert.ok(st.mirror.enabled && st.mirror.scan.count === inv.items.length && st.mirror.idmapTotal > 0 && st.mirror.run.at, JSON.stringify(st.mirror));
    envScan = (await a.call('GET', '/api/mirror/scan')).json; envIdmap = (await a.call('GET', '/api/mirror/idmap')).json; envRun = (await a.call('GET', '/api/mirror/run')).json;
    for (const [k, e] of [['scan', envScan], ['idmap', envIdmap], ['run', envRun]]) { assert.strictEqual(e.kind, k); assert.strictEqual(e.deployment, DEPLOY); assert.ok(m.open(e), `${k} verifies with the server's key`); }
    assert.strictEqual(envScan.data.orgId, SRC); assert.deepStrictEqual(envIdmap.orgs, { source: SRC, target: 'DEMO-HF-ROOT' });
    const ws = wsOf(a);
    secrets = [ws.config.source.adminClientSecret, ws.config.target.adminClientSecret, ws.admin.source._access, ws.admin.source._refresh, ws.admin.target._access, ws.admin.target._refresh].filter((s) => typeof s === 'string' && s.length >= 8);
    assert.ok(secrets.length >= 4);
    const text = JSON.stringify([envScan, envIdmap, envRun]);
    for (const s of secrets) assert.ok(!text.includes(s), 'no registered secret or token in a saved copy');
    assert.ok(!text.includes(a.sid), 'and not the session id');
    assert.strictEqual((await a.call('GET', '/api/mirror/other')).status, 404);
    assert.strictEqual((await browser().call('GET', '/api/mirror/scan')).status, 401, 'a session is needed to ask');
  });

  const reconnected = async () => { const b = browser(); await b.boot(); await b.call('POST', '/api/demo', { on: true }); return b; }; // a new session, orgs connected again (demo: the same organizations)
  test('after the session is gone: restore the scan, the ID map and the run, then plan and migrate from them', async () => {
    const b = await reconnected(); const st0 = (await b.call('GET', '/api/state')).json;
    assert.strictEqual(st0.inventory, null); assert.strictEqual(st0.idmapTotal, undefined);
    const r = await b.call('POST', '/api/restore', { envelopes: [envScan, envIdmap, envRun] }); assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.deepStrictEqual(r.json.restored.map((x) => x.kind), ['scan', 'idmap', 'run']);
    const st = (await b.call('GET', '/api/state')).json; assert.strictEqual(st.inventory.count, envScan.data.items.length); assert.ok(st.idmap.bg > 0 && st.mirror.run);
    const inv = (await b.call('GET', '/api/inventory')).json; assert.strictEqual(inv.items.length, envScan.data.items.length, 'the page lists the restored scan');
    const ids = inv.items.filter((i) => i.support !== 'advisory').map((i) => i.id);
    const p = await b.call('POST', '/api/plan', { ids }); assert.strictEqual(p.status, 200, JSON.stringify(p.json)); assert.ok(p.json.total >= ids.length);
    const dry = await b.call('POST', '/api/migrate', { ids, dryRun: true }); const dj = await waitJob(b, dry.json.jobId); assert.ok(dj.results.length > 0 && !dj.results.some((x) => x.status === 'failed'), 'a dry run from the restored scan');
    const real = await b.call('POST', '/api/migrate', { ids, dryRun: false }); const rj = await waitJob(b, real.json.jobId); assert.ok(rj.results.some((x) => x.status === 'created'), 'and a real run');
    assert.strictEqual((await b.call('GET', '/api/export/report')).status, 200, 'the report is there');
  });

  test('a copy is restored only for someone signed in to its organization, and the organizations must match', async () => {
    // Typing an org ID is not enough: at a shared computer, anyone could read it off the screen and restore the scan (names, emails)
    const b = browser(); await b.boot();
    let r = await b.call('POST', '/api/restore', { envelopes: [envScan] }); assert.strictEqual(r.status, 409); assert.ok(/Sign in to the US cloud org first/.test(r.json.error));
    await b.call('PUT', '/api/config/source', { orgId: SRC }); await b.call('PUT', '/api/config/target', { orgId: 'DEMO-HF-ROOT' });
    r = await b.call('POST', '/api/restore', { envelopes: [envScan] }); assert.strictEqual(r.status, 409); assert.ok(/Sign in to the US cloud org first/.test(r.json.error), 'the right org ID typed in, but not signed in');
    r = await b.call('POST', '/api/restore', { envelopes: [envIdmap] }); assert.strictEqual(r.status, 409);
    // signed in (the demo signs in as its organization administrator), but the copy is of another organization
    const d = await reconnected();
    const other = (body) => sealed(body); // signed by the same key, so only the organization check can refuse it
    r = await d.call('POST', '/api/restore', { envelopes: [other(scanBody([item()], { orgs: { source: 'ORG_ID_OTHER' }, data: { items: [item()], warnings: [], coverage: {}, adminSkipped: [], takenAt: Date.now(), orgId: 'ORG_ID_OTHER' } }))] });
    assert.strictEqual(r.status, 409); assert.ok(/another organization than the US cloud org you are signed in to/.test(r.json.error), r.json.error);
    const pair = (target) => other({ v: 1, kind: 'idmap', deployment: DEPLOY, savedAt: 1, orgs: { source: SRC, target }, data: { bg: { a: 'b' } } });
    r = await d.call('POST', '/api/restore', { envelopes: [pair('ORG_ID_OTHER')] }); assert.strictEqual(r.status, 409); assert.ok(/Hyperforce region org you are signed in to/.test(r.json.error), r.json.error);
    assert.strictEqual((await d.call('POST', '/api/restore', { envelopes: [pair('DEMO-HF-ROOT')] })).status, 200, 'the right pair, signed in, is accepted');
    assert.strictEqual((await d.call('GET', '/api/state')).json.inventory, null, 'and nothing was applied by the refusals');
  });

  test('a scan only works for the organization it was taken from, and an empty org field does not switch that off', async () => {
    const b = await reconnected();
    assert.strictEqual((await b.call('POST', '/api/restore', { envelopes: [envScan] })).status, 200);
    const ids = (await b.call('GET', '/api/inventory')).json.items.slice(0, 3).map((i) => i.id);
    assert.strictEqual((await b.call('POST', '/api/plan', { ids })).status, 200);
    for (const org of ['ORG_ID_OTHER', '']) {
      wsOf(b).config.source.orgId = org;
      for (const [m2, u, body] of [['POST', '/api/plan', { ids }], ['POST', '/api/migrate', { ids, dryRun: true }], ['POST', '/api/redeploy/prepare']]) {
        const r = await b.call(m2, u, body); assert.strictEqual(r.status, 409, `${u} with the org "${org}"`); assert.ok(/another organization/.test(r.json.error), u);
      }
    }
  });

  test('restore stays out of the way of a run, takes one at a time, and is cheap to refuse', async () => {
    const b = await reconnected();
    wsOf(b).jobs.set('r', { kind: 'migrate', status: 'running', logs: [], results: [] });
    let r = await b.call('POST', '/api/restore', { envelopes: [envScan] }); assert.strictEqual(r.status, 409); assert.ok(/run is in progress/.test(r.json.error));
    wsOf(b).jobs.delete('r'); wsOf(b).restoring = true;
    r = await b.call('POST', '/api/restore', { envelopes: [envScan] }); assert.strictEqual(r.status, 409); assert.ok(/already in progress/.test(r.json.error));
    wsOf(b).restoring = false;
    assert.strictEqual((await b.call('POST', '/api/restore', { envelopes: [envScan] })).status, 200); assert.strictEqual(wsOf(b).restoring, false, 'the one-at-a-time flag is released');
    const again = await b.call('POST', '/api/restore', { envelopes: [envScan], replace: 'false' }); assert.strictEqual(again.status, 409, 'a string is not a yes to replacing'); assert.strictEqual(again.json.code, 'exists');
    assert.ok(/redeploy plans/.test(again.json.error), 'and it says what replacing would discard');
    const old = other0(scanBody([item()], { data: { items: [item()], warnings: [], coverage: {}, adminSkipped: [], takenAt: Date.now() - 40 * 86400000, orgId: SRC }, orgs: { source: SRC } }));
    const c = await reconnected(); r = await c.call('POST', '/api/restore', { envelopes: [old] }); assert.strictEqual(r.status, 409); assert.ok(/days old/.test(r.json.error), 'a scan from long ago is not restored');
    function other0(body) { return sealed(body); }
  });

  test('a copy is labelled with the organizations its data came from, and starts afresh when they change', async () => {
    const a = browser(); await a.boot(); await a.call('POST', '/api/demo', { on: true });
    const inv = await (async () => { const r = await a.call('POST', '/api/inventory'); await waitJob(a, r.json.jobId); return (await a.call('GET', '/api/inventory')).json; })();
    assert.strictEqual((await a.call('GET', '/api/mirror/idmap')).status, 404, 'an empty ID map is not saved');
    assert.strictEqual((await a.call('GET', '/api/mirror/run')).status, 404);
    const mj = await a.call('POST', '/api/migrate', { ids: inv.items.filter((i) => i.support !== 'advisory').map((i) => i.id), dryRun: false }); await waitJob(a, mj.json.jobId);
    wsOf(a).config.source.orgId = 'ORG_ID_RETYPED'; wsOf(a).config.target.orgId = 'ORG_ID_RETYPED_TOO'; // typed over after the run
    const env = (await a.call('GET', '/api/mirror/idmap')).json; assert.deepStrictEqual(env.orgs, { source: SRC, target: 'DEMO-HF-ROOT' }, 'the label is the pair the run wrote it for');
    assert.deepStrictEqual((await a.call('GET', '/api/mirror/run')).json.orgs, { source: SRC, target: 'DEMO-HF-ROOT' });
    wsOf(a).config.source.orgId = SRC; wsOf(a).config.target.orgId = 'DEMO-HF-ROOT';
    // a different control plane or org starts the map afresh (hosted: it lives only in this session)
    assert.strictEqual((await a.call('PUT', '/api/config/target', { mock: false, baseUrl: 'https://eu1.anypoint.mulesoft.com' })).status, 200);
    const st = (await a.call('GET', '/api/state')).json; assert.ok(Object.values(st.idmap).every((n) => n === 0) && !st.mirror.run, 'the ID map and the run summary are gone');
    // and turning demo off leaves no demo IDs behind
    const b = await reconnected(); const jb = await b.call('POST', '/api/migrate', { ids: (await (async () => { const r = await b.call('POST', '/api/inventory'); await waitJob(b, r.json.jobId); return (await b.call('GET', '/api/inventory')).json.items.filter((i) => i.support !== 'advisory').map((i) => i.id); })()), dryRun: false }); await waitJob(b, jb.json.jobId);
    assert.ok((await b.call('GET', '/api/state')).json.idmap.bg > 0); await b.call('POST', '/api/demo', { on: false });
    assert.ok(Object.values((await b.call('GET', '/api/state')).json.idmap).every((n) => n === 0), 'turning demo off empties the map');
  });

  test('a copy that holds a registered secret, or is too big to be taken back, is not made', async () => {
    const b = await reconnected(); const r0 = await b.call('POST', '/api/inventory'); await waitJob(b, r0.json.jobId);
    const ws = wsOf(b); const V = crypto.randomBytes(16).toString('hex');
    ws.inventory.items[0].name = `leaked ${V}`; require('../lib/auth/redact').register(V, ws.scope);
    let r = await b.call('GET', '/api/mirror/scan'); assert.strictEqual(r.status, 422); assert.ok(/registered as a secret/.test(r.json.error)); assert.ok(!r.text.includes(V), 'and the refusal does not repeat it');
    ws.inventory.items[0].name = 'fine'; ws.scope.known.clear();
    assert.strictEqual((await b.call('GET', '/api/mirror/scan')).status, 200);
    const fat = { ...ws.inventory.items[0] }; ws.inventory.items = Array.from({ length: 1500 }, (_, i) => ({ ...fat, id: `bg:fat${i}`, name: 'x'.repeat(1000) })); // about 1.5 MB, over this server's 1 MB
    r = await b.call('GET', '/api/mirror/scan'); assert.strictEqual(r.status, 413); assert.ok(/larger than the 1 MB/.test(r.json.error));
  });

  test('nothing is applied unless every copy is good, and a session\'s own work isn\'t replaced by accident', async () => {
    const b = await reconnected();
    const badIdmap = { ...envIdmap, orgs: { source: SRC, target: 'ORG_ID_OTHER' } }; // fails the signature as well: the point is that the scan beside it is not applied
    let r = await b.call('POST', '/api/restore', { envelopes: [envScan, badIdmap] }); assert.ok(r.status >= 400);
    assert.strictEqual((await b.call('GET', '/api/state')).json.inventory, null, 'the good copy was not applied alone');
    assert.strictEqual((await b.call('POST', '/api/restore', { envelopes: [envScan] })).status, 200);
    r = await b.call('POST', '/api/restore', { envelopes: [envScan] }); assert.strictEqual(r.status, 409); assert.strictEqual(r.json.code, 'exists');
    assert.strictEqual((await b.call('POST', '/api/restore', { envelopes: [envScan], replace: true })).status, 200, 'unless the person chooses to replace it');
    const tampered = JSON.parse(JSON.stringify(envScan)); tampered.data.items[0].name = 'changed';
    r = await b.call('POST', '/api/restore', { envelopes: [tampered], replace: true }); assert.strictEqual(r.status, 400); assert.ok(/not made by this server/.test(r.json.error));
    assert.strictEqual((await b.call('POST', '/api/restore', { envelopes: [envScan, envScan], replace: true })).status, 400, 'each kind once');
    assert.strictEqual((await b.call('POST', '/api/restore', { envelopes: [] })).status, 400); assert.strictEqual((await b.call('POST', '/api/restore', { envelopes: 'x' })).status, 400);
  });

  test('restore size: judged on the declared size, one body format, a session needed, and a raw ID map is not accepted', async () => {
    const b = await reconnected();
    const big = await b.raw('POST', '/api/restore', Buffer.alloc(10, 1), { headers: { 'Content-Length': String(3 * 1024 * 1024) } }); assert.strictEqual(big.status, 413); assert.ok(/at most 1 MB/.test(big.json.error));
    const none = await b.raw('POST', '/api/restore', undefined, { headers: { 'Content-Length': null } }); assert.ok(none.status === 411 || none.status === 400, `no size (${none.status})`);
    assert.strictEqual((await browser().call('POST', '/api/restore', { envelopes: [envScan] })).status, 401, 'no session, no restore');
    const raw = await b.call('POST', '/api/idmap/import', { bg: { a: 'b' } }); assert.strictEqual(raw.status, 403); assert.ok(/saved|project file/.test(raw.json.error));
    assert.strictEqual((await b.call('GET', '/api/state')).json.idmap.bg, 0, 'a pasted ID map changed nothing');
  });

  test('without a signing key, saved work is off and says so; a short key stops the server', async () => {
    const env = { PATH: process.env.PATH, HM_MODE: 'hosted', PUBLIC_URL: DEPLOY };
    const r = spawnSync(process.execPath, ['-e', "require('./server'); process.exit(0)"], { cwd: ROOT, env, encoding: 'utf8', timeout: 20000 });
    assert.strictEqual(r.status, 0, r.stderr); assert.ok(/Saved work is off/.test(r.stdout + r.stderr), 'the server says it is off');
    const short = spawnSync(process.execPath, ['-e', "require('./server')"], { cwd: ROOT, env: { ...env, HM_MIRROR_KEY: 'too short' }, encoding: 'utf8', timeout: 20000 });
    assert.notStrictEqual(short.status, 0); assert.ok(/HM_MIRROR_KEY must be at least 32/.test(short.stderr));
    const weak = spawnSync(process.execPath, ['-e', "require('./server')"], { cwd: ROOT, env: { ...env, HM_MIRROR_KEY: 'a'.repeat(40) }, encoding: 'utf8', timeout: 20000 });
    assert.notStrictEqual(weak.status, 0); assert.ok(/look random/.test(weak.stderr), 'a long key that is one repeated character is refused too');
  });

  console.log('MIRROR  Saved work: signing, checking, restoring');
  let failed = 0;
  for (const [name, fn] of cases) {
    try { await fn(); console.log(`  ok    ${name}`); } catch (e) { failed++; console.log(`  FAIL  ${name}\n        ${String(e.message).split('\n')[0]}`); if (process.env.VERBOSE) console.log(e.stack); }
  }
  server.close();
  if (failed) { console.log('MIRROR FAILED'); process.exit(1); }
  console.log('Mirror checks passed ✔');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
