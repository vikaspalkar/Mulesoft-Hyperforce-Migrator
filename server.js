'use strict';
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { buildInventory, TYPES, loadHierarchy, pmap } = require('./lib/adapters');
const { plan, runMigration } = require('./lib/engine');
const { probePermissions, checkGrid } = require('./lib/permissions');
const oauth = require('./lib/auth/oauth');
const { redact, register, setTtl, runIn, containsKnown } = require('./lib/auth/redact');
const { createGuard } = require('./lib/outbound');
const mock = require('./lib/mock');
const { CAPABILITIES, LEVELS, AREAS, LIMITATIONS, SUMMARY, SEQUENCE, RECOMMENDATIONS, CUTOVER_MANUAL } = require('./lib/capabilities');
const howto = require('./lib/howto');
const jobctx = require('./lib/jobctx');
const { regionsFor } = require('./lib/regions');
const redeploy = require('./lib/redeploy');
const cutover = require('./lib/cutover');
const kitsLib = require('./lib/kits');
const { resolveBg, resolveEnv, listOf } = require('./lib/adapters');
const { WorkspaceRegistry, mask } = require('./lib/workspace');
const { setupProxy, proxyInUse } = require('./lib/net');
const hosting = require('./lib/hosting');
const runtime = require('./lib/runtime');
const { createMirror, MirrorError } = require('./lib/mirror');
setupProxy((m) => console.log(m));

const app = express();
// Express 4 ignores a rejected promise from an async handler, and Node then ends the process: every session would go with it.
// Route registration passes such a rejection on to the error handler instead.
for (const m of ['get', 'post', 'put', 'delete']) {
  const register = app[m].bind(app);
  app[m] = (...args) => register(...args.map((a) => (typeof a === 'function' && a.constructor.name === 'AsyncFunction' ? (req, res, next) => a(req, res, next).catch(next) : a)));
}
// Hosted mode (ADR-006): checkStartup refuses a configuration that would silently be unsafe before the server listens.
const hostedCfg = hosting.checkStartup(process.env);
const HOSTED = !!hostedCfg;
const INDEX_FILE = path.join(__dirname, 'public', 'index.html');
app.use(hosting.securityHeaders({ hosted: HOSTED, csp: HOSTED ? hosting.pageCsp(hosting.readIndex(INDEX_FILE)) : null }));
if (HOSTED) {
  // Behind the network's TLS-terminating proxy: Host must be PUBLIC_URL's, requests must be HTTPS, writes must be same-site
  app.set('trust proxy', 1);
  app.use(hosting.hostedGuard(hostedCfg));
} else {
  const LOOPBACK = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
  // This app holds org credentials and an admin session in memory, so in local mode it only answers its own origin:
  // - Host must be the loopback address it listens on (blocks DNS rebinding), or the HOST it was started with;
  // - a write (anything but GET/HEAD) with an Origin header must come from that same host (blocks cross-site posts).
  app.use((req, res, next) => {
    const host = String(req.headers.host || '');
    const bound = process.env.HOST && !/^(0\.0\.0\.0|::)$/.test(process.env.HOST) ? process.env.HOST.toLowerCase() : null;
    const hostOk = LOOPBACK.test(host) || (bound && host.toLowerCase().split(':')[0] === bound);
    if (!hostOk) return res.status(421).type('text/plain').send('This utility only answers requests for its own address (http://127.0.0.1:<port>).');
    const origin = req.headers.origin;
    if (origin && !['GET', 'HEAD'].includes(req.method)) {
      let oh = ''; try { oh = new URL(origin).host; } catch { oh = ''; }
      if (oh.toLowerCase() !== host.toLowerCase()) return res.status(403).json({ error: 'Cross-site request refused' });
    }
    return next();
  });
}
const jsonBody = express.json({ limit: HOSTED ? hostedCfg.jsonLimit : '10mb' });
// The restore route reads a bigger body, and only for a live session: it brings its own parser
app.use((req, res, next) => (req.path === '/api/restore' ? next() : jsonBody(req, res, next)));
app.use(express.static(path.join(__dirname, 'public')));

/* ----------------------------- workspaces ----------------------------- */
// Everything one person's migration holds (org settings, sign-ins, scan, plans, credentials, jobs, ID map, demo orgs) lives
// in a workspace (lib/workspace.js, ADR-006): one in `local` mode, one per browser session in `hosted` mode. Handlers use
// req.ws; this file keeps no shared ws. Credentials stay in a workspace's memory: never on disk, never in the browser.
const guard = HOSTED ? createGuard({ allowed: hostedCfg.allowedControlPlanes, maxDownloadBytes: hostedCfg.maxJarBytes }) : null; // which hosts a visitor's settings may name (lib/outbound.js)
if (HOSTED) guard.install((m) => console.log(m)); // every outbound connection refuses private addresses
const registry = new WorkspaceRegistry({ hosted: HOSTED, env: process.env, settings: hostedCfg, guard });
if (HOSTED) { process.on('unhandledRejection', (e) => console.error('Unhandled rejection:', redact(String((e && e.message) || e)))); } // one bad promise must not end every session
// Saved work (lib/mirror.js): off unless the operator set a signing key that survives restarts
const mirror = HOSTED && hostedCfg.mirrorKey ? createMirror({ key: hostedCfg.mirrorKey, deployment: hostedCfg.publicUrl, maxBytes: hostedCfg.maxRestoreBytes }) : null;
if (HOSTED) delete hostedCfg.mirrorKey; // the signer holds the key; it is not left on the shared settings object
if (HOSTED && !mirror) console.log('Saved work is off: set HM_MIRROR_KEY (32 or more characters, the same after every restart) to let people keep their scan and ID map in their browser.');
if (HOSTED) { setTtl(7 * 24 * 60 * 60 * 1000); registry.start(); } // shared redaction values age out; idle and old sessions are retired every minute
// How close this process is to the memory it may use: above the limit, new sessions, scans and uploads are refused instead of the platform killing the process
const memGuard = HOSTED ? runtime.memoryGuard({ limitMb: hostedCfg.memoryLimitMb, percent: hostedCfg.memoryPercent }) : null;
let inflightBytes = 0; // bodies being read right now (jars, restores): not in the process's memory yet, but about to be
if (HOSTED) {
  const g = memGuard;
  console.log(`Memory guard: limit ${Math.round(g.limit / 1048576)} MB (from ${g.source}), refusing new work at ${g.percent}%.`);
  if (g.source === 'the machine') console.warn('Memory guard: the container reported no memory limit, so the machine\'s memory is used, which may be far above what the container really has. Set HM_MEMORY_LIMIT_MB to its real size.');
  if (g.pressure()) console.warn('Memory guard: usage is already above the threshold at startup; new sessions will be refused.');
}
const MEMORY_BUSY = { error: 'This server is short of memory right now. Try again in a few minutes.' };

// The platform asked this process to stop (SIGTERM, lib/runtime.js): everything under /api and /oauth gets a short, honest answer
app.use(['/api', '/oauth'], (req, res, next) => {
  if (!registry.draining) return next();
  res.setHeader('Retry-After', '5'); res.setHeader('Connection', 'close'); res.setHeader('Cache-Control', 'no-store');
  return res.status(503).json({ ok: false, draining: true, error: 'This server is restarting. Reload in a minute: your saved work is kept in your browser.' });
});
// For a monitor: no session, and nothing in the answer but "up"
app.get('/api/health', (req, res) => { res.setHeader('Cache-Control', 'no-store'); res.json({ ok: true }); });

// Public documentation: no workspace needed, so these create no session
app.get('/api/howto', (req, res) => {
  // The page shows this server's own redirect URIs in the Connected App steps (what to register), so it says them itself
  const redirectUris = { source: redirectUri(req, 'source'), target: redirectUri(req, 'target') };
  try { res.json({ sections: howto.sections(undefined, { redirectUris }) }); } catch { res.status(404).json({ error: 'README.md was not found next to the app, so the how-to page has nothing to show.' }); }
});
app.get('/api/capabilities', (req, res) => res.json({ regions: { source: regionsFor('source'), target: regionsFor('target') }, capabilities: CAPABILITIES, levels: LEVELS, areas: AREAS, limitations: LIMITATIONS, summary: SUMMARY, sequence: SEQUENCE, recommendations: RECOMMENDATIONS, cutoverManual: CUTOVER_MANUAL }));

