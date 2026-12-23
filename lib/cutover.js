'use strict';
/**
 * Cutover per app: move traffic from the US app to the redeployed Hyperforce app, one app at a time, without ever guessing.
 *
 * Two modes (`opts.mode`):
 *  - 'verify' (default, "Verify and switch"): the Hyperforce apps are started by you, by hand or from CI/CD, and checked there. The cutover reads the
 *    live state of both apps, and only for an app whose Hyperforce app is Running does it stop the US app (and confirm it stopped). It never starts
 *    a Hyperforce app and never rolls back: an app whose Hyperforce app is Starting or Stopped is "waiting", and a re-run picks it up later.
 *  - 'start' ("Start the Hyperforce apps for me"): stops the US app, starts the Hyperforce app and waits for it, up to `ctx.healthTries` polls. A start
 *    can take minutes, so running out of patience is NOT a failure: the app is left as it is (reported "still starting"), and nothing is rolled back.
 *    Only a Hyperforce app that the platform itself reports Failed is rolled back (and only if `opts.autoRollback`).
 * Rollback and restart are explicit actions.
 *
 * Which state an app is in comes from the platform (`stateOf`): running, starting, stopped, failed, missing, unknown.
 */
const jobctx = require('./jobctx');
const { whenConnected } = require('./connection');

const sleep = (ms) => jobctx.sleep(ms);

/** The platform's words for an app's status, as one of: running, starting, stopping, stopped, failed, unknown. */
function stateOf(raw) {
  const s = String(raw || '').toUpperCase();
  if (!s) return 'unknown';
  if (/FAIL|ERROR|CRASH/.test(s)) return 'failed';
  if (/^(RUNNING|STARTED|ACTIVE)$/.test(s)) return 'running';
  if (/STOPPING|UNDEPLOYING|TERMINATING/.test(s)) return 'stopping'; // on its way down; checked before "starting": UNDEPLOYING contains DEPLOYING
  if (/STOP|NOT_RUNNING|UNDEPLOY|DISABLED|TERMINAT/.test(s)) return 'stopped';
  if (/STARTING|DEPLOYING|APPLYING|PENDING|PARTIAL|RESTART|UPDATING|PROVISION/.test(s)) return 'starting';
  return 'unknown';
}

const srcPath = (p) => `/amc/application-manager/api/v2/organizations/${p.bgId}/environments/${p.envId}/deployments/${p.sourceDeploymentId}`;
const targetPath = (p) => `/amc/application-manager/api/v2/organizations/${p.targetRef.bgId}/environments/${p.targetRef.envId}/deployments/${p.targetRef.deploymentId}`;

async function setSource(ctx, p, run) {
  if (p.kind === 'ch1App') {
    return ctx.src.request('POST', `/cloudhub/api/applications/${encodeURIComponent(p.sourceName)}/status`, { headers: { 'X-ANYPNT-ORG-ID': p.bgId, 'X-ANYPNT-ENV-ID': p.envId }, body: { status: run ? 'start' : 'stop' } });
  }
  return ctx.src.request('PATCH', srcPath(p), { body: { application: { desiredState: run ? 'STARTED' : 'STOPPED' } } });
}
async function setTarget(ctx, p, run) {
  return ctx.dst.request('PATCH', targetPath(p), { body: { application: { desiredState: run ? 'STARTED' : 'STOPPED' } } });
}

/** One live read: `{ raw, state }`. A missing app is state 'missing'; an unreadable one 'unknown' (with `error`); no connection throws (the run waits for it). */
async function readApp(call) {
  try {
    const d = await call();
    const raw = String((d && d.application && d.application.status) || (d && d.status) || '');
    return { raw, state: stateOf(raw) };
  } catch (e) {
    if (e && (e.network || e.cancelled)) throw e;
    if (e && e.status === 404) return { raw: 'NOT FOUND', state: 'missing' };
    return { raw: '', state: 'unknown', error: e && e.message };
  }
}
// The paths are written where the call is made: the API registry check (scripts/check-registry.js) reads them from here
const readSource = (ctx, p) => (p.kind === 'ch1App'
  ? readApp(() => ctx.src.request('GET', `/cloudhub/api/applications/${encodeURIComponent(p.sourceName)}`, { headers: { 'X-ANYPNT-ORG-ID': p.bgId, 'X-ANYPNT-ENV-ID': p.envId } }))
  : readApp(() => ctx.src.request('GET', srcPath(p))));
