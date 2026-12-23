'use strict';
// PR-029. CONFIRMED against a real org (a teams-based target), captured by the project owner on 2026-11-11:
//   POST /accounts/api/organizations/{target ROOT org ID}/invites
//   [ { "email": "user@example.com", "teams": [ { "team_id": "TEAM_ID_1", "membership_type": "member" } ] } ]
// The body is a top-level ARRAY; the path is the root organization (not /accounts/api/invites, not a business group); teams are
// { team_id, membership_type: member | maintainer } and a team that doesn't exist is refused. Before this, the utility sent the
// object { email } and the platform answered 400 "Request failed to validate against RAML definition" for every user.
// Fix: the single confirmed shape, no guessing. Each source user's team memberships are mapped to TARGET team IDs through the ID
// map (membership type kept; the system "Everyone at <org>" team never sent); a team not yet in the target is reported and the
// membership is added on a later run; a user with no team is sent as { email } (with teams: [] only if the platform asks). Up
// to 25 users per call (the utility's own limit; a refused batch is retried user by user). A user already in the target is
// "already a member" (matched by email, then username) and is added to the mapped teams they lack; an open invitation is
// "invite pending". Emails are masked in results and logs.
const { assert, mock, setup, migrate, spy, rejected, contract, engine } = require('./helpers');
const { maskEmails } = require('../../lib/auth/redact');