// Every other /api and /oauth route works on the caller's workspace only. In hosted mode a workspace is made only when the
// page loads (GET /api/state); any other request without a live session is refused (401) and makes nothing.
const ENDED = {
  idle: () => `Your session ended after ${Math.round(hostedCfg.idleMs / 60000)} minutes without activity. Everything this server held for you was forgotten, including your sign-ins. Reload the page and connect again.`,
  age: () => `Your session reached its ${Math.round(hostedCfg.absoluteMs / 3600000)} hour limit and ended. Everything this server held for you was forgotten. Reload the page and connect again.`,
  wiped: () => 'This session was wiped. Reload the page to start a new one.',
  restart: () => 'This server no longer has your session: it was restarted (the platform restarts it at least once a day, and on every update), or the session ended. Reload the page, connect your orgs again and restore your saved work.',
};
app.use(['/api', '/oauth'], (req, res, next) => {
  let ws = registry.find(req);
  if (!ws) {
    const bootstrap = req.method === 'GET' && req.baseUrl === '/api' && req.path === '/state';
    if (!bootstrap) {
      let why = registry.endedReason(req);
      // A cookie this server never issued, or has forgotten: the usual cause is a restart (the platform restarts an app at least once a day)
      if (!why && HOSTED && registry.cookieId(req)) why = 'restart';
      const msg = why === 'restart' ? ENDED.restart() : why ? ENDED[why]() : 'There is no session for this browser yet. Reload the page.';
      if (req.baseUrl === '/oauth') return res.status(400).type('text/plain').send(`${msg} Then start the sign-in again.`);
      return res.status(401).json({ error: msg, code: why ? 'session-ended' : 'session-required', reason: why || undefined });
    }
    if (memGuard && memGuard.pressure()) return res.status(503).json(MEMORY_BUSY);
    const made = registry.create(req.ip);
    if (made.error === 'draining') { res.setHeader('Retry-After', '5'); res.setHeader('Cache-Control', 'no-store'); return res.status(503).json({ ok: false, draining: true, error: 'This server is restarting. Reload in a minute: your saved work is kept in your browser.' }); }
    if (made.error === 'capacity') return res.status(503).json({ error: 'This server is at capacity. Try again later.' });
    if (made.error === 'rate') return res.status(429).json({ error: 'Too many new sessions from your address. Try again later.' });
    ws = made.ws;
    res.setHeader('Set-Cookie', registry.cookieFor(ws));
  }
  req.ws = ws;
  ws.touch();
  if (HOSTED) res.setHeader('Cache-Control', 'no-store'); // nothing of a session may be kept by a shared cache
  // Hosted: this request, and everything it starts, masks this workspace's own registered values and no one else's
  return HOSTED ? runIn(ws.scope, next) : next();
});

// Hosted: a run is refused while the server is already running as many as it should (they share one address to the platform)
// `essential` (a rollback or a restart of an app that was already switched) is never refused: an operator who has just stopped a source
// app must be able to put it back, whatever the memory or the job count, and process memory seldom falls back after a spike.
const serverBusy = (res, essential = false) => {
  if (essential) return false;
  if (HOSTED && memGuard.pressure()) { res.status(503).json(MEMORY_BUSY); return true; }
  if (HOSTED && registry.runningJobs() >= registry.maxRunningJobs) { res.status(503).json({ error: 'The server is running as many jobs as it can right now. Try again in a minute.' }); return true; }
  return false;
};

/**
 * Runs a job's work inside its context (its cancel signal and heartbeat: lib/jobctx.js) and settles its status. `done(cancelled)` runs when
 * the work ended, also for a cancelled run (what it did is kept). A run that was stopped ends as 'cancelled', never as an error.
 */
function runJob(job, work, done) {
  jobctx.runInJob(job, work).then(() => {
    job.status = job.cancelled ? 'cancelled' : 'done';
    if (done) done(job.cancelled);
  }, (e) => {
    if (job.cancelled || (e && e.cancelled)) { if (!job.cancelled) job.cancel('user'); job.status = 'cancelled'; return; }
    job.error = redact(e.message); job.status = 'failed'; job.log('error', e.message);
  });
}
// A run that is stuck (nothing happened for this long: no call started or ended, nothing logged) is stopped, which frees its slot and its session
const STALL_MS = Number(process.env.HM_STALL_MS) > 0 ? Number(process.env.HM_STALL_MS) : 15 * 60 * 1000;
setInterval(() => { registry.checkJobs(STALL_MS); }, Math.max(1000, Math.min(30 * 1000, Math.floor(STALL_MS / 4)))).unref();

const idmapTotal = (ws) => Object.values(ws.idmap.counts()).reduce((a, b) => a + b, 0);
// Which organizations a run is for is taken when it starts: it is what a saved copy of its ID map and summary is labelled with
const startRun = (ws, job, dryRun, writesIdmap) => { job.dryRun = !!dryRun; job.orgs = { source: ws.config.source.orgId, target: ws.config.target.orgId }; if (writesIdmap && !dryRun) ws.idmapOrgs = job.orgs; };
const finishRun = (ws, job, dryRun, extra = {}) => { ws.lastRun = { at: Date.now(), dryRun: !!dryRun, results: job.results, ...extra }; ws.lastRunOrgs = job.orgs; };
// A scan belongs to the organization it was taken from; one that doesn't match the US cloud org now connected is never used
// (an empty org field counts as not matching: clearing it must not switch the check off)
const wrongOrg = (ws) => !!(ws.inventory && ws.inventory.orgId && ws.inventory.orgId !== ws.config.source.orgId);
const WRONG_ORG = { error: 'The scan in this session is of another organization than the US cloud org now connected (or none is connected). Connect the org it was taken from, or scan again.' };
const publicItem = (i) => ({ id: i.id, type: i.type, capability: i.capability, name: i.name, location: i.location, summary: i.summary, support: i.support, note: i.note, deps: i.deps, meta: { bgId: i.meta && i.meta.bgId, envId: i.meta && i.meta.envId, isRoot: i.meta && i.meta.isRoot, status: i.meta && i.meta.status } });
const typeMeta = () => Object.fromEntries(Object.entries(TYPES).map(([k, v]) => [k, { label: v.label, rank: v.rank, support: v.support }]));

/* ----------------------------- routes ----------------------------- */
app.get('/api/state', (req, res) => {
  const { ws } = req;
  res.json({
    config: { source: mask(ws.config.source), target: mask(ws.config.target) },
    status: ws.status,
    demo: ws.demo(),
    inventory: ws.inventory && { takenAt: ws.inventory.takenAt, count: ws.inventory.items.length, warnings: ws.inventory.warnings.length },
    idmap: ws.idmap.counts(),
    types: typeMeta(),
    proxy: HOSTED ? null : proxyInUse(), // the operator's proxy is not for visitors
    redeployPlans: ws.redeploy.plans.size,
    cutoverReady: [...ws.redeploy.plans.values()].filter((p) => p.targetRef).length,
    credentials: ws.credentials.list().filter((c) => c.available).length,
    kits: ws.kits.size,
    admin: { source: ws.admin.source.public(), target: ws.admin.target.public() },
    redirectUris: { source: redirectUri(req, 'source'), target: redirectUri(req, 'target') },
    // Hosted: the page hides what a shared server doesn't offer and tells the person when the session ends
    mirror: !HOSTED ? null : mirror ? { enabled: true, maxMb: Math.round(mirror.maxBytes / 1048576), scan: ws.inventory ? { takenAt: ws.inventory.takenAt, count: ws.inventory.items.length, orgId: ws.inventory.orgId || '' } : null, idmapTotal: idmapTotal(ws), run: ws.lastRun ? { at: ws.lastRun.at } : null } : { enabled: false },
    hosted: HOSTED ? { uptimeHours: Math.floor(process.uptime() / 3600), idleMinutes: Math.round(hostedCfg.idleMs / 60000), maxHours: Math.round(hostedCfg.absoluteMs / 3600000), maxJarMb: Math.round(hostedCfg.maxJarBytes / 1048576), expiresAt: Math.min(ws.lastSeen + hostedCfg.idleMs, ws.createdAt + hostedCfg.absoluteMs) } : null,
  });
});

// Hosted: end this session now. Runs stop at their next item and everything the workspace held is dropped.
app.post('/api/session/wipe', (req, res) => {
  if (!HOSTED) return res.status(404).json({ error: 'Ending a session applies to a hosted server. A local copy forgets everything when you stop it.' });
  registry.delete(req.ws.id, 'wiped');
  res.setHeader('Set-Cookie', registry.clearCookie());
  return res.json({ ok: true });
});

/* ----------------------------- admin session (PR-020, PR-021) ----------------------------- */
// The redirect URI registered on the admin Connected App: <this app's address>/oauth/callback/<side> (PUBLIC_URL when hosted, else http://127.0.0.1:<port>).
// The address this app is reached at: PUBLIC_URL when hosted, otherwise this computer on the port it listens on
const selfOrigin = (req) => (HOSTED ? hostedCfg.publicUrl : `http://127.0.0.1:${req.socket.localPort}`);
// With HM_OAUTH_REDIRECT_BASE (hosted) the registered address is another one, which forwards the browser to this server's own /oauth/callback/<side>
function redirectUri(req, side) { return `${(HOSTED && hostedCfg.oauthRedirectBase) || selfOrigin(req)}/oauth/callback/${side}`; }
const sideOf = (req, res) => { const s = req.params.side; if (!['source', 'target'].includes(s)) { res.status(404).json({ error: 'unknown side' }); return null; } return s; };