const readTarget = (ctx, p) => readApp(() => ctx.dst.request('GET', targetPath(p)));

/** Both apps, live. */
async function snapshot(ctx, p) {
  const source = await readSource(ctx, p);
  const target = await readTarget(ctx, p);
  return { source, target };
}

/**
 * Where an app stands for a cutover:
 *  switched   the Hyperforce app is Running and the US app is already stopped
 *  ready      the Hyperforce app is Running and the US app is Running: it can be switched now
 *  waiting    the Hyperforce app is not Running yet (Starting, or Stopped: start it, by hand or from CI/CD)
 *  attention  something is wrong: the Hyperforce app Failed or is missing, or a state could not be read
 */
function classify(snap) {
  const s = snap.source.state; const t = snap.target.state;
  if (t === 'running') return s === 'stopped' || s === 'stopping' || s === 'missing' ? 'switched' : s === 'running' ? 'ready' : 'attention';
  if (t === 'starting' || t === 'stopped') return 'waiting';
  return 'attention';
}

/** What to tell a person about an app that is not ready, in the words of its states. */
function hint(c, snap) {
  const t = snap.target; const s = snap.source;
  if (c === 'switched') return 'The Hyperforce app is Running and the US app is stopped: already switched';
  if (c === 'ready') return 'The Hyperforce app is Running: the US app can be stopped now';
  if (c === 'waiting') return t.state === 'starting' ? `The Hyperforce app is still starting (${t.raw || 'starting'}). Wait for it to be Running, then run the cutover again` : `The Hyperforce app is not running (${t.raw || 'stopped'}). Start it, by hand in the Hyperforce region or from your CI/CD, then run the cutover again`;
  if (t.state === 'failed') return `The Hyperforce app reports ${t.raw}. Look at its logs in the Hyperforce region, fix it and start it; the US app was not touched`;
  if (t.state === 'missing') return 'The Hyperforce app was not found: redeploy it first';
  if (s.state === 'unknown' || s.state === 'failed') return `The US app's state could not be confirmed (${s.raw || s.error || 'unknown'}); it was not touched`;
  return `The state of the apps could not be read (US ${s.raw || '?'}, Hyperforce ${t.raw || '?'}); nothing was changed`;
}

/** Poll `read` until its state is one of `want`, up to `tries` polls. Returns `{ ok, state, raw, polls }`. Stops when `ctx.cancelled()` says so. */
async function waitFor(ctx, read, want, tries) {
  let last = { state: 'unknown', raw: '' };
  for (let i = 0; i < tries; i++) {
    if (ctx.cancelled && ctx.cancelled()) return { ok: false, cancelled: true, ...last, polls: i };
    last = await read();
    if (want.includes(last.state)) return { ok: true, ...last, polls: i + 1 };
    await sleep(ctx.pollMs ?? 3000);
  }
  return { ok: false, ...last, polls: tries };
}
const waitedFor = (ctx, polls) => { const ms = (ctx.pollMs ?? 3000) * polls; return ms >= 60000 ? `${Math.round(ms / 60000)} minute(s)` : `${Math.max(1, Math.round(ms / 1000))} second(s)`; };

