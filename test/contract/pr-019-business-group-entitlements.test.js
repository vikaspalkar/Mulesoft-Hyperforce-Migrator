'use strict';
// PR-019. Real error (third cross-org run, 2026-11-10): POST /accounts/api/organizations → 403 "Only an admin of the
// parent sub organization can update the entitlements", for every business group. It stayed the same after the person
// gave the Connected App every scope: a Connected App can't set entitlements.
// Cause: the create body always carried entitlements (createSubOrgs / createEnvironments / globalDeployment flags and
// the source vCore / static IP allocations); the "without allocations" retry still sent the flags.
// Fix: create with name, parent and owner only; read the new business group back; try one separate update for the
// entitlements that differ from the source; when refused, report them as an org-admin step (partial) and don't retry
// for the other business groups in the run.
const { assert, mock, setup, migrate, spy, rejected, contract } = require('./helpers');

const creates = (calls) => calls.filter((c) => c.side === 'target' && c.method === 'POST' && c.path === '/accounts/api/organizations');
const updates = (calls) => calls.filter((c) => c.side === 'target' && c.method === 'PUT' && /^\/accounts\/api\/organizations\/[^/]+$/.test(c.path));

contract('PR-019', 'Business groups are created without entitlements; entitlements become an org-admin step', [
  ['old: a create that carries entitlements is rejected with 403', async () => {
    await setup();
    await rejected(() => mock.handle('target', 'POST', '/accounts/api/organizations', {}, { name: 'Retail', parentOrganizationId: mock.DST_ROOT, ownerId: 'demo-owner-user', entitlements: { createSubOrgs: true, createEnvironments: true, globalDeployment: false } }), { status: 403, match: /Only an admin of the parent sub organization can update the entitlements/ });
  }],
  ['current: created without entitlements; the refused update becomes one org-admin step, tried once per run', async () => {
    const env = await setup();
    let res;
    const calls = await spy(async () => { res = await migrate(env, ['bg:bg-retail', 'bg:bg-fin']); });
    for (const id of ['bg:bg-retail', 'bg:bg-fin']) {
      const r = res.byId(id);
      assert.strictEqual(r.status, 'partial', r.message);
      assert.ok(/Created without entitlements/.test(r.message) && /org admin/.test(r.message) && /vCoresProduction/.test(r.message), r.message);
    }
    assert.ok(creates(calls).every((c) => !('entitlements' in c.body)), 'no entitlements in any create');
    assert.strictEqual(updates(calls).length, 1, 'the entitlement update is tried once, then remembered as refused');
  }],
  ['current: a business group with nothing to set is simply created', async () => {
    const env = await setup();
    const { byId } = await migrate(env, ['bg:bg-pay']);
    assert.strictEqual(byId('bg:bg-pay').status, 'created', byId('bg:bg-pay').message);
  }],
  ['current: environments inside a business group created without entitlements still migrate', async () => {
    const env = await setup();
    const { byId } = await migrate(env, ['env:bg-retail-prod']);
    assert.strictEqual(byId('env:bg-retail-prod').status, 'created', byId('env:bg-retail-prod').message);
  }],
  ['current: when the caller may set entitlements, the allocations are applied by the update', async () => {
    process.env.MOCK_ALLOW_ENTITLEMENTS = '1';
    try {
      const env = await setup();
      const { byId } = await migrate(env, ['bg:bg-fin']);
      assert.strictEqual(byId('bg:bg-fin').status, 'created', byId('bg:bg-fin').message);
      assert.ok(/entitlements set: vCoresProduction 4/.test(byId('bg:bg-fin').message), byId('bg:bg-fin').message);
    } finally { delete process.env.MOCK_ALLOW_ENTITLEMENTS; }
  }],
  ['current: the failure message names the parent and the admin rule', async () => {
    const { describeFailure } = require('../../lib/engine');
    const e = Object.assign(new Error('POST /accounts/api/organizations → 403'), { status: 403, body: 'Only an admin of the parent sub organization can update the entitlements' });
    const msg = describeFailure(e, { type: 'businessGroup', name: 'BG_1', location: 'Root / BG_1' });
    assert.ok(/only an admin of the parent business group/i.test(msg) && /Root/.test(msg), msg);
  }],
  // Seen in a real run (2026-11-10): POST …/environments → 403 "The organization is not entitled to be able to create new environments."
  // on business groups that already existed. That is a setting of the business group, not a role of the signed-in user.
  ["current: a business group not entitled to create environments is explained as a business group setting, not a role", async () => {
    const env = await setup({ authMode: 'user' });
    await migrate(env, ['bg:bg-retail']);
    mock.state('target').orgs[env.idmap().bg['bg-retail']].entitlements.createEnvironments = false;
    const { byId } = await migrate(env, ['env:bg-retail-prod']);
    const r = byId('env:bg-retail-prod');
    assert.strictEqual(r.status, 'failed', r.message);
    assert.ok(/isn't entitled to create environments/.test(r.message) && /not of the signed-in user's role/.test(r.message) && /Business groups › its Settings, entitlements/.test(r.message) && !/give this user a role/.test(r.message), r.message);
    assert.ok(/not entitled to be able to create new environments/.test(r.message), 'the platform text is kept');
  }],
]);
