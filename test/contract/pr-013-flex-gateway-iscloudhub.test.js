'use strict';
// PR-013. Real error (2026-11-09): API Manager POST …/apis → 400 InvalidArgumentError "Argument "isCloudHub" is invalid
// for an api instance with technology flexGateway. Expected one of "[null]", received: "false"".
// Cause: the endpoint copy always set isCloudHub to a boolean. Fix: Flex Gateway instances send isCloudHub: null.
const { assert, mock, setup, migrate, spy, rejected, contract } = require('./helpers');

const FLEX = { id: 1007, org: 'bg-retail', env: 'bg-retail-dev', groupId: 'bg-retail', assetId: 'customer-api-spec', assetVersion: '1.0.3', instanceLabel: 'flex-customers', endpointUri: 'http://flex.example.invalid', deployment: 'HY', technology: 'flexGateway' };
const seed = (src) => { src.apis.push({ ...FLEX }); };

contract('PR-013', 'Flex Gateway API instances are created with isCloudHub: null', [
  ['old: a Flex Gateway instance with isCloudHub false is rejected', async () => {
    await setup();
    await rejected(() => mock.handle('target', 'POST', '/apimanager/api/v1/organizations/DEMO-HF-ROOT/environments/demo-hf-root-sandbox/apis', {}, {
      instanceLabel: 'flex-customers', technology: 'flexGateway', spec: { groupId: 'DEMO-HF-ROOT', assetId: 'customer-api-spec', version: '1.0.3' },
      endpoint: { type: 'raml', uri: 'http://flex.example.invalid', proxyUri: null, isCloudHub: false, deploymentType: 'HY' },
    }), { status: 400, match: /isCloudHub.*flexGateway/ });
  }],
  ['current: the Flex Gateway instance is created and the request carries isCloudHub: null', async () => {
    const env = await setup({ seed });
    let res;
    const calls = await spy(async () => { res = await migrate(env, ['api:1007']); });
    const r = res.byId('api:1007');
    assert.strictEqual(r.status, 'created', r.message);
    const post = calls.find((c) => c.side === 'target' && c.method === 'POST' && /\/apis$/.test(c.path) && c.body && c.body.technology === 'flexGateway');
    assert.ok(post, 'create request captured');
    assert.strictEqual(post.body.endpoint.isCloudHub, null);
  }],
  ['current: Mule 4 instances still send a boolean isCloudHub', async () => {
    const env = await setup();
    let res;
    const calls = await spy(async () => { res = await migrate(env, ['api:1003']); });
    assert.ok(['created', 'partial'].includes(res.byId('api:1003').status), res.byId('api:1003').message);
    const post = calls.find((c) => c.side === 'target' && c.method === 'POST' && /\/apis$/.test(c.path));
    assert.strictEqual(typeof post.body.endpoint.isCloudHub, 'boolean');
  }],
]);
