'use strict';
/**
 * A workspace: everything one person's migration holds, and nothing that another person's can see (ADR-006).
 *
 * It owns the org settings, the sign-ins, the scan, the redeploy plans, the credential store, the jobs, the ID map, and
 * the sign-in functions and simulated orgs that go with them. server.js reaches all of it through `req.ws`; there is no
 * module-level state left to share. Secrets stay in this object's memory (ADR-002): nothing here is written to disk
 * except, in `local` mode only, the default workspace's ID map.
 *
 * Modes (HM_MODE):
 *   local   (default) one implicit workspace, built from the environment. Behaves as the app always has.
 *   hosted  one workspace per browser session, chosen by the session cookie. The environment is NOT used to prefill
 *           settings (it belongs to the operator, not to the visitor). Sessions are created only when the page loads,
 *           expire when idle or old (never while a run is going), and can be wiped.
 */
const crypto = require('crypto');
const util = require('util');
const { AnypointClient } = require('./client');
const { CancelledError } = require('./errors');
const { AdminSession } = require('./auth/session');
const oauthMod = require('./auth/oauth');
const engine = require('./engine');
const mockMod = require('./mock');
const { createStore } = require('./credentials');
const kitsLib = require('./kits');
const { register, redact, maskEmails, createScope } = require('./auth/redact');

// How a side authenticates (authMode):
//   'user'    (default) "Sign in with Anypoint": a Connected App that acts on behalf of a user, authorization code flow.
//             The signed-in user is the only credential, for every call.
//   'service' the client-credentials Connected App (headless or CI). lib/auth/routing.js sends admin-only operations to
//             an optional admin sign-in, or skips them.
// A side with SRC_CLIENT_ID and SRC_CLIENT_SECRET (DST_ for the target) set and no user-app variables starts in service
// mode, so existing headless setups keep working. The user-acting app is adminClientId / adminClientSecret here
// (SRC_USER_CLIENT_ID / SRC_USER_CLIENT_SECRET in the environment). Secrets stay in memory; mask() hides them.
const startModeOf = (env, p) => (env[`${p}_CLIENT_ID`] && env[`${p}_CLIENT_SECRET`] && !env[`${p}_USER_CLIENT_ID`] ? 'service' : 'user');
const adminCfg = (env, p) => ({ authMode: startModeOf(env, p), adminClientId: env[`${p}_USER_CLIENT_ID`] || '', adminClientSecret: env[`${p}_USER_CLIENT_SECRET`] || '', adminScopes: oauthMod.DEFAULT_SCOPES, usePkce: true, allowPasswordLogin: false });

function initialConfig(env) {
  return {
    source: { baseUrl: env.SRC_BASE_URL || 'https://anypoint.mulesoft.com', orgId: env.SRC_ORG_ID || '', clientId: env.SRC_CLIENT_ID || '', clientSecret: env.SRC_CLIENT_SECRET || '', mqRegion: env.SRC_MQ_REGION || 'us-east-1', mavenBaseUrl: '', mock: false, ...adminCfg(env, 'SRC') },
    target: { baseUrl: env.DST_BASE_URL || '', orgId: env.DST_ORG_ID || '', clientId: env.DST_CLIENT_ID || '', clientSecret: env.DST_CLIENT_SECRET || '', mqRegion: env.DST_MQ_REGION || '', mavenBaseUrl: '', mock: false, ownerId: env.DST_OWNER_ID || '', ...adminCfg(env, 'DST') },
  };
}

/** What the browser may see of a side's settings: never a secret. */
const mask = (c) => ({ ...c, clientSecret: undefined, hasSecret: !!c.clientSecret, adminClientSecret: undefined, hasAdminSecret: !!c.adminClientSecret });

const KEEP_FINISHED_JOBS = 20; // older finished jobs (and their results) are dropped
const sha = (s) => crypto.createHash('sha256').update(String(s || '')).digest('hex').slice(0, 16);

