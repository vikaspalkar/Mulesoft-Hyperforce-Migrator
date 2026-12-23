'use strict';
// Cutover (lib/cutover.js): the live state of both apps decides, a slow start is never a failed start, nothing is rolled back because of a time-out.
//  - "verify" (the default): only an app whose Hyperforce app is Running is switched (the US app is stopped and confirmed stopped); never starts, never rolls back;
//  - "start": starts the Hyperforce app and waits; running out of patience leaves both apps as they are; only a reported Failed rolls back;
//  - a connection lost halfway pauses and continues (lib/connection.js).
// The platform is a small fake with the statuses the platform reports; the mock's MOCK_SLOW_START is checked at the end.
process.env.MOCK_SLOW_START = 'slow-app:3';
const assert = require('assert');
const cutover = require('../lib/cutover');
const mock = require('../lib/mock');

const cases = [];
const test = (name, fn) => cases.push([name, fn]);

/** The US app (CloudHub 1.0 style) and the Hyperforce app, with the calls made to them. */
function world({ src = 'STARTED', dst = 'NOT_RUNNING', startsIn = 0, stopsIn = 0, failStart = false } = {}) {
  const w = { src, dst, startsIn, stopsIn, calls: [], down: 0 };
  const flaky = () => { if (w.down > 0) { w.down--; throw Object.assign(new Error('no answer'), { network: true, side: 'source' }); } };
  w.src = src; w.dst = dst;
  w.clients = {
    src: { ping: async () => true, request: async (method, url, o) => {
      if (method === 'GET') { if (w.stopsIn > 0 && --w.stopsIn === 0) w.src = 'UNDEPLOYED'; return { status: w.src }; }
      flaky(); const want = o.body.status; w.calls.push(`src ${want}`);
      if (want === 'stop') { if (w.stopsIn) w.src = 'UNDEPLOYING'; else w.src = 'UNDEPLOYED'; } else w.src = 'STARTED';
      return {};
    } },
    dst: { ping: async () => true, request: async (method, url, o) => {
      if (method === 'GET') { if (w.startsIn > 0 && --w.startsIn === 0) w.dst = 'RUNNING'; return { application: { status: w.dst } }; }
      const want = o.body.application.desiredState; w.calls.push(`dst ${want}`);
      if (want === 'STARTED') w.dst = failStart ? 'FAILED' : w.startsIn ? 'STARTING' : 'RUNNING'; else w.dst = 'NOT_RUNNING';
      return {};
    } },
  };
  return w;
}
const plan = () => ({ id: 'p1', name: 'APP_1', kind: 'ch1App', sourceName: 'app-1', bgId: 'BG', envId: 'ENV', location: 'BG_RETAIL / ENV_PROD', targetRef: { bgId: 'BG', envId: 'ENV', deploymentId: 'D1' } });
const run = async (w, { action = 'cutover', dryRun = false, healthTries = 5, stopTries = 5, cancelled, p = plan(), ...opts } = {}) => {
  const job = { logs: [], results: [], done: 0, cancelled: false, pause: null, log(l, m) { this.logs.push([l, m]); } };
  const ctx = { src: w.clients.src, dst: w.clients.dst, dryRun, pollMs: 1, healthTries, stopTries, cancelled, net: { probeMs: 10, offlineMs: 500 } };
  await cutover.run(ctx, [p], action, { autoRollback: true, keepSource: false, ...opts }, job);
  return { job, r: job.results[0], p };
};

test('the platform\'s words for a status become one of six states (running, starting, stopping, stopped, failed, unknown)', () => {
  const t = { RUNNING: 'running', STARTED: 'running', STARTING: 'starting', DEPLOYING: 'starting', APPLYING: 'starting', PARTIALLY_RUNNING: 'starting', NOT_RUNNING: 'stopped', STOPPED: 'stopped', UNDEPLOYED: 'stopped', STOPPING: 'stopping', UNDEPLOYING: 'stopping', FAILED: 'failed', DEPLOY_FAILED: 'failed', '': 'unknown', SOMETHING: 'unknown' };
  for (const [raw, state] of Object.entries(t)) assert.strictEqual(cutover.stateOf(raw), state, raw);
  const snap = (s, t2) => ({ source: { state: s, raw: s }, target: { state: t2, raw: t2 } });
  assert.deepStrictEqual([['running', 'running'], ['stopped', 'running'], ['missing', 'running'], ['unknown', 'running'], ['running', 'starting'], ['running', 'stopped'], ['running', 'failed'], ['running', 'missing'], ['running', 'unknown']].map(([s, t2]) => cutover.classify(snap(s, t2))),
    ['ready', 'switched', 'switched', 'attention', 'waiting', 'waiting', 'attention', 'attention', 'attention']);
});

