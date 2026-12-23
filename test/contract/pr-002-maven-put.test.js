'use strict';
// PR-002. Real error: Exchange Maven PUT 412 "runId parameter is missing" (per-file PUT to the v3 Maven facade).
// Fix: publish through the Exchange v2 multipart API.
const { assert, mock, setup, migrate, spy, rejected, contract } = require('./helpers');

contract('PR-002', 'Exchange publishing uses v2 multipart, not per-file Maven PUTs', [
  ['old: per-file PUT to the Maven facade is rejected with 412', async () => {
    await setup();
    await rejected(() => mock.maven('target', 'PUT', mock.DST_ROOT, 'customer-types-fragment', '1.0.0', 'customer-types-fragment-1.0.0.pom', Buffer.from('<project/>')), { status: 412, match: /runId parameter is missing/ });
  }],
  ['current: asset is published with one v2 multipart POST and no Maven writes', async () => {
    const env = await setup();
    let res;
    const calls = await spy(async () => { res = await migrate(env, ['asset:bg-retail:customer-types-fragment:1.0.0']); });
    const r = res.byId('asset:bg-retail:customer-types-fragment:1.0.0');
    assert.strictEqual(r.status, 'created', r.message);
    assert.ok(!calls.some((c) => c.fn === 'maven' && c.method !== 'GET'), 'no Maven PUT');
    assert.ok(calls.some((c) => c.side === 'target' && c.method === 'POST' && /^\/exchange\/api\/v2\/organizations\/[^/]+\/assets\//.test(c.path)), 'v2 multipart publish used');
  }],
]);
