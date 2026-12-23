'use strict';
// PR-028. From the official client source and the brief, not yet seen in a real run (verify in a sandbox): SLA tiers are
// listed and created per API instance (…/apis/{apiId}/tiers); a contract is created on the API Manager side
// (POST …/apis/{apiId}/contracts with { applicationId, requestedTierId, requestAccessInfo }) and approved with
// POST …/xapi/v1/…/contracts/{id}/approve. The body in the brief (acceptedTerms, instanceType, versionGroup) was not found in
// the docs, so it is NOT used. The mock: a contract needs a valid API instance in that environment, an application of the
// org and (if given) a tier of that API; a tier that needs approval leaves it PENDING until approved; one contract per
// application and API.
// Fix: SLA tiers are a type of their own, created by name before the contracts that use them. A contract depends on its
// application, its API instance and its tier. Approved in the source: created, and approved if the tier needs it. Pending in
// the source: created and left pending. Revoked, rejected and API Group contracts are reported, not copied. A re-run finds an
// existing contract (and approves one that was left waiting). The report per application counts what became of its contracts.
const { assert, mock, setup, migrate, spy, rejected, contract, engine } = require('./helpers');

const SERVICE = { Authorization: 'Bearer mock-token' };
const posts = (calls, re) => calls.filter((c) => c.side === 'target' && c.method === 'POST' && re.test(c.path));
const CONTRACTS = /\/contracts$/;
const APPROVE = /\/contracts\/\d+\/approve$/;
const tgt = () => mock.state('target');
const ALL = ['contract:701', 'contract:702', 'contract:703', 'contract:704'];
const newJob = () => ({ results: [], logs: [], done: 0, total: 0, log(level, msg) { this.logs.push({ level, msg }); } });