/** Validate a user token with /accounts/api/me and start the session. A token that fails validation is dropped. */
async function beginSession(ws, side, mode, tokens) {
  const cfg = ws.config[side];
  const granted = tokens.scope ? tokens.scope : `not reported by the control plane (requested: ${cfg.adminScopes || oauth.DEFAULT_SCOPES})`;
  let who; let unconfirmed = null;
  try { who = await ws.oauth.whoAmI(side, cfg, tokens.accessToken); } catch (e) {
    // A token the control plane just issued but refuses on /me usually lacks a profile-type scope (offline_access alone grants no
    // permissions). Carry on only if the root organization is known, so the org can still be checked by loading it; say so.
    const refused = [401, 403, 404].includes(e.status);
    if (!(mode === 'oauth' && refused)) throw e;
    if (!cfg.orgId) throw new Error(`The control plane issued a token, but refused it on /accounts/api/me (${e.status}), so the signed-in user and their organization can't be read. The token's scopes: ${granted}. Add the profile scope to the Connected App and to the Scopes field here, or enter the root organization ID and sign in again.`);
    unconfirmed = `Couldn't identify the signed-in user: /accounts/api/me refused this token (${e.status}). The token's scopes: ${granted}. Add the profile scope to the Connected App and to the Scopes field to see who is signed in and to check their organization. The migration goes on with the permissions the token has.`;
    who = { isUser: true, unconfirmed: true, username: null, name: null, orgId: null, orgName: null, isOrgAdmin: null, roleNames: [] };
  }
  if (!who.isUser) throw new Error('That token belongs to a Connected App, not a user. Sign in as a person (an organization administrator)');
  const name = who.username || 'this user';
  if (!cfg.orgId) { // the root organization ID is optional: take it from the signed-in user
    if (!who.orgId) throw new Error("Couldn't read the user's organization from /accounts/api/me. Enter the root organization ID, then sign in again");
    cfg.orgId = who.orgId;
  } else if (who.orgId && who.orgId !== cfg.orgId) throw new Error(`Signed in as ${name}, but that user belongs to another organization (${who.orgId}), not the root organization configured here (${cfg.orgId}). Sign in with an account of this organization`);
  const warnings = unconfirmed ? [unconfirmed] : [];
  if (!unconfirmed && !who.orgId) warnings.push("Couldn't confirm the user's organization from /accounts/api/me. Check that this is an account of the root organization");
  if (!unconfirmed && who.isOrgAdmin === false) warnings.push(`${name} is not an Organization Administrator of the root organization. Connected Apps, team roles, invitations and entitlements may be refused`);
  if (!unconfirmed && who.isOrgAdmin === null) warnings.push(`Couldn't confirm that ${name} is an Organization Administrator of the root organization. If not, admin-only steps may be refused`);
  if (mode === 'oauth' && !tokens.refreshToken) warnings.push('No refresh token was returned (the scopes requested do not include offline_access, which is what returns one). The session ends when the access token expires, about 60 minutes by default, and a longer run pauses and asks you to sign in again. Add offline_access to the Connected App and to the Scopes field if your app allows it');
  if (ws.config[side] !== cfg) throw new Error('The settings for this org changed while you were signing in. Sign in again'); // PUT /api/config replaces the object
  ws.admin[side].begin({ mode, ...tokens, scope: tokens.scope, user: who, warnings, refreshFn: mode === 'oauth' && tokens.refreshToken ? (rt) => ws.oauth.refresh(side, ws.config[side], rt) : null });
  ws.permissionGrid = null;
  return ws.admin[side].public();
}

// a) authorization code: returns the URL the browser opens (control plane authorize, or the demo consent page)
app.post('/api/auth/:side/start', (req, res) => {
  const { ws } = req;
  const side = sideOf(req, res); if (!side) return;
  const cfg = ws.config[side];
  try {
    const authorizeUrl = cfg.mock ? `${selfOrigin(req)}/oauth/demo-authorize` : `${(cfg.baseUrl || '').replace(/\/+$/, '')}/accounts/api/v2/oauth2/authorize`;
    res.json({ authorizeUrl: ws.oauth.start(side, cfg, { redirectUri: redirectUri(req, side), authorizeUrl }), redirectUri: redirectUri(req, side) });
  } catch (e) { res.status(400).json({ error: redact(e.message) }); }
});

// Demo mode only: stands in for the control plane's consent page and redirects back with a code
app.get('/oauth/demo-authorize', (req, res) => {
  const { ws } = req;
  const q = req.query;
  const m = /\/oauth\/callback\/(source|target)$/.exec(String(q.redirect_uri || ''));
  if (!m || !ws.config[m[1]].mock) return res.status(404).type('text/plain').send('Not found');
  // Like a real authorization server: only this app's exact redirect URI, its client ID and a sign-in it started
  if (q.redirect_uri !== redirectUri(req, m[1]) || q.client_id !== ws.config[m[1]].adminClientId || !ws.oauth.peekState(String(q.state || ''), m[1])) {
    return res.status(400).type('text/plain').send('Demo sign-in refused: unknown redirect URI, client or sign-in request');
  }
  try {
    const code = ws.mock.authorize(m[1], { clientId: q.client_id, redirectUri: q.redirect_uri, scope: q.scope, codeChallenge: q.code_challenge, codeChallengeMethod: q.code_challenge_method, username: q.login_hint });
    res.redirect(302, `${selfOrigin(req)}/oauth/callback/${m[1]}?${new URLSearchParams({ code, state: String(q.state || '') })}`); // this app's own callback (a forwarding address, if one is registered, is only for a real control plane)
  } catch (e) { res.status(400).type('text/plain').send(`Demo sign-in failed: ${redact(e.message)}`); }
});

const callbackPage = (side, ok, message, extra = '') => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Hyperforce Migrator sign-in</title></head>
<body style="font-family:system-ui,sans-serif;padding:32px;max-width:640px"><h2>${ok ? 'Signed in' : 'Sign-in did not complete'}</h2><p>${String(message).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))}</p>
<p>You can close this window and return to the Connect page.</p>${extra}
<script>try{window.opener&&window.opener.postMessage({type:'hm-admin-session',side:${JSON.stringify(side)}},window.location.origin)}catch(e){}${ok ? 'setTimeout(function(){window.close()},1200)' : ''}</script></body></html>`;

// The callback page is built here with an inline script: it gets its own policy and a nonce used once per response
app.use('/oauth/callback', (req, res, next) => {
  const nonce = crypto.randomBytes(16).toString('base64');
  res.setHeader('Content-Security-Policy', hosting.callbackCsp(nonce));
  const send = res.send.bind(res);
  res.send = (body) => send(typeof body === 'string' ? body.replace(/<script>/g, `<script nonce="${nonce}">`) : body);
  next();
});
// The redirect URI. Exchanges the code (server side, with the app's secret and the PKCE verifier) and never shows a token.
app.get('/oauth/callback/:side', async (req, res) => {
  const { ws } = req;
  const side = sideOf(req, res); if (!side) return;
  res.setHeader('Cache-Control', 'no-store'); res.setHeader('Referrer-Policy', 'no-referrer');
  const { code, state: st, error, error_description: desc } = req.query;
  const registered = redirectUri(req, side);
  const got = Object.keys(req.query).join(', ') || 'nothing'; // parameter NAMES only, never values
  // What the control plane says comes first: a refused sign-in (redirect URI, scope, PKCE) may come back without our state
  if (error) {
    if (st) ws.oauth.takeState(String(st), side); // use the state up
    return res.status(400).send(callbackPage(side, false, `The control plane refused the sign-in: ${redact(String(desc || error))}. Check that the redirect URI on the Connected App is exactly ${registered}, that the app has the Authorization Code grant, and that the scopes you asked for are allowed for it. If the message mentions code_challenge or PKCE, turn off "Send PKCE" under Sign-in options and try again.`));
  }
  if (!st) {
    if (got === 'nothing') {
      // Nothing in the query string. Some servers return the parameters after a # (the URL fragment), which a server never
      // receives: this page reads it and sends the same parameters back as a query, once.
      const frag = `<p id="hm-diag" style="color:#666"></p><script>(function(){var h=location.hash.replace(/^#/,'');if(h&&!location.search){location.replace(location.pathname+'?'+h);return;}var r='';try{r=document.referrer?new URL(document.referrer).origin:'';}catch(e){}var el=document.getElementById('hm-diag');if(el)el.textContent=(r?'You came from '+r+'. ':'The browser did not say where you came from. ')+(location.hash?'A # part was present but empty of parameters.':'There was no # part either.');})();</script>`;
      return res.status(400).send(callbackPage(side, false, `The control plane sent you back to this page with no parameters at all: no code, no state and no error. Check, in the sign-in window: did you see the Anypoint login and a consent screen, and did it say anything? Then check that the redirect URI on the Connected App is exactly ${registered}, that the app has the Authorization Code grant, and that the scopes are ones the app allows. If it keeps happening, turn off "Send PKCE" under Sign-in options and try again.`, frag));
    }
    return res.status(400).send(callbackPage(side, false, `The control plane sent you back without the "state" value this app sent with the sign-in request, so the sign-in can't be matched to your request. It sent: ${got}. Check that the redirect URI on the Connected App is exactly ${registered}, then try again.`));
  }
  const pending = ws.oauth.takeState(String(st), side);
  if (!pending) return res.status(400).send(callbackPage(side, false, 'This sign-in link is invalid, expired or was already used. It also stops working if the settings for this org were changed, or the app was restarted, after you chose Sign in. Start again with "Sign in with Anypoint" on the Connect page.'));
  try {
    const tokens = await ws.oauth.exchangeCode(side, ws.config[side], { code: String(code || ''), pending });
    const pub = await beginSession(ws, side, 'oauth', tokens);
    if (ws.userMode(side)) await connectSide(ws, side);
    res.send(callbackPage(side, true, `Signed in as ${pub.user.username || 'the admin user'}.`));
  } catch (e) { res.status(400).send(callbackPage(side, false, redact(e.message))); }
});

// b) paste a bearer token (short-lived: on 401 the session is marked expired)
app.post('/api/auth/:side/bearer', async (req, res) => {
  const { ws } = req;
  const side = sideOf(req, res); if (!side) return;
  const token = String((req.body && req.body.token) || '').trim().replace(/^Bearer\s+/i, '');
  if (req.body) req.body.token = undefined;
  if (!token) return res.status(400).json({ error: 'Paste an access token' });
  try { const admin = await beginSession(ws, side, 'bearer', { accessToken: token, refreshToken: null, expiresIn: null }); if (ws.userMode(side)) await connectSide(ws, side); res.json({ ok: true, admin }); } catch (e) {
    res.status(400).json({ error: e.status === 401 ? 'The control plane refused that token (401). It may have expired: copy a new one' : redact(e.message) });
  }
});

