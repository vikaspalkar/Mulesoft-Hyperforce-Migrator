'use strict';
// PR-001. Real error: BG create 400 "The user does not exist" (invalid ownerId).
// Fix: owner picker plus validation on Connect; the migrator refuses to create without an owner.
const { assert, mock, setup, migrate, spy, rejected, contract } = require('./helpers');

contract('PR-001', 'Business group owner must be an existing target user', [
  ['old: create without ownerId is rejected', async () => {
    await setup();
    await rejected(() => mock.handle('target', 'POST', '/accounts/api/organizations', {}, { name: 'Retail', parentOrganizationId: mock.DST_ROOT }), { status: 400, match: /ownerId/ });
  }],
  ['old: create with an ownerId that is not a user is rejected', async () => {
    await setup();
    await rejected(() => mock.handle('target', 'POST', '/accounts/api/organizations', {}, { name: 'Retail', parentOrganizationId: mock.DST_ROOT, ownerId: 'not-a-user' }), { status: 400, match: /The user does not exist/ });
  }],
  ['current: migrator creates the business group with the chosen owner', async () => {
    const env = await setup();
    const { byId } = await migrate(env, ['bg:bg-fin']);
    const r = byId('bg:bg-fin');
    // created; partial only because its allocations are left to an org admin (PR-019)
    assert.ok(['created', 'partial'].includes(r.status) && /^Created/.test(r.message), r.message);
    assert.ok(r.newId, 'new business group ID recorded');
  }],
  ['current: without an owner the migrator fails with guidance and sends no create', async () => {
    const env = await setup({ ownerId: '' });
    let res;
    const calls = await spy(async () => { res = await migrate(env, ['bg:bg-fin']); });
    const r = res.byId('bg:bg-fin');
    assert.strictEqual(r.status, 'failed');
    assert.ok(/owner on the Connect page/.test(r.message), r.message);
    assert.ok(!calls.some((c) => c.method === 'POST' && c.path === '/accounts/api/organizations'), 'no create request sent');
  }],
  ['current: Connect flags an owner ID that is not a target user', async () => {
    const app = require('../../server');
    const { startServer } = require('../lib/http');
    const { server, call } = await startServer(app);
    try {
      await call('POST', '/api/demo', { on: true });
      await call('PUT', '/api/config/target', { ownerId: 'not-a-user' });
      const r = await call('POST', '/api/test/target');
      assert.ok(r.json.ok, 'target connects');
      assert.strictEqual(r.json.owner && r.json.owner.ok, false, 'owner flagged as invalid: ' + JSON.stringify(r.json.owner));
    } finally { server.close(); }
  }],
]);
