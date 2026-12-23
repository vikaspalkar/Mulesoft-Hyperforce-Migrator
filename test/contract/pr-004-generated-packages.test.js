'use strict';
// PR-004. Real error: Exchange rejected uploads of fat-raml / fat-oas (packages Exchange generates itself).
// Fix: skip isGenerated and fat-* files.
const { assert, mock, setup, migrate, spy, rejected, part, exchangePost, contract } = require('./helpers');

const ASSET = 'asset:bg-retail:customer-api-spec:1.0.3';

contract('PR-004', 'Generated packages (fat-raml, fat-oas) are never uploaded', [
  ['old: upload that includes a fat-raml package is rejected', async () => {
    await setup();
    await rejected(() => exchangePost(mock.DST_ROOT, 'old-api', '1.0.0', { type: 'rest-api', 'files.raml.zip': part('not-a-zip', 'api.zip'), 'files.fat-raml.zip': part('not-a-zip', 'fat.zip') }), { status: 400, match: /generated packages/ });
  }],
  ['current: rest-api asset is published without any generated file', async () => {
    const env = await setup();
    let res;
    const calls = await spy(async () => { res = await migrate(env, [ASSET]); });
    assert.strictEqual(res.byId(ASSET).status, 'created', res.byId(ASSET).message);
    const posts = calls.filter((c) => c.side === 'target' && c.method === 'POST' && c.path.includes('/exchange/api/v2/organizations/'));
    assert.ok(posts.length > 0, 'publish requests captured');
    for (const p of posts) assert.ok(!Object.keys(p.body || {}).some((k) => /fat-/.test(k)), `no fat-* part in ${p.path}`);
  }],
]);
