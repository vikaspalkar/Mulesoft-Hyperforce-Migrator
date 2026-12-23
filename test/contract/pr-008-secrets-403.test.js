'use strict';
// PR-008. Real error: secret groups 403 "Permission denied" in one environment (the Connected App lacked the
// Secrets Manager scope there). Fix: describeFailure says which permission is missing and where.
process.env.MOCK_DENY_SECRETS = 'Prod';
const { assert, mock, setup, migrate, rejected, contract } = require('./helpers');

const SG = 'secretGroup:bg-retail-prod:sg-1';

contract('PR-008', 'A Secrets Manager 403 explains the missing permission and where', [
  ['old: the raw 403 carries no guidance', async () => {
    const env = await setup();
    await migrate(env, ['env:bg-retail-prod']);
    const envId = env.idmap().env['bg-retail-prod'];
    const bgId = env.idmap().bg['bg-retail'];
    const e = await rejected(() => mock.handle('target', 'GET', `/secrets-manager/api/v1/organizations/${bgId}/environments/${envId}/secretGroups`, {}, undefined, {}), { status: 403, match: /Permission denied/ });
    assert.ok(!/Secrets Manager permission/.test(e.message), 'the raw error alone does not say what to fix');
  }],
  ['current: the run result names the permission and the business group / environment', async () => {
    const env = await setup();
    const { byId } = await migrate(env, [SG]);
    const r = byId(SG);
    assert.strictEqual(r.status, 'failed');
    assert.ok(r.message.startsWith('Permission denied: the Connected App has no Secrets Manager permission in '), r.message);
    assert.ok(/Retail › Prod/.test(r.message), 'location included: ' + r.message);
    assert.ok(/Add that scope/.test(r.message), 'next step included');
  }],
]);