const ROOT = mock.DST_ROOT;
const admin = () => ({ Authorization: `Bearer ${mock.issueToken('target').access_token}` });
const post = (path, body) => mock.handle('target', 'POST', path, {}, body, admin());
const INVITES = `/accounts/api/organizations/${ROOT}/invites`;
const posts = (calls) => calls.filter((c) => c.side === 'target' && c.method === 'POST' && /\/invites$/.test(c.path));
const puts = (calls) => calls.filter((c) => c.side === 'target' && c.method === 'PUT' && /\/members\//.test(c.path));
const U = { hire: 'user:src-user-3', pending: 'user:src-user-4', expired: 'user:src-user-5', lead: 'user:src-user-2', admin: 'user:src-user-1', contractor: 'user:src-user-6' };
const byTeam = (a, b) => a.team_id.localeCompare(b.team_id);

contract('PR-029', 'Invitations: a top-level array of { email, teams } on the root organization', [
  ['old: the object bodies the utility used to send are refused with the real 400', async () => {
    await setup();
    const RAML = /Request failed to validate against RAML definition/;
    await rejected(() => post(INVITES, { email: 'user@example.com' }), { status: 400, match: RAML });
    await rejected(() => post(INVITES, { email: 'user@example.com', role_groups: [] }), { status: 400, match: RAML });
    await rejected(() => post(INVITES, { email: 'user@example.com', role_groups: { role_group_id: 'ROLE_GROUP_1' } }), { status: 400, match: RAML });
    await rejected(() => post(INVITES, [{ email: 'user@example.com', role_groups: [] }]), { status: 400, match: RAML });
  }],
  ['old: other bodies and addresses are refused: an unknown team, a bad membership type, more than 25, a business group, the global path', async () => {
    await setup();
    const RAML = /Request failed to validate against RAML definition/;
    await rejected(() => post(INVITES, [{ email: 'user@example.com', teams: [{ team_id: 'TEAM_ID_UNKNOWN', membership_type: 'member' }] }]), { status: 400, match: /team does not exist/ });
    await rejected(() => post(INVITES, [{ email: 'user@example.com', teams: [{ team_id: 'hf-t-root', membership_type: 'owner' }] }]), { status: 400, match: RAML });
    await rejected(() => post(INVITES, [{ email: 'user@example.com', teams: [{ team_id: 'hf-t-root' }] }]), { status: 400, match: RAML });
    await rejected(() => post(INVITES, [{ email: 'user@example.com', teams: [{ team_id: 'hf-t-root', membership_type: 'member', extra: 1 }] }]), { status: 400, match: RAML });
    await rejected(() => post(INVITES, Array.from({ length: 26 }, (x, i) => ({ email: `user${i}@example.com` }))), { status: 400, match: RAML });
    await rejected(() => post(INVITES, []), { status: 400, match: RAML });
    await rejected(() => post('/accounts/api/organizations/BG_ID_1/invites', [{ email: 'user@example.com' }]), { status: 404, match: /root organization/ });
    await rejected(() => post('/accounts/api/invites', [{ email: 'user@example.com' }]), { status: 404 });
    const ok = post(INVITES, [{ email: 'user@example.com', teams: [{ team_id: 'hf-t-root', membership_type: 'maintainer' }] }, { email: 'other@example.com' }]);
    assert.ok(Array.isArray(ok) && ok.length === 2, 'the confirmed shape is accepted');
  }],
  ['current: a user is invited with their teams mapped to target team IDs, keeping member or maintainer', async () => {
    const env = await setup({ authMode: 'user' });
    let res;
    const calls = await spy(async () => { res = await migrate(env, ['team:t-platform', 'team:t-retail-devs', U.hire]); });
    const p = posts(calls);
    assert.strictEqual(p.length, 1); assert.ok(p[0].path.endsWith(`/organizations/${ROOT}/invites`), 'sent to the root organization: ' + p[0].path);
    assert.ok(Array.isArray(p[0].body) && p[0].body.length === 1, JSON.stringify(p[0].body));
    assert.strictEqual(p[0].body[0].email, 'new.hire@example.invalid');
    assert.deepStrictEqual(p[0].body[0].teams.slice().sort(byTeam), [
      { team_id: env.idmap().team['t-platform'], membership_type: 'maintainer' },
      { team_id: env.idmap().team['t-retail-devs'], membership_type: 'member' },
    ].sort(byTeam), 'target team IDs, membership types kept');
    assert.strictEqual(res.byId(U.hire).status, 'pending'); assert.ok(/^Invited with 2 teams \(valid for 7 days\): pending acceptance$/.test(res.byId(U.hire).message), res.byId(U.hire).message);
    assert.ok(p[0].headers.Authorization.startsWith('Bearer mock-admin-'), 'sent with the signed-in user');
  }],
  ['current: the system "Everyone at <org>" team is never sent', async () => {
    const env = await setup({ authMode: 'user' }); // the demo has new.hire in the source root system team as well
    const calls = await spy(async () => { await migrate(env, ['team:t-platform', 'team:t-retail-devs', U.hire]); });
    const ids = posts(calls)[0].body[0].teams.map((t) => t.team_id);
    assert.ok(!ids.includes('hf-t-root') && !ids.includes(env.idmap().team['t-root']), JSON.stringify(ids));
    assert.strictEqual(ids.length, 2);
  }],
  ['current: a team not in the target yet is reported, the mapped ones are sent, and a user with no mapped team is sent as { email } alone', async () => {
    const env = await setup({ authMode: 'user' });
    let res; let calls = await spy(async () => { res = await migrate(env, ['team:t-platform', U.hire]); }); // t-retail-devs is not migrated
    assert.strictEqual(posts(calls)[0].body[0].teams.length, 1);
    assert.ok(/^Invited with 1 team \(valid for 7 days\): pending acceptance; team not in target yet \(Retail Developers\); membership added on a later run$/.test(res.byId(U.hire).message), res.byId(U.hire).message);
    const env2 = await setup({ authMode: 'user' });
    calls = await spy(async () => { res = await migrate(env2, [U.hire]); });     // no team is in the target
    assert.deepStrictEqual(posts(calls)[0].body, [{ email: 'new.hire@example.invalid' }], 'no teams key');
    assert.ok(/^Invited without a team .*team not in target yet \(Platform Engineering, Retail Developers\)|team not in target yet \((Retail Developers, Platform Engineering)\)/.test(res.byId(U.hire).message), res.byId(U.hire).message);
  }],
  ['current: if the platform wants the teams key, a user with no team is sent again with teams: [] and later ones go straight', async () => {
    process.env.MOCK_INVITE_REQUIRES_TEAMS_KEY = '1';
    try {
      const env = await setup({ authMode: 'user' });
      let res;
      const calls = await spy(async () => { res = await migrate(env, [U.hire, U.expired]); });
      assert.strictEqual(res.byId(U.hire).status, 'pending', res.byId(U.hire).message); assert.strictEqual(res.byId(U.expired).status, 'pending', res.byId(U.expired).message);
      const last = posts(calls).slice(-2).map((c) => c.body);
      assert.deepStrictEqual(last.map((b) => b[0].teams), [[], []], 'both ended up sent with teams: [] ' + JSON.stringify(last));
      assert.deepStrictEqual(Object.keys(posts(calls)[0].body[0]), ['email'], 'the first attempt had no teams key');
    } finally { delete process.env.MOCK_INVITE_REQUIRES_TEAMS_KEY; }
  }],
  ['current: users are sent in batches of 25', async () => {
    const seed = (src) => { for (let i = 0; i < 30; i++) src.users.push({ id: `bulk-${i}`, username: `bulk${i}`, firstName: 'Bulk', lastName: String(i), email: `bulk${i}@example.com`, enabled: true }); };
    const env = await setup({ authMode: 'user', seed });
    const ids = env.inventory.items.filter((i) => i.type === 'user').map((i) => i.id);
    assert.strictEqual(ids.length, 36);
    let res;
    const calls = await spy(async () => { res = await migrate(env, ids); });
    const sizes = posts(calls).map((c) => c.body.length);
    assert.deepStrictEqual(sizes, [25, 7], 'two calls: ' + sizes.join(','));
    assert.strictEqual(res.results.filter((r) => r.type === 'user' && r.status === 'pending').length, 33, 'the 32 invited and the one whose invitation is still open');
    assert.strictEqual(tgt().invites.filter((i) => /^bulk/.test(i.invited_email)).length, 30);
  }],
  ['current: a refused batch is retried user by user, so one bad user fails alone with the platform reason', async () => {
    const seed = (src) => { src.users.push({ id: 'bad-1', username: 'bad.user', firstName: 'Bad', lastName: 'User', email: 'bad user@example.com', enabled: true }); };
    const env = await setup({ authMode: 'user', seed });
    let res;
    const calls = await spy(async () => { res = await migrate(env, [U.hire, 'user:bad-1', U.expired]); });
    assert.strictEqual(res.byId(U.hire).status, 'pending'); assert.strictEqual(res.byId(U.expired).status, 'pending');
    assert.strictEqual(res.byId('user:bad-1').status, 'failed');
    assert.ok(/Request failed to validate against RAML definition/.test(res.byId('user:bad-1').message), res.byId('user:bad-1').message);
    assert.ok(posts(calls).length >= 4, 'the batch, then each user');
  }],
  ['current: a user already in the target is "already a member" (email first, then username) and gets the teams they lack', async () => {
    const seed = (src, dst) => {
      dst.users.push({ id: 'dst-by-email', username: 'someone.else', firstName: 'Same', lastName: 'Email', email: 'new.hire@example.invalid', enabled: true });
      src.users.find((u) => u.id === 'src-user-2').email = 'changed@example.invalid'; // integration.lead still matches by username
      src.teamMembers['t-retail-devs'].push({ id: 'src-user-2', username: 'integration.lead', membership_type: 'maintainer' });
    };
    const env = await setup({ authMode: 'user', seed });
    let res;
    const calls = await spy(async () => { res = await migrate(env, ['team:t-retail-devs', U.hire, U.lead], { access: { roles: true, members: false, mappings: true } }); });
    assert.strictEqual(res.byId(U.hire).status, 'exists'); assert.ok(/^Already a member of the target org/.test(res.byId(U.hire).message), res.byId(U.hire).message);
    assert.strictEqual(res.byId(U.lead).status, 'exists');
    assert.strictEqual(posts(calls).length, 0, 'nobody is invited');
    assert.ok(/added to 1 team \(Retail Developers\)/.test(res.byId(U.lead).message), res.byId(U.lead).message);
    const m = puts(calls).filter((c) => /demo-user-2$/.test(c.path));
    assert.strictEqual(m.length, 1); assert.deepStrictEqual(m[0].body, { membership_type: 'maintainer' });
    const again = await spy(async () => { await migrate(env, ['team:t-retail-devs', U.lead], { access: { roles: true, members: false, mappings: true } }); });
    assert.strictEqual(puts(again).length, 0, 'a later run adds nothing more');
  }],
  ['current: an open invitation is "invite pending" and sends nothing; a dry run says what it would do', async () => {
    const env = await setup({ authMode: 'user' });
    let res;
    let calls = await spy(async () => { res = await migrate(env, [U.pending]); });
    assert.strictEqual(res.byId(U.pending).status, 'pending'); assert.ok(/^Invite pending: sent on \d{4}-\d{2}-\d{2}, open until \d{4}-\d{2}-\d{2}/.test(res.byId(U.pending).message), res.byId(U.pending).message);
    assert.strictEqual(posts(calls).length, 0);
    calls = await spy(async () => { res = await migrate(env, [U.hire, U.expired], { dryRun: true }); });
    assert.strictEqual(res.byId(U.hire).status, 'would-create'); assert.ok(/^Would invite without a team/.test(res.byId(U.hire).message), res.byId(U.hire).message);
    assert.ok(/^Would invite again \(the earlier invitation expired\)/.test(res.byId(U.expired).message), res.byId(U.expired).message);
    assert.strictEqual(posts(calls).length, 0);
  }],
  ['current: emails are masked in results and logs, including when the platform repeats one', async () => {
    assert.strictEqual(maskEmails('Invited john.smith@example.com now'), 'Invited j***@example.com now');
    assert.strictEqual(maskEmails('a@b.example.org and Q.r@sub.example.co.uk'), 'a***@b.example.org and Q***@sub.example.co.uk');
    assert.strictEqual(maskEmails(null), null);
    process.env.MOCK_ECHO_EMAIL = '1';
    try {
      const seed = (src) => { src.users.push({ id: 'bad-2', username: 'jane.doe', firstName: 'Jane', lastName: 'Doe', email: 'jane doe@example.com', enabled: true }); };
      const env = await setup({ authMode: 'user', seed });
      const job = { results: [], logs: [], done: 0, total: 0, log(level, msg) { this.logs.push({ level, msg }); } };
      const res = await migrate(env, ['user:bad-2', U.hire], {}, job);
      const text = JSON.stringify([res.results, job.logs]);
      assert.strictEqual(res.byId('user:bad-2').status, 'failed');
      assert.ok(!/doe@example\.com/.test(text) && !/new\.hire@example\.invalid/.test(text), 'no raw email in results or logs: ' + res.byId('user:bad-2').message);
      assert.ok(/d\*\*\*@example\.com/.test(res.byId('user:bad-2').message), res.byId('user:bad-2').message);
    } finally { delete process.env.MOCK_ECHO_EMAIL; }
  }],
  ['current: users are migrated after teams, because the invitation needs the target team IDs', async () => {
    const env = await setup({ authMode: 'user' });
    const p = engine.plan(env.inventory, [U.hire, 'team:t-platform'], true, env.idmap());
    const order = p.ordered.map((i) => i.type);
    assert.ok(order.lastIndexOf('team') < order.indexOf('user'), order.join(','));
  }],
]);
function tgt() { return mock.state('target'); }
