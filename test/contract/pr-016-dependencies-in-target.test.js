'use strict';
// PR-016. Real error (2026-11-09): DEPENDENCIES_RETRIEVER_ERROR "Some of the requested dependencies could not be found —
// The following asset couldn't be found: {"groupId":"org.mule.examples",…}".
// Cause: the spec depends on a MuleSoft public (Accelerator) asset that the Hyperforce region's Exchange doesn't have.
// Not fixable by the tool; fix: check external dependencies in the target before publishing and say exactly what to do.
const { assert, mock, setup, migrate, spy, rejected, exchangePost, contract } = require('./helpers');

const DEP = { groupId: 'org.mule.examples', assetId: 'accelerator-lib', version: '1.0.1' };
const ASSET = { groupId: 'bg-fin', assetId: 'loan-sys-api', version: '1.0.0', type: 'http-api', name: 'Loan system API', dependencies: [DEP] };
const ID = 'asset:bg-fin:loan-sys-api:1.0.0';
const seed = (src) => { src.assets.push({ ...ASSET }); };

contract('PR-016', 'Dependencies must exist in the target Exchange; missing public assets are reported, not published', [
  ['old: publishing with a dependency the target Exchange lacks is rejected', async () => {
    await setup();
    await rejected(() => exchangePost(mock.DST_ROOT, 'loan-sys-api', '1.0.0', { name: ASSET.name, type: 'http-api', dependencies: `${DEP.groupId}:${DEP.assetId}:${DEP.version}` }), { status: 400, match: /DEPENDENCIES_RETRIEVER_ERROR/ });
  }],
  ['current: the asset fails before publishing, naming the dependency and what to do', async () => {
    const env = await setup({ seed });
    let res;
    const calls = await spy(async () => { res = await migrate(env, [ID]); });
    const r = res.byId(ID);
    assert.strictEqual(r.status, 'failed');
    assert.ok(r.message.includes('org.mule.examples:accelerator-lib:1.0.1') && /Hyperforce region/.test(r.message) && /publish it to your org|remove the dependency/.test(r.message), r.message);
    assert.ok(!calls.some((c) => c.side === 'target' && c.method === 'POST' && c.path.endsWith('/loan-sys-api/1.0.0')), 'nothing was published');
  }],
]);
