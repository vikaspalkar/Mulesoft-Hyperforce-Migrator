'use strict';
/**
 * A run whose connection to an org is lost (a VPN or proxy drops, the org's control plane is unreachable) must neither hang nor fail
 * every item that follows. When a call gets no answer even after its own retries (lib/wire.js), the run PAUSES, checks the org every
 * few seconds, and CONTINUES by itself, with the same item, once the org answers. A person can also retry at once, skip the item, or
 * stop the run; and a run that has been offline too long stops by itself and keeps what it did (items are idempotent: a new run
 * reports them as existing).
 *
 * The pause looks like the other pauses (job.pause, lib/engine.js scopeGate and adminGate): `reason: 'network'`, answered through
 * POST /api/jobs/:id/continue with recheck (check now), continue (skip this item) or stop.
 */
const num = (v, d) => (Number(v) > 0 ? Number(v) : d);
/** How often the org is checked while the run waits, and how long it may stay offline before the run stops by itself. */
const settings = () => ({ probeMs: num(process.env.HM_NET_PROBE_MS, 15 * 1000), offlineMs: num(process.env.HM_NET_OFFLINE_MS, 30 * 60 * 1000) });
const ORG = { source: 'US cloud', target: 'Hyperforce region' };

/**
 * Waits for the org named by `err.side` (both, if unknown) to answer. `clients`: { source, target }. Resolves with
 * 'resume' (it answers: do the item again), 'skip' (a person chose to skip this item), 'stop' (a person stopped the run, or it was
 * cancelled) or 'giveup' (offline for too long).
 */
async function connectionGate(job, err, clients, cfg = settings()) {
  const sides = err && (err.side === 'source' || err.side === 'target') ? [err.side] : ['source', 'target'];
  const org = sides.length === 1 ? `${ORG[sides[0]]} org` : 'orgs';
  const limitAt = Date.now() + cfg.offlineMs;
  job.log('warn', `The connection to the ${org} was lost (${err && err.message ? err.message : 'no answer'}). The run is paused: it checks every ${Math.max(1, Math.round(cfg.probeMs / 1000))} s and continues by itself with this item when the ${org} answers. It stops by itself after ${Math.max(1, Math.round(cfg.offlineMs / 60000))} minutes without a connection.`);
  const waitForPerson = () => new Promise((resolve) => { job.pause = { ...job.pause, resolve }; });
  job.pause = { reason: 'network', side: sides.length === 1 ? sides[0] : '', message: `No answer from the ${org}`, since: Date.now(), attempts: 0, lastProbe: null, nextProbeAt: Date.now() + cfg.probeMs, limitAt, resolve: null };
  let decision = waitForPerson();
  try {
    for (;;) {
      let timer;
      const tick = new Promise((r) => { timer = setTimeout(() => r('tick'), cfg.probeMs); });
      const got = await Promise.race([decision, tick]);
      clearTimeout(timer);
      if (job.cancelled || got === 'stop') { job.log('warn', 'Stopped while waiting for the connection.'); return 'stop'; }
      if (got === 'continue') { job.log('warn', 'Skipped this item at your request: the connection was down.'); return 'skip'; }
      if (got === 'recheck') decision = waitForPerson(); // a person asked to check now: the next decision is a new one
      let up;
      try { up = (await Promise.all(sides.map((s) => clients[s].ping()))).every(Boolean); } catch (e) {
        if (e && e.cancelled) return 'stop';
        up = false;
      }
      const attempts = (job.pause ? job.pause.attempts : 0) + 1;
      if (up) { job.log('info', `The ${org} answers again after ${Math.round((Date.now() - job.pause.since) / 1000)} s. Continuing.`); return 'resume'; }
      if (Date.now() >= limitAt) {
        job.log('error', `The ${org} did not answer for ${Math.max(1, Math.round(cfg.offlineMs / 60000))} minutes, so the run was stopped. What it already did is kept: when the connection is back, run it again and items that are done are reported as existing.`);
        return 'giveup';
      }
      job.pause = { ...job.pause, attempts, lastProbe: Date.now(), nextProbeAt: Date.now() + cfg.probeMs };
    }
  } finally {
    if (job.pause && job.pause.reason === 'network') job.pause = null;
  }
}

/**
 * Runs `fn()` and, if the connection to an org is lost meanwhile, waits for it (connectionGate) and runs it again.
 * Resolves `{ value }`, or `{ action, error }` when a person skipped the item ('skip'), the run was stopped ('stop') or gave up ('giveup').
 * A cancelled run rethrows its CancelledError. Anything else `fn` throws is rethrown.
 */
async function whenConnected(job, clients, fn, cfg) {
  for (;;) {
    try { return { value: await fn() }; } catch (e) {
      if (!e || e.cancelled || !e.network || job.cancelled) throw e;
      const action = await connectionGate(job, e, clients, cfg);
      if (action !== 'resume') return { action, error: e };
    }
  }
}

module.exports = { connectionGate, whenConnected, settings };
