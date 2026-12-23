'use strict';
// PR-026. Policy sync into an API instance that already exists in the target, order and disabled state, automated
// (environment-level) policies, and the Policy check of a run. From the official client source and the brief, not yet seen
// in a real run (verify in a sandbox): a policy is changed with PATCH …/policies/{id} (for example { order }), disabled with
// POST …/xapi/v1/…/policies/{id}/disable, and automated policies are listed and created under
// /apimanager/api/v1/organizations/{org}/automated-policies with a ruleOfApplication.
// Fix: each source policy is matched to ONE target policy of the same asset and pointcut (repeats are kept); only the missing
// ones are added; nothing is duplicated, deleted or changed; target-only policies are named and left alone. Policies this run
// creates get the source order and the source disabled state. Automated policies are a type of their own (experimental). A
// real run ends with a Policy check: the policy count and names per API instance, source against target.
const { assert, mock, setup, migrate, spy, contract } = require('./helpers');
const { matchPolicies, normalize } = require('../../lib/policies');

const MULE = '68ef9520-24e9-4cf2-b2f5-620025690913';
const RL = (n, uri, order = n) => ({ id: 100 + n, order, policyTemplateId: 'rate-limiting', groupId: MULE, assetId: 'rate-limiting', assetVersion: '1.4.0', configurationData: { rateLimits: [{ maximumRequests: n * 10, timePeriodInMilliseconds: 60000 }] }, pointcutData: [{ methodRegex: 'GET', uriTemplateRegex: uri }] });
const posts = (calls) => calls.filter((c) => c.side === 'target' && c.method === 'POST' && /\/policies$/.test(c.path));
const targetPolicies = (id) => mock.state('target').policies[id] || [];
const newJob = () => ({ results: [], logs: [], done: 0, total: 0, log(level, msg) { this.logs.push({ level, msg }); } });
const AP = 'automatedPolicy:bg-retail:ap-1';