/** Verify and switch: stop the US app only when the Hyperforce app is Running. Never starts, never rolls back. */
async function verifyAndSwitch(ctx, p, opts) {
  const snap = await snapshot(ctx, p);
  const c = classify(snap);
  p.cutoverView = { source: snap.source.raw, target: snap.target.raw, readiness: c };
  if (c === 'switched') { p.cutover = 'switched'; return { status: 'exists', message: hint(c, snap) }; }
  if (c === 'waiting') { p.cutover = 'pending'; return { status: 'pending', message: `Not switched yet. ${hint(c, snap)}` }; }
  if (c === 'attention') { p.cutover = 'attention'; return { status: 'failed', message: hint(c, snap) }; }
  if (ctx.dryRun) return { status: 'would-create', message: `Would ${opts.keepSource ? 'leave the US app running (parallel run)' : `stop the US app ${p.sourceName} and wait until it is stopped`}: the Hyperforce app is Running` };
  if (opts.keepSource) { p.cutover = 'switched'; return { status: 'switched', message: 'The Hyperforce app is Running; the US app was left running (parallel run). Switch DNS or consumers for this app now' }; }
  await setSource(ctx, p, false);
  const w = await waitFor(ctx, () => readSource(ctx, p), ['stopped', 'missing'], ctx.stopTries ?? 20);
  if (w.ok) { p.cutover = 'switched'; return { status: 'switched', message: 'The Hyperforce app is Running and the US app is stopped. Switch DNS or consumers for this app now' }; }
  p.cutover = 'attention';
  return { status: 'pending', message: `The US app was asked to stop but still reports ${w.raw || 'running'} after ${waitedFor(ctx, w.polls)}. Run the cutover again to confirm, or roll back` };
}

/** Start the Hyperforce app for you, and wait. Running out of patience leaves things as they are. */
async function startAndWait(ctx, p, opts) {
  const snap = await snapshot(ctx, p);
  if (snap.target.state === 'running') return verifyAndSwitch(ctx, p, opts); // already running: nothing to start
  if (ctx.dryRun) return { status: 'would-create', message: `Would ${opts.keepSource ? 'leave the US app running' : `stop the US app ${p.sourceName}`}, start the Hyperforce app and wait up to ${waitedFor(ctx, ctx.healthTries ?? 20)} for it to be Running${opts.autoRollback ? ' (rolling back only if the platform reports it Failed)' : ''}` };
  if (!opts.keepSource) await setSource(ctx, p, false);
  await setTarget(ctx, p, true);
  const w = await waitFor(ctx, () => readTarget(ctx, p), ['running', 'failed'], ctx.healthTries ?? 20);
  if (w.ok && w.state === 'running') { p.cutover = 'switched'; return { status: 'switched', message: `The Hyperforce app is ${w.raw}${opts.keepSource ? '; the US app was left running (parallel run)' : '; the US app is stopped'}. Switch DNS or consumers for this app now` }; }
  if (w.ok && w.state === 'failed') {
    if (opts.autoRollback) {
      await setTarget(ctx, p, false);
      if (!opts.keepSource) await setSource(ctx, p, true);
      p.cutover = 'rolled-back';
      return { status: 'failed', message: `The platform reports the Hyperforce app ${w.raw}, so it was rolled back: the US app is running again` };
    }
    p.cutover = 'attention';
    return { status: 'failed', message: `The platform reports the Hyperforce app ${w.raw}. The US app is ${opts.keepSource ? 'still running' : 'stopped'}; look at the Hyperforce app's logs, or roll back` };
  }
  // Out of patience (or stopped by a person): a slow start is not a failed start. Leave both apps as they are.
  p.cutover = 'starting';
  return { status: 'pending', message: `${w.cancelled ? 'Stopped while waiting' : `Still ${w.raw || 'starting'} after ${waitedFor(ctx, w.polls)}`}. Nothing was rolled back: the US app is ${opts.keepSource ? 'running' : 'stopped'} and the Hyperforce app is ${w.raw || 'starting'}. Run the cutover again when it is Running (it then stops the US app if that is still needed), or roll back` };
}

