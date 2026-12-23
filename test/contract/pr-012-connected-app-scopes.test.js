'use strict';
// PR-012. Real error (first cross-org run, 2026-11-09): every API Manager, Secrets Manager and team-role write in an
// environment created earlier in the same run returned 403 ("AuthorizationError: Unauthorized" / "Permission denied" /
// "Forbidden"), while the same calls in an environment that already existed worked.
// Cause: a Connected App's scopes are granted per business group and environment; new ones are not covered.
// Fix: after business groups and environments, the run re-checks the Connected App's permissions and pauses with the
// list of missing scopes until a person adds them (re-check), continues anyway, or stops. Team roles are assigned one
// by one, so one denied role doesn't fail the whole team (since PR-020 they use the admin session).
process.env.MOCK_UNSCOPED_NEW_ENVS = '1';
const { assert, mock, setup, signIn, migrate, rejected, contract } = require('./helpers');
const { probePermissions } = require('../../lib/permissions');
const { loadHierarchy } = require('../../lib/adapters');

const until = async (fn, what, ms = 5000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 10)); } throw new Error('timeout: ' + what); };
const scopeCheck = (env) => async () => probePermissions(env.dst, env.dstCfg, await loadHierarchy(env.dst, env.dstCfg.orgId));
const newJob = () => ({ results: [], logs: [], done: 0, total: 0, log(level, msg) { this.logs.push({ level, msg }); } });

