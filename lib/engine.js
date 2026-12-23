'use strict';
const fs = require('fs');
const path = require('path');
const { TYPES, migrators, isDry, policyCheck } = require('./adapters');
const { NeedsAdminError } = require('./errors');
const { connectionGate } = require('./connection');
const { adminSummary } = require('./auth/routing');
const { redact, maskEmails } = require('./auth/redact');

const DATA_DIR = path.join(__dirname, '..', 'data');
const IDMAP_FILE = path.join(DATA_DIR, 'idmap.json');
const ID_MAP_KINDS = ['bg', 'env', 'team', 'asset', 'api', 'mq', 'capp', 'sg', 'rtf', 'user', 'rolegroup', 'clientapp', 'tier', 'contract'];
const emptyMap = () => ({ bg: {}, env: {}, team: {}, asset: {}, api: {}, mq: {}, capp: {}, sg: {}, rtf: {}, user: {}, rolegroup: {}, clientapp: {}, tier: {}, contract: {} });

/**
 * Source→target ID map (no secrets). With a `file` it is persisted so a migration can be resumed; without one it lives in
 * memory only (a hosted workspace, ADR-006: nothing is written to disk).
 */
class IdMapStore {
  constructor({ file = null } = {}) { this.file = file; this.data = emptyMap(); }
  load() {
    if (!this.file) return;
    try { this.data = { ...emptyMap(), ...JSON.parse(fs.readFileSync(this.file, 'utf8')) }; } catch { this.data = emptyMap(); }
  }
  save() {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2));
  }
  reset() { this.data = emptyMap(); this.save(); }
  replace(obj) { this.data = { ...emptyMap(), ...obj }; this.save(); }
  counts() { return Object.fromEntries(Object.entries(this.data).map(([k, v]) => [k, Object.keys(v).length])); }
}

/** The default store: the one `local` mode and the tests use, saved to IDMAP_FILE. */
const idmapStore = new IdMapStore({ file: IDMAP_FILE });
if (process.env.HM_MODE !== 'hosted') idmapStore.load(); // a hosted server never uses the saved map: don't even read it

const depKey = (id) => { const i = id.indexOf(':'); return [id.slice(0, i), id.slice(i + 1)]; };
const KIND = { bg: 'bg', env: 'env', team: 'team', asset: 'asset', api: 'api', mq: 'mq' };

function satisfied(idmap, depId) {
  const [k, key] = depKey(depId);
  const m = idmap[KIND[k]];
  return !!(m && m[key] && !isDry(m[key]));
}