// c) username and password (off by default, for an MFA-exempt migration account). The password is used once, dropped.
app.post('/api/auth/:side/password', async (req, res) => {
  const { ws } = req;
  if (HOSTED) return res.status(403).json({ error: 'Username and password sign-in is not offered on a shared server. Use "Sign in with Anypoint".' });
  const side = sideOf(req, res); if (!side) return;
  const b = req.body || {};
  const username = String(b.username || '').trim();
  let password = String(b.password || '');
  b.password = undefined;
  if (!ws.config[side].allowPasswordLogin) { password = ''; return res.status(403).json({ error: 'Username and password sign-in is turned off. Use "Sign in as admin", or turn it on under the admin session options (MFA-exempt migration accounts only)' }); }
  if (!username || !password) return res.status(400).json({ error: 'Enter a username and password' });
  try {
    const tokens = await ws.oauth.passwordLogin(side, ws.config[side], username, password);
    password = '';
    const admin = await beginSession(ws, side, 'password', { ...tokens, refreshToken: null });
    if (ws.userMode(side)) await connectSide(ws, side);
    res.json({ ok: true, admin });
  } catch (e) { password = ''; res.status(400).json({ error: redact(e.message) }); }
});

app.delete('/api/auth/:side', (req, res) => {
  const { ws } = req;
  const side = sideOf(req, res); if (!side) return;
  ws.admin[side].clear(); ws.permissionGrid = null;
  if (ws.userMode(side)) ws.status[side] = null; // signed out: disconnected
  res.json({ ok: true, admin: ws.admin[side].public() });
});

// "Check permissions": read-only probes per credential, side and environment
app.post('/api/permissions/check', async (req, res) => {
  const { ws } = req;
  const sides = {};
  for (const side of ['source', 'target']) sides[side] = { client: ws.client(side), cfg: ws.config[side], connected: !!(ws.status[side] && ws.status[side].ok) };
  if (!sides.source.connected && !sides.target.connected) return res.status(400).json({ error: 'Connect at least one org first' });
  try { ws.permissionGrid = await checkGrid(sides); res.json(ws.permissionGrid); } catch (e) { res.status(502).json({ error: redact(e.message) }); }
});

