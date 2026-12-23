'use strict';
// PR-024. Documented platform behaviour (not yet seen in a real run): a Connected App that acts on behalf of a user
// (authorization code flow) runs with the permissions of the user who signed in, limited to the app's scopes. So what the
// migration may do in user mode is the overlap of the app's scopes and the user's roles, and a user who is not an
// organization administrator reaches a business group or environment created during the run only through roles.
// Fix: "Sign in with Anypoint" is the default for each side. The signed-in user is the only credential, for every call
// (scan, migration, redeploy, cutover); lib/auth/routing.js applies only in service mode. Nothing is skipped because of
// the credential type. A user token that can't be refreshed pauses the run with "sign in again". The permission grid
// shows one column per side, the effective permissions; the run's scope check names the user and asks for roles.
process.env.MOCK_UNSCOPED_NEW_ENVS = '1'; // PR-012: new business groups and environments are not covered by scopes or roles
const { assert, mock, setup, signIn, migrate, spy, rejected, contract } = require('./helpers');
const { adminSummary } = require('../../lib/auth/routing');
const { checkGrid } = require('../../lib/permissions');
const { probePermissions } = require('../../lib/permissions');
const { loadHierarchy } = require('../../lib/adapters');

const until = async (fn, what, ms = 5000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 10)); } throw new Error('timeout: ' + what); };
const newJob = () => ({ results: [], logs: [], done: 0, total: 0, log(level, msg) { this.logs.push({ level, msg }); } });
const grid = (env) => checkGrid({ source: { client: env.src, cfg: env.srcCfg, connected: true }, target: { client: env.dst, cfg: env.dstCfg, connected: true } });
const scopeCheck = (env) => async () => probePermissions(env.dst, env.dstCfg, await loadHierarchy(env.dst, env.dstCfg.orgId));
const ADMIN_STEPS = ['bg:bg-fin', 'env:bg-retail-dev', 'connectedApp:ca-monitor', 'team:t-platform', 'user:src-user-3', 'roleGroup:rg-1'];