class Workspace {
  /**
   * `isDefault`: the `local` workspace. It uses the module-level mock, sign-in functions and saved ID map that the tests
   * and demo mode have always used. `guard`: the outbound guard (hosted mode): which hosts a visitor's settings may name.
   */
  constructor({ id, env = {}, isDefault = false, guard = null } = {}) {
    this.id = id || crypto.randomUUID();
    this.isDefault = isDefault;
    this._startModes = { source: startModeOf(env, 'SRC'), target: startModeOf(env, 'DST') }; // not the environment itself: nothing here may hold it
    this.createdAt = Date.now();
    this.lastSeen = this.createdAt;
    this.disposed = false;
    this.ip = ''; // the address the session was made from (its limit key); set by the registry
    this.idmapOrgs = null; this.lastRunOrgs = null; // the organization pairs the ID map and the last run were made for (what a saved copy is labelled with)
    this.restoring = false; // a restore is being read for this session
    // Non-enumerable: they are code, demo constants and the guard, never data, and must not appear if a workspace is ever serialised
    const mock = isDefault ? mockMod : mockMod.createMock();
    Object.defineProperty(this, 'mock', { value: mock, enumerable: false });
    Object.defineProperty(this, 'oauth', { value: isDefault ? oauthMod : oauthMod.createOAuth({ mock, guard }), enumerable: false });
    Object.defineProperty(this, 'guard', { value: guard, enumerable: false });
    // The values this workspace has registered for redaction. Hosted only: the default workspace shares the process-wide set.
    Object.defineProperty(this, 'scope', { value: isDefault ? null : createScope(), enumerable: false });
    this.idmap = isDefault ? engine.idmapStore : new engine.IdMapStore(); // memory only unless it is the default (saved) store
    this.config = initialConfig(env);
    // PR-020: one admin session per side (memory only; tokens never leave lib/auth/session.js except as Authorization)
    this.admin = { source: new AdminSession('source'), target: new AdminSession('target') };
    this.permissionGrid = null;
    this.clients = {};
    this.status = { source: null, target: null };
    this.inventory = null;
    this.lastRun = null;
    this.redeploy = { plans: new Map(), secrets: new Map(), artifacts: new Map() }; // secrets and jars: memory only
    this.credentials = createStore(); // new secrets, tokens and activation data: memory only, reveal once
    this.kits = kitsLib.createKits();
    this.jobs = new Map();
    // Client secrets from the environment are known values: no error text can carry them (lib/auth/redact.js)
    for (const c of Object.values(this.config)) { register(c.clientSecret); register(c.adminClientSecret); }
  }

  // A workspace is never dumped by accident (JSON.stringify, console.log, util.inspect): its settings hold client secrets
  toJSON() { return { workspace: this.isDefault ? 'local' : 'hosted' }; }
  [util.inspect.custom]() { return `Workspace { ${this.isDefault ? 'local' : 'hosted'} }`; }

  startMode(side) { return this._startModes[side]; }
  touch() { this.lastSeen = Date.now(); }

