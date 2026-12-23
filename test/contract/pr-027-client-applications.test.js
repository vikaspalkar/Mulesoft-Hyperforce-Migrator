'use strict';
// PR-027. From the documentation and the official client source, not yet seen in a real run (verify in a sandbox):
//   - reading client applications WITH their credentials needs targetAdminSite=true, a user and the root org; creating one
//     needs a user too (a Connected App is refused, like PR-020);
//   - the Exchange v2 create issues the credentials; only the v1 create (the migration docs' way of moving applications)
//     accepts a client ID and secret, and "client IDs are unique across accounts", names must not be duplicated.
// Fix: client applications are a type of their own. The scan keeps the name, grant types and contract count only; the
// credentials are read from the source when the application is migrated and go straight to the target. "preserve" (the
// default) creates it through v1 with the same client ID and secret; "new" through v2, and the new secret goes to the
// reveal-once store. If preserve is refused (400/409) and "fall back to new credentials" is on, it is created with new
// credentials; otherwise it fails with the platform's reason and the uniqueness explanation. A re-run finds it (exists).
// Neither the client ID nor the secret is ever in a result, log, report, ID map or the inventory.
const { assert, mock, setup, signIn, migrate, spy, rejected, contract } = require('./helpers');

const SERVICE = { Authorization: 'Bearer mock-token' };
const APP = 'clientApp:301';
const srcApp = (id = 301) => mock.state('source').clientApps.find((a) => a.id === id);
const dstApps = () => mock.state('target').clientApps;
const seen = (env, res) => JSON.stringify([res.results, res.logs, env.idmap(), env.inventory, env.credentials.list()]);
const targetWrites = (calls) => calls.filter((c) => c.side === 'target' && c.method !== 'GET');

