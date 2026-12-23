'use strict';
// PR-018 (hypothesis). Real error (second cross-org run, 2026-11-09): Exchange 400 "Bad Request" with no details for two
// RAML assets whose main file names contain spaces and parentheses ("api (3).raml", "api (2).raml"), packages without
// exchange.json. Fix: after a bare 400, if the main file name has such characters, rename it inside the package to a
// safe name and retry once, saying so in the result. Confirm with the next real run; retire the rule if it is wrong.
const { assert, mock, setup, migrate, spy, rejected, part, exchangePost, contract } = require('./helpers');

const ASSET = { groupId: 'bg-retail', assetId: 'mobile-xp-api', version: '1.0.1', type: 'rest-api', name: 'Mobile experience API', main: 'api (3).raml', noExchangeJson: true };
const ID = 'asset:bg-retail:mobile-xp-api:1.0.1';
const seed = (src) => { src.assets.push({ ...ASSET }); };

contract('PR-018', 'A main file name with spaces or parentheses is renamed after a bare 400', [
  ['old: a main file name with spaces and parentheses gets a 400 without details', async () => {
    const env = await setup({ seed });
    const zip = await env.src.download('mock://exchange/bg-retail/mobile-xp-api/1.0.1/raml.zip');
    await rejected(() => exchangePost(mock.DST_ROOT, 'mobile-xp-api', '1.0.1', { name: ASSET.name, type: 'rest-api', 'properties.mainFile': 'api (3).raml', 'properties.apiVersion': 'v1', 'files.raml.zip': part(zip, 'raml.zip') }), { status: 400, match: /Bad Request/ });
  }],
  ['current: the retry renames the main file and the result says so', async () => {
    const env = await setup({ seed });
    let res;
    const calls = await spy(async () => { res = await migrate(env, [ID]); });
    const r = res.byId(ID);
    assert.strictEqual(r.status, 'created', r.message);
    assert.ok(/renamed the main file from "api \(3\)\.raml" to "api-3\.raml"/.test(r.message), r.message);
    const posts = calls.filter((c) => c.side === 'target' && c.method === 'POST' && c.path.endsWith('/mobile-xp-api/1.0.1'));
    assert.strictEqual(posts.length, 2, 'one rejected attempt, one retry');
    assert.strictEqual(posts[1].body['properties.mainFile'], 'api-3.raml');
  }],
]);