const PERMISSION = {
  secretGroup: 'Secrets Manager', connectedApp: 'Access Management (Connected Apps)', team: 'Access Management (teams)', user: 'Access Management (user invitations)', roleGroup: 'Access Management (role groups)',
  businessGroup: 'Access Management (business groups)', environment: 'Access Management (environments)', exchangeAsset: 'Exchange Contributor', rtfApp: 'Runtime Fabric',
  apiInstance: 'API Manager', automatedPolicy: 'API Manager', slaTier: 'API Manager', clientApp: 'Exchange (client applications)', contract: 'API Manager (contracts)', mqQueue: 'Anypoint MQ', mqExchange: 'Anypoint MQ', rtfFabric: 'Runtime Fabric', hybridServer: 'Runtime Manager',
};
// who: { mode: 'user', user } when the org is signed in with Anypoint (the permission is then the user's roles, not a Connected App's scopes)
function describeFailure(e, item, who = {}) {
  const um = who.mode === 'user';
  const subject = um ? `the signed-in user${who.user ? ` (${who.user})` : ''}` : null;
  const raw = redact(`${e.message}${e.body ? ' — ' + String(e.body).slice(0, 600) : ''}`);
  // PR-019: entitlements on a business group can only be set by an admin of its parent, never by a Connected App
  if (e.status === 403 && /Only an admin of the parent/i.test(String(e.body || ''))) {
    const parentPath = String(item.location || '').split(' / ').slice(0, -1).join(' / ') || 'the parent';
    if (um) return `Permission denied: only an admin of the parent business group (${parentPath}) can set entitlements, and ${subject} isn't one. The business group must be created without entitlements; an org admin then sets them in Access Management, or sign in as an organization administrator. (${raw})`;
    return `Permission denied: only an admin of the parent business group (${parentPath}) can set entitlements, and a Connected App can't, even with every scope. The business group must be created without entitlements; an org admin then sets them in Access Management. (${raw})`;
  }
  // The business group itself may not create environments (an entitlement), whatever the user's role
  if (e.status === 403 && /not entitled to be able to create new environments/i.test(String(e.body || ''))) {
    return `Permission denied: the business group${item.location ? ` “${item.location}”` : ''} isn't entitled to create environments. That is a setting of the business group, not of the signed-in user's role: an organization administrator must enable environment creation for it (Access Management › Business groups › its Settings, entitlements), then run again. (${raw})`;
  }
  if (e.status === 401 || e.status === 403) {
    const side = /^(GET|POST|PUT|PATCH|DELETE) /.test(e.message) && e.message.includes('/organizations/') ? 'the Connected App' : 'a Connected App';
    const where = item.location ? ` in ${item.location}` : '';
    if (um) return `Permission denied: ${subject} has no ${PERMISSION[item.type] || 'access'} permission${where}. Ask an organization administrator to give this user a role there, then run again. (${raw})`;
    return `Permission denied: ${side} has no ${PERMISSION[item.type] || 'access'} permission${where}. Add that scope for this business group and environment, then run again. (${raw})`;
  }
  return raw;
}

const sortKey = (it) => [TYPES[it.type].rank, (it.meta && it.meta.subRank) || 0, (it.meta && it.meta.depth) || 0, it.location || '', it.name || ''];
function cmp(a, b) {
  const ka = sortKey(a); const kb = sortKey(b);
  for (let i = 0; i < ka.length; i++) {
    if (ka[i] === kb[i]) continue;
    return typeof ka[i] === 'number' ? ka[i] - kb[i] : String(ka[i]).localeCompare(String(kb[i]));
  }
  return 0;
}

/**
 * Expand a selection with its dependencies and order it so parents are always created first.
 * `admin` ({ opts, signedIn: { source, target } }) adds how many items need the admin session (PR-020).
 */
function plan(inventory, ids, includeDeps, idmap, admin = {}) {
  const idx = new Map(inventory.items.map((i) => [i.id, i]));
  const selected = new Set(ids.filter((i) => idx.has(i)));
  const added = new Set();
  const warnings = [];
  const queue = [...selected];
  while (queue.length) {
    const id = queue.shift();
    const it = idx.get(id);
    for (const d of it.deps || []) {
      if (!idx.has(d) || selected.has(d) || added.has(d) || satisfied(idmap, d)) continue;
      const dep = idx.get(d);
      if (includeDeps) { added.add(d); queue.push(d); }
      else warnings.push({ id, dep: d, message: `"${it.name}" needs ${TYPES[dep.type].label.toLowerCase().replace(/s$/, '')} "${dep.name}", which is not selected or migrated yet` });
    }
  }
  const ordered = [...selected, ...added].map((i) => idx.get(i)).sort(cmp);
  const counts = {};
  for (const it of ordered) counts[it.type] = (counts[it.type] || 0) + 1;
  return {
    ordered, counts, total: ordered.length,
    added: [...added].map((i) => ({ id: i, name: idx.get(i).name, type: idx.get(i).type })),
    warnings,
    advisoryCount: ordered.filter((i) => i.support === 'advisory').length,
    admin: adminSummary(ordered, admin.opts || {}, admin.signedIn || {}, admin.modes || {}),
  };
}

const sideName = (side) => (side === 'source' ? 'US cloud' : 'Hyperforce region');
const signedInOf = (ctx) => ({ source: !!(ctx.src.adminSession && ctx.src.adminSession.usable()), target: !!(ctx.dst.adminSession && ctx.dst.adminSession.usable()) });

