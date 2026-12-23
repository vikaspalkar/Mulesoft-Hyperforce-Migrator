'use strict';
/**
 * Admin session sign-in against a control plane (user context). Memory only: nothing here is written anywhere.
 *
 * - Authorization code (default): a Connected App that "acts on behalf of a user". The browser goes to
 *   {base}/accounts/api/v2/oauth2/authorize with response_type=code, client_id, redirect_uri, scope, state and
 *   (unless turned off) PKCE S256. The local callback exchanges the code at /accounts/api/v2/oauth2/token
 *   (form-encoded, with the app's client secret). `offline_access` in the scope is what returns a refresh token.
 * - Refresh: grant_type=refresh_token on the same endpoint.
 * - Username and password (off by default): POST /accounts/login. The password is used once and dropped.
 * - Validation: GET /accounts/api/me.
 * Documented: the authorize/token endpoints, form encoding, client_secret, offline_access. NOT documented (assumed,
 * verify in a sandbox): PKCE support, 127.0.0.1 redirect URIs, the refresh request fields, /accounts/login and the
 * /accounts/api/me response shape.
 * Demo mode: every request goes to lib/mock.js, which enforces the same rules.
 */
const crypto = require('crypto');
const defaultMock = require('../mock');
const { ApiError } = require('../errors');
const { assertHttps } = require('../net');
const { wire, readBody } = require('../wire');
const { register, redact } = require('./redact');

// The scopes that worked against a real org: full (the user's permissions) and profile (who is signed in). offline_access
// returns a refresh token (documented) but grants nothing itself: add it if your Connected App has it, so a long run can refresh.
const DEFAULT_SCOPES = 'full profile';
const LOCAL_REFUSALS = ['NOT_HTTPS', 'TLS_UNVERIFIED']; // refused here before sending: shown as they are
const STATE_TTL_MS = 10 * 60 * 1000;
const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const base = (cfg) => (cfg.baseUrl || '').replace(/\/+$/, '');

/**
 * The sign-in functions of ONE workspace: its own pending sign-ins (so a callback can only complete a sign-in that this
 * workspace started) and its own simulated orgs for demo mode (ADR-006). The module's exports are the default instance,
 * which `local` mode and the tests use; a hosted workspace gets its own with createOAuth({ mock }).
 * (The body is not re-indented, to keep the diff reviewable.)
 */
