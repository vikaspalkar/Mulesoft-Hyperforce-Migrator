'use strict';
// Admin session (PR-020, PR-021): the three sign-in methods, validation against the configured org, redaction,
// the TLS guard and the read-only permission grid. Demo mode only: nothing here calls a real org.
process.env.MOCK_LATENCY_MS = '0';
process.env.HM_TEST = '1'; // lets the server expose its state to this test (app.locals.testState)
const assert = require('assert');
const crypto = require('crypto');
const app = require('../server');
const mock = require('../lib/mock');
const { startServer } = require('./lib/http');
const { deepHas } = require('./lib/deep');
const { redact, register, forget } = require('../lib/auth/redact');
const { ApiError } = require('../lib/errors');
const { AnypointClient } = require('../lib/client');
const oauth = require('../lib/auth/oauth');
const { readOnly } = require('../lib/permissions');

const RT = 'full profile offline_access'; // the default plus a refresh token
const cases = [];
const test = (name, fn) => cases.push([name, fn]);

(async () => {
  const { server, call, signInAdmin } = await startServer(app);
  const ADMIN_APP_SECRET = crypto.randomBytes(16).toString('hex');
  const issued = [];
  const handle0 = mock.handle;
  mock.handle = (...a) => { const r = handle0(...a); if (r && typeof r === 'object' && (r.access_token || r.refresh_token)) issued.push(r.access_token, r.refresh_token); return r; };
  const seen = []; // every response body, for the leak sweep
  const get = async (...a) => { const r = await call(...a); seen.push(JSON.stringify(r.json)); return r; };
  const demoOn = async () => {
    await get('POST', '/api/demo', { on: true, authMode: 'service' });
    await get('PUT', '/api/config/target', { adminClientSecret: ADMIN_APP_SECRET });
    await get('POST', '/api/test/source'); await get('POST', '/api/test/target');
  };

  test('the authorize URL has response_type=code, client ID, the 127.0.0.1 redirect URI, scopes, state and PKCE S256', async () => {
    await demoOn();
    const r = await get('POST', '/api/auth/target/start');
    const u = new URL(r.json.authorizeUrl);
    const q = Object.fromEntries(u.searchParams);
    assert.strictEqual(q.response_type, 'code');
    assert.strictEqual(q.client_id, 'demo-admin-app');
    assert.ok(/^http:\/\/127\.0\.0\.1:\d+\/oauth\/callback\/target$/.test(q.redirect_uri), q.redirect_uri);
    assert.strictEqual(q.scope, 'full profile', 'the default is the pair that worked against a real org');
    assert.ok(q.state && q.state.length >= 32, 'random state');
    assert.ok(q.code_challenge && q.code_challenge_method === 'S256', 'PKCE');
    assert.ok(!r.json.authorizeUrl.includes(ADMIN_APP_SECRET), 'the authorize URL never carries the client secret');
  });

  test('sign-in completes through the callback; the session is shown without any token', async () => {
    const si = await signInAdmin('target');
    assert.strictEqual(si.admin.status, 'active'); assert.strictEqual(si.admin.mode, 'oauth');
    assert.strictEqual(si.admin.refreshes, false, 'the default scopes have no offline_access, so no refresh token');
    assert.ok(si.admin.warnings.some((w) => /No refresh token was returned \(the scopes requested do not include offline_access/.test(w)), JSON.stringify(si.admin.warnings));
    assert.strictEqual(si.admin.user.username, 'platform.admin'); assert.strictEqual(si.admin.user.isOrgAdmin, true);
    for (const side of ['source', 'target']) await get('PUT', `/api/config/${side}`, { adminScopes: RT }); // from here on the tests ask for a refresh token
    const si2 = await signInAdmin('target');
    assert.ok(si2.admin.refreshes && si2.admin.warnings.length === 0, 'with offline_access there is a refresh token and no warning: ' + JSON.stringify(si2.admin));
    seen.push(si.html);
  });

  test('a token refused on /me (no profile-type scope) still signs in when the org is known, says so, and shows the scopes', async () => {
    process.env.MOCK_ME_NEEDS_PROFILE = '1';
    try {
      for (const side of ['source', 'target']) await get('PUT', `/api/config/${side}`, { adminScopes: 'offline_access' });
      await get('POST', '/api/demo', { on: true }); // signs both sides in with offline_access only
      const st = (await get('GET', '/api/state')).json;
      assert.strictEqual(st.admin.target.status, 'active', JSON.stringify(st.admin.target));
      assert.ok(st.admin.target.user.username === null && st.admin.target.warnings.some((w) => /Couldn't identify the signed-in user: \/accounts\/api\/me refused this token \(401\)/.test(w) && /scopes: offline_access/.test(w) && /profile scope/.test(w)), JSON.stringify(st.admin.target.warnings));
      assert.ok(st.status.target.ok && st.status.target.me.username === null, 'connected: the hierarchy loaded with the token');
      // a token that does carry profile is identified as before
      await get('PUT', '/api/config/target', { adminScopes: 'offline_access profile' }); // a token that carries profile is identified
      await get('POST', '/api/demo', { on: true });
      const st2 = (await get('GET', '/api/state')).json;
      assert.strictEqual(st2.status.target.me.username, 'platform.admin');
    } finally { delete process.env.MOCK_ME_NEEDS_PROFILE; for (const side of ['source', 'target']) await get('PUT', `/api/config/${side}`, { adminScopes: RT }); }
  });

  test('a token the APIs refuse everywhere (no permission scope) is explained: what was requested, what was reported, what to do', async () => {
    process.env.MOCK_USER_API_NEEDS_SCOPE = 'read:full';
    try {
      for (const side of ['source', 'target']) await get('PUT', `/api/config/${side}`, { adminScopes: 'offline_access' });
      await get('POST', '/api/demo', { on: true });
      let st = (await get('GET', '/api/state')).json;
      assert.strictEqual(st.admin.source.status, 'active', 'the sign-in itself worked');
      assert.strictEqual(st.status.source.ok, false);
      const err = st.status.source.error;
      assert.ok(/The sign-in worked, but the control plane refused this token when loading the organization \(401\)/.test(err) && /Scopes requested: offline_access/.test(err) && /Put the scopes your Connected App has into the Scopes field/.test(err) && /Token details/.test(err), err);
      const t = st.admin.source.tokenInfo;
      assert.ok(t && t.format === 'opaque' && t.fields.includes('access_token') && t.fields.includes('scope') && t.tokenType === 'bearer', JSON.stringify(t));
      assert.ok(!JSON.stringify(st).includes('mock-admin-'), 'the token details never carry the token');
      // with the permission scope in the Scopes field the same sign-in connects
      await get('PUT', '/api/config/source', { adminScopes: 'offline_access read:full' });
      await get('PUT', '/api/config/target', { adminScopes: 'offline_access read:full' });
      await get('POST', '/api/demo', { on: true });
      st = (await get('GET', '/api/state')).json;
      assert.ok(st.status.source.ok && st.status.target.ok, JSON.stringify(st.status));
      assert.deepStrictEqual(st.admin.source.scopes, ['offline_access', 'read:full']);
    } finally { delete process.env.MOCK_USER_API_NEEDS_SCOPE; for (const side of ['source', 'target']) await get('PUT', `/api/config/${side}`, { adminScopes: RT }); }
  });

  test('a JWT access token shows its scope, audience and issuer claims, and nothing else', async () => {
    const { describeToken } = oauth._internal;
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const jwt = `${b64({ alg: 'none' })}.${b64({ scope: 'offline_access profile', aud: 'anypoint', iss: 'https://control-plane.example.invalid', sub: 'a-user-id', email: 'someone@example.invalid' })}.sig`;
    const d = describeToken({ access_token: jwt, token_type: 'bearer', expires_in: 3600 });
    assert.strictEqual(d.format, 'JWT'); assert.deepStrictEqual(Object.keys(d.claims).sort(), ['aud', 'iss', 'scope']);
    assert.ok(!JSON.stringify(d).includes('a-user-id') && !JSON.stringify(d).includes('someone@') && !JSON.stringify(d).includes(jwt), 'only scope, audience and issuer; never the token, the subject or the email');
    assert.strictEqual(describeToken({ access_token: ['opaque', 'value', Date.now()].join('-') }).format, 'opaque');
  });

  test('without the org known, a refusal on /me is explained instead of a bare 401', async () => {
    process.env.MOCK_ME_NEEDS_PROFILE = '1';
    try {
      for (const side of ['source', 'target']) await get('PUT', `/api/config/${side}`, { adminScopes: 'offline_access' });
      await get('POST', '/api/demo', { on: true });
      const stt = app.locals.testState;
      stt.admin.target.clear(); stt.config.target.orgId = '';
      const r = await get('POST', '/api/auth/target/start');
      const u = new URL(r.json.authorizeUrl);
      const page = await fetch(u, { redirect: 'follow' });
      const text = await page.text();
      assert.ok(/refused it on \/accounts\/api\/me \(401\)/.test(text) && /The token&#39;s scopes: offline_access/.test(text) && /Add the profile scope/.test(text), text.slice(0, 600));
      assert.ok(!/GET \/accounts\/api\/me → 401$/m.test(text.replace(/<[^>]+>/g, '')), 'not the bare error');
      stt.config.target.orgId = mock.DST_ROOT;
    } finally { delete process.env.MOCK_ME_NEEDS_PROFILE; for (const side of ['source', 'target']) await get('PUT', `/api/config/${side}`, { adminScopes: RT }); }
  });

  test('/accounts/api/profile is tried when /me is missing', async () => {
    process.env.MOCK_NO_ME = '1';
    try {
      await get('POST', '/api/demo', { on: true });
      const st = (await get('GET', '/api/state')).json;
      assert.strictEqual(st.status.target.me.username, 'platform.admin', 'identified through the profile endpoint');
    } finally { delete process.env.MOCK_NO_ME; }
  });

  test('a callback with an unknown state, a replayed state or another side\'s state is refused', async () => {
    let page = await fetch(new URL('/oauth/callback/target?code=x&state=nope', server.base || `http://127.0.0.1:${server.address().port}`));
    assert.strictEqual(page.status, 400); assert.ok(/invalid, expired or was already used/.test(await page.text()));
    const r = await get('POST', '/api/auth/target/start');
    const u = new URL(r.json.authorizeUrl);
    const consent = await fetch(u, { redirect: 'manual' });
    const back = new URL(consent.headers.get('location'));
    const wrongSide = new URL(back); wrongSide.pathname = '/oauth/callback/source';
    page = await fetch(wrongSide); assert.strictEqual(page.status, 400, 'state is bound to its side');
    page = await fetch(back); assert.strictEqual(page.status, 400, 'the state was consumed by the wrong-side attempt');
  });

  test('the callback says what the control plane said: a refusal, a missing state, an unknown state', async () => {
    const base = `http://127.0.0.1:${server.address().port}`;
    let page = await fetch(`${base}/oauth/callback/target?error=invalid_request&error_description=redirect_uri%20is%20not%20registered`);
    let text = await page.text();
    assert.strictEqual(page.status, 400);
    assert.ok(/The control plane refused the sign-in: redirect_uri is not registered/.test(text) && /exactly http:\/\/127\.0\.0\.1:\d+\/oauth\/callback\/target/.test(text) && /PKCE/.test(text), 'a refusal without a state shows the real reason: ' + text.slice(0, 400));
    page = await fetch(`${base}/oauth/callback/target`);
    text = await page.text();
    assert.ok(/no parameters at all/.test(text) && /location\.hash/.test(text) && /hm-diag/.test(text), 'an empty callback explains itself and retries a # fragment: ' + text.slice(0, 300));
    assert.ok(!/abc123/.test(text));
    page = await fetch(`${base}/oauth/callback/target?code=abc123`);
    text = await page.text();
    assert.ok(/without the ("|&quot;)state("|&quot;) value/.test(text) && /It sent: code/.test(text) && !/abc123/.test(text), 'a missing state is named, parameter names only: ' + text.slice(0, 400));
    page = await fetch(`${base}/oauth/callback/target?code=abc123&state=not-ours`);
    text = await page.text();
    assert.ok(/invalid, expired or was already used/.test(text) && /settings for this org were changed, or the app was restarted/.test(text), text.slice(0, 300));
    const r = await get('POST', '/api/auth/target/start');
    const state = new URL(r.json.authorizeUrl).searchParams.get('state');
    page = await fetch(`${base}/oauth/callback/target?error=access_denied&state=${state}`);
    assert.strictEqual(page.status, 400);
    page = await fetch(`${base}/oauth/callback/target?code=abc123&state=${state}`);
    assert.ok(/invalid, expired or was already used/.test(await page.text()), 'a refusal uses the state up');
  });

  test('a code exchanged with the wrong PKCE verifier is rejected by the platform', async () => {
    const p = oauth.pkcePair();
    const code = mock.authorize('target', { clientId: 'demo-admin-app', redirectUri: 'http://127.0.0.1:1/oauth/callback/target', scope: 'full', codeChallenge: p.challenge, codeChallengeMethod: 'S256' });
    let err = null;
    try { await oauth.exchangeCode('target', { mock: true, adminClientId: 'demo-admin-app', adminClientSecret: ADMIN_APP_SECRET }, { code, pending: { clientId: 'demo-admin-app', redirectUri: 'http://127.0.0.1:1/oauth/callback/target', verifier: 'wrong-verifier-value' } }); } catch (e) { err = e; }
    assert.ok(err && /could not be exchanged/.test(err.message), String(err));
    assert.ok(!String(err.message + err.body).includes(ADMIN_APP_SECRET), 'the error never carries the client secret');
  });

  test('a pasted bearer token is validated; a Connected App token and a token of another org are refused', async () => {
    let r = await get('POST', '/api/auth/target/bearer', { token: 'mock-token' });
    assert.strictEqual(r.status, 400); assert.ok(/belongs to a Connected App, not a user/.test(r.json.error), r.json.error);
    const other = mock.issueToken('target', { orgId: 'OTHER-ORG' }); issued.push(other.access_token);
    r = await get('POST', '/api/auth/target/bearer', { token: other.access_token });
    assert.strictEqual(r.status, 400); assert.ok(/belongs to another organization \(OTHER-ORG\)/.test(r.json.error), r.json.error);
    assert.ok(!r.json.error.includes(other.access_token), 'the error never repeats the token');
    const st = (await get('GET', '/api/state')).json;
    assert.ok(st.admin.target.mode === 'oauth' && st.admin.target.user.username === 'platform.admin', 'a refused token is not kept; the previous session stays as it was');
    const t = mock.issueToken('target'); issued.push(t.access_token);
    r = await get('POST', '/api/auth/target/bearer', { token: `Bearer ${t.access_token}` });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json)); assert.strictEqual(r.json.admin.mode, 'bearer'); assert.strictEqual(r.json.admin.refreshes, false);
    r = await get('POST', '/api/auth/target/bearer', { token: 'expired-or-unknown-token-value' });
    assert.strictEqual(r.status, 400); assert.ok(/refused that token \(401\)/.test(r.json.error));
  });

  test('username and password sign-in is off by default, works when enabled, and never keeps the password', async () => {
    let r = await get('POST', '/api/auth/target/password', { username: 'platform.admin', password: mock.DEMO_PASSWORD });
    assert.strictEqual(r.status, 403); assert.ok(/turned off/.test(r.json.error));
    await get('PUT', '/api/config/target', { allowPasswordLogin: true });
    r = await get('POST', '/api/auth/target/password', { username: 'mfa.user', password: mock.DEMO_PASSWORD });
    assert.strictEqual(r.status, 400); assert.ok(/multi-factor/.test(r.json.error), r.json.error);
    r = await get('POST', '/api/auth/target/password', { username: 'platform.admin', password: mock.DEMO_PASSWORD });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json)); assert.strictEqual(r.json.admin.mode, 'password');
    const st = JSON.stringify((await get('GET', '/api/state')).json);
    assert.ok(!st.includes(mock.DEMO_PASSWORD) && !deepHas(app.locals, mock.DEMO_PASSWORD, { skip: [mock] }), 'the password is not kept or shown'); // the live objects, hidden fields included (the demo module exports its fixed demo password)
    await get('PUT', '/api/config/target', { allowPasswordLogin: false });
  });

  test('sign out forgets the session', async () => {
    const r = await get('DELETE', '/api/auth/target');
    assert.strictEqual(r.json.admin.status, 'none');
  });

  test('/api/state never returns the admin app secret, only that one is set', async () => {
    const st = (await get('GET', '/api/state')).json;
    assert.strictEqual(st.config.target.adminClientSecret, undefined); assert.strictEqual(st.config.target.hasAdminSecret, true);
    assert.ok(st.redirectUris && /\/oauth\/callback\/source$/.test(st.redirectUris.source));
  });

  test('outside demo mode: sign-in needs the admin app ID and secret, uses the control plane authorize URL, PKCE can be turned off', async () => {
    await get('POST', '/api/demo', { on: false });
    await get('PUT', '/api/config/target', { baseUrl: 'https://control-plane.example.invalid', orgId: 'ORG_ID_TARGET', adminClientId: '' });
    let r = await get('POST', '/api/auth/target/start');
    assert.strictEqual(r.status, 400); assert.ok(/client ID of the admin Connected App/.test(r.json.error));
    await get('PUT', '/api/config/target', { adminClientId: 'ADMIN_APP_ID', adminClientSecret: ADMIN_APP_SECRET, usePkce: false });
    r = await get('POST', '/api/auth/target/start');
    assert.ok(r.json.authorizeUrl.startsWith('https://control-plane.example.invalid/accounts/api/v2/oauth2/authorize?'), r.json.authorizeUrl);
    assert.ok(!/code_challenge/.test(r.json.authorizeUrl), 'PKCE off');
    await get('PUT', '/api/config/target', { usePkce: true, adminClientSecret: '' });
    // PKCE on: the client secret may be left empty (a public client flow) and the sign-in URL is still built
    await get('PUT', '/api/config/target', { usePkce: true });
    const st = app.locals.testState; const keep = st.config.target.adminClientSecret; st.config.target.adminClientSecret = '';
    r = await get('POST', '/api/auth/target/start');
    assert.ok(r.status === 200 && /code_challenge_method=S256/.test(r.json.authorizeUrl), 'with PKCE the secret is optional: ' + JSON.stringify(r.json));
    await get('PUT', '/api/config/target', { usePkce: false });
    r = await get('POST', '/api/auth/target/start');
    assert.ok(r.status === 400 && /client secret first/.test(r.json.error), 'without PKCE a secret is needed: ' + JSON.stringify(r.json));
    st.config.target.adminClientSecret = keep; await get('PUT', '/api/config/target', { usePkce: true });
  });

  test('redaction: Authorization headers, bearer tokens, secret fields, codes and registered values', async () => {
    register('known-token-value-123456');
    const s = redact('Authorization: Bearer abc.def.ghi {"access_token":"tok1","refresh_token":"tok2","clientSecret":"s3"} client_secret=xyz&grant_type=refresh_token https://h/cb?code=c0de&state=st4te password=hunter2 known-token-value-123456');
    for (const leak of ['abc.def.ghi', 'tok1', 'tok2', '"s3"', 'xyz', 'c0de', 'st4te', 'hunter2', 'known-token-value-123456']) assert.ok(!s.includes(leak), `${leak} leaked: ${s}`);
    assert.ok(s.includes('grant_type=refresh_token'), 'harmless text stays');
    forget('known-token-value-123456');
    const e = new ApiError(401, 'GET /x → 401 Bearer abcdefgh', '{"access_token":"zzz"}');
    assert.ok(!e.message.includes('abcdefgh') && !e.body.includes('zzz'), 'ApiError is redacted');
  });

  test('TLS verification can\'t be turned off: real calls refuse to run with NODE_TLS_REJECT_UNAUTHORIZED=0', async () => {
    const before = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    try {
      const c = new AnypointClient('target', { baseUrl: 'https://control-plane.example.invalid', clientId: 'x', clientSecret: 'y' });
      let err = null; try { await c.token(); } catch (x) { err = x; }
      assert.ok(err && err.code === 'TLS_UNVERIFIED', String(err));
      err = null; try { await oauth.refresh('target', { baseUrl: 'https://control-plane.example.invalid', adminClientId: 'a' }, 'r'); } catch (x) { err = x; }
      assert.ok(err && err.code === 'TLS_UNVERIFIED', String(err));
    } finally { if (before === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED; else process.env.NODE_TLS_REJECT_UNAUTHORIZED = before; }
  });

  test('Check permissions sends only GETs and returns a grid per side and credential', async () => {
    await demoOn();
    await signInAdmin('target');
    const methods = [];
    const h = mock.handle; mock.handle = (side, method, ...rest) => { methods.push(method); return h(side, method, ...rest); };
    let r;
    try { r = await get('POST', '/api/permissions/check'); } finally { mock.handle = h; }
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.ok(methods.length > 10 && methods.every((m) => m === 'GET'), `only GETs: ${[...new Set(methods)].join(',')}`);
    const cols = Object.fromEntries(r.json.columns.map((c) => [c.key, c]));
    assert.strictEqual(cols['target/admin'].user, 'platform.admin'); assert.strictEqual(cols['source/admin'].reason, 'No admin session');
    const row = r.json.rows.find((x) => x.key === 'admin:connectedApps');
    assert.strictEqual(row.routedTo, 'admin');
    assert.strictEqual(r.json.cells['admin:connectedApps|target/admin'].state, 'ok');
    assert.throws(() => readOnly({ request: () => {} }).request('POST', '/x'), /read-only/);
  });

  test('the app answers only its own address, and refuses cross-site writes (DNS rebinding, CSRF)', async () => {
    const port = server.address().port;
    const raw = (method, path, headers) => new Promise((resolve, reject) => {
      const rq = require('http').request({ host: '127.0.0.1', port, method, path, headers }, (rs) => { rs.resume(); rs.on('end', () => resolve(rs.statusCode)); });
      rq.on('error', reject); rq.end();
    });
    assert.strictEqual(await raw('GET', '/api/state', { Host: 'attacker.example.invalid' }), 421, 'foreign Host refused');
    assert.strictEqual(await raw('POST', '/api/auth/target/start', { Host: `127.0.0.1:${port}`, Origin: 'https://attacker.example.invalid' }), 403, 'cross-site POST refused');
    assert.strictEqual(await raw('POST', '/api/auth/target/start', { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}` }), 200, 'same-origin POST allowed');
  });

  test('the demo consent page only redirects to this app\'s callback, for the demo app and a started sign-in', async () => {
    const base = `http://127.0.0.1:${server.address().port}`;
    const r = await get('POST', '/api/auth/target/start');
    const u = new URL(r.json.authorizeUrl);
    const evil = new URL(u); evil.searchParams.set('redirect_uri', 'https://attacker.example.invalid/oauth/callback/target');
    let page = await fetch(evil, { redirect: 'manual' }); assert.strictEqual(page.status, 400, 'foreign redirect URI refused');
    const noState = new URL(u); noState.searchParams.set('state', 'not-started');
    page = await fetch(noState, { redirect: 'manual' }); assert.strictEqual(page.status, 400, 'unknown sign-in refused');
    const wrongApp = new URL(u); wrongApp.searchParams.set('client_id', 'someone-else');
    page = await fetch(wrongApp, { redirect: 'manual' }); assert.strictEqual(page.status, 400, 'another client refused');
    page = await fetch(u, { redirect: 'manual' }); assert.strictEqual(page.status, 302); assert.ok(page.headers.get('location').startsWith(`${base}/oauth/callback/target?`));
  });

  test('credentials are never sent over a URL that is not https', async () => {
    const c = new AnypointClient('target', { baseUrl: 'http://control-plane.example.invalid', clientId: 'x', clientSecret: 'not-a-real-value' });
    let err = null; try { await c.token(); } catch (x) { err = x; }
    assert.ok(err && err.code === 'NOT_HTTPS', String(err));
    err = null; try { await oauth.passwordLogin('target', { baseUrl: 'http://control-plane.example.invalid' }, 'u', 'p'); } catch (x) { err = x; }
    assert.ok(err && /isn't https/.test(err.message), String(err));
  });

  // ---- PR-024: Sign in with Anypoint is the default; the signed-in user is the only credential
  test('the demo signs both sides in by default; the state shows who, their scopes and what they can see, never a token', async () => {
    await get('POST', '/api/demo', { on: true });
    const st = (await get('GET', '/api/state')).json;
    assert.strictEqual(st.config.source.authMode, 'user'); assert.strictEqual(st.config.target.authMode, 'user');
    for (const side of ['source', 'target']) {
      assert.strictEqual(st.admin[side].status, 'active'); assert.strictEqual(st.admin[side].mode, 'oauth');
      const s = st.status[side];
      assert.ok(s.ok && s.me.username === 'platform.admin' && s.me.isOrgAdmin === true, JSON.stringify(s));
      assert.ok(s.me.scopes.includes('offline_access') && s.me.refreshes, 'granted scopes and refresh: ' + JSON.stringify(s.me));
      assert.ok(s.businessGroups >= 1 && s.environments >= 1, 'hierarchy and environments loaded');
    }
    assert.ok(Array.isArray(st.status.target.permissions), 'the target permission check ran after sign-in');
  });

  test('a demo user who is not an organization administrator is shown as such', async () => {
    await get('POST', '/api/demo', { on: true, demoUser: 'integration.lead' });
    const st = (await get('GET', '/api/state')).json;
    assert.strictEqual(st.status.target.me.username, 'integration.lead'); assert.strictEqual(st.status.target.me.isOrgAdmin, false);
    assert.ok(st.admin.target.warnings.some((w) => /not an Organization Administrator/.test(w)));
  });

  test('signing out disconnects the side; a pasted token connects it again', async () => {
    await get('POST', '/api/demo', { on: true });
    let r = await get('DELETE', '/api/auth/target');
    assert.strictEqual(r.json.admin.status, 'none');
    let st = (await get('GET', '/api/state')).json; assert.strictEqual(st.status.target, null, 'signed out means disconnected');
    r = await get('POST', '/api/test/target'); assert.strictEqual(r.json.ok, false); assert.ok(/Not signed in/.test(r.json.error), r.json.error);
    const t = mock.issueToken('target'); issued.push(t.access_token);
    r = await get('POST', '/api/auth/target/bearer', { token: t.access_token });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    st = (await get('GET', '/api/state')).json; assert.ok(st.status.target.ok && st.status.target.me.username === 'platform.admin', 'a sign-in connects the side');
  });

  test('switching a side to a service credential disconnects it; switching back needs a connection test, not a new sign-in', async () => {
    await get('POST', '/api/demo', { on: true });
    await get('PUT', '/api/config/target', { authMode: 'service' });
    let st = (await get('GET', '/api/state')).json; assert.strictEqual(st.config.target.authMode, 'service'); assert.strictEqual(st.status.target, null);
    let r = await get('POST', '/api/test/target'); assert.ok(r.json.ok && !r.json.me, 'service mode connects with the Connected App and has no /me summary');
    await get('PUT', '/api/config/target', { authMode: 'user' });
    st = (await get('GET', '/api/state')).json; assert.strictEqual(st.status.target, null); assert.strictEqual(st.admin.target.status, 'active', 'the sign-in is kept');
    r = await get('POST', '/api/test/target'); assert.ok(r.json.ok && r.json.me.username === 'platform.admin');
    await get('PUT', '/api/config/target', { authMode: 'nonsense' });
    assert.strictEqual((await get('GET', '/api/state')).json.config.target.authMode, 'user', 'an unknown mode is ignored');
  });

  test('the root organization ID is optional: when empty it is taken from the signed-in user, and a mismatch is refused', async () => {
    await get('POST', '/api/demo', { on: true });
    const st = app.locals.testState;
    st.admin.target.clear(); st.config.target.orgId = '';
    const t = mock.issueToken('target'); issued.push(t.access_token);
    let r = await get('POST', '/api/auth/target/bearer', { token: t.access_token });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.strictEqual(st.config.target.orgId, mock.DST_ROOT, 'filled from /accounts/api/me');
    assert.ok((await get('GET', '/api/state')).json.status.target.ok);
    st.config.target.orgId = 'SOME-OTHER-ORG';
    const o = mock.issueToken('target'); issued.push(o.access_token);
    r = await get('POST', '/api/auth/target/bearer', { token: o.access_token });
    assert.strictEqual(r.status, 400); assert.ok(/belongs to another organization/.test(r.json.error), r.json.error);
    st.config.target.orgId = mock.DST_ROOT;
  });

  test('the bearer token is sent only to the exact control plane or Maven origin, never to a look-alike host', async () => {
    const c = new AnypointClient('source', { baseUrl: 'https://control-plane.example.invalid', clientId: 'x', clientSecret: 'not-a-real-value', mavenBaseUrl: 'https://maven.example.invalid' });
    const sent = [];
    const f0 = global.fetch;
    global.fetch = async (url, o) => { sent.push([String(url), (o && o.headers && o.headers.Authorization) || null]); return { ok: true, arrayBuffer: async () => new ArrayBuffer(0), headers: new Map() }; };
    c.token = async () => 'tok-for-origin-test';
    try {
      for (const u of ['https://control-plane.example.invalid/exchange/file', 'https://maven.example.invalid/f', 'https://control-plane.example.invalid.attacker.example/x', 'https://control-plane.example.invalid:8443/x', 'http://control-plane.example.invalid/x', 'https://other.example.invalid/x']) { try { await c.download(u); } catch { /* http is refused before sending */ } }
    } finally { global.fetch = f0; }
    const auth = Object.fromEntries(sent.map(([u, a]) => [u, a]));
    assert.ok(auth['https://control-plane.example.invalid/exchange/file'] && auth['https://maven.example.invalid/f'], 'the real hosts get the token');
    for (const u of ['https://control-plane.example.invalid.attacker.example/x', 'https://control-plane.example.invalid:8443/x', 'https://other.example.invalid/x']) assert.strictEqual(auth[u], null, `${u} must not get the token`);
  });

  test('a refresh that finishes after sign-out is discarded', async () => {
    const { AdminSession } = require('../lib/auth/session');
    const s = new AdminSession('target');
    let release; const slow = new Promise((r) => { release = r; });
    s.begin({ mode: 'oauth', accessToken: 'old-access-token-1', refreshToken: 'old-refresh-token-1', expiresIn: 1, user: { username: 'u' }, refreshFn: async () => { await slow; return { accessToken: 'late-access-token-2', refreshToken: 'late-refresh-token-2', expiresIn: 3600 }; } });
    const pending = s.onUnauthorized();
    s.clear();
    release();
    await pending;
    assert.strictEqual(s.usable(), false); assert.strictEqual(s.public().refreshes, false, 'the late tokens were not stored');
  });

  test('an error body is redacted before it is cut, so a secret that straddles the cut cannot slip through', async () => {
    const secret = 'sec' + 'x1y2z3'.repeat(5); // 33 characters
    register(secret);
    const filler = 'a'.repeat(490); // the secret starts at 490 and crosses the 500-character cut
    const c = new AnypointClient('target', { baseUrl: 'https://control-plane.example.invalid', clientId: 'x', clientSecret: 'not-a-real-value' });
    c.token = async () => 'tok-for-cut-test';
    const f0 = global.fetch;
    global.fetch = async () => ({ ok: false, status: 409, headers: new Map(), text: async () => `${filler}${secret} and more` });
    let err = null;
    try { await c._send('POST', 'https://control-plane.example.invalid/x', { label: 'POST /x', body: '{}' }); } catch (e) { err = e; } finally { global.fetch = f0; forget(secret); }
    assert.ok(err && err.status === 409, String(err));
    assert.ok(!err.body.includes(secret.slice(0, 8)) && err.body.includes('[redacted]'), 'no part of the secret in the body: ' + err.body.slice(480));
  });

  test('the report CSV neutralises cells that would run as a spreadsheet formula', async () => {
    const cell = app.locals.csvCell;
    assert.strictEqual(cell('=HYPERLINK("x")'), '"\'=HYPERLINK(""x"")"'); assert.strictEqual(cell('+1'), '"\'+1"'); assert.strictEqual(cell('-2'), '"\'-2"'); assert.strictEqual(cell('@SUM(A1)'), '"\'@SUM(A1)"');
    assert.strictEqual(cell(3), '"3"', 'a number stays a number'); assert.strictEqual(cell('Mobile App'), '"Mobile App"'); assert.strictEqual(cell(null), '""');
  });

  test('no admin token, refresh token or admin app secret in any response', async () => {
    const secrets = [...issued.filter(Boolean), ADMIN_APP_SECRET, mock.DEMO_PASSWORD];
    assert.ok(secrets.length >= 4);
    for (const sec of secrets) assert.ok(seen.every((o) => !o.includes(sec)), 'a secret appeared in a response');
  });

  let failed = 0;
  console.log('AUTH  Admin session: sign-in, validation, redaction, TLS, read-only permission grid');
  for (const [name, fn] of cases) {
    try { await fn(); console.log(`  ok    ${name}`); } catch (e) { failed++; console.log(`  FAIL  ${name}\n        ${String(e && e.message).split('\n')[0]}`); }
  }
  mock.handle = handle0;
  server.close();
  require('fs').rmSync(require('path').join(__dirname, '..', 'data', 'idmap.json'), { force: true });
  if (failed) { console.log('AUTH FAILED'); process.exit(1); }
  console.log('Auth checks passed ✔');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