/**
 * PR-021: the admin session expired in the middle of a run (a pasted token or password sign-in, or a refresh that
 * failed). Pause until a person decides: 'recheck' (signed in again: retry the item), 'continue' (skip what needs the
 * admin session), 'stop'. Returns the decision.
 */
async function adminGate(job, err, session) {
  for (;;) {
    const message = `Paused: ${err.message}. Then choose Re-check and continue.`;
    job.log('warn', message);
    const action = await new Promise((resolve) => { job.pause = { reason: 'adminSession', side: err.side, operation: err.label, message, mode: err.userMode ? 'user' : 'service', created: [], denied: [], since: Date.now(), resolve }; });
    job.pause = null;
    if (action !== 'recheck') return action;
    if (session && session.usable()) { job.log('info', 'The admin session is active again. Continuing.'); return 'recheck'; }
    job.log('warn', 'The admin session is still not active.');
  }
}

/**
 * Blank everything secret a run cached: the source client applications are read with their credentials when one is
 * migrated (PR-027) and kept for the run only; applications that were skipped, failed or only dry-run still hold theirs.
 */
function scrubRun(ctx) {
  if (!ctx || !ctx.cache) return;
  if (ctx.cache.srcApps) { for (const a of ctx.cache.srcApps.values()) a.clientSecret = undefined; delete ctx.cache.srcApps; }
}

async function runMigration(env, ids, opts, job) {
  const holder = {};
  try { return await runMigrationCore(env, ids, opts, job, holder); } finally { scrubRun(holder.ctx); }
}