function createOAuth({ mock = defaultMock, guard = null } = {}) {

// state → { side, verifier, redirectUri, clientId, exp }. One use each, ten minutes.
const pending = new Map();

function pkcePair() {
  const verifier = b64url(crypto.randomBytes(32));
  return { verifier, challenge: b64url(crypto.createHash('sha256').update(verifier).digest()) };
}

/** Build the authorize URL for one side. `authorizeBase` is the control plane's authorize endpoint (or the demo one). */
function start(side, cfg, { redirectUri, authorizeUrl }) {
  if (!cfg.adminClientId) throw new Error('Enter the client ID of the admin Connected App (the one that acts on behalf of a user) first');
  // With PKCE the secret can be left empty (a "public client" flow); the control plane decides whether it accepts that. Without PKCE it is needed.
  if (!cfg.mock && !cfg.adminClientSecret && cfg.usePkce === false) throw new Error('Enter the Connected App client secret first (it stays in server memory), or turn PKCE on to try without one');
  if (!cfg.mock && !/^https:\/\//i.test(authorizeUrl)) throw new Error('The control plane URL must start with https://');
  if (!cfg.mock && guard) guard.assertControlPlane(authorizeUrl);
  for (const [k, v] of pending) if (v.exp < Date.now()) pending.delete(k);
  const state = b64url(crypto.randomBytes(24));
  const usePkce = cfg.usePkce !== false;
  const pk = usePkce ? pkcePair() : null;
  pending.set(state, { side, verifier: pk && pk.verifier, redirectUri, clientId: cfg.adminClientId, baseUrl: base(cfg), exp: Date.now() + STATE_TTL_MS });
  const q = new URLSearchParams({ response_type: 'code', client_id: cfg.adminClientId, redirect_uri: redirectUri, scope: (cfg.adminScopes || DEFAULT_SCOPES).trim(), state });
  if (pk) { q.set('code_challenge', pk.challenge); q.set('code_challenge_method', 'S256'); }
  return `${authorizeUrl}?${q.toString()}`;
}

/** Forget the pending sign-ins of a side (its control plane, org or admin app changed). */
function clearPending(side) { for (const [k, v] of pending) if (v.side === side) pending.delete(k); }
/** The pending sign-in for a state without using it up (the demo consent page checks it). */
function peekState(state, side) { const p = state && pending.get(state); return p && p.side === side && p.exp >= Date.now() ? p : null; }

/** The pending sign-in for a callback's state, removed so it can't be used twice. Null when unknown, expired or for another side. */
function takeState(state, side) {
  const p = state && pending.get(state);
  if (!p) return null;
  pending.delete(state);
  if (p.exp < Date.now() || p.side !== side) return null;
  return p;
}

async function send(side, cfg, method, path, { form, json, token } = {}) {
  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (cfg.mock) {
    const body = form ? Object.fromEntries(form) : json;
    return mock.handle(side, method, path, {}, body, headers);
  }
  assertHttps(`${base(cfg)}${path}`);
  if (guard) guard.assertControlPlane(base(cfg));
  let res;
  // Never follow a redirect: a 307/308 would send the form (client secret, code, verifier, refresh token, password)
  // again to wherever it points
  const opts = { method, headers, redirect: 'error' };
  if (form) { headers['Content-Type'] = 'application/x-www-form-urlencoded'; opts.body = new URLSearchParams(form).toString(); }
  if (json) { headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(json); }
  res = await wire(fetch, `${base(cfg)}${path}`, opts, { label: `Cannot reach ${base(cfg)}`, side });
  const text = await readBody(res, (r) => r.text(), { label: `Cannot reach ${base(cfg)}`, side });
  if (!res.ok) throw new ApiError(res.status, `${method} ${path} → ${res.status}`, redact(text).slice(0, 300));
  try { return text ? JSON.parse(text) : null; } catch { return null; }
}

// What the control plane's token response says about the token, for the Connect page: field NAMES, the token type and lifetime,
// whether the token is a JWT (and then its scope, audience and issuer claims). Never the token, a refresh token or any secret.
function jwtClaims(t) {
  const p = String(t || '').split('.');
  if (p.length !== 3) return null;
  try { return JSON.parse(Buffer.from(p[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')); } catch { return null; }
}
function describeToken(j) {
  const claims = jwtClaims(j.access_token);
  const pick = claims ? Object.fromEntries(['scope', 'scp', 'scopes', 'aud', 'iss', 'client_id', 'azp'].filter((k) => claims[k] !== undefined).map((k) => [k, [].concat(claims[k]).join(' ')])) : null;
  return { fields: Object.keys(j), tokenType: j.token_type || null, expiresIn: Number(j.expires_in) || null, format: claims ? 'JWT' : 'opaque', claims: pick && Object.keys(pick).length ? pick : null };
}
const tokensOf = (j) => {
  if (!j || !j.access_token) throw new ApiError(0, 'The control plane did not return an access token');
  return { accessToken: j.access_token, refreshToken: j.refresh_token || null, expiresIn: Number(j.expires_in) || null, scope: typeof j.scope === 'string' ? j.scope : null, info: describeToken(j) };
};

async function exchangeCode(side, cfg, { code, pending: p }) {
  if (p.clientId !== cfg.adminClientId || (p.baseUrl !== undefined && p.baseUrl !== base(cfg))) throw new ApiError(0, 'The admin Connected App or control plane changed after this sign-in started. Start again with "Sign in as admin"');
  register(code); if (p.verifier) register(p.verifier);
  const form = [['grant_type', 'authorization_code'], ['code', code], ['redirect_uri', p.redirectUri], ['client_id', cfg.adminClientId]];
  if (cfg.adminClientSecret) form.push(['client_secret', cfg.adminClientSecret]);
  if (p.verifier) form.push(['code_verifier', p.verifier]);
  try {
    return tokensOf(await send(side, cfg, 'POST', '/accounts/api/v2/oauth2/token', { form }));
  } catch (e) {
    if (LOCAL_REFUSALS.includes(e.code)) throw e;
    throw new ApiError(e.status || 0, `The sign-in code could not be exchanged for a token (${e.status || 'no response'}). Check the Connected App client ID and secret (a secret is needed unless the control plane accepts PKCE alone), that its redirect URI is exactly ${p.redirectUri}, and that it has the Authorization Code grant`, e.body);
  }
}

async function refresh(side, cfg, refreshToken) {
  const form = [['grant_type', 'refresh_token'], ['refresh_token', refreshToken], ['client_id', cfg.adminClientId]];
  if (cfg.adminClientSecret) form.push(['client_secret', cfg.adminClientSecret]);
  return tokensOf(await send(side, cfg, 'POST', '/accounts/api/v2/oauth2/token', { form }));
}

/** POST /accounts/login. The caller drops the password right after this returns. */
async function passwordLogin(side, cfg, username, password) {
  register(password); // so no error text can ever carry it
  try {
    const j = await send(side, cfg, 'POST', '/accounts/login', { json: { username, password } });
    return tokensOf(j);
  } catch (e) {
    if (LOCAL_REFUSALS.includes(e.code)) throw e;
    throw new ApiError(e.status || 0, `Username and password sign-in was refused (${e.status || 'no response'}). Accounts with multi-factor authentication can't sign in this way; use "Sign in as admin" instead`, e.body);
  }
}

/**
 * Who a token belongs to (GET /accounts/api/me). The response shape isn't documented, so this reads it defensively.
 * isOrgAdmin is true/false when the response says so, null when it can't be told.
 */
function parseMe(me) {
  const u = (me && (me.user || (me.username ? me : null))) || null;
  if (!u) return { isUser: false };
  const org = u.organization || {};
  const orgId = org.id || u.organizationId || null;
  let isOrgAdmin = null;
  if (typeof u.isOrgAdmin === 'boolean') isOrgAdmin = u.isOrgAdmin;
  const roles = [].concat(u.roles || [], (me && me.roles) || []);
  const hasRoleList = Array.isArray(u.roles) || Array.isArray(me && me.roles); // an empty list means "no admin role"
  if (isOrgAdmin === null && hasRoleList) {
    isOrgAdmin = roles.some((r) => /organi[sz]ation administrator/i.test(r.name || r.role_name || '') && (!r.context_params || !r.context_params.org || r.context_params.org === orgId));
  }
  const roleNames = [...new Set(roles.map((r) => r && (r.name || r.role_name)).filter(Boolean))].slice(0, 12);
  return { isUser: true, roleNames, userId: u.id || null, username: u.username || u.email || null, name: [u.firstName, u.lastName].filter(Boolean).join(' ') || u.username || null, orgId, orgName: org.name || null, isOrgAdmin };
}

// /accounts/api/me first; if the token is refused or the endpoint is missing, /accounts/api/profile (what the Anypoint web
// app reads). Both are assumptions about the response; both normally need a profile-type scope on the token.
async function whoAmI(side, cfg, token) {
  try { return parseMe(await send(side, cfg, 'GET', '/accounts/api/me', { token })); } catch (e) {
    if (![401, 403, 404].includes(e.status)) throw e;
    try { return parseMe(await send(side, cfg, 'GET', '/accounts/api/profile', { token })); } catch { throw e; } // report the first refusal
  }
}

return { _internal: { describeToken }, start, takeState, peekState, clearPending, exchangeCode, refresh, passwordLogin, whoAmI, parseMe, pkcePair, DEFAULT_SCOPES, _pending: pending };
}

module.exports = { ...createOAuth(), createOAuth, DEFAULT_SCOPES };
