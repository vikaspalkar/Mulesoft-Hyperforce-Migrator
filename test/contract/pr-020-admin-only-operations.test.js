'use strict';
// PR-020. Real error (second cross-org run, 2026-11-09): every POST /accounts/api/connectedApplications returned 403
// "Not authorized to access this resource" for the client-credentials Connected App (OQ-007). PR-019 (2026-11-10)
// showed the same for business group entitlements: only an admin (a user) may, not a Connected App with every scope.
// Fix: two credentials per org. lib/auth/routing.js routes admin-only operations (Connected App create and scopes,
// team roles, team members, entitlements, …) to the admin session: a user signed in on the Connect page. Without a
// session the item is `skipped` with "Needs an admin session for …" and the call is never attempted.
const { assert, mock, setup, signIn, migrate, spy, rejected, contract } = require('./helpers');
const { adminSummary } = require('../../lib/auth/routing');
const { NeedsAdminError } = require('../../lib/errors');

const SERVICE = { Authorization: 'Bearer mock-token' };
const cappCreates = (calls) => calls.filter((c) => c.side === 'target' && c.method === 'POST' && c.path === '/accounts/api/connectedApplications');

contract('PR-020', 'Admin-only operations use the admin session; without one they are skipped, never attempted', [
  ['old: creating a Connected App with the client-credentials Connected App is rejected with 403', async () => {
    await setup();
    await rejected(() => mock.handle('target', 'POST', '/accounts/api/connectedApplications', {}, { client_name: 'x', grant_types: ['client_credentials'] }, SERVICE), { status: 403, match: /Not authorized to access this resource/ });
  }],
  ['old: assigning a non-Exchange team role with the Connected App is rejected with 403', async () => {
    await setup();
    await rejected(() => mock.handle('target', 'POST', '/accounts/api/organizations/x/teams/hf-t-root/roles', {}, [{ role_id: 'hf-chdev', context_params: { org: mock.DST_ROOT } }], SERVICE), { status: 403, match: /Not authorized/ });
  }],
  ['current: without an admin session a Connected App is skipped, not failed, and no create is sent', async () => {
    const env = await setup();
    let res;
    const calls = await spy(async () => { res = await migrate(env, ['connectedApp:ca-cicd-prod']); });
    const r = res.byId('connectedApp:ca-cicd-prod');
    assert.strictEqual(r.status, 'skipped', r.message);
    assert.strictEqual(r.message, 'Needs an admin session for creating Connected Apps: sign in on the Connect page');
    assert.strictEqual(cappCreates(calls).length, 0, 'the create was never attempted');
  }],
  ['current: with an admin session the Connected App is created, scopes set, the secret goes to the credential store only', async () => {
    const env = await setup();
    await signIn(env, 'target');
    let res;
    const calls = await spy(async () => { res = await migrate(env, ['connectedApp:ca-cicd-prod']); });
    const r = res.byId('connectedApp:ca-cicd-prod');
    // partial: two of its scopes point at an environment that isn't in this one-item selection
    assert.ok(['created', 'partial'].includes(r.status) && /^New client ID hf-ca-/.test(r.message), r.message);
    const create = cappCreates(calls)[0];
    assert.ok(create && /^Bearer mock-admin-/.test(create.headers.Authorization), 'the create used the admin session');
    assert.strictEqual(env.credentials.size, 1, 'the new secret is in the credential store');
    assert.ok(!/demo-secret/.test(JSON.stringify(res.results)) && !/demo-secret/.test(JSON.stringify(res.logs)), 'the secret is not in results or logs');
  }],
  ['current: without an admin session a team is created, its roles and members are reported as needing the session', async () => {
    const env = await setup();
    let res;
    const calls = await spy(async () => { res = await migrate(env, ['team:t-platform']); });
    const r = res.byId('team:t-platform');
    assert.strictEqual(r.status, 'partial', r.message);
    assert.ok(/Needs an admin session for team roles: sign in on the Connect page/.test(r.message) && /Needs an admin session for team members/.test(r.message), r.message);
    assert.ok(!calls.some((c) => c.side === 'target' && c.method !== 'GET' && /\/teams\/[^/]+\/(roles|members)/.test(c.path)), 'no role or member write was attempted');
  }],
  ['current: with an admin session team roles are assigned through it', async () => {
    const env = await setup();
    await signIn(env, 'target');
    const { byId } = await migrate(env, ['team:t-platform']);
    const r = byId('team:t-platform');
    // the environment-scoped role can't be mapped in a team-only selection (that environment isn't in the target)
    assert.ok(/1 role assigned/.test(r.message) && !/could not be assigned|Needs an admin session/.test(r.message), r.message);
  }],
  ['current: with an organization administrator signed in, business group entitlements are set (PR-019 admin step)', async () => {
    const env = await setup();
    await signIn(env, 'target');
    const { byId } = await migrate(env, ['bg:bg-fin']);
    assert.strictEqual(byId('bg:bg-fin').status, 'created', byId('bg:bg-fin').message);
    assert.ok(/entitlements set: vCoresProduction 4/.test(byId('bg:bg-fin').message), byId('bg:bg-fin').message);
  }],
  ['current: the utility\'s own Connected Apps (service and admin) are skipped, never copied', async () => {
    const seed = (src) => { for (const id of ['contract-src', 'test-admin-app']) { src.connectedApps.push({ client_id: id, client_name: `Utility ${id}`, grant_types: ['client_credentials'] }); src.capps[id] = { client_id: id, client_name: `Utility ${id}`, grant_types: ['client_credentials'], scopes: [] }; } };
    const env = await setup({ seed });
    await signIn(env, 'source'); await signIn(env, 'target');
    let res;
    const calls = await spy(async () => { res = await migrate(env, ['connectedApp:contract-src', 'connectedApp:test-admin-app']); });
    for (const id of ['connectedApp:contract-src', 'connectedApp:test-admin-app']) {
      assert.strictEqual(res.byId(id).status, 'skipped', res.byId(id).message);
      assert.ok(/a Connected App the utility signs in with/.test(res.byId(id).message), res.byId(id).message);
    }
    assert.strictEqual(cappCreates(calls).length, 0);
  }],
  ['current: client.as("admin") without a session throws before sending anything', async () => {
    const env = await setup();
    let err = null;
    const calls = await spy(async () => { try { await env.dst.as('admin', 'connectedApps.create').request('GET', '/accounts/api/connectedApplications'); } catch (e) { err = e; } });
    assert.ok(err instanceof NeedsAdminError && err.code === 'NEEDS_ADMIN', String(err));
    assert.strictEqual(calls.length, 0, 'nothing was sent');
  }],
  ['current: the plan counts the selected items that need the admin session', async () => {
    const env = await setup();
    const items = ['connectedApp:ca-cicd-prod', 'connectedApp:ca-monitor', 'team:t-platform', 'env:bg-retail-prod'].map(env.item);
    const s = adminSummary(items, {}, { target: false });
    assert.strictEqual(s.total, 3); assert.strictEqual(s.whole, 2); assert.strictEqual(s.missing.target, 3);
    assert.strictEqual(adminSummary(items, {}, { target: true }).missing.target, 0);
  }],
  ['current: a dry run without an admin session reports admin-only items as skipped and says how many', async () => {
    const env = await setup();
    const { byId, logs } = await migrate(env, ['connectedApp:ca-cicd-prod'], { dryRun: true });
    assert.strictEqual(byId('connectedApp:ca-cicd-prod').status, 'skipped');
    assert.ok(logs.some((l) => /1 item\(s\) need the admin session/.test(l.msg)), JSON.stringify(logs.map((l) => l.msg)));
  }],
]);
