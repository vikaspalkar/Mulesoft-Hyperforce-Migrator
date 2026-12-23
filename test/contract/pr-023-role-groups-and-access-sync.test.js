'use strict';
// PR-023. From the official client source, not yet seen in a real run: legacy role groups live under
// /accounts/api/organizations/{org}/rolegroups (list, create, roles) and, like Connected Apps, are managed with a user,
// not a Connected App. A user's own role group assignments are read from /users/{id}/rolegroups.
// Fix: role groups are scanned and recreated by name with the admin session (roles matched by name in the target
// catalogue, scopes remapped). Additive: an existing group only gets the roles it lacks, nothing is removed. Direct
// user assignments and organization security settings are reported (no documented API sets them). Group mappings are
// skipped cleanly, without making the team `partial`, when the target has no identity provider at all.
const { assert, mock, setup, signIn, migrate, spy, rejected, contract } = require('./helpers');

const SERVICE = { Authorization: 'Bearer mock-token' };
const writes = (calls) => calls.filter((c) => c.side === 'target' && c.method !== 'GET' && /\/rolegroups/.test(c.path));
const RG = ['env:bg-retail-dev', 'roleGroup:rg-1'];

contract('PR-023', 'Role groups are recreated by name with the admin session; direct permissions and settings are reported', [
  ['old: creating a role group with the Connected App is rejected with 403', async () => {
    await setup();
    await rejected(() => mock.handle('target', 'POST', '/accounts/api/organizations/x/rolegroups', {}, { name: 'x' }, SERVICE), { status: 403, match: /Not authorized/ });
  }],
  ['old: reading role groups with the Connected App is rejected with 403', async () => {
    await setup();
    await rejected(() => mock.handle('source', 'GET', '/accounts/api/organizations/x/rolegroups', {}, undefined, SERVICE), { status: 403 });
  }],
  ['current: without a US cloud admin session the scan leaves role groups out and says why, without a warning', async () => {
    const env = await setup();
    assert.ok(!env.inventory.items.some((i) => i.type === 'roleGroup' || i.type === 'userPermission'));
    assert.ok(env.inventory.adminSkipped.includes('role groups'), JSON.stringify(env.inventory.adminSkipped));
    assert.strictEqual(env.inventory.warnings.length, 0, env.inventory.warnings.join('|'));
  }],
  ['current: with the admin session role groups and direct user assignments are scanned', async () => {
    const env = await setup({ sourceAdmin: true });
    const g = env.item('roleGroup:rg-1');
    assert.strictEqual(g.meta.roles.length, 2); assert.ok(g.meta.roles.every((r) => r.name && r.context_params));
    const p = env.item('userPermission:src-user-2');
    assert.ok(/Legacy Integrators/.test(p.summary), p.summary);
    assert.strictEqual(p.support, 'advisory');
    assert.strictEqual(env.inventory.adminSkipped.length, 0);
  }],
  ['current: without a target admin session the role group is skipped and nothing is written', async () => {
    const env = await setup({ sourceAdmin: true });
    let res;
    const calls = await spy(async () => { res = await migrate(env, RG); });
    assert.strictEqual(res.byId('roleGroup:rg-1').status, 'skipped');
    assert.strictEqual(res.byId('roleGroup:rg-1').message, 'Needs an admin session for role groups: sign in on the Connect page');
    assert.strictEqual(writes(calls).length, 0);
  }],
  ['current: the role group is created with its roles matched by name and scoped to the target', async () => {
    const env = await setup({ sourceAdmin: true });
    await signIn(env, 'target');
    const { byId } = await migrate(env, RG);
    const r = byId('roleGroup:rg-1');
    assert.strictEqual(r.status, 'created', r.message);
    assert.ok(/2 roles added/.test(r.message) && /converting this one to a team/.test(r.message), r.message);
    const roles = mock.handle('target', 'GET', `/accounts/api/organizations/x/rolegroups/${r.newId}/roles`, {}, undefined, { Authorization: `Bearer ${mock.issueToken('target').access_token}` }).data;
    assert.deepStrictEqual(roles.map((x) => x.role_id).sort(), ['hf-chdev', 'hf-orgadmin']);
    assert.ok(roles.some((x) => x.role_id === 'hf-orgadmin' && x.context_params.org === mock.DST_ROOT), 'organization remapped to the target root');
    assert.ok(roles.some((x) => x.role_id === 'hf-chdev' && /^mock-env-/.test(x.context_params.envId)), 'environment remapped to the new target environment');
  }],
  ['current: a role whose scope is not in the target is skipped and counted', async () => {
    const env = await setup({ sourceAdmin: true });
    await signIn(env, 'target');
    const { byId } = await migrate(env, ['roleGroup:rg-1']); // the Dev environment is not part of this run
    assert.strictEqual(byId('roleGroup:rg-1').status, 'partial', byId('roleGroup:rg-1').message);
    assert.ok(/1 role skipped \(role or scope not in the target\)/.test(byId('roleGroup:rg-1').message), byId('roleGroup:rg-1').message);
  }],
  ['current: re-run is idempotent; an existing group is only topped up, never changed or emptied (additive)', async () => {
    const env = await setup({ sourceAdmin: true });
    await signIn(env, 'target');
    await migrate(env, RG);
    let res;
    let calls = await spy(async () => { res = await migrate(env, RG); });
    assert.strictEqual(res.byId('roleGroup:rg-1').status, 'exists');
    assert.ok(/0 roles added/.test(res.byId('roleGroup:rg-1').message), res.byId('roleGroup:rg-1').message);
    assert.strictEqual(writes(calls).length, 0, 'nothing written on the second run');
    // a group that already has a different role in the target keeps it
    const env2 = await setup({ sourceAdmin: true, seed: (s, t) => { t.roleGroups.push({ role_group_id: 'hf-rg-x', name: 'Legacy Integrators', description: '', external_names: [], roles: [{ role_id: 'hf-chdev', name: 'CloudHub Developer', context_params: { org: mock.DST_ROOT } }] }); } });
    await signIn(env2, 'target');
    calls = await spy(async () => { res = await migrate(env2, RG); });
    assert.strictEqual(res.byId('roleGroup:rg-1').status, 'exists');
    assert.ok(!calls.some((c) => c.method === 'DELETE' || (c.method === 'PUT' && /rolegroups/.test(c.path))), 'nothing removed or replaced');
    const roles = mock.state('target').roleGroups.find((g) => g.role_group_id === 'hf-rg-x').roles;
    assert.ok(roles.some((x) => x.context_params.org === mock.DST_ROOT) && roles.length >= 2, 'the existing role is kept and the missing ones were added');
  }],
  ['current: direct user assignments and organization settings are report-only', async () => {
    const env = await setup({ sourceAdmin: true });
    const { byId } = await migrate(env, ['userPermission:src-user-2', `orgSetting:${mock.SRC_ROOT}`]);
    assert.strictEqual(byId('userPermission:src-user-2').status, 'advisory');
    assert.ok(/Move them to teams/.test(byId('userPermission:src-user-2').message), byId('userPermission:src-user-2').message);
    const s = byId(`orgSetting:${mock.SRC_ROOT}`);
    assert.strictEqual(s.status, 'advisory'); assert.ok(/MFA required: on/.test(s.message) && /No documented API/.test(s.message), s.message);
  }],
  ['current: group mappings are skipped cleanly when the target has no identity provider, and do not make the team partial', async () => {
    const seed = (s, t) => { s.teamRoles['t-platform'] = [s.teamRoles['t-platform'][0]]; s.teamMembers['t-platform'] = [s.teamMembers['t-platform'][0]]; t.idpsTarget = []; };
    const env = await setup({ seed });
    await signIn(env, 'target');
    const { byId } = await migrate(env, ['team:t-platform']);
    const r = byId('team:t-platform');
    assert.strictEqual(r.status, 'created', r.message);
    assert.ok(/0 group mappings copied, 2 skipped: no identity provider configured in the target/.test(r.message), r.message);
  }],
  ['current: with another identity provider in the target, an unmatched mapping still marks the team partial', async () => {
    const seed = (s) => { s.teamRoles['t-platform'] = [s.teamRoles['t-platform'][0]]; s.teamMembers['t-platform'] = [s.teamMembers['t-platform'][0]]; };
    const env = await setup({ seed });
    await signIn(env, 'target');
    const { byId } = await migrate(env, ['team:t-platform']);
    assert.strictEqual(byId('team:t-platform').status, 'partial', byId('team:t-platform').message);
    assert.ok(/1 skipped \(that identity provider is not configured in the target\)/.test(byId('team:t-platform').message), byId('team:t-platform').message);
  }],
]);