app.put('/api/config/:side', (req, res) => {
  const { ws } = req;
  const side = req.params.side;
  if (!['source', 'target'].includes(side)) return res.status(404).json({ error: 'unknown side' });
  const cur = ws.config[side];
  const b = req.body || {};
  if (HOSTED && Object.values(b).some((v) => typeof v === 'string' && v.length > 8192)) return res.status(400).json({ error: 'A value is too long.' });
  const next = { ...cur };
  for (const k of ['baseUrl', 'orgId', 'clientId', 'mqRegion', 'mavenBaseUrl', 'ownerId', 'adminClientId', 'adminScopes']) if (typeof b[k] === 'string') next[k] = b[k].trim();
  if (typeof b.clientSecret === 'string' && b.clientSecret.length) { next.clientSecret = b.clientSecret; register(next.clientSecret); }
  if (typeof b.adminClientSecret === 'string' && b.adminClientSecret.length) { next.adminClientSecret = b.adminClientSecret; register(next.adminClientSecret); }
  for (const k of ['usePkce', 'allowPasswordLogin']) if (typeof b[k] === 'boolean') next[k] = b[k];
  if (b.authMode === 'user' || b.authMode === 'service') next.authMode = b.authMode;
  if (HOSTED) {
    // A shared server offers only "Sign in with Anypoint", with PKCE, and only to control planes it allows
    if (b.authMode === 'service' || b.allowPasswordLogin === true || b.usePkce === false) return res.status(400).json({ error: 'A shared server offers only "Sign in with Anypoint" (with PKCE). Service credentials and password sign-in are not available here.' });
    next.authMode = 'user'; next.usePkce = true; next.allowPasswordLogin = false;
  }
  if (!next.adminScopes) next.adminScopes = oauth.DEFAULT_SCOPES;
  if (typeof b.mock === 'boolean') next.mock = b.mock;
  // Hosted: the control-plane addresses must be on the allowlist, judged with the demo flag as it will be saved
  if (HOSTED && !next.mock) for (const [k, what] of [['baseUrl', 'The control plane URL'], ['mavenBaseUrl', 'The Maven URL']]) if (next[k]) { try { guard.assertControlPlane(next[k], what); } catch (e) { return res.status(400).json({ error: e.message }); } }
  if (next.baseUrl && !/^https:\/\//i.test(next.baseUrl) && !next.mock) return res.status(400).json({ error: 'Base URL must start with https://' });
  if (next.mock) next.orgId = side === 'source' ? mock.SRC_ROOT : mock.DST_ROOT;
  // A different control plane, org or admin app invalidates the admin session
  if (['baseUrl', 'orgId', 'adminClientId'].some((k) => next[k] !== cur[k])) { ws.admin[side].clear(); ws.oauth.clearPending(side); }
  const connectionChanged = ['baseUrl', 'orgId', 'clientId', 'clientSecret', 'mqRegion', 'mavenBaseUrl', 'ownerId', 'mock', 'authMode'].some((k) => next[k] !== cur[k]);
  ws.config[side] = next;
  if (connectionChanged) ws.status[side] = null;
  // Hosted: an ID map and a run summary belong to the organizations they were made for; a different org, control plane or demo setting starts them afresh
  if (HOSTED && ['baseUrl', 'orgId', 'mock'].some((k) => next[k] !== cur[k])) { ws.idmap.reset(); ws.idmapOrgs = null; ws.lastRun = null; ws.lastRunOrgs = null; }
  res.json({ ok: true, config: mask(next) });
});

// Demo mode switches both sides together and resets the simulated orgs
// Demo mode: both sides sign in automatically as the demo organization administrator (authMode 'user', the default).
// { authMode: 'service' } uses the Connected App instead; { demoUser: 'integration.lead' } signs in a user who is not an
// organization administrator.
async function demoSignIn(ws, req, side, username) {
  const cfg = ws.config[side];
  const q = new URL(ws.oauth.start(side, cfg, { redirectUri: redirectUri(req, side), authorizeUrl: 'http://127.0.0.1/oauth/demo-authorize' })).searchParams;
  const ask = (u) => ws.mock.authorize(side, { clientId: q.get('client_id'), redirectUri: q.get('redirect_uri'), scope: q.get('scope'), codeChallenge: q.get('code_challenge'), codeChallengeMethod: q.get('code_challenge_method'), username: u });
  let code; try { code = ask(username || undefined); } catch { code = ask(undefined); }
  const tokens = await ws.oauth.exchangeCode(side, cfg, { code, pending: ws.oauth.takeState(q.get('state'), side) });
  await beginSession(ws, side, 'oauth', tokens);
  await connectSide(ws, side);
}
app.post('/api/demo', async (req, res) => {
  const { ws } = req;
  const on = !!(req.body && req.body.on);
  if (HOSTED && req.body && req.body.authMode === 'service') return res.status(400).json({ error: 'Service credentials are not available on a shared server.' });
  const demoMode = (req.body && req.body.authMode) === 'service' ? 'service' : 'user';
  const demoUser = (req.body && typeof req.body.demoUser === 'string' && req.body.demoUser) || process.env.MOCK_DEMO_USER || '';
  for (const side of ['source', 'target']) {
    const c = ws.config[side];
    c.authMode = on ? demoMode : ws.startMode(side);
    c.mock = on;
    c.mockLatency = on ? Number(process.env.MOCK_LATENCY_MS ?? 45) : 0;
    if (on) { c.orgId = side === 'source' ? mock.SRC_ROOT : mock.DST_ROOT; c.baseUrl = c.baseUrl || 'https://demo.invalid'; c.mqRegion = c.mqRegion || (side === 'source' ? 'us-east-1' : 'hyperforce-region-1'); c.ownerId = side === 'target' ? 'demo-owner-user' : c.ownerId; }
    // Demo admin Connected App: a fixed client ID and a random secret (the demo consent page needs both)
    if (on) { c.adminClientId = 'demo-admin-app'; c.adminClientSecret = crypto.randomBytes(16).toString('hex'); register(c.adminClientSecret); }
    ws.status[side] = null;
    ws.admin[side].clear(); ws.oauth.clearPending(side);
  }
  ws.permissionGrid = null;
  ws.clients = {};
  ws.inventory = null;
  ws.lastRun = null;
  ws.resetRedeploy();
  ws.credentials.clear(); ws.kits.clear();
  if (on) { ws.mock.reset(); ws.idmap.reset(); } else if (HOSTED) ws.idmap.reset(); // turning demo off must not leave demo IDs in a map (a local copy keeps its map, which resumes real runs)
  ws.idmapOrgs = null; ws.lastRunOrgs = null;
  if (on && demoMode === 'user') { try { for (const side of ['source', 'target']) await demoSignIn(ws, req, side, demoUser); } catch (e) { return res.status(500).json({ error: `Demo sign-in failed: ${redact(e.message)}` }); } }
  return res.json({ ok: true, demo: on, authMode: on ? demoMode : null });
});

/**
 * Connect a side: check the credential, then load the business group hierarchy and environments (as the scan does). In
 * user mode the credential is the signed-in user and the status carries the /me summary (user, root org, roles, scopes).
 */
async function connectSide(ws, side) {
  const cfg = ws.config[side];
  try {
    const c = ws.client(side);
    if (ws.userMode(side)) {
      if (!cfg.baseUrl) throw new Error('Enter the control plane URL first');
      if (!ws.admin[side].usable()) throw new Error('Not signed in. Choose "Sign in with Anypoint" for this org');
    } else {
      if (!cfg.mock && (!cfg.baseUrl || !cfg.orgId || !cfg.clientId || !cfg.clientSecret)) throw new Error('Base URL, organization ID, client ID and client secret are all required');
      await c.token();
    }
    const hier = await loadHierarchy(c, cfg.orgId);
    let environments = 0;
    await pmap(hier, 4, async (b) => { try { const n = listOf(await c.request('GET', `/accounts/api/organizations/${b.id}/environments`)).length; environments += n; } catch { /* counted as none */ } });
    ws.status[side] = { ok: true, orgName: hier[0].name, businessGroups: hier.length, environments, at: Date.now() };
    if (ws.userMode(side)) { const a = ws.admin[side].public(); ws.status[side].me = { username: a.user.username, name: a.user.name, orgId: a.user.orgId, orgName: a.user.orgName, isOrgAdmin: a.user.isOrgAdmin, roleNames: a.user.roleNames, scopes: a.scopes, refreshes: a.refreshes, expiresAt: a.expiresAt }; }
    if (side === 'target' && cfg.ownerId) {
      try {
        const users = await c.paginate(`/accounts/api/organizations/${cfg.orgId}/users`, { pick: listOf });
        const u = users.find((x) => x.id === cfg.ownerId);
        ws.status.target.owner = u ? { ok: true, name: [u.firstName, u.lastName].filter(Boolean).join(' ') || u.username } : { ok: false, message: 'The business group owner user ID is not a user in this org; business groups cannot be created until you pick a valid owner' };
      } catch (e) { ws.status.target.owner = { ok: null, message: `Could not check the owner user: ${redact(e.message)}` }; }
    }
    if (side === 'target') {
      try {
        ws.status.target.permissions = await probePermissions(c, cfg, hier);
      } catch (e) { ws.status.target.permissions = [{ capability: 'unknown', capabilityName: 'Permission check', where: '', message: `Could not complete the permission check: ${redact(e.message)}` }]; }
    }
  } catch (e) {
    let msg = e.message + (e.body ? ` — ${String(e.body).slice(0, 160)}` : '');
    if (ws.userMode(side) && (e.status === 401 || e.status === 403) && ws.admin[side].usable()) {
      const s = ws.admin[side].public();
      msg = `The sign-in worked, but the control plane refused this token when loading the organization (${e.status}). A signed-in user's token can only do what its scopes allow. Scopes requested: ${cfg.adminScopes || oauth.DEFAULT_SCOPES}. Scopes the control plane reported: ${(s.scopes || []).join(' ') || 'none reported'}. Put the scopes your Connected App has into the Scopes field (Access Management › Connected Apps › your app › Scopes lists them), sign in again, and open "Token details" below to see what the token carries. (${msg})`;
    }
    ws.status[side] = { ok: false, error: redact(msg), at: Date.now() };
  }
  return ws.status[side];
}
app.post('/api/test/:side', async (req, res) => {
  const { ws } = req;
  if (!ws.config[req.params.side]) return res.status(404).json({ error: 'unknown side' });
  res.json(await connectSide(ws, req.params.side));
});

app.post('/api/inventory', (req, res) => {
  const { ws } = req;
  const cfg = ws.config.source;
  if (!ws.status.source || !ws.status.source.ok) return res.status(400).json({ error: 'Connect and test the source org first' });
  if ([...ws.jobs.values()].some((j) => j.kind === 'inventory' && j.status === 'running')) return res.status(409).json({ error: 'A scan is already running' });
  if (serverBusy(res)) return;
  const job = ws.newJob('inventory');
  res.json({ jobId: job.id });
  let scanned = null;
  runJob(job, async () => { scanned = await buildInventory(ws.client('source'), cfg, { log: (l, m) => job.log(l, m), progress: (d, t) => { job.done = d; job.total = t; } }); },
    (cancelled) => { if (!cancelled) ws.inventory = scanned; }); // a scan that was stopped is not kept
});

app.get('/api/inventory', (req, res) => {
  const { ws } = req;
  if (!ws.inventory) return res.status(404).json({ error: 'No inventory yet' });
  res.json({ items: ws.inventory.items.map(publicItem), warnings: ws.inventory.warnings, coverage: ws.inventory.coverage || {}, adminSkipped: ws.inventory.adminSkipped || [], takenAt: ws.inventory.takenAt, types: typeMeta() });
});

app.post('/api/plan', (req, res) => {
  const { ws } = req;
  if (!ws.inventory) return res.status(400).json({ error: 'No inventory yet' });
  if (wrongOrg(ws)) return res.status(409).json(WRONG_ORG);
  const { ids = [], includeDeps = true, access = {} } = req.body || {};
  const p = plan(ws.inventory, ids, includeDeps, ws.idmap.data, { opts: { access }, signedIn: ws.signedIn(), modes: { source: ws.config.source.authMode, target: ws.config.target.authMode } });
  res.json({ total: p.total, counts: p.counts, added: p.added, warnings: p.warnings, advisoryCount: p.advisoryCount, admin: { ...p.admin, signedIn: ws.signedIn(), modes: { source: ws.config.source.authMode, target: ws.config.target.authMode } } });
});

app.post('/api/migrate', (req, res) => {
  const { ws } = req;
  if (!ws.inventory) return res.status(400).json({ error: 'No inventory yet' });
  if (wrongOrg(ws)) return res.status(409).json(WRONG_ORG);
  if (!ws.status.target || !ws.status.target.ok) return res.status(400).json({ error: 'Connect and test the target org first' });
  if (ws.busy()) return res.status(409).json({ error: 'Another run is in progress' });
  if (serverBusy(res)) return;
  const { ids = [], includeDeps = true, dryRun = true, stopOnError = false, apiDeploymentType = 'keep', access = {}, copyEntitlements = true, clientAppCredentials = 'preserve', fallbackNewCredentials = false } = req.body || {};
  if (!ids.length) return res.status(400).json({ error: 'Nothing selected' });
  const job = ws.newJob('migrate');
  startRun(ws, job, dryRun, true);
  res.json({ jobId: job.id });
  // PR-012: after business groups and environments are created, re-check the target Connected App's permissions
  const scopeCheck = async () => {
    const c = ws.client('target');
    return probePermissions(c, ws.config.target, await loadHierarchy(c, ws.config.target.orgId));
  };
  runJob(job, () => runMigration(
    { inventory: ws.inventory, src: ws.client('source'), dst: ws.client('target'), srcCfg: ws.config.source, dstCfg: ws.config.target, credentials: ws.credentials, kits: ws.kits, idmapStore: ws.idmap },
    ids, { includeDeps, dryRun, stopOnError, apiDeploymentType, access, copyEntitlements, clientAppCredentials: clientAppCredentials === 'new' ? 'new' : 'preserve', fallbackNewCredentials: fallbackNewCredentials === true, scopeCheck, signedInUser: (ws.admin.target.public().user || {}).username || '' }, job,
  ), () => finishRun(ws, job, dryRun, { policyCheck: job.policyCheck || null, appReport: job.appReport || null }));
});

app.get('/api/jobs/:id', (req, res) => {
  const { ws } = req;
  const job = ws.jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'unknown job' });
  const since = Number(req.query.since) || 0;
  const pause = job.pause ? { reason: job.pause.reason, created: job.pause.created, denied: job.pause.denied, since: job.pause.since, clientId: ws.config.target.clientId || '', side: job.pause.side, operation: job.pause.operation, message: job.pause.message, mode: job.pause.mode, user: job.pause.user, attempts: job.pause.attempts, lastProbe: job.pause.lastProbe, nextProbeAt: job.pause.nextProbeAt, limitAt: job.pause.limitAt } : null;
  res.json({ id: job.id, kind: job.kind, idmapTotal: idmapTotal(ws), action: job.action, mode: job.mode || null, status: job.status, cancelReason: job.cancelReason || null, done: job.done, total: job.total, error: job.error, dryRun: job.dryRun, pause, policyCheck: job.policyCheck || null, appReport: job.appReport || null, logs: job.logs.slice(since), nextLog: job.logs.length, results: job.results });
});

// PR-012: a run paused at the Connected App scope check waits for a decision: recheck | continue | stop
app.post('/api/jobs/:id/continue', (req, res) => {
  const { ws } = req;
  const job = ws.jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'unknown job' });
  if (!job.pause || !job.pause.resolve) return res.status(409).json({ error: 'This run is not waiting for a decision' });
  const action = (req.body || {}).action;
  if (!['recheck', 'continue', 'stop'].includes(action)) return res.status(400).json({ error: 'action must be recheck, continue or stop' });
  const { resolve } = job.pause;
  job.pause = { ...job.pause, resolve: null };
  resolve(action);
  res.json({ ok: true, action });
});

// Stop a run, also one that is stuck: the call in flight is interrupted, a paused run is let go, and the slot is free again at once
app.post('/api/jobs/:id/cancel', (req, res) => {
  const job = req.ws.jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'unknown job' });
  if (job.status !== 'running') return res.status(409).json({ error: 'This run has already finished' });
  job.cancel('user');
  return res.json({ ok: true });
});

app.post('/api/idmap/reset', ({ ws }, res) => { ws.idmap.reset(); res.json({ ok: true, idmap: ws.idmap.counts() }); });
app.post('/api/idmap/import', (req, res) => {
  const { ws } = req;
  if (HOSTED) return res.status(403).json({ error: 'On a shared server an ID map is restored from the copy this browser saved (Settings, Saved work) or from a project file, not pasted in.' });
  if (!req.body || typeof req.body !== 'object') return res.status(400).json({ error: 'Expected an ID map JSON object' });
  ws.idmap.replace(req.body); res.json({ ok: true, idmap: ws.idmap.counts() });
});