test('verify and switch: a Running Hyperforce app is switched (the US app stopped and confirmed), and the Hyperforce app is never touched', async () => {
  const w = world({ dst: 'RUNNING', stopsIn: 2 }); const { r, p } = await run(w);
  assert.strictEqual(r.status, 'switched'); assert.deepStrictEqual(w.calls, ['src stop'], 'only the US app was asked to stop'); assert.strictEqual(w.src, 'UNDEPLOYED'); assert.strictEqual(p.cutover, 'switched');
});

test('verify and switch: an app whose Hyperforce app is not Running is left alone and listed as waiting, with what to do', async () => {
  for (const [dst, word] of [['NOT_RUNNING', /Start it, by hand/], ['STARTING', /still starting/]]) {
    const w = world({ dst }); const { r, p } = await run(w);
    assert.strictEqual(r.status, 'pending', dst); assert.ok(word.test(r.message), r.message); assert.deepStrictEqual(w.calls, [], 'not one change was made'); assert.strictEqual(w.src, 'STARTED'); assert.strictEqual(p.cutover, 'pending');
  }
  const failed = world({ dst: 'FAILED' }); const f = await run(failed);
  assert.strictEqual(f.r.status, 'failed'); assert.ok(/reports FAILED/.test(f.r.message) && /US app was not touched/.test(f.r.message)); assert.deepStrictEqual(failed.calls, [], 'a failed Hyperforce app does not roll anything back or stop the US app');
});

test('verify and switch: already switched is reported as such, a dry run changes nothing, and parallel run leaves the US app running', async () => {
  let w = world({ src: 'UNDEPLOYED', dst: 'RUNNING' }); assert.strictEqual((await run(w)).r.status, 'exists'); assert.deepStrictEqual(w.calls, []);
  w = world({ dst: 'RUNNING' }); const d = await run(w, { dryRun: true }); assert.strictEqual(d.r.status, 'would-create'); assert.deepStrictEqual(w.calls, []);
  w = world({ dst: 'RUNNING' }); const k = await run(w, { keepSource: true }); assert.strictEqual(k.r.status, 'switched'); assert.ok(/parallel run/.test(k.r.message)); assert.deepStrictEqual(w.calls, []); assert.strictEqual(w.src, 'STARTED');
  w = world({ dst: 'NOT_RUNNING' }); assert.strictEqual((await run(w, { dryRun: true })).r.status, 'pending', 'a dry run says which apps are not ready, and does not count that as a failure');
});

test('verify and switch: a US app that does not confirm stopped is reported, not assumed', async () => {
  const w = world({ dst: 'RUNNING', stopsIn: 99 }); const { r, p } = await run(w, { stopTries: 3 });
  assert.strictEqual(r.status, 'pending'); assert.ok(/still reports/.test(r.message) && /Run the cutover again/.test(r.message), r.message); assert.strictEqual(p.cutover, 'attention');
});

test('start mode: a slow start that finishes in time is switched', async () => {
  const w = world({ startsIn: 3 }); const { r } = await run(w, { mode: 'start', healthTries: 10 });
  assert.strictEqual(r.status, 'switched'); assert.deepStrictEqual(w.calls, ['src stop', 'dst STARTED']);
});

test('start mode: running out of patience is NOT a failure: nothing is rolled back, both apps are left as they are, and a later run finishes it', async () => {
  const w = world({ startsIn: 30 }); const { r, p } = await run(w, { mode: 'start', healthTries: 3 });
  assert.strictEqual(r.status, 'pending'); assert.ok(/Nothing was rolled back/.test(r.message) && /Still/.test(r.message), r.message);
  assert.deepStrictEqual(w.calls, ['src stop', 'dst STARTED'], 'the US app is not started again and the Hyperforce app is not stopped'); assert.strictEqual(p.cutover, 'starting');
  w.startsIn = 1; // the app finishes starting on its own, later
  const again = await run(w, { p }); // the default mode now just verifies: the Hyperforce app is Running and the US app already stopped
  assert.strictEqual(again.r.status, 'exists'); assert.strictEqual(p.cutover, 'switched'); assert.deepStrictEqual(w.calls, ['src stop', 'dst STARTED'], 'and still nothing else was changed');
});

test('start mode: only a Hyperforce app the platform reports Failed is rolled back (and only if that is switched on)', async () => {
  let w = world({ failStart: true }); let x = await run(w, { mode: 'start' });
  assert.strictEqual(x.r.status, 'failed'); assert.ok(/rolled back/.test(x.r.message)); assert.deepStrictEqual(w.calls, ['src stop', 'dst STARTED', 'dst STOPPED', 'src start']); assert.strictEqual(w.src, 'STARTED'); assert.strictEqual(x.p.cutover, 'rolled-back');
  w = world({ failStart: true }); x = await run(w, { mode: 'start', autoRollback: false });
  assert.strictEqual(x.r.status, 'failed'); assert.deepStrictEqual(w.calls, ['src stop', 'dst STARTED'], 'switched off: left as it is'); assert.strictEqual(x.p.cutover, 'attention');
  w = world({ failStart: true }); x = await run(w, { mode: 'start', keepSource: true });
  assert.ok(!w.calls.includes('src stop') && !w.calls.includes('src start'), 'parallel run: the US app is never touched');
});

