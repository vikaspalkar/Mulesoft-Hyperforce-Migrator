'use strict';
// Shared setup for the platform-rule contract tests (test/contract/*.test.js).
// Pattern for every rule:
//   1. the OLD request (what the code used to send) goes straight to lib/mock.js and must be REJECTED;
//   2. the CURRENT code runs for real against the mock (demo-mode AnypointClient) and must be ACCEPTED.
// Set MOCK_* env vars at the top of a test file, before requiring this module.
process.env.MOCK_LATENCY_MS = '0';
const assert = require('assert');
const crypto = require('crypto');
const mock = require('../../lib/mock');
const { AdminSession } = require('../../lib/auth/session');
const oauth = require('../../lib/auth/oauth');
const { AnypointClient } = require('../../lib/client');
const { buildInventory } = require('../../lib/adapters');
const engine = require('../../lib/engine');
const { createStore } = require('../../lib/credentials');
const { createKits } = require('../../lib/kits');

// The ID map stays in memory: contract tests never write data/idmap.json.
engine.idmapStore.save = () => {};
const emptyMap = () => ({ bg: {}, env: {}, team: {}, asset: {}, api: {}, mq: {}, capp: {}, sg: {}, rtf: {}, user: {}, rolegroup: {}, clientapp: {}, tier: {}, contract: {} });

/** Fresh demo orgs, demo-mode clients for both sides, and a scanned source inventory. */
async function setup({ ownerId = 'demo-owner-user', seed, sourceAdmin = false, authMode = 'service', user } = {}) {
  mock.reset();
  engine.idmapStore.data = emptyMap();
  if (seed) seed(mock.state('source'), mock.state('target')); // add rule-specific demo items before the scan
  const srcCfg = { mock: true, mockLatency: 0, baseUrl: 'https://demo.invalid', orgId: mock.SRC_ROOT, clientId: 'contract-src', mqRegion: 'us-east-1', authMode };
  const dstCfg = { mock: true, mockLatency: 0, baseUrl: 'https://demo.invalid', orgId: mock.DST_ROOT, clientId: 'contract-dst', mqRegion: 'hyperforce-region-1', ownerId, authMode };
  const src = new AnypointClient('source', srcCfg);
  const dst = new AnypointClient('target', dstCfg);
  // One admin session per side, signed out until a test calls signIn() (PR-020)
  const sessions = { source: new AdminSession('source'), target: new AdminSession('target') };
  src.adminSession = sessions.source; dst.adminSession = sessions.target;
  // sourceAdmin: sign the US cloud admin session in before the scan, so role groups and direct permissions are read
  // authMode 'user' (PR-024): both sides sign in with Anypoint, as `user` (an organization administrator by default);
  // the default 'service' keeps every other test on the client-credentials Connected App
  if (authMode === 'user') { await signIn({ srcCfg, dstCfg, sessions }, 'source', { username: user }); await signIn({ srcCfg, dstCfg, sessions }, 'target', { username: user }); } else if (sourceAdmin) await signIn({ srcCfg, dstCfg, sessions }, 'source');
  const inventory = await buildInventory(src, srcCfg, { log: () => {}, progress: () => {} });
  const env = { src, dst, srcCfg, dstCfg, inventory, sessions, credentials: createStore(), kits: createKits() };
  env.item = (id) => { const it = inventory.items.find((i) => i.id === id); assert.ok(it, `inventory item ${id} exists`); return it; };
  env.idmap = () => engine.idmapStore.data;
  return env;
}

/**
 * Sign an admin session in on one side, as the Connect page would after the authorization code flow (PR-020).
 * mode 'oauth' gets a refresh token and refreshes through lib/auth/oauth.js; 'bearer' has none.
 */
async function signIn(env, side = 'target', { username, mode = 'oauth' } = {}) {
  const cfg = side === 'source' ? env.srcCfg : env.dstCfg;
  cfg.adminClientId = 'test-admin-app';
  cfg.adminClientSecret = crypto.randomBytes(12).toString('hex');
  const t = mock.issueToken(side, { username, refresh: mode === 'oauth', clientId: cfg.adminClientId });
  const user = await oauth.whoAmI(side, cfg, t.access_token);
  env.sessions[side].begin({ mode, accessToken: t.access_token, refreshToken: t.refresh_token, expiresIn: t.expires_in, user, refreshFn: mode === 'oauth' ? (rt) => oauth.refresh(side, cfg, rt) : null });
  return t;
}

/** Run the real engine (plan, dependency order, migrators, describeFailure) for the given item IDs. */
async function migrate(env, ids, opts = {}, job = { results: [], logs: [], done: 0, total: 0, log(level, msg) { this.logs.push({ level, msg }); } }) {
  await engine.runMigration({ idmapStore: engine.idmapStore, ...env }, ids, { includeDeps: true, dryRun: false, ...opts }, job);
  const byId = (id) => job.results.find((r) => r.id === id);
  return { results: job.results, byId, logs: job.logs };
}

/** Record calls into the mock while fn runs: [{ fn: 'handle'|'maven'|'download', side, method, path, body }]. */
async function spy(fn) {
  const calls = [];
  const orig = { handle: mock.handle, maven: mock.maven, download: mock.download };
  mock.handle = (side, method, path, query, body, headers) => { calls.push({ fn: 'handle', side, method, path, body, headers }); return orig.handle(side, method, path, query, body, headers); };
  mock.maven = (side, method, g, a, v, filename, body) => { calls.push({ fn: 'maven', side, method, path: `${g}/${a}/${v}/${filename}` }); return orig.maven(side, method, g, a, v, filename, body); };
  mock.download = (url) => { calls.push({ fn: 'download', path: url }); return orig.download(url); };
  try { await fn(); } finally { Object.assign(mock, orig); }
  return calls;
}

/** Expect the old request to be rejected by the mock. Returns the error. */
async function rejected(fn, { status, match } = {}) {
  let err = null;
  try { await fn(); } catch (e) { err = e; }
  assert.ok(err, 'expected the old request to be rejected, but the mock accepted it');
  if (status !== undefined) assert.strictEqual(err.status, status, `expected HTTP ${status}, got ${err.status}: ${err.message}`);
  if (match) assert.ok(match.test(`${err.message} ${err.body || ''}`), `rejection text should match ${match}: ${err.message}`);
  return err;
}

/** A multipart file part as lib/mock.js sees it (what mock.formToObject produces). */
const part = (buf, name) => ({ buf: Buffer.from(buf), size: Buffer.byteLength(buf), name });
const exchangePost = (g, a, v, body) => mock.handle('target', 'POST', `/exchange/api/v2/organizations/${g}/assets/${g}/${a}/${v}`, {}, body, { 'x-sync-publication': 'true' });

/** Tiny sequential test harness: prints one line per case, sets a failing exit code on any failure. */
function contract(rule, title, cases) {
  (async () => {
    console.log(`${rule}  ${title}`);
    let failed = 0;
    for (const [name, fn] of cases) {
      try { await fn(); console.log(`  ok    ${name}`); } catch (e) { failed++; console.log(`  FAIL  ${name}\n        ${String(e && e.message).split('\n')[0]}`); }
    }
    process.exit(failed ? 1 : 0);
  })().catch((e) => { console.error(e); process.exit(1); });
}

module.exports = { assert, mock, setup, signIn, migrate, spy, rejected, part, exchangePost, contract, engine };
