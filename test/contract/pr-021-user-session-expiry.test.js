'use strict';
// PR-021. Documented platform behaviour (not yet seen in a real run): a user's access token lasts as long as the
// user's session (60 minutes by default, 15 to 180 allowed); refresh tokens come only with the offline_access scope and
// last 90 days. An expired access token gets 401.
// Fix: the admin session refreshes 60 s before expiry and once on 401 (authorization code sign-in). A pasted token or a
// password sign-in can't refresh: on 401 the session is marked expired and the run pauses with "sign in again"; the
// item is retried after a new sign-in, or skipped if the person chooses to continue without the admin session.
const { assert, mock, setup, signIn, migrate, spy, rejected, contract } = require('./helpers');
const oauth = require('../../lib/auth/oauth');

const until = async (fn, what, ms = 5000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 10)); } throw new Error('timeout: ' + what); };
const newJob = () => ({ results: [], logs: [], done: 0, total: 0, log(level, msg) { this.logs.push({ level, msg }); } });
const refreshes = (calls) => calls.filter((c) => c.method === 'POST' && c.path === '/accounts/api/v2/oauth2/token' && c.body && c.body.grant_type === 'refresh_token');

contract('PR-021', 'User access tokens expire; the admin session refreshes, or pauses for a new sign-in', [
  ['old: an expired user access token is rejected with 401 on any route', async () => {
    await setup();
    const t = mock.issueToken('target');
    mock.expireTokens('target');
    await rejected(() => mock.handle('target', 'GET', '/accounts/api/connectedApplications', {}, undefined, { Authorization: `Bearer ${t.access_token}` }), { status: 401, match: /Unauthorized/ });
  }],
  ['old: a session without a refresh token cannot recover from the 401', async () => {
    const env = await setup();
    await signIn(env, 'target', { mode: 'bearer' });
    mock.expireTokens('target');
    let err = null;
    try { await env.dst.as('admin', 'connectedApps.create').request('GET', '/accounts/api/connectedApplications'); } catch (e) { err = e; }
    assert.ok(err && err.code === 'ADMIN_EXPIRED' && /sign in again/.test(err.message), String(err));
    assert.strictEqual(env.sessions.target.status, 'expired');
  }],
  ['current: on 401 an authorization-code session refreshes once and the call succeeds', async () => {
    const env = await setup();
    await signIn(env, 'target');
    mock.expireTokens('target');
    let list;
    const calls = await spy(async () => { list = await env.dst.as('admin', 'connectedApps.create').request('GET', '/accounts/api/connectedApplications'); });
    assert.ok(list && Array.isArray(list.data), 'the call succeeded after the refresh');
    assert.strictEqual(refreshes(calls).length, 1, 'refreshed exactly once');
    assert.strictEqual(env.sessions.target.status, 'active');
  }],
  ['current: a token about to expire is refreshed before the call (60 s early)', async () => {
    const env = await setup();
    const cfg = env.dstCfg; cfg.adminClientId = 'early-app'; cfg.adminClientSecret = 'not-a-real-value';
    const t = mock.issueToken('target', { refresh: true, ttlMs: 30000, clientId: 'early-app' });
    env.sessions.target.begin({ mode: 'oauth', accessToken: t.access_token, refreshToken: t.refresh_token, expiresIn: t.expires_in, user: { username: 'platform.admin' }, refreshFn: (rt) => oauth.refresh('target', cfg, rt) });
    const calls = await spy(async () => { await env.dst.as('admin', 'connectedApps.create').request('GET', '/accounts/api/connectedApplications'); });
    assert.strictEqual(refreshes(calls).length, 1, 'refreshed before the call');
    const first = calls.findIndex((c) => c.path === '/accounts/api/connectedApplications');
    assert.ok(first > calls.findIndex((c) => c.path === '/accounts/api/v2/oauth2/token'), 'the refresh came first');
  }],
  ['current: a refresh that fails expires the session, and its error never carries the token', async () => {
    const env = await setup();
    const t = await signIn(env, 'target');
    mock.state('target').refreshTokens.clear(); // revoked
    mock.expireTokens('target');
    let err = null;
    try { await env.dst.as('admin', 'connectedApps.create').request('GET', '/accounts/api/connectedApplications'); } catch (e) { err = e; }
    assert.ok(err && err.code === 'ADMIN_EXPIRED', String(err));
    const pub = JSON.stringify(env.sessions.target.public());
    assert.ok(!pub.includes(t.access_token) && !pub.includes(t.refresh_token), 'public session never shows tokens');
    assert.ok(!String(env.sessions.target.lastError).includes(t.refresh_token), 'error text never shows the refresh token');
  }],
  ['current: an authorization code without offline_access gives no refresh token (documented)', async () => {
    await setup();
    const code = mock.authorize('target', { clientId: 'a', redirectUri: 'http://127.0.0.1:1/oauth/callback/target', scope: 'full' });
    const r = mock.handle('target', 'POST', '/accounts/api/v2/oauth2/token', {}, { grant_type: 'authorization_code', code, client_id: 'a', client_secret: 'x', redirect_uri: 'http://127.0.0.1:1/oauth/callback/target' }, {});
    assert.ok(r.access_token && !r.refresh_token);
  }],
  ['current: a pasted token that expires mid-run pauses the run; after a new sign-in the item is retried and created', async () => {
    const env = await setup();
    await signIn(env, 'target', { mode: 'bearer' });
    mock.expireTokens('target');
    const job = newJob();
    const run = migrate(env, ['connectedApp:ca-monitor'], {}, job);
    await until(() => job.pause, 'pause');
    assert.strictEqual(job.pause.reason, 'adminSession');
    assert.ok(/admin session for the Hyperforce region org has expired/.test(job.pause.message), job.pause.message);
    await signIn(env, 'target', { mode: 'bearer' }); // a person signs in again
    job.pause.resolve('recheck');
    const { byId } = await run;
    assert.ok(['created', 'partial'].includes(byId('connectedApp:ca-monitor').status), byId('connectedApp:ca-monitor').message);
  }],
  ['current: "continue" skips what needs the admin session, with the reason', async () => {
    const env = await setup();
    await signIn(env, 'target', { mode: 'bearer' });
    mock.expireTokens('target');
    const job = newJob();
    const run = migrate(env, ['connectedApp:ca-monitor', 'connectedApp:ca-cicd-prod'], {}, job);
    await until(() => job.pause, 'pause');
    job.pause.resolve('continue');
    const { results } = await run;
    const capps = results.filter((r) => r.type === 'connectedApp');
    assert.ok(capps.length === 2 && capps.every((r) => r.status === 'skipped' && /expired/.test(r.message)), JSON.stringify(capps));
  }],
]);
