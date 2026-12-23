'use strict';
// PR-011. Real error: API Manager POST 400 "must have required property 'proxyUri'" (endpoint rebuilt from a few fields).
// Fix: copy the full endpoint; proxyUri defaults to null.
const { assert, mock, setup, migrate, spy, rejected, contract } = require('./helpers');

contract('PR-011', 'API instances are created with the full endpoint, including proxyUri', [
  ['old: an endpoint without proxyUri is rejected', async () => {
    await setup();
    await rejected(() => mock.handle('target', 'POST', '/apimanager/api/v1/organizations/DEMO-HF-ROOT/environments/demo-hf-root-sandbox/apis', {}, {
      instanceLabel: 'order-api-prod', spec: { groupId: 'DEMO-HF-ROOT', assetId: 'order-api-spec', version: '2.4.0' },
      endpoint: { type: 'raml', uri: 'https://order-papi.example.invalid', deploymentType: 'CH2' },
    }), { status: 400, match: /proxyUri/ });
  }],
  ['current: the instance is created and the request carries proxyUri: null', async () => {
    const env = await setup();
    let res;
    const calls = await spy(async () => { res = await migrate(env, ['api:1003']); });
    const r = res.byId('api:1003');
    assert.ok(['created', 'partial'].includes(r.status), r.message);
    const post = calls.find((c) => c.side === 'target' && c.method === 'POST' && /\/apimanager\/api\/v1\/organizations\/[^/]+\/environments\/[^/]+\/apis$/.test(c.path));
    assert.ok(post, 'create request captured');
    assert.ok(Object.prototype.hasOwnProperty.call(post.body.endpoint, 'proxyUri') && post.body.endpoint.proxyUri === null, 'proxyUri sent as null');
    assert.strictEqual(post.body.technology, 'mule4', 'technology copied from the source');
  }],
]);