contract('PR-027', 'Client applications keep their credentials; the secret is never shown, stored or logged', [
  ['old: the Connected App is refused where a user is accepted (credential read, v1 and v2 create)', async () => {
    await setup();
    await rejected(() => mock.handle('source', 'GET', '/exchange/api/v2/organizations/x/applications', { targetAdminSite: true }, undefined, SERVICE), { status: 403, match: /Not authorized/ });
    await rejected(() => mock.handle('target', 'POST', '/exchange/api/v2/organizations/x/applications', {}, { name: 'a' }, SERVICE), { status: 403 });
    await rejected(() => mock.handle('target', 'POST', '/exchange/api/v1/organizations/x/applications', {}, { name: 'a', clientId: 'c', clientSecret: 's' }, SERVICE), { status: 403 });
    const t = mock.issueToken('source');
    const list = mock.handle('source', 'GET', '/exchange/api/v2/organizations/x/applications', { targetAdminSite: true }, undefined, { Authorization: `Bearer ${t.access_token}` });
    assert.ok(list[0].clientId && list[0].clientSecret, 'a user reads the credentials');
  }],
  ['old: the v2 create cannot take a client ID or secret, and client IDs and names are unique', async () => {
    await setup();
    const admin = { Authorization: `Bearer ${mock.issueToken('target').access_token}` };
    await rejected(() => mock.handle('target', 'POST', '/exchange/api/v2/organizations/x/applications', {}, { name: 'n', clientId: 'c1', clientSecret: 's1' }, admin), { status: 400, match: /cannot be set when creating through v2/ });
    mock.handle('target', 'POST', '/exchange/api/v1/organizations/x/applications', {}, { name: 'first', clientId: 'dup-id', clientSecret: 's' }, admin);
    await rejected(() => mock.handle('target', 'POST', '/exchange/api/v1/organizations/x/applications', {}, { name: 'second', clientId: 'dup-id', clientSecret: 's' }, admin), { status: 409, match: /client ID is already in use/ });
    await rejected(() => mock.handle('target', 'POST', '/exchange/api/v1/organizations/x/applications', {}, { name: 'first', clientId: 'other-id', clientSecret: 's' }, admin), { status: 409, match: /name already exists/ });
  }],
  ['current: the scan keeps name, grant types and contract count; no client ID or secret leaves the scan', async () => {
    const env = await setup({ authMode: 'user' });
    const it = env.item(APP);
    assert.strictEqual(it.name, 'Mobile App'); assert.strictEqual(it.support, 'experimental');
    assert.strictEqual(it.summary, '2 contracts · client_credentials, refresh_token');
    assert.strictEqual(it.meta.contractCount, 2); assert.deepStrictEqual(it.meta.grantTypes, ['client_credentials', 'refresh_token']);
    const a = srcApp();
    const all = JSON.stringify(env.inventory);
    assert.ok(!all.includes(a.clientSecret) && !all.includes(a.clientId), 'the inventory has neither the client ID nor the secret');
    assert.strictEqual(env.inventory.warnings.length, 0, env.inventory.warnings.join('|'));
  }],
  ['current: preserve (the default) creates it with the same client ID and secret, and shows neither anywhere', async () => {
    const env = await setup({ authMode: 'user' });
    let res;
    const calls = await spy(async () => { res = await migrate(env, [APP]); });
    const r = res.byId(APP);
    assert.strictEqual(r.status, 'created', r.message); assert.strictEqual(r.message, 'Created with the same client ID and secret');
    const mine = dstApps().find((a) => a.name === 'Mobile App'), a = srcApp();
    assert.strictEqual(mine.clientId, a.clientId); assert.strictEqual(mine.clientSecret, a.clientSecret);
    assert.deepStrictEqual(mine.grantTypes, a.grantTypes); assert.deepStrictEqual(mine.redirectUri, a.redirectUri); assert.strictEqual(mine.url, a.url);
    assert.ok(calls.some((c) => c.method === 'POST' && /\/exchange\/api\/v1\/organizations\/[^/]+\/applications$/.test(c.path)), 'created through v1');
    const out = seen(env, res);
    assert.ok(!out.includes(a.clientSecret) && !out.includes(a.clientId), 'neither the secret nor the client ID is in results, logs, the ID map, the inventory or the credential store');
    assert.strictEqual(env.credentials.size, 0, 'nothing new to reveal: the credentials are the same');
    assert.strictEqual(env.idmap().clientapp['301'], String(mine.id), 'only the ID mapping is kept');
  }],
  ['current: "new" issues credentials; the new secret goes to the reveal-once store and nowhere else', async () => {
    const env = await setup({ authMode: 'user' });
    const res = await migrate(env, [APP], { clientAppCredentials: 'new' });
    assert.strictEqual(res.byId(APP).status, 'created'); assert.ok(/Created with new credentials: the new secret is held in memory, reveal it once under Credentials/.test(res.byId(APP).message), res.byId(APP).message);
    const mine = dstApps().find((a) => a.name === 'Mobile App'), a = srcApp();
    assert.notStrictEqual(mine.clientId, a.clientId); assert.notStrictEqual(mine.clientSecret, a.clientSecret);
    const [c] = env.credentials.list();
    assert.ok(env.credentials.size === 1 && c.kind === 'Client application secret', JSON.stringify(c));
    const out = JSON.stringify([res.results, res.logs, env.idmap(), env.inventory]);
    assert.ok(!out.includes(mine.clientSecret) && !out.includes(mine.clientId) && !out.includes(a.clientSecret), 'no secret or client ID in results, logs, the ID map or the inventory');
    assert.strictEqual(c.ref, mine.clientId, 'the credentials list names the new client ID (the consumer needs it) and never the secret');
    assert.ok(!JSON.stringify(env.credentials.list()).includes(mine.clientSecret));
    assert.strictEqual(env.credentials.reveal(c.id), mine.clientSecret, 'revealed once, and it is the new one');
    assert.strictEqual(env.credentials.reveal(c.id), null, 'and then it is gone');
  }],
  ['current: if the same credentials are refused it fails with the reason, or (opt-in) falls back to new ones', async () => {
    process.env.MOCK_GLOBAL_CLIENT_IDS = '1'; // the real rule: client IDs are unique across accounts, so the source app blocks the ID
    try {
      const env = await setup({ authMode: 'user' });
      let res = await migrate(env, [APP]);
      const r = res.byId(APP);
      assert.strictEqual(r.status, 'failed', r.message);
      assert.ok(/was refused \(409/.test(r.message) && /Client IDs must be unique across accounts/.test(r.message) && /while the source application still exists during the dual-run/.test(r.message) && /fall back to new credentials/.test(r.message), r.message);
      assert.strictEqual(dstApps().length, 0, 'nothing was created');
      res = await migrate(env, [APP], { fallbackNewCredentials: true });
      const f = res.byId(APP);
      assert.strictEqual(f.status, 'created', f.message); assert.ok(/The same credentials were refused \(409/.test(f.message) && /created with new ones/.test(f.message), f.message);
      assert.strictEqual(env.credentials.size, 1, 'the new secret is in the credential store');
      const mine = dstApps()[0];
      assert.notStrictEqual(mine.clientId, srcApp().clientId);
      assert.ok(!seen(env, res).includes(mine.clientSecret) && !seen(env, res).includes(srcApp().clientSecret));
    } finally { delete process.env.MOCK_GLOBAL_CLIENT_IDS; }
  }],
  ['current: a re-run finds the application (same client ID or name) and sends nothing', async () => {
    const env = await setup({ authMode: 'user' });
    await migrate(env, [APP]);
    let res;
    const calls = await spy(async () => { res = await migrate(env, [APP]); });
    assert.strictEqual(res.byId(APP).status, 'exists');
    assert.strictEqual(targetWrites(calls).length, 0);
    assert.strictEqual(dstApps().filter((a) => a.name === 'Mobile App').length, 1, 'not duplicated');
    // a name match is enough, whatever the credentials: a run in "new" mode made it earlier
    const env2 = await setup({ authMode: 'user' });
    await migrate(env2, [APP], { clientAppCredentials: 'new' });
    assert.strictEqual((await migrate(env2, [APP])).byId(APP).status, 'exists');
  }],
  ['current: a dry run says which credentials it would use and writes nothing', async () => {
    const env = await setup({ authMode: 'user' });
    let res;
    const calls = await spy(async () => { res = await migrate(env, [APP], { dryRun: true }); });
    assert.strictEqual(res.byId(APP).status, 'would-create'); assert.strictEqual(res.byId(APP).message, 'Would create it with the same client ID and secret');
    assert.strictEqual(targetWrites(calls).length, 0);
    assert.strictEqual(dstApps().length, 0);
  }],
  ['current: without a target admin sign-in the application is skipped, not failed, and nothing reaches the target', async () => {
    const env = await setup({ sourceAdmin: true });                  // service mode: the source can be read, the target can't be written
    let res;
    const calls = await spy(async () => { res = await migrate(env, [APP, 'contract:701']); });
    assert.strictEqual(res.byId(APP).status, 'skipped');
    assert.strictEqual(res.byId(APP).message, 'Needs an admin session for creating client applications: sign in on the Connect page');
    assert.strictEqual(res.byId('contract:701').status, 'skipped', 'its contracts are skipped with it');
    assert.strictEqual(calls.filter((c) => c.side === 'target' && /applications/.test(c.path)).length, 0);
  }],
  ['current: without a US cloud admin sign-in the applications are not read, and the scan says why', async () => {
    const env = await setup();
    assert.ok(!env.inventory.items.some((i) => i.type === 'clientApp' || i.type === 'contract'));
    assert.ok(env.inventory.adminSkipped.includes('reading client applications and their credentials'), JSON.stringify(env.inventory.adminSkipped));
    assert.strictEqual(env.inventory.warnings.length, 0, env.inventory.warnings.join('|'));
  }],
  ['current: a refusal that repeats the submitted credentials in plain text is redacted from the result and the log', async () => {
    process.env.MOCK_GLOBAL_CLIENT_IDS = '1'; process.env.MOCK_ECHO_CREDENTIALS = '1';
    try {
      const env = await setup({ authMode: 'user' });
      const a = srcApp();
      const res = await migrate(env, [APP]);
      assert.strictEqual(res.byId(APP).status, 'failed');
      assert.ok(/was refused \(409/.test(res.byId(APP).message), res.byId(APP).message);
      const out = seen(env, res);
      assert.ok(!out.includes(a.clientSecret) && !out.includes(a.clientId), 'the refusal text echoed the credentials and the result does not: ' + res.byId(APP).message);
    } finally { delete process.env.MOCK_GLOBAL_CLIENT_IDS; delete process.env.MOCK_ECHO_CREDENTIALS; }
  }],
  ['current: secrets of applications that were not migrated are blanked when the run ends', async () => {
    const { scrubRun } = require('../../lib/engine');
    const a = { clientSecret: 'x'.repeat(20) }; const b = { clientSecret: 'y'.repeat(20) };
    const ctx = { cache: { srcApps: new Map([['1', a], ['2', b]]), other: 1 } };
    scrubRun(ctx);
    assert.strictEqual(a.clientSecret, undefined); assert.strictEqual(b.clientSecret, undefined); assert.strictEqual(ctx.cache.srcApps, undefined);
    scrubRun({}); scrubRun(undefined); // harmless without a cache
  }],
  ['current: a name match with a different client ID is "exists" and says so, and changes nothing', async () => {
    const seed = (src, dst) => { dst.clientApps.push({ id: 900, name: 'Mobile App', clientId: 'created-by-hand', clientSecret: 'also-by-hand', grantTypes: [], redirectUri: [] }); };
    const env = await setup({ authMode: 'user', seed });
    let res;
    const calls = await spy(async () => { res = await migrate(env, [APP]); });
    assert.strictEqual(res.byId(APP).status, 'exists');
    assert.ok(/with a different client ID \(created with new credentials, or by hand\): it is left as it is/.test(res.byId(APP).message), res.byId(APP).message);
    assert.strictEqual(targetWrites(calls).length, 0);
  }],
  ['current: a platform error that echoes the credentials is redacted', async () => {
    const env = await setup({ authMode: 'user' });
    const a = srcApp();
    const h = mock.handle;
    mock.handle = (side, method, path, ...rest) => { if (side === 'target' && method === 'POST' && /\/v1\/organizations/.test(path)) { const { ApiError } = require('../../lib/errors'); throw new ApiError(500, `POST ${path} → 500`, `internal error for client ${a.clientId} secret ${a.clientSecret}`); } return h(side, method, path, ...rest); };
    let res;
    try { res = await migrate(env, [APP]); } finally { mock.handle = h; }
    assert.strictEqual(res.byId(APP).status, 'failed');
    assert.ok(!seen(env, res).includes(a.clientSecret) && !seen(env, res).includes(a.clientId), 'the error text does not carry the credentials: ' + res.byId(APP).message);
  }],
]);
void signIn;