  client(side) {
    const cfg = this.config[side];
    // The key covers everything that makes a cached token wrong: another control plane, org, Connected App or secret
    const key = JSON.stringify([side, cfg.baseUrl, cfg.orgId, cfg.clientId, sha(cfg.clientSecret), cfg.mock, cfg.authMode]);
    if (!this.clients[side] || this.clients[side].key !== key) this.clients[side] = { key, c: new AnypointClient(side, cfg, { mock: this.mock, guard: this.guard }) };
    this.clients[side].c.cfg = cfg; // the config object is replaced on every save
    this.clients[side].c.adminSession = this.admin[side];
    return this.clients[side].c;
  }
  userMode(side) { return this.config[side].authMode === 'user'; }
  demo() { return this.config.source.mock || this.config.target.mock; }
  signedIn() { return { source: this.admin.source.usable(), target: this.admin.target.usable() }; }
  resetRedeploy() { this.redeploy = { plans: new Map(), secrets: new Map(), artifacts: new Map() }; }
  /** A run other than a scan is in progress (the app runs one at a time per workspace). */
  busy() { return [...this.jobs.values()].some((j) => j.kind !== 'inventory' && j.status === 'running'); }
  // A run waiting for a person's decision (PR-012, PR-021) is not doing anything: it neither keeps the session alive nor
  // takes one of the server's job slots. If the person never comes back, the session ends like any idle one.
  _going(j) { return j.status === 'running' && !(j.pause && j.pause.resolve); }
  /** A job is really running: the session must not expire under it. */
  active() { return [...this.jobs.values()].some((j) => this._going(j)); }
  /** Jobs that use the server's connection to the platform. A demo run makes no outside call, so it doesn't count. */
  runningCount() { return this.config.source.mock && this.config.target.mock ? 0 : [...this.jobs.values()].filter((j) => this._going(j)).length; }
  /** Bytes of uploaded jars held in memory. */
  artifactBytes() { let n = 0; for (const a of this.redeploy.artifacts.values()) n += (a.buf ? a.buf.length : 0); return n; }

  newJob(kind) {
    const scope = this.scope; // explicit, so a log line is masked with this workspace's values wherever it is written from
    const job = {
      id: crypto.randomUUID(), kind, status: 'running', logs: [], results: [], done: 0, total: 0, startedAt: Date.now(), error: null, cancelled: false, cancelReason: null,
      abort: new AbortController(), // every call made for this job carries its signal (lib/jobctx.js): cancelling interrupts one that is in flight
      beat: Date.now(), // the last time anything happened for it (a call started or ended, a line was logged): what the stall watchdog looks at
      log(level, msg) { this.beat = Date.now(); this.logs.push({ t: Date.now(), level, msg: maskEmails(redact(msg, scope)) }); },
      /**
       * Stop this job: at its next item, and (unless `soft`) a call in flight too. `reason`: user | stalled | connection | restart | session.
       * A paused job is let go. Safe to call twice.
       */
      cancel(reason = 'user', { soft = false } = {}) {
        if (this.cancelled) return;
        this.cancelled = true; this.cancelReason = reason;
        const why = { user: 'Stopped by you.', stalled: 'Stopped automatically: nothing happened for a long time, so the run was stuck.', restart: 'Stopped: the server is restarting.' }[reason];
        if (why) this.log('warn', why);
        if (this.pause && this.pause.resolve) { const { resolve } = this.pause; this.pause = { ...this.pause, resolve: null }; resolve('stop'); } // a paused run must not wait forever
        if (!soft) this.abort.abort(new CancelledError(reason));
      },
    };
    this.jobs.set(job.id, job);
    const finished = [...this.jobs.values()].filter((j) => j.status !== 'running');
    for (const old of finished.slice(0, Math.max(0, finished.length - KEEP_FINISHED_JOBS))) this.jobs.delete(old.id); // oldest first (a Map keeps insertion order)
    return job;
  }

  /**
   * Stop every job and let a paused one go. A wipe or an expiry (`session`) also interrupts a call in flight; the server shutting down
   * (`restart`, `soft`) lets the call in flight finish within the platform's grace period.
   */
  cancelJobs(reason = 'session', opts = {}) {
    for (const job of this.jobs.values()) job.cancel(reason, opts);
  }

  /** Stuck jobs: running, not waiting for anyone, and nothing has happened for `stallMs`. They are cancelled, which also frees the slot and the session. */
  checkJobs(stallMs, now = Date.now()) {
    let n = 0;
    for (const job of this.jobs.values()) {
      if (job.status === 'running' && !job.cancelled && !(job.pause && job.pause.resolve) && now - (job.beat || job.startedAt) > stallMs) { job.cancel('stalled'); n++; }
    }
    return n;
  }