/* ----------------------------- saved work (lib/mirror.js) ----------------------------- */
// The server hands out signed copies of the non-secret parts of a session, and takes back only a copy it signed.
const needMirror = (res) => { if (!mirror) { res.status(404).json({ error: 'Saving work in the browser is not turned on on this server.' }); return true; } return false; };
app.get('/api/mirror/:kind', (req, res) => {
  const { ws } = req;
  if (needMirror(res)) return;
  const kind = req.params.kind;
  // A copy is labelled with the organizations the data came from (the pair a run wrote it for), never with what is typed in the settings now.
  // And a copy is refused if it holds a value registered as a secret in this workspace, or is bigger than this server would take back.
  const seal = (k, orgs, data) => {
    const env = mirror.seal(k, { orgs, data });
    if (containsKnown(JSON.stringify(env), ws.scope)) throw new MirrorError(422, 'it holds a value that is registered as a secret');
    if (!mirror.fits(env)) throw new MirrorError(413, `it is larger than the ${Math.round(mirror.maxBytes / 1048576)} MB this server takes back`);
    return env;
  };
  try {
    if (kind === 'scan') {
      if (!ws.inventory) return res.status(404).json({ error: 'No scan yet' });
      if (!ws.inventory.orgId) return res.status(409).json({ error: 'The scan has no organization recorded, so it can\'t be saved.' });
      return res.json(seal('scan', { source: ws.inventory.orgId }, ws.inventory));
    }
    if (kind === 'idmap') {
      if (!idmapTotal(ws)) return res.status(404).json({ error: 'The ID map is empty' });
      if (!ws.idmapOrgs) return res.status(409).json({ error: 'No run in this session wrote this ID map, so the organizations it belongs to are not known.' });
      return res.json(seal('idmap', ws.idmapOrgs, ws.idmap.data));
    }
    if (kind === 'run') {
      if (!ws.lastRun) return res.status(404).json({ error: 'No run yet' });
      if (!ws.lastRunOrgs) return res.status(409).json({ error: 'The organizations of this run are not known.' });
      return res.json(seal('run', ws.lastRunOrgs, ws.lastRun));
    }
  } catch (e) {
    if (e instanceof MirrorError) return res.status(e.status === 413 ? 413 : 422).json({ error: `This can't be saved in the browser: ${e.message}` });
    throw e;
  }
  return res.status(404).json({ error: 'unknown kind' });
});
const restoreParser = express.json({ limit: HOSTED && hostedCfg ? hostedCfg.maxRestoreBytes : '20mb' });
let restoring = 0; // restores being read right now, server-wide (each can be large)
// Is the person signed in to `orgId` on this side? A saved copy is restored only for someone signed in to its organization: typing an org ID
// is not enough, or anyone at a shared computer could restore another person's scan (names and emails) by reading the ID off the screen.
function orgCheck(ws, side, orgId) {
  const a = ws.admin[side];
  if (!a.usable()) return 'not-signed-in';
  const u = a.public().user;
  const org = (u && u.orgId) || ws.config[side].orgId;
  return org && org === orgId ? 'ok' : 'other-org';
}
const SIDE_LABEL = { source: 'US cloud', target: 'Hyperforce region' };
app.post('/api/restore', (req, res, next) => {
  if (needMirror(res)) return undefined;
  const { ws } = req;
  // The cheap refusals come first, before a body of up to HM_RESTORE_MAX_MB is read and parsed
  if (!ws.config.source.orgId || !ws.admin.source.usable()) return res.status(409).json({ error: 'Sign in to the US cloud org first. A saved copy is restored only for someone signed in to its organization.' });
  if ([...ws.jobs.values()].some((j) => j.status === 'running')) return res.status(409).json({ error: 'A run is in progress in this session. Restore after it finishes (restoring now would swap the ID map under it).' });
  if (ws.restoring) return res.status(409).json({ error: 'A restore is already in progress in this session.' });
  const len = Number(req.headers['content-length']);
  if (!Number.isFinite(len) || len <= 0) return res.status(411).json({ error: 'Send the saved copy with a Content-Length.' });
  if (len > mirror.maxBytes) { res.status(413).json({ error: `A saved copy can be at most ${Math.round(mirror.maxBytes / 1048576)} MB on this server.` }); if (len <= 2 * mirror.maxBytes) req.resume(); return undefined; }
  if (memGuard.pressure(inflightBytes + len)) { res.status(503).json(MEMORY_BUSY); if (len <= 2 * mirror.maxBytes) req.resume(); return undefined; }
  if (restoring >= 3) return res.status(503).json({ error: 'The server is restoring other saved work right now. Try again in a minute.' });
  restoring++; ws.restoring = true; inflightBytes += len;
  const timer = setTimeout(() => req.destroy(), 30 * 1000); // a body that trickles in does not hold a place for long
  res.on('close', () => { restoring--; ws.restoring = false; inflightBytes -= len; clearTimeout(timer); });
  return restoreParser(req, res, next);
}, (req, res) => {
  const { ws } = req;
  const { envelopes } = req.body || {};
  const replace = (req.body || {}).replace === true; // only a real true: a string such as "false" is not a yes
  if (!Array.isArray(envelopes) || !envelopes.length || envelopes.length > 3) return res.status(400).json({ error: 'Send between one and three saved copies.' });
  let opened;
  try { opened = envelopes.map((e) => mirror.open(e)); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  if (new Set(opened.map((o) => o.kind)).size !== opened.length) return res.status(400).json({ error: 'Send each kind of saved copy once.' });
  const refuse = (side, state) => (state === 'not-signed-in'
    ? `Sign in to the ${SIDE_LABEL[side]} org this copy belongs to first. A saved copy is restored only for someone signed in to its organization.`
    : `That saved copy belongs to another organization than the ${SIDE_LABEL[side]} org you are signed in to.`);
  for (const o of opened) {
    const sides = o.kind === 'scan' ? [['source', o.data.orgId]] : [['source', o.orgs.source], ['target', o.orgs.target]];
    for (const [side, org] of sides) { const st = orgCheck(ws, side, org); if (st !== 'ok') return res.status(409).json({ error: refuse(side, st) }); }
    if (o.kind === 'scan') {
      if (Date.now() - o.data.takenAt > hostedCfg.restoreMaxAgeMs) return res.status(409).json({ error: `That scan is more than ${Math.round(hostedCfg.restoreMaxAgeMs / 86400000)} days old. Scan again.` });
      if (ws.inventory && !replace) return res.status(409).json({ error: 'This session already has a scan. Replacing it also clears the redeploy plans and any secure values you entered. Replace it to use the saved one.', code: 'exists' });
    } else {
      if (o.kind === 'idmap' && idmapTotal(ws) > 0 && !replace) return res.status(409).json({ error: 'This session already has an ID map. Replace it to use the saved one.', code: 'exists' });
      if (o.kind === 'run' && ws.lastRun && !replace) return res.status(409).json({ error: 'This session already has a run summary. Replace it to use the saved one.', code: 'exists' });
    }
  }
  const restored = [];
  for (const o of opened) { // every copy was checked above, so this applies all or none of them
    if (o.kind === 'scan') { if (ws.inventory) ws.resetRedeploy(); ws.inventory = o.data; restored.push({ kind: 'scan', items: o.data.items.length, takenAt: o.data.takenAt }); }
    if (o.kind === 'idmap') { ws.idmap.replace(o.data); ws.idmapOrgs = { source: o.orgs.source, target: o.orgs.target }; restored.push({ kind: 'idmap', entries: idmapTotal(ws) }); }
    if (o.kind === 'run') { ws.lastRun = o.data; ws.lastRunOrgs = { source: o.orgs.source, target: o.orgs.target }; restored.push({ kind: 'run', at: o.data.at }); }
  }
  return res.json({ ok: true, restored });
});

// A cell that starts with = + - @ (or a tab or return) would run as a formula in a spreadsheet: names come from the platform
const csvCell = (v) => { let t = String(v ?? ''); if (typeof v !== 'number' && /^[=+\-@\t\r]/.test(t)) t = `'${t}`; return `"${t.replace(/"/g, '""')}"`; };
const csv = (rows) => rows.map((r) => r.map(csvCell).join(',')).join('\r\n');
app.locals.csvCell = csvCell;
app.get('/api/export/:what', (req, res) => {
  const { ws } = req;
  const { what } = req.params;
  const stamp = new Date().toISOString().slice(0, 10);
  if (what === 'idmap') { res.setHeader('Content-Disposition', `attachment; filename="id-map-${stamp}.json"`); return res.json(ws.idmap.data); }
  if (what === 'inventory') {
    if (!ws.inventory) return res.status(404).json({ error: 'No inventory yet' });
    res.setHeader('Content-Disposition', `attachment; filename="source-inventory-${stamp}.json"`);
    return res.json({ takenAt: ws.inventory.takenAt, warnings: ws.inventory.warnings, items: ws.inventory.items.map(({ meta, ...i }) => ({ ...i, meta })) });
  }
  if (what === 'report') {
    if (!ws.lastRun) return res.status(404).json({ error: 'No run yet' });
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="migration-report-${ws.lastRun.dryRun ? 'dryrun-' : ''}${stamp}.csv"`);
    // The Policy check (PR-026) is a second table under the results: names and counts only, never a value
    const pc = ws.lastRun.policyCheck || [];
    return res.send(csv([['mode', 'type', 'name', 'location', 'status', 'new id', 'message', 'source id'], ...ws.lastRun.results.map((r) => [r.dryRun ? 'dry-run' : 'executed', TYPES[r.type].label, r.name, r.location, r.status, r.newId, r.message, r.id]),
      ...((ws.lastRun.appReport || []).length ? [[], ['client applications', 'name', 'credentials', 'contracts created', 'approved', 'existing', 'pending', 'skipped', 'failed'], ...ws.lastRun.appReport.map((r) => ['client applications', r.name, r.credentials, r.contracts.created, r.contracts.approved, r.contracts.existing, r.contracts.pending, r.contracts.skipped, r.contracts.failed])] : []),
      ...(pc.length ? [[], ['policy check', 'API instance', 'location', 'source policies', 'target policies', 'missing in target', 'only in target', 'disabled differs', 're-enter values', 'result'], ...pc.map((r) => ['policy check', r.name, r.location, r.sourceCount ?? '', r.targetCount ?? '', (r.missing || []).join('; '), (r.extra || []).join('; '), (r.disabledDiffers || []).join('; '), (r.reenter || []).join('; '), r.error ? `${r.result}: ${r.error}` : r.result])] : [])]));
  }
  res.status(404).json({ error: 'unknown export' });
});

/* ----------------------------- target lookups ----------------------------- */
const needTarget = (ws, res) => { if (!ws.status.target || !ws.status.target.ok) { res.status(400).json({ error: 'Connect and test the Hyperforce region org first' }); return true; } return false; };
app.get('/api/target/users', async (req, res) => {
  const { ws } = req;
  if (needTarget(ws, res)) return;
  try {
    const users = await ws.client('target').paginate(`/accounts/api/organizations/${ws.config.target.orgId}/users`, { pick: listOf });
    res.json(users.map((u) => ({ id: u.id, name: [u.firstName, u.lastName].filter(Boolean).join(' ') || u.username, username: u.username })));
  } catch (e) { res.status(502).json({ error: `Could not list users: ${redact(e.message)}` }); }
});
app.get('/api/target/targets', async (req, res) => {
  const { ws } = req;
  if (needTarget(ws, res)) return;
  try {
    const list = listOf(await ws.client('target').request('GET', `/runtimefabric/api/organizations/${ws.config.target.orgId}/targets`));
    res.json(list.map((t) => ({ id: t.id, name: t.name || t.id, type: t.type || (t.isPrivate ? 'private-space' : 'shared-space') })));
  } catch (e) { res.json({ error: `Could not list deployment targets (${redact(e.message)}). Enter target IDs by hand.`, targets: [] }); }
});

/* ----------------------------- redeploy ----------------------------- */
const rdCtx = (ws, dryRun) => ({
  src: ws.client('source'), dst: ws.client('target'), srcCfg: ws.config.source, dstCfg: ws.config.target,
  idmap: ws.idmap.data, index: new Map(ws.inventory.items.map((i) => [i.id, i])), cache: {}, dryRun,
  pollMs: ws.config.target.mock ? 0 : 3000,
});
const publicPlan = (ws, p) => {
  const sec = ws.redeploy.secrets.get(p.id) || {};
  const up = ws.redeploy.artifacts.get(p.id);
  return { ...p, secureSet: p.secureNames.filter((n) => sec[n]), artifact: { ...p.artifact, ...(up ? { uploadName: up.name, uploadSize: up.buf.length } : {}) } };
};
app.post('/api/redeploy/prepare', async (req, res) => {
  const { ws } = req;
  if (!ws.inventory) return res.status(400).json({ error: 'Scan the US cloud org first' });
  if (wrongOrg(ws)) return res.status(409).json(WRONG_ORG);
  const apps = ws.inventory.items.filter((i) => ['ch1App', 'ch2App', 'hybridApp', 'rtfApp'].includes(i.type));
  const ctx = rdCtx(ws, true);
  const errors = [];
  const { pmap } = require('./lib/adapters');
  const prepared = await pmap(apps, 4, async (item) => {
    try {
      const plan = await redeploy.prepare(ctx, item);
      const old = ws.redeploy.plans.get(item.id);
      if (old) Object.assign(plan, { name: old.name, targetId: old.targetId, start: old.start, runtimeVersion: old.runtimeVersion || plan.runtimeVersion, javaVersion: old.javaVersion || plan.javaVersion, replicas: old.replicas, replicaSize: old.replicaSize, ...(old.artifact.source === 'upload' ? { artifact: old.artifact } : {}) });
      return plan;
    } catch (e) { errors.push(`${item.name}: ${redact(e.message)}`); return null; }
  });
  // Stored in inventory order, not completion order, so the plan list and the CLI script are stable
  prepared.forEach((plan, i) => { if (plan) ws.redeploy.plans.set(apps[i].id, plan); });
  res.json({ plans: [...ws.redeploy.plans.values()].map((x) => publicPlan(ws, x)), errors });
});
app.get('/api/redeploy/plans', ({ ws }, res) => res.json({ plans: [...ws.redeploy.plans.values()].map((x) => publicPlan(ws, x)) }));
app.put('/api/redeploy/plans/:id', (req, res) => {
  const { ws } = req;
  const p = ws.redeploy.plans.get(req.params.id);
  if (!p) return res.status(404).json({ error: 'Unknown app plan' });
  const b = req.body || {};
  if (typeof b.name === 'string' && b.name.trim()) p.name = b.name.trim().toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 42);
  for (const k of ['targetId', 'runtimeVersion']) if (typeof b[k] === 'string') p[k] = b[k].trim();
  if (typeof b.javaVersion === 'string' && ['8', '17'].includes(b.javaVersion)) p.javaVersion = b.javaVersion;
  if (b.replicas !== undefined) p.replicas = Math.max(1, Math.min(16, parseInt(b.replicas, 10) || 1));
  if (b.replicaSize !== undefined && redeploy.SIZES.includes(Number(b.replicaSize))) p.replicaSize = Number(b.replicaSize);
  if (typeof b.start === 'boolean') p.start = b.start;
  if (typeof b.objectStoreV2 === 'boolean') p.objectStoreV2 = b.objectStoreV2;
  if (b.properties && typeof b.properties === 'object') p.properties = Object.fromEntries(Object.entries(b.properties).filter(([k]) => k.trim()).map(([k, v]) => [k.trim(), String(v)]));
  if (b.artifact && typeof b.artifact === 'object' && b.artifact.source === 'exchange') p.artifact = { source: 'exchange', groupId: String(b.artifact.groupId || ''), assetId: String(b.artifact.assetId || ''), version: String(b.artifact.version || '') };
  if (b.secrets && typeof b.secrets === 'object') {
    const cur = ws.redeploy.secrets.get(p.id) || {};
    for (const [k, v] of Object.entries(b.secrets)) if (p.secureNames.includes(k)) { if (v) cur[k] = String(v); else delete cur[k]; }
    ws.redeploy.secrets.set(p.id, cur);
  }
  res.json(publicPlan(ws, p));
});
// Hosted: refuse an upload that can't fit BEFORE it is read into memory, and allow one at a time per session
function uploadGate(req, res, next) {
  if (!HOSTED) return next();
  const { ws } = req; const p = ws.redeploy.plans.get(req.params.id);
  if (!p) return res.status(404).json({ error: 'Unknown app plan' });
  const len = Number(req.headers['content-length']);
  if (!Number.isFinite(len) || len <= 0) return res.status(411).json({ error: 'Send the jar with a Content-Length.' });
  // Refusing an upload: answer, and read the rest of a body of a sensible size without keeping it, so the client (or the proxy in
  // front) sees the answer rather than a reset connection. A body far beyond the limit is just left: the connection closes.
  const refuse = (status, error) => { res.status(status).json({ error }); if (len <= 2 * hostedCfg.maxJarBytes) req.resume(); };
  const mb = (n) => Math.round(n / 1048576);
  const replacing = (ws.redeploy.artifacts.get(p.id) || { buf: Buffer.alloc(0) }).buf.length;
  if (memGuard.pressure(inflightBytes + len)) return refuse(503, MEMORY_BUSY.error);
  if (len > hostedCfg.maxJarBytes) return refuse(413, `A jar can be at most ${mb(hostedCfg.maxJarBytes)} MB on this server. Use the CLI script for a larger one.`);
  if (ws.artifactBytes() - replacing + len > hostedCfg.maxWorkspaceJarBytes) return refuse(413, `Uploaded jars are limited to ${mb(hostedCfg.maxWorkspaceJarBytes)} MB per session. Remove one, or use the CLI script for the rest.`);
  if (registry.artifactBytes() - replacing + len > hostedCfg.maxTotalJarBytes) return refuse(413, 'The server is holding as many uploaded jars as it can right now. Try again later, or use the CLI script.');
  if (ws.uploading) return refuse(409, 'An upload is already in progress. Wait for it to finish.');
  ws.uploading = true; inflightBytes += len; res.on('close', () => { ws.uploading = false; inflightBytes -= len; });
  return next();
}
app.post('/api/redeploy/plans/:id/artifact', uploadGate, express.raw({ type: '*/*', limit: HOSTED ? hostedCfg.maxJarBytes : '512mb' }), (req, res) => {
  const { ws } = req;
  const p = ws.redeploy.plans.get(req.params.id);
  if (!p) return res.status(404).json({ error: 'Unknown app plan' });
  if (!req.body || !req.body.length) return res.status(400).json({ error: 'Empty upload' });
  if (HOSTED) { // jars live in memory: one file, one workspace and the whole server each have a limit
    const replacing = (ws.redeploy.artifacts.get(p.id) || { buf: Buffer.alloc(0) }).buf.length;
    const mb = (n) => Math.round(n / 1048576);
    if (ws.artifactBytes() - replacing + req.body.length > hostedCfg.maxWorkspaceJarBytes) return res.status(413).json({ error: `Uploaded jars are limited to ${mb(hostedCfg.maxWorkspaceJarBytes)} MB per session. Remove one, or use the CLI script for the rest.` });
    if (registry.artifactBytes() - replacing + req.body.length > hostedCfg.maxTotalJarBytes) return res.status(413).json({ error: 'The server is holding as many uploaded jars as it can right now. Try again later, or use the CLI script.' });
  }
  const name = String(req.query.name || 'app.jar').replace(/[^\w.-]/g, '_');
  if (req.body.slice(0, 2).toString('latin1') !== 'PK' && !ws.config.target.mock) return res.status(400).json({ error: 'That file is not a jar (zip) archive' });
  const parsed = redeploy.parseJarName(name);
  ws.redeploy.artifacts.set(p.id, { buf: req.body, name }); // the parser's own buffer: no second copy in memory
  p.artifact = { source: 'upload', assetId: (parsed && parsed.assetId) || p.artifact.assetId || p.sourceName, version: (parsed && parsed.version) || p.artifact.version || '1.0.0' };
  res.json(publicPlan(ws, p));
});
app.post('/api/redeploy/run', (req, res) => {
  const { ws } = req;
  if (!ws.inventory) return res.status(400).json({ error: 'Scan the US cloud org first' });
  if (needTarget(ws, res)) return;
  if (ws.busy()) return res.status(409).json({ error: 'Another run is in progress' });
  if (serverBusy(res)) return;
  const { ids = [], dryRun = true } = req.body || {};
  const plans = ids.map((i) => ws.redeploy.plans.get(i)).filter(Boolean);
  if (!plans.length) return res.status(400).json({ error: 'Select at least one app' });
  const job = ws.newJob('redeploy');
  startRun(ws, job, dryRun, true);
  res.json({ jobId: job.id });
  runJob(job, () => redeploy.run(rdCtx(ws, !!dryRun), plans, ws.redeploy.secrets, ws.redeploy.artifacts, job), () => { ws.idmap.save(); finishRun(ws, job, dryRun); });
});
app.get('/api/redeploy/script', async (req, res) => {
  const { ws } = req;
  const ids = String(req.query.ids || '').split(',').filter(Boolean);
  const plans = (ids.length ? ids.map((i) => ws.redeploy.plans.get(i)) : [...ws.redeploy.plans.values()]).filter(Boolean);
  if (!plans.length) return res.status(400).json({ error: 'No app plans yet' });
  const ctx = rdCtx(ws, true);
  const resolved = new Map();
  for (const p of plans) {
    let groupId = '<TARGET_GROUP_ID>';
    try { const g = await resolveBg(ctx, p.bgId); const e = await resolveEnv(ctx, p.envId); if (g && !String(g).startsWith('DRYRUN')) groupId = g; void e; } catch { /* placeholder stays */ }
    const bgItem = ctx.index.get(`bg:${p.bgId}`); const envItem = ctx.index.get(`env:${p.envId}`);
    resolved.set(p.id, { groupId, orgName: bgItem ? bgItem.name : '<BUSINESS_GROUP>', envName: envItem ? envItem.name : '<ENVIRONMENT>' });
  }
  const host = (ws.config.target.baseUrl || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '') || 'your-region-control-plane-host';
  const text = redeploy.script(plans, { dstHost: host, srcMaven: ws.client('source').mavenBase, resolve: (p) => resolved.get(p.id) });
  res.setHeader('Content-Type', 'text/x-shellscript; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="redeploy-cloudhub-${new Date().toISOString().slice(0, 10)}.sh"`);
  res.send(text);
});

/* ----------------------------- credentials and kits ----------------------------- */
app.get('/api/credentials', ({ ws }, res) => res.json(ws.credentials.list()));
app.post('/api/credentials/:id/reveal', (req, res) => {
  const { ws } = req;
  const v = ws.credentials.reveal(req.params.id);
  if (v == null) return res.status(410).json({ error: 'Already revealed or no longer available. Create a new secret or token in the target if you missed it.' });
  res.setHeader('Cache-Control', 'no-store');
  res.json({ value: v });
});
app.get('/api/kits', (req, res) => {
  const { ws } = req;
  if (!ws.kits.size) return res.status(404).json({ error: 'No runtime kits yet. Migrate Hybrid servers, Runtime Fabrics or gateways first.' });
  res.setHeader('Content-Type', 'text/x-shellscript; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="runtime-kits-${new Date().toISOString().slice(0, 10)}.sh"`);
  res.send(kitsLib.script(ws.kits.list()));
});
app.get('/api/kits/list', ({ ws }, res) => res.json(ws.kits.list()));

/* ----------------------------- cutover ----------------------------- */
app.get('/api/cutover/apps', async (req, res) => {
  const { ws } = req;
  const apps = [...ws.redeploy.plans.values()].filter((p) => p.targetRef);
  const dstOk = !!(ws.status.target && ws.status.target.ok); const srcOk = !!(ws.status.source && ws.status.source.ok);
  const ctx = dstOk ? { src: srcOk ? ws.client('source') : null, dst: ws.client('target') } : null;
  const out = [];
  let offline = false; // once an org does not answer, the other apps are not asked (each would wait for its own deadline)
  for (const p of apps) {
    let live = null;
    if (ctx && !offline) {
      try {
        live = srcOk ? await cutover.snapshot(ctx, p) : { source: { raw: '', state: 'unknown' }, target: (await ctx.dst.request('GET', `/amc/application-manager/api/v2/organizations/${p.targetRef.bgId}/environments/${p.targetRef.envId}/deployments/${p.targetRef.deploymentId}`).then((d) => { const raw = String((d.application && d.application.status) || d.status || ''); return { raw, state: cutover.stateOf(raw) }; }, () => ({ raw: '', state: 'unknown' }))) };
      } catch (e) { live = null; if (e && e.network) offline = true; }
    }
    const readiness = live && srcOk ? cutover.classify(live) : null;
    out.push({
      id: p.id, name: p.name, sourceName: p.sourceName, kind: p.kind, location: p.location, targetId: p.targetId, deploymentId: p.targetRef.deploymentId, cutover: p.cutover || 'pending',
      targetStatus: (live && live.target.raw) || null, sourceStatus: (live && live.source.raw) || null,
      sourceState: live ? live.source.state : null, targetState: live ? live.target.state : null,
      readiness, hint: readiness ? cutover.hint(readiness, live) : null,
    });
  }
  res.json(out);
});
app.post('/api/cutover/run', (req, res) => {
  const { ws } = req;
  if (needTarget(ws, res)) return;
  if (ws.busy()) return res.status(409).json({ error: 'Another run is in progress' });
  const { ids = [], action = 'cutover', dryRun = true, autoRollback = true, keepSource = false, mode = 'verify', waitMinutes = 15 } = req.body || {};
  if (!['cutover', 'rollback', 'restart'].includes(action)) return res.status(400).json({ error: 'Unknown action' });
  if (!['verify', 'start'].includes(mode)) return res.status(400).json({ error: 'mode must be verify or start' });
  if (serverBusy(res, action !== 'cutover')) return;
  const plans = ids.map((i) => ws.redeploy.plans.get(i)).filter((p) => p && p.targetRef);
  if (!plans.length) return res.status(400).json({ error: 'Select at least one redeployed app' });
  const job = ws.newJob('cutover');
  startRun(ws, job, dryRun, false); job.action = action; job.mode = action === 'cutover' ? mode : null;
  res.json({ jobId: job.id });
  const mockMode = ws.config.target.mock;
  const pollMs = mockMode ? 0 : 3000;
  const waitMs = Math.min(120, Math.max(1, Number(waitMinutes) || 15)) * 60 * 1000; // how long a Hyperforce app may take to start (mode "start")
  const cx = { src: ws.client('source'), dst: ws.client('target'), dryRun: !!dryRun, pollMs, healthTries: mockMode ? (Number(process.env.MOCK_WAIT_POLLS) || 3) : Math.ceil(waitMs / pollMs), stopTries: mockMode ? 3 : 20, cancelled: () => job.cancelled };
  runJob(job, () => cutover.run(cx, plans, action, { autoRollback, keepSource, mode }, job), () => finishRun(ws, job, dryRun));
});


app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'That request is too large for this server.' });
  if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'The request body is not valid JSON.' });
  return res.status(500).json({ error: redact(err.message) });
});