contract('PR-026', 'Policy sync is additive and complete: existing instances, order, disabled state, automated policies, the Policy check', [
  ['old: matching by asset alone loses a second policy of the same asset', async () => {
    const env = await setup({ seed: (src) => { src.policies[1002] = [RL(1, '/a'), RL(2, '/b')]; } });
    const list = (await env.src.request('GET', '/apimanager/api/v1/organizations/bg-retail/environments/bg-retail-prod/apis/1002/policies')).policies.map(normalize);
    const have = new Set([list[0].assetId]); // the old test: "the target has rate-limiting"
    assert.strictEqual(list.filter((p) => !have.has(p.assetId)).length, 0, 'old logic: nothing missing, the /b policy is never applied');
    assert.strictEqual(matchPolicies(list, [list[0]]).pairs.filter((x) => !x.tgt).length, 1, 'new logic: the /b policy is missing');
  }],
  ['current: repeats of one asset with different pointcuts are all applied, and a re-run adds nothing', async () => {
    const env = await setup({ seed: (src) => { src.policies[1002] = [RL(1, '/a'), RL(2, '/b')]; } });
    let res;
    let calls = await spy(async () => { res = await migrate(env, ['api:1002']); });
    assert.strictEqual(posts(calls).length, 2, 'both rate-limiting policies went in');
    calls = await spy(async () => { res = await migrate(env, ['api:1002']); });
    assert.strictEqual(posts(calls).length, 0, 'a re-run adds nothing');
    assert.strictEqual(res.byId('api:1002').status, 'exists');
    assert.ok(/2 already in place \(rate-limiting, rate-limiting\)/.test(res.byId('api:1002').message), res.byId('api:1002').message);
  }],
  ['current: into an existing instance only the missing policy is added; nothing is duplicated or deleted; target-only policies are left', async () => {
    const env = await setup();
    await migrate(env, ['api:1002']);
    const id = env.idmap().api['1002'];
    const t = mock.state('target').policies[id];
    t.splice(t.findIndex((p) => p.assetId === 'rate-limiting'), 1);                    // rate-limiting went missing
    t.push({ id: 999, order: 9, policyTemplateId: 'jwt-validation', groupId: MULE, assetId: 'jwt-validation', assetVersion: '1.2.1', configurationData: { x: 1 }, pointcutData: null }); // someone added one by hand
    let res;
    const calls = await spy(async () => { res = await migrate(env, ['api:1002']); });
    assert.strictEqual(posts(calls).length, 1); assert.strictEqual(posts(calls)[0].body.assetId, 'rate-limiting');
    assert.ok(!calls.some((c) => c.side === 'target' && c.method === 'DELETE'), 'nothing was deleted');
    const r = res.byId('api:1002');
    assert.ok(/1 policy applied \(rate-limiting\)/.test(r.message) && /1 already in place \(client-id-enforcement\)/.test(r.message) && /1 policy only in the target \(jwt-validation\) left as they are/.test(r.message), r.message);
    assert.deepStrictEqual(targetPolicies(id).map((p) => p.assetId).sort(), ['client-id-enforcement', 'jwt-validation', 'rate-limiting']);
  }],
  ['current: a dry run against an existing instance says what it would add and changes nothing', async () => {
    const env = await setup();
    await migrate(env, ['api:1002']);
    const id = env.idmap().api['1002'];
    mock.state('target').policies[id].pop();
    let res;
    const calls = await spy(async () => { res = await migrate(env, ['api:1002'], { dryRun: true }); });
    assert.strictEqual(res.byId('api:1002').status, 'would-create');
    assert.ok(/would apply 1 policy \(rate-limiting\); 1 already in place/.test(res.byId('api:1002').message), res.byId('api:1002').message);
    assert.strictEqual(calls.filter((c) => c.side === 'target' && c.method !== 'GET').length, 0);
  }],
  ['current: policies keep the source order (the platform appends, the order is then set)', async () => {
    const env = await setup({ seed: (src) => { src.policies[1002] = [RL(1, '/a', 5), RL(2, '/b', 2), RL(3, '/c', 9)]; } });
    let res;
    const calls = await spy(async () => { res = await migrate(env, ['api:1002']); });
    const id = env.idmap().api['1002'];
    assert.deepStrictEqual(targetPolicies(id).map((p) => p.order).sort((a, b) => a - b), [2, 5, 9], 'target orders equal the source orders: ' + res.byId('api:1002').message);
    assert.ok(calls.some((c) => c.method === 'PATCH'), 'the order was set with PATCH');
    const seq = targetPolicies(id).slice().sort((a, b) => a.order - b.order).map((p) => p.configurationData.rateLimits[0].maximumRequests);
    assert.deepStrictEqual(seq, [20, 10, 30], 'the policy that was second in the source is first');
  }],
  ['current: a policy that was disabled in the source is disabled in the target', async () => {
    const env = await setup({ seed: (src) => { src.policies[1002][1].disabled = true; } });
    const { byId } = await migrate(env, ['api:1002']);
    const id = env.idmap().api['1002'];
    assert.deepStrictEqual(targetPolicies(id).map((p) => [p.assetId, p.disabled]).sort(), [['client-id-enforcement', false], ['rate-limiting', true]]);
    assert.ok(!/enabled in the target/.test(byId('api:1002').message), byId('api:1002').message);
  }],
  ['current: if it cannot be disabled the instance is partial and says which policy to disable by hand', async () => {
    const env = await setup({ seed: (src) => { src.policies[1002][1].disabled = true; } });
    process.env.MOCK_FAIL_DISABLE = '1';
    let res;
    try { res = await migrate(env, ['api:1002']); } finally { delete process.env.MOCK_FAIL_DISABLE; }
    const r = res.byId('api:1002');
    assert.strictEqual(r.status, 'partial', r.message);
    assert.ok(/rate-limiting was disabled in the source but is enabled in the target/.test(r.message) && /disable it by hand/.test(r.message), r.message);
  }],
  ['current: automated policies are scanned as an experimental type with the environments they apply to', async () => {
    const env = await setup();
    const it = env.item(AP);
    assert.strictEqual(it.type, 'automatedPolicy'); assert.strictEqual(it.support, 'experimental'); assert.strictEqual(it.capability, 'apim');
    assert.ok(it.deps.includes('bg:bg-retail') && it.deps.includes('env:bg-retail-prod'), JSON.stringify(it.deps));
    assert.ok(/Prod/.test(it.summary), it.summary);
    assert.ok(!JSON.stringify(it).includes('clientSecretExpression'), 'the configuration is not kept in the inventory');
  }],
  ['current: an automated policy is created with its environment mapped, a re-run finds it, a dry run changes nothing', async () => {
    const env = await setup();
    let res = await migrate(env, [AP], { dryRun: true });
    assert.strictEqual(res.byId(AP).status, 'would-create'); assert.ok(/Would create the automated policy client-id-enforcement for 1 environment/.test(res.byId(AP).message), res.byId(AP).message);
    res = await migrate(env, [AP]);
    assert.strictEqual(res.byId(AP).status, 'created', res.byId(AP).message);
    const created = mock.state('target').automatedPolicies;
    assert.strictEqual(created.length, 1);
    assert.strictEqual(created[0].ruleOfApplication.environmentId, env.idmap().env['bg-retail-prod'], 'environment mapped to the target');
    assert.strictEqual(created[0].ruleOfApplication.organizationId, env.idmap().bg['bg-retail'], 'organization mapped to the target');
    let calls = [];
    calls = await spy(async () => { res = await migrate(env, [AP]); });
    assert.strictEqual(res.byId(AP).status, 'exists'); assert.strictEqual(calls.filter((c) => c.method === 'POST').length, 0);
  }],
  ['current: the environments of a list-shaped rule are all mapped, and one missing from the target fails clearly', async () => {
    const seed = (src) => { src.automatedPolicies[0].ruleOfApplication = { organizationId: 'bg-retail', environmentIds: ['bg-retail-prod', 'bg-retail-dev'] }; };
    const env = await setup({ seed });
    let res = await migrate(env, [AP]);
    assert.strictEqual(res.byId(AP).status, 'created', res.byId(AP).message);
    assert.deepStrictEqual(mock.state('target').automatedPolicies[0].ruleOfApplication.environmentIds.slice().sort(), [env.idmap().env['bg-retail-dev'], env.idmap().env['bg-retail-prod']].sort());
    const env2 = await setup({ seed });
    await migrate(env2, ['bg:bg-retail']); // the business group is there, its environments are not
    res = await migrate(env2, [AP], { includeDeps: false });
    assert.strictEqual(res.byId(AP).status, 'failed');
    assert.ok(/environment this policy applies to is not in the target; migrate it first/.test(res.byId(AP).message), res.byId(AP).message);
  }],
  ['current: automated policies get the same checks: no configuration is never sent, masked values are flagged, a missing custom asset is named', async () => {
    const env = await setup({ seed: (src) => { delete src.automatedPolicies[0].configurationData; } });
    let res = await migrate(env, [AP]);
    assert.strictEqual(res.byId(AP).status, 'failed'); assert.ok(/the source returned no configuration for it/.test(res.byId(AP).message), res.byId(AP).message);
    assert.strictEqual(mock.state('target').automatedPolicies.length, 0);
    const env2 = await setup({ seed: (src) => { src.automatedPolicies[0].configurationData.clientSecretExpression = '********'; } });
    res = await migrate(env2, [AP]);
    assert.strictEqual(res.byId(AP).status, 'partial'); assert.ok(/re-enter in target: clientSecretExpression/.test(res.byId(AP).message) && !/\*\*\*/.test(res.byId(AP).message), res.byId(AP).message);
    const env3 = await setup({ seed: (src) => { Object.assign(src.automatedPolicies[0], { groupId: 'bg-retail', assetId: 'custom-oauth-policy', assetVersion: '1.2.0' }); } });
    res = await migrate(env3, [AP]);
    assert.strictEqual(res.byId(AP).status, 'failed'); assert.ok(/policy asset not found in the target Exchange/.test(res.byId(AP).message), res.byId(AP).message);
  }],
  ['current: a real run ends with a Policy check: counts and names per API instance, source against target', async () => {
    const env = await setup();
    const job = newJob();
    await migrate(env, ['api:1002', 'api:1003'], {}, job); // the custom policy asset of 1003 is not migrated
    const rows = Object.fromEntries(job.policyCheck.map((r) => [r.id, r]));
    assert.strictEqual(rows['api:1002'].result, 'match'); assert.strictEqual(rows['api:1002'].sourceCount, 2); assert.strictEqual(rows['api:1002'].targetCount, 2);
    assert.deepStrictEqual(rows['api:1002'].targetNames.sort(), ['client-id-enforcement', 'rate-limiting']);
    assert.strictEqual(rows['api:1003'].result, 'missing in target'); assert.deepStrictEqual(rows['api:1003'].missing, ['custom-oauth-policy']);
    assert.ok(job.logs.some((l) => /Policy check: 2 API instance\(s\) compared; 1 differ: order-api-prod \(missing in target\)/.test(l.msg)), JSON.stringify(job.logs.map((l) => l.msg)));
  }],
  ['current: the Policy check flags a disabled-state difference and values to re-enter, by name only', async () => {
    const seed = (src) => { src.policies[1002][0].configurationData.clientSecretExpression = '********'; };
    const env = await setup({ seed });
    const job = newJob();
    await migrate(env, ['api:1002'], {}, job);
    const row = job.policyCheck[0];
    assert.deepStrictEqual(row.reenter, ['client-id-enforcement (clientSecretExpression)']); assert.strictEqual(row.result, 're-enter values');
    mock.state('target').policies[env.idmap().api['1002']][1].disabled = true; // someone disabled it in the target
    const job2 = newJob();
    await migrate(env, ['api:1002'], {}, job2);
    assert.deepStrictEqual(job2.policyCheck[0].disabledDiffers, ['rate-limiting']); assert.strictEqual(job2.policyCheck[0].result, 'disabled state differs');
    assert.ok(!JSON.stringify([job.policyCheck, job2.policyCheck]).includes('********'), 'no value in the check');
  }],
  ['current: a dry run has no Policy check', async () => {
    const env = await setup();
    const job = newJob();
    await migrate(env, ['api:1002'], { dryRun: true }, job);
    assert.strictEqual(job.policyCheck, undefined);
  }],
]);