  /** Forget everything this workspace holds: sign-ins, scan, plans, credentials, jobs, settings (and their secrets) and the ID map in memory. */
  dispose() {
    this.disposed = true;
    this.cancelJobs();
    for (const side of ['source', 'target']) { this.admin[side].clear(); this.oauth.clearPending(side); }
    this.config = initialConfig({}); // the client secrets this workspace held go with it
    this.credentials.clear(); this.kits.clear(); this.jobs.clear(); this.clients = {};
    this.inventory = null; this.lastRun = null; this.permissionGrid = null; this.status = { source: null, target: null };
    this.idmapOrgs = null; this.lastRunOrgs = null;
    this.resetRedeploy();
    if (this.scope) this.scope.known.clear();
    if (!this.isDefault) this.idmap.reset();
  }
}

const COOKIE = '__Host-hm_sid';
const cookieOf = (header, name) => {
  for (const part of String(header || '').split(';')) { const i = part.indexOf('='); if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim(); }
  return '';
};
/** The address a limit is counted against: an IPv6 address by its /64 (a client can pick any address inside one), IPv4-mapped as IPv4. */
function ipKey(ip) {
  const s = String(ip || '').trim().toLowerCase();
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (m) return m[1];
  if (!s.includes(':')) return s;
  const [head, tail = ''] = s.split('::');
  const a = head ? head.split(':') : []; const b = tail ? tail.split(':') : [];
  const groups = s.includes('::') ? [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill('0'), ...b] : a;
  return groups.slice(0, 4).map((g) => g.padStart(4, '0')).join(':');
}
const TOMBSTONE_MS = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

/**
 * Finds, creates and retires workspaces.
 *   local   always the default workspace.
 *   hosted  the one named by the session cookie. `find` never creates: a workspace is made by `create`, which the server
 *           calls only when the page loads (GET /api/state), so scripts, 404s and cookie-less clients make none. New
 *           sessions are limited per address and in total (503). `sweep` retires idle and old ones, never while a job is
 *           running. A retired id is remembered (hashed) for a day so the page can say "your session ended".
 */
class WorkspaceRegistry {
  constructor({ hosted = false, env = process.env, settings = null, guard = null } = {}) {
    this.hosted = hosted; this.guard = guard;
    const s = settings || {};
    this.max = s.maxWorkspaces || 200;
    this.idleMs = s.idleMs || 120 * 60 * 1000;
    this.absoluteMs = s.absoluteMs || 12 * HOUR;
    this.perIpPerHour = s.newSessionsPerIpPerHour || 20;
    this.livePerIp = s.maxSessionsPerIp || 30;
    this.maxRunningJobs = s.maxRunningJobs || 6;
    this.byId = new Map();
    this.expired = new Map(); // sha(id) → { at, reason }
    this.hits = new Map(); // address → creation times within the last hour
    this.default = hosted ? null : new Workspace({ id: 'local', env, isDefault: true });
    this.timer = null;
    this.draining = false; // the process was asked to stop (SIGTERM)
  }
  get size() { return this.byId.size; }
  /** The session id a request's cookie carries, whether or not this server knows it. */
  cookieId(req) { return cookieOf(req.headers.cookie, COOKIE); }
  /** Jobs running right now anywhere (for shutdown and the stats line; not the egress limit, which ignores demo runs). */
  runningNow() { let n = 0; for (const ws of this.byId.values()) n += [...ws.jobs.values()].filter((j) => j.status === 'running').length; return n; }
  /** The platform asked this process to stop: no new sessions, and every running job is asked to stop at its next item. Returns how many were running. */
  /** What is running, by kind ("cutover x1, migrate x2"): for the shutdown log line. Kinds only, no names. */
  runningKinds() { const k = {}; for (const ws of this.byId.values()) for (const j of ws.jobs.values()) if (j.status === 'running') k[j.kind] = (k[j.kind] || 0) + 1; return Object.entries(k).map(([a, n]) => `${a} x${n}`).join(', '); }
  beginDrain() { this.draining = true; const n = this.runningNow(); for (const ws of this.byId.values()) ws.cancelJobs('restart', { soft: true }); return n; }
  /** Every workspace there is: the one local workspace, or each live session. */
  workspaces() { return this.hosted ? [...this.byId.values()] : [this.default]; }
  /** Cancel what is stuck in any workspace (see Workspace.checkJobs). */
  checkJobs(stallMs) { let n = 0; for (const ws of this.workspaces()) n += ws.checkJobs(stallMs); return n; }

