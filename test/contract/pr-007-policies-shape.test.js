'use strict';
// PR-007. Real error: "(… || []).slice is not a function". The policies endpoint returns { policies: [...] }.
// Fix: normalise the response shape.
const { assert, setup, migrate, contract } = require('./helpers');

const POLICIES = '/apimanager/api/v1/organizations/bg-retail/environments/bg-retail-prod/apis/1002/policies';

contract('PR-007', 'API Manager policies are read from { total, policies }', [
  ['old: treating the response as an array throws', async () => {
    const env = await setup();
    const pr = await env.src.request('GET', POLICIES);
    assert.ok(pr && Array.isArray(pr.policies) && typeof pr.total === 'number', 'response is { total, policies }');
    const oldNormalise = (r) => (r || []).slice();
    assert.throws(() => oldNormalise(pr), /slice is not a function/);
  }],
  ['current: the API instance migrates and re-applies both policies in order', async () => {
    const env = await setup();
    const { byId } = await migrate(env, ['api:1002']);
    const r = byId('api:1002');
    // partial, not created: one policy is applied with the version the Hyperforce region offers (PR-017)
    assert.ok(['created', 'partial'].includes(r.status), r.message);
    assert.ok(r.message.startsWith('2 policies applied'), r.message);
  }],
]);