contract('PR-012', 'New business groups and environments need Connected App scopes before the rest of the run', [
  ['old: an API instance create in an environment created this run is rejected with 403', async () => {
    const env = await setup();
    await migrate(env, ['env:bg-retail-prod']);
    const bg = env.idmap().bg['bg-retail']; const e = env.idmap().env['bg-retail-prod'];
    await rejected(() => mock.handle('target', 'POST', `/apimanager/api/v1/organizations/${bg}/environments/${e}/apis`, {}, { instanceLabel: 'x', spec: { groupId: bg, assetId: 'a', version: '1.0.0' }, endpoint: { type: 'raml', uri: null, proxyUri: null } }, {}), { status: 403, match: /Unauthorized/ });
  }],
  ['old: without the scope check, the API instance in the new environment fails', async () => {
    const env = await setup();
    const { byId } = await migrate(env, ['api:1002']);
    assert.strictEqual(byId('api:1002').status, 'failed');
    assert.ok(/Permission denied: the Connected App has no API Manager permission/.test(byId('api:1002').message), byId('api:1002').message);
  }],
  ['current: the run pauses after environments, stays paused until scopes are added, then completes', async () => {
    const env = await setup();
    const job = newJob();
    const run = migrate(env, ['api:1002'], { scopeCheck: scopeCheck(env) }, job);
    await until(() => job.pause, 'pause');
    assert.ok(job.results.some((r) => r.type === 'environment' && r.status === 'created'), 'environments were created before the pause');
    assert.ok(!job.results.some((r) => r.type === 'apiInstance'), 'nothing after environments ran yet');
    assert.ok(job.pause.denied.some((d) => d.capability === 'apim' && /Prod/.test(d.where)), 'pause lists the missing API Manager scope: ' + JSON.stringify(job.pause.denied));
    const first = job.pause; first.resolve('recheck');                         // re-check before the scopes are added
    await until(() => job.pause && job.pause !== first, 'paused again');
    mock.grantScopes();                                                        // a person adds the scopes
    job.pause.resolve('recheck');
    const { byId } = await run;
    assert.strictEqual(job.pause, null, 'pause cleared');
    assert.ok(['created', 'partial'].includes(byId('api:1002').status) && /policies applied/.test(byId('api:1002').message), byId('api:1002').message);
    assert.ok(job.logs.some((l) => /Paused: the Connected App/.test(l.msg)) && job.logs.some((l) => /scopes now cover/.test(l.msg)), 'pause and resume are logged');
  }],
  ['current: continue anyway explains each denial, and a denied team role makes the team partial, not failed', async () => {
    const env = await setup();
    // Team roles go through the admin session since PR-020. A signed-in user who isn't an organization administrator
    // is limited like the Connected App: a role in an environment created this run is denied on its own.
    await signIn(env, 'target', { username: 'integration.lead' });
    const job = newJob();
    const run = migrate(env, ['team:t-platform', 'api:1002', 'api:1003'], { scopeCheck: scopeCheck(env) }, job);
    await until(() => job.pause, 'pause');
    assert.ok(job.pause.denied.every((d) => d.neededBy > 0), 'each denial says how many items need it');
    job.pause.resolve('continue');
    const { byId } = await run;
    const team = byId('team:t-platform');
    assert.strictEqual(team.status, 'partial', team.message);
    assert.ok(/could not be assigned/.test(team.message) && /CloudHub Developer/.test(team.message), 'the denied role is named: ' + team.message);
    assert.ok(/Permission denied/.test(byId('api:1002').message), byId('api:1002').message);
    // the same refused write in the same environment is not repeated: one explanation instead of another 403
    assert.strictEqual(byId('api:1003').status, 'skipped');
    assert.ok(/refused the same kind of change for “customer-api-prod”/.test(byId('api:1003').message), byId('api:1003').message);
  }],
  ['current: the check also runs when business groups and environments already existed (a re-run)', async () => {
    const env = await setup();
    await migrate(env, ['env:bg-retail-prod']);                                // first run: created, scopes never added
    const job = newJob();
    const run = migrate(env, ['api:1002'], { scopeCheck: scopeCheck(env) }, job);
    await until(() => job.pause, 'pause on a run that creates nothing');
    assert.ok(job.results.every((r) => r.status !== 'created'), 'nothing was created before the pause');
    assert.ok(job.pause.denied.some((d) => d.capability === 'apim'));
    mock.grantScopes(); job.pause.resolve('recheck');
    const { byId } = await run;
    assert.ok(['created', 'partial'].includes(byId('api:1002').status), byId('api:1002').message);
  }],
  ['current: denials that no remaining item needs do not pause the run', async () => {
    const env = await setup();
    const job = newJob();
    // only business groups, environments and an Exchange asset: the new Prod environment's API Manager denial is irrelevant
    await migrate(env, ['env:bg-retail-prod', 'asset:bg-retail:customer-types-fragment:1.0.0'], { scopeCheck: scopeCheck(env) }, job);
    assert.ok(!job.logs.some((l) => /Paused/.test(l.msg)), 'no pause: ' + JSON.stringify(job.logs.map((l) => l.msg)));
    assert.ok(job.logs.some((l) => /permissions cover everything left/.test(l.msg)));
  }],
  ['current: a dry run warns that the run will pause for scopes', async () => {
    const env = await setup();
    const { logs } = await migrate(env, ['api:1002'], { dryRun: true, scopeCheck: scopeCheck(env) });
    assert.ok(logs.some((l) => /Connected App permissions/.test(l.msg)), JSON.stringify(logs.map((l) => l.msg)));
  }],
  ['current: through the server, the job reports the pause and resumes on re-check', async () => {
    const app = require('../../server');
    const { startServer } = require('../lib/http');
    const { server, call } = await startServer(app);
    try {
      await call('POST', '/api/demo', { on: true, authMode: 'service' });
      await call('POST', '/api/test/source'); await call('POST', '/api/test/target');
      let r = await call('POST', '/api/inventory');
      for (let i = 0; i < 100 && (await call('GET', `/api/jobs/${r.json.jobId}`)).json.status === 'running'; i++) await new Promise((x) => setTimeout(x, 20));
      r = await call('POST', '/api/migrate', { ids: ['api:1002'], dryRun: false });
      const id = r.json.jobId; let j;
      for (let i = 0; i < 200; i++) { j = (await call('GET', `/api/jobs/${id}`)).json; if (j.pause) break; await new Promise((x) => setTimeout(x, 20)); }
      assert.ok(j.pause && j.pause.denied.length && !('resolve' in j.pause), 'job exposes the pause without internals: ' + JSON.stringify(j.pause));
      mock.grantScopes();
      r = await call('POST', `/api/jobs/${id}/continue`, { action: 'recheck' });
      assert.strictEqual(r.status, 200, JSON.stringify(r.json));
      for (let i = 0; i < 200 && j.status === 'running'; i++) { j = (await call('GET', `/api/jobs/${id}`)).json; await new Promise((x) => setTimeout(x, 20)); }
      assert.strictEqual(j.status, 'done');
      assert.ok(['created', 'partial'].includes(j.results.find((x) => x.id === 'api:1002').status));
    } finally { server.close(); }
  }],
]);