contract('PR-028', 'SLA tiers and contracts: the documented API Manager route, approval, and what is reported instead of copied', [
  ['old: a contract is refused for an unknown API instance, a wrong environment, an unknown application, a foreign tier, a duplicate', async () => {
    const env = await setup({ authMode: 'user' });
    await migrate(env, ['clientApp:301', 'api:1002', 'slaTier:1002:11']);
    const bg = env.idmap().bg['bg-retail'], e = env.idmap().env['bg-retail-prod'], api = env.idmap().api['1002'], app = env.idmap().clientapp['301'], tier = env.idmap().tier['1002:11'];
    const admin = { Authorization: `Bearer ${mock.issueToken('target').access_token}` };
    const post = (path, body, h = admin) => mock.handle('target', 'POST', path, {}, body, h);
    const base = (b, en, id) => `/apimanager/api/v1/organizations/${b}/environments/${en}/apis/${id}/contracts`;
    await rejected(() => post(base(bg, e, 99999), { applicationId: app }), { status: 404, match: /API instance not found/ });
    await rejected(() => post(base(bg, 'wrong-env', api), { applicationId: app }), { status: 404 });
    await rejected(() => post(base(bg, e, api), { applicationId: 424242 }), { status: 400, match: /application does not exist/ });
    await rejected(() => post(base(bg, e, api), { applicationId: app, requestedTierId: 987654 }), { status: 400, match: /tier does not belong/ });
    await rejected(() => post(base(bg, e, api), { applicationId: app, requestedTierId: tier }, SERVICE), { status: 403, match: /Not authorized/ });
    const ok = post(base(bg, e, api), { applicationId: app, requestedTierId: tier });
    assert.strictEqual(ok.status, 'PENDING', 'a tier that needs approval leaves the contract pending');
    await rejected(() => post(base(bg, e, api), { applicationId: app, requestedTierId: tier }), { status: 409, match: /already has a contract for this API/ });
    mock.handle('target', 'POST', `/apimanager/xapi/v1/organizations/${bg}/environments/${e}/apis/${api}/contracts/${ok.id}/approve`, {}, undefined, admin);
    await rejected(() => mock.handle('target', 'POST', `/apimanager/xapi/v1/organizations/${bg}/environments/${e}/apis/${api}/contracts/${ok.id}/approve`, {}, undefined, admin), { status: 409, match: /not pending/ });
  }],
  ['current: SLA tiers are scanned with their limits, created by name after the API instance, and a re-run finds them', async () => {
    const env = await setup({ authMode: 'user' });
    const it = env.item('slaTier:1002:11');
    assert.deepStrictEqual(it.deps, ['api:1002']); assert.strictEqual(it.meta.autoApprove, false); assert.strictEqual(it.meta.limits[0].maximumRequests, 1000);
    let res = await migrate(env, ['slaTier:1002:11', 'slaTier:1002:12']);
    assert.strictEqual(res.byId('slaTier:1002:11').status, 'created', res.byId('slaTier:1002:11').message);
    const t = tgt().tiers[env.idmap().api['1002']];
    assert.deepStrictEqual(t.map((x) => x.name).sort(), ['Gold', 'Silver']);
    assert.deepStrictEqual(t.find((x) => x.name === 'Gold').limits, [{ visible: true, timePeriodInMilliseconds: 60000, maximumRequests: 1000 }]);
    assert.strictEqual(t.find((x) => x.name === 'Silver').autoApprove, true);
    let calls = [];
    calls = await spy(async () => { res = await migrate(env, ['slaTier:1002:11', 'slaTier:1002:12']); });
    assert.strictEqual(res.byId('slaTier:1002:11').status, 'exists'); assert.strictEqual(calls.filter((c) => c.side === 'target' && c.method === 'POST' && /\/tiers$/.test(c.path)).length, 0);
    const dry = await migrate(await setup({ authMode: 'user' }), ['slaTier:1002:11'], { dryRun: true });
    assert.strictEqual(dry.byId('slaTier:1002:11').status, 'would-create');
  }],
  ['current: contracts follow their status: approved is created (and approved if the tier needs it), pending stays pending, revoked is reported', async () => {
    const env = await setup({ authMode: 'user' });
    let res;
    const calls = await spy(async () => { res = await migrate(env, ALL); });
    assert.strictEqual(res.byId('contract:701').status, 'created'); assert.strictEqual(res.byId('contract:701').message, 'Created and approved (its SLA tier needs approval)');
    assert.strictEqual(res.byId('contract:702').status, 'pending'); assert.ok(/left pending approval, as in the source/.test(res.byId('contract:702').message), res.byId('contract:702').message);
    assert.strictEqual(res.byId('contract:703').status, 'created'); assert.strictEqual(res.byId('contract:703').message, 'Created and approved');
    assert.strictEqual(res.byId('contract:704').status, 'advisory'); assert.ok(/Revoked in the source/.test(res.byId('contract:704').message));
    const states = tgt().contracts.map((c) => c.status).sort();
    assert.deepStrictEqual(states, ['APPROVED', 'APPROVED', 'PENDING'], 'three contracts in the target, the pending one still pending');
    assert.strictEqual(posts(calls, APPROVE).length, 1, 'only the contract whose tier needs approval was approved');
    const body = posts(calls, CONTRACTS)[0].body;
    assert.ok(typeof body.applicationId === 'number' && body.requestAccessInfo && body.requestedTierId, 'the documented body: ' + JSON.stringify(body));
    assert.ok(!('acceptedTerms' in body) && !('instanceType' in body) && !('versionGroup' in body), 'the undocumented body from the brief is not used');
    const tierIds = new Set(tgt().contracts.map((c) => c.requestedTierId));
    assert.ok([...tierIds].every((id) => Object.values(env.idmap().tier).includes(String(id))), 'each contract uses the target tier mapped by name');
  }],
  ['current: a re-run finds the contracts; one left waiting for approval is approved if the source had it approved', async () => {
    const env = await setup({ authMode: 'user' });
    await migrate(env, ALL);
    let res;
    let calls = await spy(async () => { res = await migrate(env, ALL); });
    assert.deepStrictEqual(['contract:701', 'contract:702', 'contract:703'].map((id) => res.byId(id).status), ['exists', 'exists', 'exists']);
    assert.strictEqual(posts(calls, CONTRACTS).length + posts(calls, APPROVE).length, 0, 'nothing sent');
    const c701 = tgt().contracts.find((c) => c.id === Number(env.idmap().contract['701'])); c701.status = 'PENDING'; // approval failed last time
    calls = await spy(async () => { res = await migrate(env, ALL); });
    assert.strictEqual(posts(calls, APPROVE).length, 1); assert.ok(/was waiting for approval and is approved now/.test(res.byId('contract:701').message), res.byId('contract:701').message);
    assert.strictEqual(c701.status, 'APPROVED');
    assert.strictEqual(tgt().contracts.length, 3, 'no duplicate');
  }],
  ['current: a dry run says what it would do and sends nothing', async () => {
    const env = await setup({ authMode: 'user' });
    let res;
    const calls = await spy(async () => { res = await migrate(env, ALL, { dryRun: true }); });
    assert.strictEqual(res.byId('contract:701').status, 'would-create'); assert.ok(/and approve it/.test(res.byId('contract:701').message));
    assert.ok(/leave it pending, as in the source/.test(res.byId('contract:702').message));
    assert.strictEqual(calls.filter((c) => c.side === 'target' && c.method !== 'GET').length, 0);
  }],
  ['current: a contract brings its application, API instance and SLA tier with it, and fails clearly if the tier is missing', async () => {
    const env = await setup({ authMode: 'user' });
    const p = engine.plan(env.inventory, ['contract:701'], true, env.idmap());
    assert.deepStrictEqual(p.added.map((a) => a.type).filter((t) => ['clientApp', 'apiInstance', 'slaTier'].includes(t)).sort(), ['apiInstance', 'clientApp', 'slaTier']);
    await migrate(env, ['clientApp:301', 'api:1002']);
    const res = await migrate(env, ['contract:701'], { includeDeps: false });
    assert.strictEqual(res.byId('contract:701').status, 'failed');
    assert.ok(/The SLA tier “Gold” is not in the target yet; migrate it first/.test(res.byId('contract:701').message), res.byId('contract:701').message);
  }],
  ['current: a contract with no SLA tier is created without one; group and rejected contracts are reported, not copied', async () => {
    const seed = (src) => { src.contracts.push({ id: 705, apiId: 1002, applicationId: 303, status: 'APPROVED', instanceType: 'group' }, { id: 706, apiId: 1005, applicationId: 303, status: 'REJECTED' }, { id: 707, apiId: 1005, applicationId: 301, status: 'APPROVED' }); };
    const env = await setup({ authMode: 'user', seed });
    let res;
    const calls = await spy(async () => { res = await migrate(env, ['contract:705', 'contract:706', 'contract:707']); });
    assert.strictEqual(res.byId('contract:705').status, 'advisory'); assert.ok(/API Group contract/.test(res.byId('contract:705').message));
    assert.strictEqual(res.byId('contract:706').status, 'advisory'); assert.ok(/Rejected in the source/.test(res.byId('contract:706').message));
    assert.strictEqual(res.byId('contract:707').status, 'created', res.byId('contract:707').message);
    const body = posts(calls, CONTRACTS).find((c) => c.body.applicationId === Number(env.idmap().clientapp['301'])).body;
    assert.ok(!('requestedTierId' in body), 'no tier sent: ' + JSON.stringify(body));
    assert.strictEqual(posts(calls, CONTRACTS).length, 1);
  }],
  ['current: without a target admin sign-in the contracts are skipped and nothing reaches the target', async () => {
    const env = await setup({ sourceAdmin: true });
    let res;
    const calls = await spy(async () => { res = await migrate(env, ['contract:701']); });
    assert.strictEqual(res.byId('contract:701').status, 'skipped');
    assert.ok(res.results.filter((r) => r.type === 'clientApp').every((r) => r.status === 'skipped'));
    assert.strictEqual(calls.filter((c) => c.side === 'target' && c.method !== 'GET' && /contracts|applications/.test(c.path)).length, 0, 'no contract or application write'); // SLA tiers use the service credential and are not blocked
  }],
  ['current: the report per application counts credentials and what became of each contract, and has no client ID or secret', async () => {
    const env = await setup({ authMode: 'user' });
    const job = newJob();
    await migrate(env, ['clientApp:301', 'clientApp:302', 'clientApp:303', ...ALL], {}, job);
    const rows = Object.fromEntries(job.appReport.map((r) => [r.name, r]));
    assert.strictEqual(rows['Mobile App'].credentials, 'preserved'); assert.strictEqual(rows['Mobile App'].summary, 'contracts: 1 created, 1 approved, 1 pending');
    assert.strictEqual(rows['Partner Portal'].summary, 'contracts: 1 created, 1 skipped');
    assert.strictEqual(rows['Batch Jobs'].summary, 'no contracts in this run');
    const text = JSON.stringify(job.appReport);
    for (const a of mock.state('source').clientApps) assert.ok(!text.includes(a.clientSecret) && !text.includes(a.clientId), 'no credential in the report');
    assert.ok(job.logs.some((l) => /Client applications: .*Mobile App \(credentials preserved; contracts: 1 created, 1 approved, 1 pending\)/.test(l.msg)), JSON.stringify(job.logs.map((l) => l.msg)));
    const dry = newJob();
    await migrate(await setup({ authMode: 'user' }), ['clientApp:301'], { dryRun: true }, dry);
    assert.strictEqual(dry.appReport, undefined, 'a dry run has no report');
  }],
  ['current: a contract whose application failed is skipped with it, and counts as skipped in the report', async () => {
    process.env.MOCK_GLOBAL_CLIENT_IDS = '1';
    try {
      const env = await setup({ authMode: 'user' });
      const job = newJob();
      const res = await migrate(env, ['clientApp:301', 'contract:701', 'contract:702'], {}, job); // preserve refused, no fallback
      assert.strictEqual(res.byId('clientApp:301').status, 'failed');
      assert.strictEqual(res.byId('contract:701').status, 'skipped');
      assert.ok(/not created \(failed\)/.test(job.appReport[0].credentials) && /2 skipped/.test(job.appReport[0].summary), JSON.stringify(job.appReport));
    } finally { delete process.env.MOCK_GLOBAL_CLIENT_IDS; }
  }],
]);