  /** The workspace this request's cookie names, or null (no cookie, an id this server did not issue, or one that ended). */
  find(req) {
    if (!this.hosted) return this.default;
    const sid = cookieOf(req.headers.cookie, COOKIE);
    return (sid && this.byId.get(sid)) || null;
  }
  /** Why a request has no workspace: its cookie names one that ended ('idle', 'age', 'wiped'), or null when nothing is known of it. */
  endedReason(req) {
    const sid = cookieOf(req.headers.cookie, COOKIE);
    const t = sid && this.expired.get(sha(sid));
    return t ? t.reason : null;
  }

  /** A new workspace for `ip`, or { error: 'capacity' | 'rate' }. */
  create(rawIp = '') {
    const now = Date.now(); const ip = ipKey(rawIp);
    if (this.draining) return { error: 'draining' };
    if (this.byId.size >= this.max) return { error: 'capacity' };
    // One address can't hold more than its share of sessions, however slowly it makes them (a session lasts up to the absolute limit)
    if ([...this.byId.values()].filter((w) => w.ip === ip).length >= this.livePerIp) return { error: 'rate' };
    const hits = (this.hits.get(ip) || []).filter((t) => now - t < HOUR);
    if (hits.length >= this.perIpPerHour) { this.hits.set(ip, hits); return { error: 'rate' }; }
    hits.push(now); this.hits.set(ip, hits);
    const ws = new Workspace({ id: crypto.randomBytes(32).toString('base64url'), env: {}, guard: this.guard });
    ws.ip = ip;
    this.byId.set(ws.id, ws);
    return { ws };
  }
  cookieFor(ws) { return `${COOKIE}=${ws.id}; Path=/; HttpOnly; SameSite=Lax; Secure`; }
  clearCookie() { return `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=0`; }

  /** Wipe a workspace now (the person asked, or it expired): its runs are cancelled and everything it held is dropped. */
  delete(id, reason = 'wiped') {
    const ws = this.byId.get(id);
    if (!ws) return;
    ws.dispose(); this.byId.delete(id);
    this.expired.set(sha(id), { at: Date.now(), reason });
  }

  /** Retire idle and old workspaces. A workspace with a run going (or waiting for a decision) is left alone. */
  sweep(now = Date.now()) {
    for (const ws of [...this.byId.values()]) {
      if (ws.active()) continue;
      if (now - ws.lastSeen > this.idleMs) this.delete(ws.id, 'idle');
      else if (now - ws.createdAt > this.absoluteMs) this.delete(ws.id, 'age');
    }
    for (const [k, t] of this.expired) if (now - t.at > TOMBSTONE_MS) this.expired.delete(k);
    for (const [ip, list] of this.hits) { const keep = list.filter((t) => now - t < HOUR); if (keep.length) this.hits.set(ip, keep); else this.hits.delete(ip); }
  }
  start(everyMs = 60 * 1000) { if (!this.hosted || this.timer) return; this.timer = setInterval(() => this.sweep(), everyMs); this.timer.unref(); }

  /** Jobs running anywhere on this server (the egress address is shared) and jar bytes held in total. */
  runningJobs() { let n = 0; for (const ws of this.byId.values()) n += ws.runningCount(); return n; }
  artifactBytes() { let n = 0; for (const ws of this.byId.values()) n += ws.artifactBytes(); return n; }
}

module.exports = { Workspace, WorkspaceRegistry, mask, COOKIE, ipKey };