// Tests only, and never on a production server: the default workspace (local mode) and the registry (hosted)
if (hosting.testHooksOn()) { if (registry.default) app.locals.testState = registry.default; app.locals.registry = registry; }
module.exports = app;

if (require.main === module) {
  const rawPort = process.env.PORT;
  const port = HOSTED ? Number(rawPort) : (Number(rawPort) || 3000);
  if (HOSTED && !(Number.isInteger(port) && port > 0 && port < 65536 && /^\d+$/.test(String(rawPort || '')))) {
    console.error('Hosted mode needs PORT set to a port number (the platform sets it). Not starting.');
    process.exit(1);
  }
  if (!HOSTED) {
    const host = process.env.HOST || '127.0.0.1'; // local only by default: this app holds org credentials in memory
    app.listen(port, host, () => console.log(`Hyperforce Migrator running at http://${host}:${port}`));
  } else {
    // Hosted, behind the platform's router: every interface on $PORT, dual-stack first (a Fir space gives dynos IPv6), IPv4 only where there is no IPv6
    runtime.listen(app, { port, host: process.env.HOST || '::', fallbackHost: process.env.HOST ? null : '0.0.0.0' }).then((server) => {
      runtime.tuneServer(server);
      runtime.installShutdown({ server, registry });
      runtime.logStats({ registry, guard: memGuard });
      const a = server.address();
      console.log(`Hyperforce Migrator (hosted) running at ${hostedCfg.publicUrl}, listening on ${a.address}:${a.port}`);
    }, (e) => { console.error(`Could not listen on port ${port}: ${e.message}`); process.exit(1); });
  }
}