contract('PR-024', 'Sign in with Anypoint: the signed-in user is the credential for everything', [
  ['old: the Connected App token is refused where the user token is accepted (Connected App create)', async () => {
    await setup();
    const body = { client_name: 'x', grant_types: ['client_credentials'] };
    await rejected(() => mock.handle('target', 'POST', '/accounts/api/connectedApplications', {}, body, { Authorization: 'Bearer mock-token' }), { status: 403, match: /Not authorized/ });
    const r = mock.handle('target', 'POST', '/accounts/api/connectedApplications', {}, body, { Authorization: `Bearer ${mock.issueToken('target').access_token}` });
    assert.ok(r.client_id, 'the user token is accepted');
  }],
  ['old: a user who is not an organization administrator has the same gap as a Connected App in a new environment', async () => {
    const env = await setup();
    await migrate(env, ['env:bg-retail-prod']); // service mode: created, not covered
    const bg = env.idmap().bg['bg-retail']; const e = env.idmap().env['bg-retail-prod'];
    const t = mock.issueToken('target', { username: 'integration.lead' });
    await rejected(() => mock.handle('target', 'GET', `/apimanager/api/v1/organizations/${bg}/environments/${e}/apis`, {}, undefined, { Authorization: `Bearer ${t.access_token}` }), { status: 403, match: /Unauthorized/ });
    const admin = mock.issueToken('target');
    mock.handle('target', 'GET', `/apimanager/api/v1/organizations/${bg}/environments/${e}/apis`, {}, undefined, { Authorization: `Bearer ${admin.access_token}` }); // an organization administrator is covered
  }],
  ['current: as an organization administrator nothing is skipped because of the credential: every admin-only step is done', async () => {
    const env = await setup({ authMode: 'user' });
    const { results, byId } = await migrate(env, ADMIN_STEPS);
    assert.ok(!results.some((r) => r.status === 'skipped' || r.status === 'failed'), JSON.stringify(results.filter((r) => ['skipped', 'failed'].includes(r.status)).map((r) => [r.name, r.message])));
    assert.ok(['created', 'partial'].includes(byId('connectedApp:ca-monitor').status) && /^New client ID/.test(byId('connectedApp:ca-monitor').message), byId('connectedApp:ca-monitor').message);
    assert.strictEqual(byId('bg:bg-fin').status, 'created', byId('bg:bg-fin').message); assert.ok(/entitlements set/.test(byId('bg:bg-fin').message));
    assert.strictEqual(byId('user:src-user-3').status, 'pending');
    assert.ok(['created', 'partial'].includes(byId('roleGroup:rg-1').status), byId('roleGroup:rg-1').message);
  }],
  ['current: the plan has no "needs the admin session" count in user mode, and keeps it in service mode', async () => {
    const env = await setup();
    const items = ['connectedApp:ca-monitor', 'team:t-platform', 'user:src-user-3'].map(env.item);
    assert.strictEqual(adminSummary(items, {}, { target: false }, { target: 'user' }).total, 0);
    assert.strictEqual(adminSummary(items, {}, { target: false }, { target: 'service' }).total, 3);
  }],
  ['current: every call goes out with the signed-in user\'s token, never the Connected App\'s', async () => {
    const env = await setup({ authMode: 'user' });
    const calls = await spy(async () => { await migrate(env, ['env:bg-retail-dev', 'connectedApp:ca-monitor']); });
    const sent = calls.filter((c) => c.fn === 'handle' && !/oauth2\/token/.test(c.path));
    assert.ok(sent.length > 5);
    assert.ok(sent.every((c) => /^Bearer mock-admin-/.test(c.headers.Authorization)), 'a call used another token: ' + sent.filter((c) => !/^Bearer mock-admin-/.test(c.headers.Authorization)).map((c) => c.path));
  }],
  ['current: an expired access token is refreshed once and the run carries on', async () => {
    const env = await setup({ authMode: 'user' });
    mock.expireTokens('target');
    let res;
    const calls = await spy(async () => { res = await migrate(env, ['env:bg-retail-dev']); });
    assert.strictEqual(res.byId('env:bg-retail-dev').status, 'created', res.byId('env:bg-retail-dev').message);
    assert.strictEqual(calls.filter((c) => c.method === 'POST' && /oauth2\/token/.test(c.path) && c.body.grant_type === 'refresh_token').length, 1, 'one refresh');
  }],
  ['current: when the sign-in can\'t be refreshed the run pauses with "sign in again", and carries on after a new sign-in', async () => {
    const env = await setup({ authMode: 'user' });
    await signIn(env, 'target', { mode: 'bearer' }); // a pasted token has no refresh token
    mock.expireTokens('target');
    const job = newJob();
    const run = migrate(env, ['env:bg-retail-dev'], {}, job);
    await until(() => job.pause, 'pause');
    assert.strictEqual(job.pause.reason, 'adminSession'); assert.strictEqual(job.pause.mode, 'user');
    assert.ok(/The sign-in for the Hyperforce region org has expired: sign in again on the Connect page/.test(job.pause.message), job.pause.message);
    await signIn(env, 'target', { mode: 'bearer' });
    job.pause.resolve('recheck');
    const { byId } = await run;
    assert.strictEqual(byId('env:bg-retail-dev').status, 'created', byId('env:bg-retail-dev').message);
  }],
  ['current: signed out, nothing is sent and the item says so', async () => {
    const env = await setup({ authMode: 'user' });
    env.sessions.target.clear();
    let res;
    const calls = await spy(async () => { res = await migrate(env, ['env:bg-retail-dev']); });
    // the first thing the run needs from the target is its business group, and that is where it stops
    assert.strictEqual(res.byId('bg:bg-retail').status, 'skipped');
    assert.strictEqual(res.byId('bg:bg-retail').message, 'Not signed in to the Hyperforce region org: sign in on the Connect page');
    assert.strictEqual(res.byId('env:bg-retail-dev').status, 'skipped', 'dependants are skipped too');
    assert.strictEqual(calls.filter((c) => c.side === 'target').length, 0, 'no call reached the target');
  }],
  ['current: the grid has one column per side, and shows a non-admin user\'s gap in a new environment', async () => {
    const env = await setup({ authMode: 'user', user: 'integration.lead' });
    await migrate(env, ['env:bg-retail-prod']);
    const g = await grid(env);
    assert.deepStrictEqual(g.columns.map((c) => c.key), ['source/user', 'target/user']); assert.strictEqual(g.allUser, true);
    assert.strictEqual(g.columns[1].user, 'integration.lead');
    const cell = g.cells['service:apim|target/user'];
    assert.ok(cell && cell.denied.some((w) => /Prod/.test(w)), 'the user is denied API Manager in the new Prod environment: ' + JSON.stringify(cell));
    const admin = await setup({ authMode: 'user' });
    await migrate(admin, ['env:bg-retail-prod']);
    const ga = await grid(admin);
    assert.ok(ga.cells['service:apim|target/user'].denied.length === 0, 'an organization administrator is covered: ' + JSON.stringify(ga.cells['service:apim|target/user']));
  }],
  ['current: the scope check names the user and asks for roles, not for Connected App scopes', async () => {
    const env = await setup({ authMode: 'user', user: 'integration.lead' });
    const job = newJob();
    const run = migrate(env, ['api:1002'], { scopeCheck: scopeCheck(env), signedInUser: 'integration.lead' }, job);
    await until(() => job.pause, 'pause');
    assert.strictEqual(job.pause.reason, 'scopes'); assert.strictEqual(job.pause.mode, 'user'); assert.strictEqual(job.pause.user, 'integration.lead');
    assert.ok(job.logs.some((l) => /Paused: the signed-in user \(integration.lead\) is missing permissions/.test(l.msg) && /Ask an organization administrator to give this user roles/.test(l.msg)), JSON.stringify(job.logs.map((l) => l.msg)));
    job.pause.resolve('continue');
    const { byId } = await run;
    const m = byId('api:1002').message;
    assert.strictEqual(byId('api:1002').status, 'failed');
    assert.ok(/the signed-in user \(integration.lead\) has no API Manager permission/.test(m) && /Ask an organization administrator to give this user a role there/.test(m) && !/Connected App/.test(m), m);
  }],
  ['current: an organization administrator is not paused for the new environments', async () => {
    const env = await setup({ authMode: 'user' });
    const job = newJob();
    const { byId } = await migrate(env, ['api:1002'], { scopeCheck: scopeCheck(env), signedInUser: 'platform.admin' }, job);
    assert.ok(!job.pause && !job.logs.some((l) => /Paused/.test(l.msg)), 'no pause');
    assert.ok(['created', 'partial'].includes(byId('api:1002').status), byId('api:1002').message);
  }],
]);
