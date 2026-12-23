'use strict';
// PR-025. Reported 2026-11-10: policies were missing in the target org after a run. The exact platform error was not
// captured, so this rule rests on a reading of the code and the shapes seen so far (HYPOTHESIS, to be confirmed by the next
// real run; retire or correct it with the evidence):
//   - the source policies are read with `configurationData` only, but the same API can return the configuration as
//     `configuration` (and the identity under `template`), so a policy read that way was POSTed with no configuration;
//   - API Manager rejects a policy POST whose configurationData is empty (the mock rejects it with a 400; the real wording
//     is an assumption);
//   - a custom policy whose Exchange asset isn't in the target fails with a vague "no asset matching" error.
// Fix: policies are normalised first (lib/policies.js): configuration from `configurationData` or `configuration`, identity
// from the top level or `template`. A policy read without any configuration is not sent; it fails by name with the reason.
// Masked values (********) are applied as returned and flagged "re-enter in target" by key name, never by value. A custom
// policy whose asset is missing says "policy asset not found in the target Exchange" and names the asset to migrate first.
// The result names every policy: applied, already in place, failed with the reason, or to re-enter.
const { assert, mock, setup, migrate, spy, rejected, contract } = require('./helpers');
const { normalize, findMasked } = require('../../lib/policies');

const MULE = '68ef9520-24e9-4cf2-b2f5-620025690913';
const POLICIES = '/apimanager/api/v1/organizations/DEMO-HF-ROOT/environments/demo-hf-root-sandbox/apis/1/policies';
const posts = (calls) => calls.filter((c) => c.side === 'target' && c.method === 'POST' && /\/policies$/.test(c.path));
const CUSTOM = ['asset:bg-retail:custom-oauth-policy:1.2.0'];

contract('PR-025', 'Policy configuration is read from either shape, an empty one is never sent, masked values and missing assets are flagged', [
  ['old: a policy POST with an empty configurationData is rejected with 400', async () => {
    await setup();
    const body = { policyTemplateId: 'client-id-enforcement', groupId: MULE, assetId: 'client-id-enforcement', assetVersion: '1.3.2' };
    await rejected(() => mock.handle('target', 'POST', POLICIES, {}, { ...body, configurationData: {} }), { status: 400, match: /configurationData must not be empty/ });
    await rejected(() => mock.handle('target', 'POST', POLICIES, {}, body), { status: 400, match: /configurationData must not be empty/ });
  }],
  ['old: reading only configurationData loses the configuration of a policy returned as `configuration`', async () => {
    const env = await setup();
    const raw = (await env.src.request('GET', '/apimanager/api/v1/organizations/bg-retail/environments/bg-retail-prod/apis/1003/policies')).policies[0];
    assert.strictEqual(raw.configurationData, undefined, 'the mock returns this policy with `configuration`');
    assert.deepStrictEqual(normalize(raw).config, { scopes: 'orders.read' }, 'the new reader finds it');
    assert.strictEqual(normalize(raw).assetId, 'custom-oauth-policy', 'identity from `template`');
  }],
  ['current: a policy returned as `configuration` is applied with that configuration', async () => {
    const env = await setup();
    let res;
    const calls = await spy(async () => { res = await migrate(env, ['api:1003', ...CUSTOM]); });
    const r = res.byId('api:1003');
    assert.strictEqual(r.status, 'created', r.message);
    assert.deepStrictEqual(posts(calls).find((c) => c.body.assetId === 'custom-oauth-policy').body.configurationData, { scopes: 'orders.read' });
    assert.ok(/^1 policy applied \(custom-oauth-policy\)/.test(r.message), r.message);
  }],
  ['current: a policy the source returned with no configuration is not sent, and fails by name', async () => {
    const env = await setup({ seed: (src) => { delete src.policies[1003][0].configuration; } });
    let res;
    const calls = await spy(async () => { res = await migrate(env, ['api:1003', ...CUSTOM]); });
    const r = res.byId('api:1003');
    assert.strictEqual(r.status, 'partial', r.message);
    assert.ok(/1 failed: custom-oauth-policy: the source returned no configuration for it, so it can't be applied/.test(r.message), r.message);
    assert.strictEqual(posts(calls).length, 0, 'nothing was POSTed with an empty configuration');
  }],
  ['current: masked values are applied as returned and flagged by key name only', async () => {
    const seed = (src) => { src.policies[1002][0].configurationData = { clientIdExpression: '#[attributes.headers["client_id"]]', clientSecretExpression: '********', nested: { keyPassword: '****' } }; };
    const env = await setup({ seed });
    let res;
    const calls = await spy(async () => { res = await migrate(env, ['api:1002']); });
    const r = res.byId('api:1002');
    assert.strictEqual(r.status, 'partial', r.message);
    assert.ok(/re-enter in target: client-id-enforcement \(clientSecretExpression, nested\.keyPassword\)/.test(r.message), r.message);
    assert.ok(!/\*\*\*/.test(r.message), 'the message names keys, not values');
    assert.strictEqual(posts(calls).find((c) => c.body.assetId === 'client-id-enforcement').body.configurationData.clientSecretExpression, '********', 'applied as returned');
    assert.deepStrictEqual(findMasked({ a: '********', b: [{ c: '***' }], d: 'visible', e: '*' }), ['a', 'b[0].c'], 'three or more asterisks are masked');
  }],
  ['current: a custom policy whose asset is not in the target Exchange says so and names the asset', async () => {
    const env = await setup();
    const { byId } = await migrate(env, ['api:1003']); // the policy asset is not part of this run
    const r = byId('api:1003');
    assert.strictEqual(r.status, 'partial', r.message);
    assert.ok(/custom-oauth-policy 1\.2\.0: policy asset not found in the target Exchange\. It is a custom policy: migrate that Exchange asset \(custom-oauth-policy\) first, then run again/.test(r.message), r.message);
  }],
  ['current: the result names every policy, whichever way it went', async () => {
    const seed = (src) => { src.policies[1002].push({ id: 20, order: 3, policyTemplateId: 'no-such-policy', groupId: MULE, assetId: 'no-such-policy', assetVersion: '1.0.0', configurationData: { x: 1 }, pointcutData: null }); };
    const env = await setup({ seed });
    const { byId } = await migrate(env, ['api:1002']);
    const r = byId('api:1002');
    assert.ok(/^Instance created; 2 policies applied \(client-id-enforcement, rate-limiting\)/.test(r.message), r.message);
    assert.ok(/rate-limiting applied as 1\.4\.3 \(the source used 1\.4\.0\)/.test(r.message) && /1 failed: no-such-policy 1\.0\.0 isn't offered in the Hyperforce region's Exchange/.test(r.message), r.message);
  }],
  ['current: a dry run flags policies that cannot be applied or need values re-entered', async () => {
    const seed = (src) => { delete src.policies[1003][0].configuration; src.policies[1002][0].configurationData.clientSecretExpression = '********'; };
    const env = await setup({ seed });
    const { byId } = await migrate(env, ['api:1002', 'api:1003'], { dryRun: true });
    assert.ok(/client-id-enforcement will need values re-entered/.test(byId('api:1002').message), byId('api:1002').message);
    assert.ok(/1 policy can't be applied \(no configuration returned\)/.test(byId('api:1003').message), byId('api:1003').message);
  }],
]);
