'use strict';
/**
 * Read-only permission probes.
 * - probePermissions(c, cfg, hier): the target Connected App's 401/403 denials, used on Connect and by the run's scope
 *   check after business groups and environments exist (PR-012).
 * - checkGrid(sides): the "Check permissions" button. Runs every probe with every credential that is available
 *   (service Connected App and admin session, source and target) and returns a capability-by-credential grid.
 * Every probe is a GET. The runner wraps the client so that any other method throws before it is sent.
 */
const { CAPABILITIES, PERMISSION_PROBES, ADMIN_PROBES } = require('./capabilities');
const { listOf, pmap, loadHierarchy } = require('./adapters');
const { credentialFor } = require('./auth/routing');
const { redact } = require('./auth/redact');

/** A client that can only send GETs: a probe that tries anything else fails loudly and sends nothing. */
function readOnly(c) {
  return {
    request(method, path, opts) {
      if (method !== 'GET') throw new Error(`Permission probes are read-only: refused ${method} ${path}`);
      return c.request(method, path, opts);
    },
  };
}

/**
 * Run a set of probe definitions. Returns one entry per task: { key, cap, label, where, bgId, envId, bgName, envName,
 * state: ok | denied | unavailable | error, status, message }.
 */
async function runProbes(client, cfg, hier, probes) {
  const c = readOnly(client);
  const bgs = hier;
  const envsByBg = {};
  await pmap(bgs, 4, async (b) => {
    try { envsByBg[b.id] = listOf(await c.request('GET', `/accounts/api/organizations/${b.id}/environments`)); } catch { envsByBg[b.id] = []; }
  });
  const extra = {};
  if (Object.values(probes).some((d) => d.needsTeam)) {
    try { extra.teamId = (listOf(await c.request('GET', `/accounts/api/organizations/${bgs[0].id}/teams`))[0] || {}).team_id || null; } catch { extra.teamId = null; }
  }
  // `where` uses the business group path ("Root / BG › Env"), the same format as inventory item locations, so the run's
  // scope check can tell which denials matter to the selected items. A probe may declare the capability it belongs to.
  const bgLabel = (b) => b.path || b.name;
  const tasks = [];
  for (const [key, def] of Object.entries(probes)) {
    const cap = def.capability || key;
    const add = (b, e) => {
      const p = def.probe(b ? b.id : bgs[0].id, e ? e.id : null, cfg, extra);
      if (p) tasks.push({ key, cap, label: def.label, bgId: b ? b.id : null, envId: e ? e.id : null, bgName: b ? bgLabel(b) : null, envName: e ? e.name : null, probe: p });
    };
    if (def.once) add(null, null);
    else if (def.perEnv) { for (const b of bgs) for (const e of envsByBg[b.id] || []) add(b, e); }
    else for (const b of bgs) add(b, null);
  }
  const out = [];
  await pmap(tasks, 4, async (t) => {
    const where = [t.bgName, t.envName].filter(Boolean).join(' › ');
    const base = { key: t.key, cap: t.cap, label: t.label, where, bgId: t.bgId, envId: t.envId, bgName: t.bgName, envName: t.envName };
    try {
      await c.request('GET', t.probe.path, { query: t.probe.query, headers: t.probe.headers });
      out.push({ ...base, state: 'ok' });
    } catch (e) {
      const state = e.status === 401 || e.status === 403 ? 'denied' : e.status === 404 || e.status === 400 ? 'unavailable' : 'error';
      out.push({ ...base, state, status: e.status || 0, message: e.message });
    }
  });
  return out;
}

async function probePermissions(c, cfg, hier) {
  const results = await runProbes(c, cfg, hier, PERMISSION_PROBES);
  return results.filter((r) => r.state === 'denied').map((r) => {
    const capDef = CAPABILITIES.find((x) => x.id === r.cap);
    return { capability: r.cap, capabilityName: r.label || (capDef ? capDef.name : r.cap), where: r.where, bgId: r.bgId, envId: r.envId, bgName: r.bgName, envName: r.envName };
  });
}

/**
 * sides: { source: { client, cfg, connected }, target: { … } }. Columns: side × credential. A side signed in with Anypoint
 * (cfg.authMode 'user') has ONE column, the signed-in user: the effective permissions, meaning the overlap of the app's
 * scopes and the user's roles. A side in service mode has the Connected App and, if signed in, the admin session. Rows: every probe, with the
 * credential the run routes it to. Cells: { state, ok, total, denied[], unavailable, errors[] }; a column without that
 * credential is { state: 'none', reason }.
 */
async function checkGrid(sides) {
  const defs = [
    ...Object.entries(PERMISSION_PROBES).map(([key, d]) => ({ key, set: 'service', def: d, label: d.label || (CAPABILITIES.find((x) => x.id === (d.capability || key)) || {}).name || key, routedTo: 'service' })),
    ...Object.entries(ADMIN_PROBES).map(([key, d]) => ({ key, set: 'admin', def: d, label: d.label, routedTo: d.op ? credentialFor(d.op) : 'admin' })),
  ];
  const columns = [];
  const cells = {}; // `${rowKey}|${colKey}` → cell
  for (const side of ['source', 'target']) {
    const x = sides[side];
    const userMode = !!(x && x.cfg && x.cfg.authMode === 'user');
    for (const cred of userMode ? ['user'] : ['service', 'admin']) {
      const col = { key: `${side}/${cred}`, side, cred };
      columns.push(col);
      let client = null;
      if (!x || !x.connected) col.reason = 'Not connected';
      else if (cred === 'user') { // the client itself acts as the signed-in user
        client = x.client; const u = x.client.adminSession && x.client.adminSession.user; col.user = u && u.username;
      } else if (cred === 'service') client = x.client;
      else if (x.client.adminSession && x.client.adminSession.usable()) { client = x.client.as('admin'); col.user = x.client.adminSession.user && x.client.adminSession.user.username; } else col.reason = 'No admin session';
      if (!client) continue;
      let hier;
      try { hier = await loadHierarchy(readOnly(client), x.cfg.orgId); } catch (e) { col.reason = `Could not read the organization: ${redact(e.message)}`; continue; }
      const probes = Object.fromEntries(defs.map((d) => [`${d.set}:${d.key}`, d.def]));
      const results = await runProbes(client, x.cfg, hier, probes);
      for (const d of defs) {
        const mine = results.filter((r) => r.key === `${d.set}:${d.key}`);
        const cell = { total: mine.length, ok: mine.filter((r) => r.state === 'ok').length, denied: mine.filter((r) => r.state === 'denied').map((r) => r.where || 'the org'), unavailable: mine.filter((r) => r.state === 'unavailable').length, errors: mine.filter((r) => r.state === 'error').map((r) => r.message) };
        cell.state = !cell.total ? 'n/a' : cell.ok === cell.total ? 'ok' : cell.denied.length === cell.total ? 'denied' : cell.denied.length ? 'partial' : cell.unavailable === cell.total ? 'unavailable' : cell.errors.length ? 'error' : 'partial';
        cells[`${d.set}:${d.key}|${col.key}`] = cell;
      }
    }
  }
  const rows = defs.map((d) => ({ key: `${d.set}:${d.key}`, label: d.label, routedTo: d.routedTo, perEnv: !!d.def.perEnv }));
  return { columns, rows, cells, allUser: columns.every((c) => c.cred === 'user'), at: Date.now() };
}

module.exports = { probePermissions, checkGrid, runProbes, readOnly };