// env.idmapStore is the workspace's own map. There is deliberately no default: a run that falls back to a shared map would share it between workspaces (ADR-006).
async function runMigrationCore({ inventory, src, dst, srcCfg, dstCfg, credentials, kits, idmapStore: store }, ids, opts, job, holder) {
  if (!store) throw new Error('runMigration needs the workspace\'s ID map (env.idmapStore)');
  const p = plan(inventory, ids, opts.includeDeps !== false, store.data);
  const idmap = opts.dryRun ? JSON.parse(JSON.stringify(store.data)) : store.data;
  const ctx = { src, dst, srcCfg, dstCfg, idmap, dryRun: !!opts.dryRun, opts, cache: {}, index: new Map(inventory.items.map((i) => [i.id, i])), credentials, kits };
  holder.ctx = ctx;
  ctx.planItems = p.ordered; // the users of the run are invited together, in batches (PR-029)
  job.total = p.ordered.length;
  job.log('info', `${opts.dryRun ? 'Dry run' : 'Migration'} started: ${p.total} item(s)${p.added.length ? ` (${p.added.length} added as dependencies)` : ''}`);
  // PR-020: say up front how many items need the admin session, and what happens without one
  const adm = adminSummary(p.ordered, opts, signedInOf(ctx), { source: ctx.srcCfg.authMode, target: ctx.dstCfg.authMode });
  if (adm.total) {
    const missing = ['source', 'target'].filter((s) => adm.missing[s]);
    job.log(missing.length ? 'warn' : 'info', `${adm.total} item(s) need the admin session (${Object.keys(adm.ops).join(', ')})${missing.length
      ? `. No admin session is signed in for the ${missing.map(sideName).join(' and ')} org, so those parts are skipped: sign in on the Connect page to include them`
      : '; it is signed in'}.`);
  }
  const failed = new Set();
  let gateDone = false; let stopped = false; let skipExpiredAdmin = false;
  const deniedKinds = new Map(); // `${type}|${location}` → name of the first item the platform refused (401/403)
  for (const [idx, item] of p.ordered.entries()) {
    if (job.cancelled) { job.log('warn', job.cancelReason === 'session' ? 'Stopped: the session was ended' : 'Stopped. What was done before is kept: run again and items that are done are reported as existing.'); break; } // a person, a wipe, an expiry or a stall
    // PR-012: once business groups and environments are done (created or already there), check that the Connected App
    // has the permissions the rest of the run needs, and pause until a person decides. Only denials that matter to the
    // remaining items count: their capability, in their business group or environment.
    if (!stopped && !gateDone && TYPES[item.type].rank > TYPES.environment.rank) { // not once the run was stopped: the permission check must not undo that
      gateDone = true;
      const orgItems = job.results.filter((r) => r.type === 'businessGroup' || r.type === 'environment');
      if (opts.dryRun) {
        const n = orgItems.filter((r) => r.status === 'would-create').length;
        if (n) job.log('warn', `${n} business group(s) or environment(s) would be created. The real run then checks the Connected App permissions for what's left to migrate and pauses if any are missing (new business groups and environments are not covered by existing Connected App scopes).`);
      } else if (opts.scopeCheck) {
        const remaining = p.ordered.slice(idx).filter((i) => i.support !== 'advisory');
        if (!(await scopeGate(job, opts.scopeCheck, orgItems.filter((r) => r.status === 'created'), (denied) => relevantDenials(denied, remaining, ctx.idmap), { mode: ctx.dstCfg.authMode === 'user' ? 'user' : 'service', user: opts.signedInUser || '' }))) stopped = true;
      }
    }
    if (stopped) {
      job.results.push({ id: item.id, type: item.type, name: item.name, location: item.location, status: 'skipped', message: stopped === 'admin' ? 'Skipped: the run was stopped because the admin session expired' : stopped === 'connection' ? 'Skipped: the run was stopped because the connection to the org was lost' : 'Skipped: the run was stopped at the Connected App scope check', newId: '', ms: 0, dryRun: false });
      job.done++; continue;
    }
    const t0 = Date.now();
    let r;
    const blockedBy = (item.deps || []).find((d) => failed.has(d));
    const kind = `${item.type}|${item.location}`;
    if (blockedBy) r = { status: 'skipped', message: `Skipped: dependency "${ctx.index.get(blockedBy).name}" failed` };
    else if (deniedKinds.has(kind)) {
      // The same write was just refused for another item of this type here: don't repeat the call, explain once
      r = { status: 'skipped', message: `Skipped: the platform refused the same kind of change for “${deniedKinds.get(kind)}” in ${item.location || 'this org'} (permission denied). Fix that permission, then run again` };
    } else {
      for (;;) {
        try { r = await migrators[item.type](ctx, item); } catch (e) {
          if (e && e.cancelled) { r = null; break; } // the run was stopped while a call was in flight: this item is neither done nor failed
          if (e && e.network && !job.cancelled) {
            // No answer from an org even after the call's own retries: pause, check every few seconds, and do this item again when it answers.
            // A person may skip the item or stop the run; a run that stays offline too long stops itself.
            const action = await connectionGate(job, e, { source: ctx.src, target: ctx.dst }, opts.net);
            if (action === 'resume') continue;
            r = { status: 'failed', message: `${e.message}${action === 'skip' ? ' (skipped while the connection was down)' : ''}` };
            if (action === 'stop' || action === 'giveup') stopped = job.cancelled ? false : 'connection';
          } else if (e instanceof NeedsAdminError) {
            // PR-020: the operation needs the admin session. Without one: skipped, nothing was sent. Expired (PR-021):
            // pause for a new sign-in and retry this item (migrators are idempotent), unless the person said skip.
            if (e.expired && !opts.dryRun && !skipExpiredAdmin) {
              const action = await adminGate(job, e, (e.side === 'source' ? ctx.src : ctx.dst).adminSession);
              if (action === 'recheck') continue;
              if (action === 'continue') { skipExpiredAdmin = true; job.log('warn', 'Continuing without the admin session: items that need it are skipped.'); }
              if (action === 'stop') { stopped = 'admin'; job.log('warn', 'Stopped: sign in again on the Connect page, then run the migration again. Items already created are reported as existing.'); }
            }
            r = { status: 'skipped', message: e.message };
          } else {
            r = { status: 'failed', message: describeFailure(e, item, { mode: ctx.dstCfg.authMode, user: opts.signedInUser }) };
            if (e.status === 401 || e.status === 403) deniedKinds.set(kind, item.name);
          }
        }
        break;
      }
    }
    if (!r) { job.log('warn', job.cancelReason === 'session' ? 'Stopped: the session was ended' : 'Stopped. What was done before is kept: run again and items that are done are reported as existing.'); break; }
    if (r.status === 'failed' || r.status === 'skipped') failed.add(item.id);
    r.message = maskEmails(redact(r.message));
    job.results.push({ id: item.id, type: item.type, name: maskEmails(item.name), location: item.location, status: r.status, message: r.message, newId: r.newId || '', ms: Date.now() - t0, dryRun: !!opts.dryRun, ...(r.info ? { info: r.info } : {}) });
    job.done++;
    // The activity log carries the full result message for anything that needs attention, like the results table
    const detail = ['failed', 'partial', 'skipped'].includes(r.status) && r.message ? `: ${r.message}` : '';
    job.log(r.status === 'failed' ? 'error' : r.status === 'partial' || r.status === 'skipped' ? 'warn' : 'info', `${TYPES[item.type].label.replace(/s$/, '')} “${item.name}”${item.location ? ` (${item.location})` : ''} → ${r.status}${detail}`);
    if (r.status === 'failed' && opts.stopOnError) { job.log('warn', 'Stopped after first failure (stop-on-error is on)'); break; }
  }
  // PR-026: after a real run, compare the policies of every API instance it touched, source against target (reads only)
  if (!opts.dryRun && p.ordered.some((i) => i.type === 'apiInstance')) {
    try {
      job.policyCheck = await policyCheck(ctx, p.ordered, job.results);
      const off = job.policyCheck.filter((r) => r.result !== 'match');
      job.log(off.length ? 'warn' : 'info', `Policy check: ${job.policyCheck.length} API instance(s) compared; ${off.length ? `${off.length} differ: ${off.map((r) => `${r.name} (${r.result})`).join(', ')}` : 'policies match'}`);
    } catch (e) { job.log('warn', `The policy check could not run: ${redact(e.message)}`); }
  }
  // PR-027 / PR-028: per client application, how its credentials were handled and what became of its contracts
  if (!opts.dryRun) { job.appReport = appReport(ctx, job.results); if (job.appReport.length) job.log('info', `Client applications: ${job.appReport.map((r) => `${r.name} (credentials ${r.credentials}; ${r.summary})`).join('; ')}`); }
  if (!opts.dryRun) store.save();
  const sum = job.results.reduce((a, r) => ((a[r.status] = (a[r.status] || 0) + 1), a), {});
  job.log('info', `Finished: ${Object.entries(sum).map(([k, v]) => `${v} ${k}`).join(', ') || 'nothing to do'}`);
}