async function one(ctx, p, action, opts) {
  if (!p.targetRef) return { status: 'failed', message: 'Redeploy this app first; there is no target deployment to switch to' };
  if (action === 'restart') {
    if (ctx.dryRun) return { status: 'would-create', message: 'Would restart the target app and wait until it is running' };
    await setTarget(ctx, p, true);
    const w = await waitFor(ctx, () => readTarget(ctx, p), ['running', 'failed'], ctx.healthTries ?? 20);
    if (w.ok && w.state === 'running') { p.cutover = 'switched'; return { status: 'switched', message: `Target app restarted and is now ${w.raw}` }; }
    if (w.ok) { p.cutover = 'attention'; return { status: 'failed', message: `The platform reports the target app ${w.raw} after the restart. Check its logs in the target` }; }
    p.cutover = 'starting';
    return { status: 'pending', message: `The target app is still ${w.raw || 'starting'} after ${waitedFor(ctx, w.polls)}. Nothing was changed further: check it in the Hyperforce region` };
  }
  if (action === 'rollback') {
    if (ctx.dryRun) return { status: 'would-create', message: `Would stop the target app and start the US app ${p.sourceName} again` };
    await setTarget(ctx, p, false);
    await setSource(ctx, p, true);
    p.cutover = 'rolled-back';
    return { status: 'rolled-back', message: `Target app stopped and the US app ${p.sourceName} started again` };
  }
  return opts.mode === 'start' ? startAndWait(ctx, p, opts) : verifyAndSwitch(ctx, p, opts);
}

async function run(ctx, plans, action, opts, job) {
  job.total = plans.length;
  const mode = opts.mode === 'start' ? 'start' : 'verify';
  job.log('info', `${{ rollback: 'Rollback', restart: 'Restart', cutover: 'Cutover' }[action] || 'Cutover'}${ctx.dryRun ? ' dry run' : ''} started: ${plans.length} app(s)${action === 'cutover' ? ` (${mode === 'start' ? 'start the Hyperforce apps and wait' : 'verify, then switch the apps that are Running'})` : ''}`);
  const clients = { source: ctx.src, target: ctx.dst };
  for (const p of plans) {
    if (job.cancelled) { job.log('warn', job.cancelReason === 'session' ? 'Stopped: the session was ended' : 'Stopped. Apps that were switched before stay switched.'); break; }
    const t0 = Date.now();
    let r; let stop = false;
    try {
      const out = await whenConnected(job, clients, () => one(ctx, p, action, { ...opts, mode }), ctx.net);
      if (out.value) r = out.value;
      else { r = { status: 'failed', message: `${out.error.message}${out.action === 'skip' ? ' (skipped while the connection was down)' : ''}. Check the state of this app in both regions before running again` }; stop = out.action !== 'skip'; }
    } catch (e) {
      if (e && e.cancelled) { job.log('warn', job.cancelReason === 'session' ? 'Stopped: the session was ended' : `Stopped while working on “${p.name}”: check its state in both regions (the Cutover page shows them live).`); break; }
      r = { status: 'failed', message: `${e.message}${e.body ? ' — ' + String(e.body).slice(0, 200) : ''}` };
    }
    job.results.push({ id: p.id, type: p.kind, name: p.name, location: p.location, status: r.status, message: r.message, newId: (p.targetRef && p.targetRef.deploymentId) || '', ms: Date.now() - t0, dryRun: !!ctx.dryRun });
    job.done++;
    job.log(r.status === 'failed' ? 'error' : r.status === 'pending' ? 'warn' : 'info', `App “${p.name}” → ${r.status}${r.status === 'failed' || r.status === 'pending' ? ': ' + r.message : ''}`);
    if (stop) { job.log('warn', 'Stopped: the connection to the org was lost. Check the state of the apps in both regions (the Cutover page shows them live), then run again.'); break; }
  }
}

module.exports = { run, snapshot, classify, hint, stateOf };
