'use strict';
// PR-005. Real error: 14 API instances skipped. Partly a cascade from Exchange failures, and partly because
// the scan only read the latest version of each asset (the Exchange list endpoint returns latest only).
// Fix: scan the exact asset versions that API instances reference.
const { assert, setup, migrate, contract } = require('./helpers');

contract('PR-005', 'The scan includes asset versions referenced by API instances, not just the latest', [
  ['old: the Exchange list endpoint returns only the latest version', async () => {
    const env = await setup();
    const list = await env.src.request('GET', '/exchange/api/v2/assets', { query: { organizationId: 'bg-retail' } });
    const versions = list.filter((a) => a.assetId === 'customer-api-spec').map((a) => a.version);
    assert.deepStrictEqual(versions, ['1.0.3'], 'list shows latest only, so a list-based scan misses 1.0.2');
  }],
  ['current: the inventory includes the older version an API instance uses', async () => {
    const env = await setup();
    env.item('asset:bg-retail:customer-api-spec:1.0.2');
    assert.ok(env.item('api:1001').deps.includes('asset:bg-retail:customer-api-spec:1.0.2'), 'customer-api-dev depends on 1.0.2');
  }],
  ['current: the API instance on the older version migrates instead of being skipped', async () => {
    const env = await setup();
    const { byId } = await migrate(env, ['api:1001']);
    assert.strictEqual(byId('asset:bg-retail:customer-api-spec:1.0.2').status, 'created', byId('asset:bg-retail:customer-api-spec:1.0.2').message);
    assert.strictEqual(byId('api:1001').status, 'created', byId('api:1001').message);
  }],
]);