/**
 * The report per client application of a real run (PR-027, PR-028): credentials preserved, new, existing or not done, and
 * the outcome of each of its contracts. Counts and words only: never a client ID or a secret.
 */
function appReport(ctx, results) {
  const rows = new Map();
  for (const r of results.filter((x) => x.type === 'clientApp')) {
    const it = ctx.index.get(r.id);
    const credentials = (r.info && r.info.credentials) || (r.status === 'failed' ? 'not created (failed)' : r.status === 'skipped' ? 'not created (skipped)' : r.status);
    rows.set(String(it.meta.id), { id: r.id, name: r.name, credentials, status: r.status, contracts: { created: 0, approved: 0, existing: 0, pending: 0, skipped: 0, failed: 0 } });
  }
  for (const r of results.filter((x) => x.type === 'contract')) {
    const row = rows.get(String((ctx.index.get(r.id) || { meta: {} }).meta.appId));
    if (!row) continue;
    const o = (r.info && r.info.outcome) || (r.status === 'failed' ? 'failed' : 'skipped');
    if (o === 'approved') { row.contracts.created++; row.contracts.approved++; } else row.contracts[o]++;
  }
  return [...rows.values()].map((row) => {
    const c = row.contracts;
    const parts = [['created', c.created], ['approved', c.approved], ['existing', c.existing], ['pending', c.pending], ['skipped', c.skipped], ['failed', c.failed]].filter(([, n]) => n).map(([k, n]) => `${n} ${k}`);
    return { ...row, summary: parts.length ? `contracts: ${parts.join(', ')}` : 'no contracts in this run' };
  });
}

