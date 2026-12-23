'use strict';
// PR-022. Documented platform behaviour: local users can't be created through the API. They are invited and become users when
// they accept. An invitation expires after a week and there is no resend, so a new one is posted. (The request body itself,
// an array of { email, teams }, is PR-029.)
// Fix: users are scanned (never passwords) and migrated by invitation with the signed-in user (admin session). A user who is
// already in the target is "already a member"; an open invitation is "invite pending" (pending acceptance, not a failure); an
// expired one is sent again; a re-run sends nothing twice and adds team memberships for users who have since joined. The
// reply's invite code is a credential and is never kept.
const { assert, mock, setup, signIn, migrate, spy, rejected, contract } = require('./helpers');

const SERVICE = { Authorization: 'Bearer mock-token' };
const INVITES = `/accounts/api/organizations/${mock.DST_ROOT}/invites`;
const posts = (calls) => calls.filter((c) => c.side === 'target' && c.method === 'POST' && /\/invites$/.test(c.path));
const USERS = ['user:src-user-1', 'user:src-user-2', 'user:src-user-3', 'user:src-user-4', 'user:src-user-5', 'user:src-user-6'];
const emails = (calls) => posts(calls).flatMap((c) => c.body.map((x) => x.email)).sort();

contract('PR-022', 'Users are invited, not created; pending acceptance is not a failure', [
  ['old: an invitation sent with the Connected App is rejected with 403', async () => {
    await setup();
    await rejected(() => mock.handle('target', 'POST', INVITES, {}, [{ email: 'user@example.com' }], SERVICE), { status: 403, match: /Not authorized/ });
  }],
  ['old: a second invitation for an email that is already pending is rejected with 409', async () => {
    await setup();
    const admin = { Authorization: `Bearer ${mock.issueToken('target').access_token}` };
    await rejected(() => mock.handle('target', 'POST', INVITES, {}, [{ email: 'pending.person@example.invalid' }], admin), { status: 409, match: /already has a pending invitation/ });
  }],
  ['old: an invitation for someone who is already a user is rejected with 409', async () => {
    await setup();
    const admin = { Authorization: `Bearer ${mock.issueToken('target').access_token}` };
    await rejected(() => mock.handle('target', 'POST', INVITES, {}, [{ email: 'integration.lead@example.invalid' }], admin), { status: 409, match: /already belongs to a user/ });
  }],
  ['current: users are scanned with name, email, username and enabled, never a password', async () => {
    const env = await setup();
    const u = env.item('user:src-user-3');
    assert.strictEqual(u.type, 'user'); assert.strictEqual(u.meta.email, 'new.hire@example.invalid'); assert.strictEqual(u.meta.enabled, true);
    assert.strictEqual(env.item('user:src-user-6').meta.enabled, false);
    assert.ok(env.inventory.items.filter((i) => i.type === 'user').every((i) => !/pass(word)?|secret|token/i.test(JSON.stringify(i.meta))), 'no credentials in user items');
  }],
  ['current: without an admin session users who exist are recorded, the others are skipped and no invitation is sent', async () => {
    const env = await setup();
    let res;
    const calls = await spy(async () => { res = await migrate(env, USERS); });
    assert.strictEqual(res.byId('user:src-user-1').status, 'exists'); assert.ok(/^Already a member of the target org/.test(res.byId('user:src-user-1').message));
    assert.strictEqual(res.byId('user:src-user-2').status, 'exists');
    for (const id of ['user:src-user-3', 'user:src-user-4', 'user:src-user-5']) {
      assert.strictEqual(res.byId(id).status, 'skipped', res.byId(id).message);
      assert.strictEqual(res.byId(id).message, 'Needs an admin session for user invitations: sign in on the Connect page');
    }
    assert.strictEqual(posts(calls).length, 0, 'no invitation was attempted');
  }],
  ['current: with the admin session new users are invited, an open invitation stays pending, an expired one is sent again', async () => {
    const env = await setup({ authMode: 'user' });
    let res;
    const calls = await spy(async () => { res = await migrate(env, USERS); });
    assert.strictEqual(res.byId('user:src-user-3').status, 'pending'); assert.ok(/^Invited without a team \(valid for 7 days\): pending acceptance/.test(res.byId('user:src-user-3').message), res.byId('user:src-user-3').message);
    assert.strictEqual(res.byId('user:src-user-4').status, 'pending'); assert.ok(/^Invite pending: sent on/.test(res.byId('user:src-user-4').message), res.byId('user:src-user-4').message);
    assert.strictEqual(res.byId('user:src-user-5').status, 'pending'); assert.ok(/^The earlier invitation expired; invited again without a team/.test(res.byId('user:src-user-5').message), res.byId('user:src-user-5').message);
    assert.strictEqual(res.byId('user:src-user-6').status, 'advisory'); assert.ok(/Disabled/.test(res.byId('user:src-user-6').message));
    assert.deepStrictEqual(emails(calls), ['expired.person@example.invalid', 'new.hire@example.invalid'], 'only the new and the expired user were invited');
    assert.strictEqual(posts(calls).length, 1, 'in one call');
    assert.ok(/^Bearer mock-admin-/.test(posts(calls)[0].headers.Authorization), 'sent with the admin session');
    assert.ok(!res.results.some((r) => r.status === 'failed'), 'pending acceptance is not a failure');
  }],
  ['current: the invite code in the reply is never kept in results, logs or the credential store', async () => {
    const env = await setup({ authMode: 'user' });
    const { results, logs } = await migrate(env, ['user:src-user-3']);
    assert.ok(!/mock-invite-code/.test(JSON.stringify([results, logs])), 'not in results or logs');
    assert.strictEqual(env.credentials.size, 0, 'not in the credential store');
    assert.ok(!/mock-invite-code/.test(JSON.stringify(env.idmap())), 'not in the ID map');
  }],
  ['current: a re-run sends nothing twice', async () => {
    const env = await setup({ authMode: 'user' });
    await migrate(env, USERS);
    let res;
    const calls = await spy(async () => { res = await migrate(env, USERS); });
    assert.strictEqual(posts(calls).length, 0, 'no second invitation');
    assert.deepStrictEqual(['user:src-user-3', 'user:src-user-4', 'user:src-user-5'].map((id) => res.byId(id).status), ['pending', 'pending', 'pending']);
    assert.ok(/^Invite pending: sent on/.test(res.byId('user:src-user-3').message), res.byId('user:src-user-3').message);
  }],
  ['current: a dry run says what it would send and sends nothing', async () => {
    const env = await setup({ authMode: 'user' });
    let res;
    const calls = await spy(async () => { res = await migrate(env, USERS, { dryRun: true }); });
    assert.strictEqual(res.byId('user:src-user-3').status, 'would-create'); assert.ok(/^Would invite without a team/.test(res.byId('user:src-user-3').message));
    assert.ok(/^Would invite again \(the earlier invitation expired\)/.test(res.byId('user:src-user-5').message), res.byId('user:src-user-5').message);
    assert.strictEqual(posts(calls).length, 0);
  }],
  ['current: team members who were invited show as pending acceptance; after they join, a re-run adds them to their teams', async () => {
    const env = await setup({ authMode: 'user' });
    const ids = ['team:t-platform', 'user:src-user-3'];
    let res = await migrate(env, ids);
    assert.ok(/^Invited with 1 team/.test(res.byId('user:src-user-3').message), res.byId('user:src-user-3').message);
    res = await migrate(env, ids);                                               // invited, not joined: the team reports them as pending
    assert.ok(/pending acceptance of their invitation/.test(res.byId('team:t-platform').message), res.byId('team:t-platform').message);
    mock.acceptInvite('target', 'new.hire@example.invalid');
    res = await migrate(env, ids);                                               // joined: the team adds them, the user is a member
    assert.strictEqual(res.byId('user:src-user-3').status, 'exists');
    const teamId = res.byId('team:t-platform').newId;
    const members = mock.handle('target', 'GET', `/accounts/api/organizations/x/teams/${teamId}/members`, {}, undefined, SERVICE).data;
    assert.ok(members.some((m) => m.username === 'new.hire'), 'the user who joined is now a team member: ' + JSON.stringify(members));
    assert.ok(!/pending acceptance/.test(res.byId('team:t-platform').message), res.byId('team:t-platform').message);
  }],
  ['current: the plan counts users that need the admin session', async () => {
    const env = await setup();
    const { adminSummary } = require('../../lib/auth/routing');
    const s = adminSummary(USERS.map(env.item), {}, { target: false });
    assert.strictEqual(s.total, 6); assert.strictEqual(s.missing.target, 6);
  }],
]);
void signIn;