test('start mode: an app that is already Running is verified, not started again; a dry run shows the wait', async () => {
  let w = world({ dst: 'RUNNING' }); const x = await run(w, { mode: 'start' }); assert.strictEqual(x.r.status, 'switched'); assert.deepStrictEqual(w.calls, ['src stop']);
  w = world({}); const d = await run(w, { mode: 'start', dryRun: true, healthTries: 20 }); assert.strictEqual(d.r.status, 'would-create'); assert.ok(/wait up to/.test(d.r.message) && /only if the platform reports it Failed/.test(d.r.message)); assert.deepStrictEqual(w.calls, []);
});

test('stopped by a person (or a restart) while waiting: reported as such, nothing rolled back', async () => {
  let n = 0; const w = world({ startsIn: 50 }); const { r } = await run(w, { mode: 'start', healthTries: 40, cancelled: () => ++n > 2 });
  assert.strictEqual(r.status, 'pending'); assert.ok(/Stopped while waiting/.test(r.message) && /Nothing was rolled back/.test(r.message)); assert.deepStrictEqual(w.calls, ['src stop', 'dst STARTED']);
});

test('restart and rollback are explicit, and a slow restart is not a failure either', async () => {
  let w = world({ dst: 'NOT_RUNNING', startsIn: 2 }); let x = await run(w, { action: 'restart', healthTries: 10 }); assert.strictEqual(x.r.status, 'switched'); assert.deepStrictEqual(w.calls, ['dst STARTED']);
  w = world({ dst: 'NOT_RUNNING', startsIn: 40 }); x = await run(w, { action: 'restart', healthTries: 2 }); assert.strictEqual(x.r.status, 'pending'); assert.ok(/Nothing was changed further/.test(x.r.message));
  w = world({ src: 'UNDEPLOYED', dst: 'RUNNING' }); x = await run(w, { action: 'rollback' }); assert.strictEqual(x.r.status, 'rolled-back'); assert.deepStrictEqual(w.calls, ['dst STOPPED', 'src start']);
});

test('a connection lost halfway through a switch pauses the run and finishes the same app when the org answers', async () => {
  const w = world({ dst: 'RUNNING' }); w.down = 1; // the "stop" call gets no answer once
  const { r, job } = await run(w);
  assert.strictEqual(r.status, 'switched'); assert.ok(job.logs.some(([, m]) => /answers again|connection to the/i.test(m)), 'the log says the run waited'); assert.strictEqual(w.src, 'UNDEPLOYED');
  const gone = world({ dst: 'RUNNING' }); gone.down = 99; gone.clients.src.ping = async () => false; // never comes back
  const x = await run(gone); assert.strictEqual(x.r.status, 'failed'); assert.ok(/Check the state of this app in both regions/.test(x.r.message), x.r.message);
});

test('the mock models a slow start (MOCK_SLOW_START): STARTING for a few reads, then RUNNING', () => {
  const st = mock.state('source'); const dep = st.ch2[0]; assert.ok(dep, 'a CloudHub 2.0 deployment in the demo orgs');
  const was = dep.name; dep.name = 'slow-app';
  try {
    const path = `/amc/application-manager/api/v2/organizations/${dep.org || 'bg'}/environments/${dep.env || 'env'}/deployments/${dep.id}`;
    mock.handle('source', 'PATCH', path, {}, { application: { desiredState: 'STOPPED' } }, {});
    mock.handle('source', 'PATCH', path, {}, { application: { desiredState: 'STARTED' } }, {});
    const reads = [1, 2, 3, 4].map(() => mock.handle('source', 'GET', path, {}, undefined, {}).application.status);
    assert.deepStrictEqual(reads, ['STARTING', 'STARTING', 'RUNNING', 'RUNNING'], reads.join(','));
  } finally { dep.name = was; }
});

(async () => {
  console.log('CUTOVER  Live state decides; a slow start is not a failed start');
  let failed = 0;
  for (const [name, fn] of cases) {
    try { await fn(); console.log(`  ok    ${name}`); } catch (e) { failed++; console.log(`  FAIL  ${name}\n        ${String(e.message).split('\n')[0]}`); if (process.env.VERBOSE) console.log(e.stack); }
  }
  if (failed) { console.log('CUTOVER FAILED'); process.exit(1); }
  console.log('Cutover checks passed ✔');
  process.exit(0);
})();