/**
 * PR-012 scope gate. Calls scopeCheck() (returns the permission denials of the target Connected App); while there are
 * denials, sets job.pause = { reason, created, denied, since, resolve } and waits for a decision:
 *   'recheck'  check again (after a person added the scopes)   'continue'  go on anyway   'stop'  skip the rest
 * Returns false only when the person chose to stop.
 */
/**
 * Keep the denials that matter to the remaining items: same capability, in the item's target business group or
 * environment (source IDs mapped through the ID map; names differ between orgs). Org-wide denials match any item.
 */
function relevantDenials(denied, remaining, idmap) {
  const out = [];
  for (const d of denied) {
    const users = remaining.filter((i) => {
      if (i.capability !== d.capability) return false;
      const m = i.meta || {};
      if (d.envId) return idmap.env[m.envId] === d.envId;
      if (d.bgId) return idmap.bg[m.bgId || m.groupId] === d.bgId || (!m.bgId && !m.groupId);
      return true;
    });
    if (users.length) out.push({ ...d, neededBy: users.length });
  }
  return out;
}

async function scopeGate(job, scopeCheck, created, relevant = (d) => d, who = { mode: 'service', user: '' }) {
  const subject = who.mode === 'user' ? `the signed-in user${who.user ? ` (${who.user})` : ''}` : 'the Connected App';
  const names = created.map((r) => `${r.type === 'businessGroup' ? 'business group' : 'environment'} ${r.name}${r.location ? ` (${r.location})` : ''}`);
  let first = true;
  for (;;) {
    let denied;
    try { denied = relevant(await scopeCheck()); } catch (e) { job.log('warn', `Could not check the Connected App permissions: ${e.message}. Continuing.`); return true; }
    if (!denied.length) {
      job.log('info', first ? `${who.mode === 'user' ? 'The signed-in user\'s' : 'Connected App'} permissions cover everything left in this run. Continuing.` : `${who.mode === 'user' ? 'The signed-in user\'s roles' : 'The Connected App scopes'} now cover what's left in this run${created.length ? `, including the ${created.length} new business group(s) and environment(s)` : ''}. Continuing.`);
      job.pause = null; return true;
    }
    first = false;
    job.log('warn', `Paused: ${subject} is missing permissions that items in this run need${names.length ? ` (created in this run: ${names.join(', ')})` : ''}. ${denied.map((d) => `${d.capabilityName} in ${d.where || 'the org'} (needed by ${d.neededBy || 'some'} item${d.neededBy === 1 ? '' : 's'})`).join('; ')}. ${who.mode === 'user' ? "Ask an organization administrator to give this user roles in those business groups and environments (or sign in as an organization administrator), then choose Re-check and continue." : "Add these scopes to the Connected App in the target org's Access Management, then choose Re-check and continue."}`);
    const action = await new Promise((resolve) => { job.pause = { reason: 'scopes', created: names, denied, since: Date.now(), mode: who.mode, user: who.user, resolve }; });
    if (action === 'continue') { job.log('warn', 'Continuing without the missing scopes: items in those business groups and environments will fail with permission errors.'); job.pause = null; return true; }
    if (action === 'stop') { job.log('warn', 'Stopped at the Connected App scope check. Add the scopes, then run the migration again: items already created are reported as existing.'); job.pause = null; return false; }
    job.log('info', 'Re-checking the Connected App scopes…');
  }
}

module.exports = { ID_MAP_KINDS, IdMapStore, idmapStore, plan, runMigration, describeFailure, adminGate, scrubRun };
