'use strict';
// A lost connection must neither hang a run nor fail everything after it (lib/wire.js, lib/connection.js, lib/jobctx.js):
//  - a call that gets no answer ends at a deadline, and a run PAUSES, checks the org, and CONTINUES by itself with the same item;
//  - Cancel run interrupts a call that is in flight, and a stuck run is stopped by a watchdog: either way the next run can start;
//  - a run that stays offline too long stops by itself and keeps what it did.
// Demo mode: the mock's simulated network (mock.setNetwork) is up, down (nothing answers, at once) or hanging (nothing answers, ever).
process.env.MOCK_LATENCY_MS = '15';
process.env.HM_REQUEST_TIMEOUT_MS = '150'; // a hung call is lost after this long (60 s for real)
process.env.HM_NET_RETRY_MS = '10';
process.env.HM_NET_PROBE_MS = '60';
process.env.HM_NET_OFFLINE_MS = '60000';
process.env.HM_STALL_MS = '800'; // read when the server starts
const assert = require('assert');
const app = require('../server');
const mock = require('../lib/mock');
const { startServer, sleep } = require('./lib/http');
const { connectionGate, whenConnected } = require('../lib/connection');
const { runInJob } = require('../lib/jobctx');

const cases = [];
const test = (name, fn) => cases.push([name, fn]);

(async () => {
  const { server, call } = await startServer(app);
  const until = async (fn, label, ms = 10000) => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error(`timeout waiting for: ${label}`); await sleep(25); } };
  const job = async (id) => (await call('GET', `/api/jobs/${id}`)).json;
  const fresh = async () => { // demo orgs, scan, and what to migrate: business groups, environments and teams (quick, and they depend on each other)
    mock.setNetwork('source', 'up'); mock.setNetwork('target', 'up');
    await call('POST', '/api/demo', { on: true, authMode: 'service' });
    await call('POST', '/api/test/source'); await call('POST', '/api/test/target');
    const scan = await call('POST', '/api/inventory'); await until(async () => (await job(scan.json.jobId)).status !== 'running', 'scan');
    const items = (await call('GET', '/api/inventory')).json.items;
    return items.filter((i) => ['businessGroup', 'environment', 'team'].includes(i.type) && i.support !== 'advisory').map((i) => i.id);
  };
  const start = async (ids, dryRun = false) => { const r = await call('POST', '/api/migrate', { ids, dryRun }); assert.strictEqual(r.status, 200, JSON.stringify(r.json)); return r.json.jobId; };
  const paused = async (id) => { const j = await job(id); return j.pause && j.pause.reason === 'network' ? j : null; };
  const ends = async (id, label = 'the run ends') => until(async () => { const j = await job(id); return j.status !== 'running' ? j : null; }, label, 15000);

  test('the network goes down in the middle of a run: it pauses, the same item continues when the org answers, nothing is marked failed', async () => {
    const ids = await fresh(); const id = await start(ids);
    await until(async () => (await job(id)).done >= 4, 'some items done');
    mock.setNetwork('target', 'down');
    const p = await until(() => paused(id), 'the run pauses for the connection');
    assert.strictEqual(p.status, 'running'); assert.strictEqual(p.pause.side, 'target'); assert.ok(p.pause.limitAt > Date.now(), 'it says when it gives up');
    assert.strictEqual((await call('POST', '/api/migrate', { ids, dryRun: true })).status, 409, 'nothing else starts meanwhile');
    await until(async () => (await paused(id)).pause.attempts >= 2, 'it checks again and again', 5000);
    const doneWhilePaused = (await job(id)).done; await sleep(200); assert.strictEqual((await job(id)).done, doneWhilePaused, 'and does not go on without the org');
    mock.setNetwork('target', 'up');
    const j = await ends(id); assert.strictEqual(j.status, 'done'); assert.strictEqual(j.pause, null);
    assert.ok(j.results.length === j.total && j.total >= ids.length, `every item has a result (${j.results.length} of ${j.total})`);
    assert.deepStrictEqual(j.results.filter((r) => r.status === 'failed' || r.status === 'skipped').map((r) => r.message), [], 'no item failed or was skipped because of the lost connection');
    assert.ok(j.logs.some((l) => /connection to the Hyperforce region org was lost/.test(l.msg)) && j.logs.some((l) => /answers again/.test(l.msg)), 'the log says what happened');
    assert.strictEqual((await call('POST', '/api/migrate', { ids, dryRun: true })).status, 200, 'and the next run can start');
  });

  test('a connection that hangs (nothing ever answers) ends at the deadline and is handled the same way', async () => {
    const ids = await fresh(); const id = await start(ids);
    await until(async () => (await job(id)).done >= 3, 'some items done');
    const t0 = Date.now(); mock.setNetwork('target', 'hang');
    await until(() => paused(id), 'the run pauses after the deadline and its retries');
    assert.ok(Date.now() - t0 < 4000, `a few seconds, not minutes (${Date.now() - t0} ms)`);
    mock.setNetwork('target', 'up');
    const j = await ends(id); assert.strictEqual(j.status, 'done'); assert.strictEqual(j.results.filter((r) => r.status === 'failed').length, 0);
  });

  test('"Check now" does not wait for the next check, "Skip this item" moves on, and a stop keeps what was done', async () => {
    process.env.HM_NET_PROBE_MS = '60000'; // nothing happens by itself in this test
    try {
      const ids = await fresh(); let id = await start(ids);
      await until(async () => (await job(id)).done >= 3, 'some items done'); mock.setNetwork('target', 'down');
      await until(() => paused(id), 'paused');
      mock.setNetwork('target', 'up');
      const t0 = Date.now(); assert.strictEqual((await call('POST', `/api/jobs/${id}/continue`, { action: 'recheck' })).status, 200);
      const j = await ends(id, 'it continues at once'); assert.ok(Date.now() - t0 < 5000, 'without waiting a minute'); assert.strictEqual(j.status, 'done'); assert.strictEqual(j.results.filter((r) => r.status === 'failed').length, 0);
      // skip
      ids.length = Math.min(ids.length, 12); id = await start(await fresh()); await until(async () => (await job(id)).done >= 3, 'some items done'); mock.setNetwork('target', 'down');
      const first = await until(() => paused(id), 'paused again');
      await call('POST', `/api/jobs/${id}/continue`, { action: 'continue' });
      const second = await until(async () => { const p = await paused(id); return p && p.pause.since !== first.pause.since ? p : null; }, 'it moves to the next item, which is also unreachable');
      assert.ok(second.results.some((r) => /skipped while the connection was down/.test(r.message)), 'the skipped item says so');
      // stop
      await call('POST', `/api/jobs/${id}/continue`, { action: 'stop' });
      const end = await ends(id); assert.strictEqual(end.status, 'done');
      assert.ok(end.results.some((r) => r.status === 'skipped' && /connection to the org was lost/.test(r.message)) && end.results.length === end.total, 'the rest is reported as skipped, with the reason');
      assert.strictEqual((await call('POST', '/api/migrate', { ids: [(await call('GET', '/api/inventory')).json.items[0].id], dryRun: true })).status, 200, 'and a new run can start');
    } finally { process.env.HM_NET_PROBE_MS = '60'; mock.setNetwork('target', 'up'); }
  });

  test('a run that stays offline too long stops by itself and keeps what it did', async () => {
    process.env.HM_NET_OFFLINE_MS = '400';
    try {
      const ids = await fresh(); const id = await start(ids);
      await until(async () => (await job(id)).done >= 3, 'some items done'); mock.setNetwork('target', 'down');
      const j = await ends(id, 'the run gives up');
      assert.strictEqual(j.status, 'done'); assert.ok(j.logs.some((l) => /did not answer for/.test(l.msg) && /was stopped/.test(l.msg)), 'it says why');
      assert.ok(j.results.length === j.total && j.results.some((r) => /connection to the org was lost/.test(r.message)), 'every item has a result; the rest were skipped, not failed one by one after a 30 minute wait');
      assert.ok(j.results.slice(0, 3).every((r) => r.status !== 'failed' && r.status !== 'skipped'), 'what was done before is kept');
      mock.setNetwork('target', 'up'); const again = await ends(await start(ids), 'a new run');
      assert.strictEqual(again.results.filter((r) => r.status === 'failed' || r.status === 'skipped').length, 0, 'run again and it finishes; what was done is reported as existing'); assert.ok(again.results.some((r) => r.status === 'exists'));
    } finally { process.env.HM_NET_OFFLINE_MS = '60000'; mock.setNetwork('target', 'up'); }
  });

  test('Cancel run interrupts a call that is in flight (not only the next item) and frees the slot at once', async () => {
    process.env.HM_REQUEST_TIMEOUT_MS = '60000'; // a hung call would otherwise wait a minute
    try {
      const ids = await fresh(); const id = await start(ids);
      await until(async () => (await job(id)).done >= 3, 'some items done'); mock.setNetwork('target', 'hang'); await sleep(150);
      assert.strictEqual((await job(id)).status, 'running', 'stuck in a call that never answers');
      const t0 = Date.now(); assert.strictEqual((await call('POST', `/api/jobs/${id}/cancel`)).status, 200);
      const j = await ends(id, 'cancelled'); assert.ok(Date.now() - t0 < 2000, `ended at once (${Date.now() - t0} ms), not after the minute`);
      assert.strictEqual(j.status, 'cancelled'); assert.strictEqual(j.cancelReason, 'user'); assert.ok(j.logs.some((l) => /Stopped by you/.test(l.msg)));
      assert.ok(!j.results.some((r) => r.status === 'failed'), 'the item that was in flight is neither done nor failed');
      assert.strictEqual((await call('POST', `/api/jobs/${id}/cancel`)).status, 409, 'a run that has ended cannot be cancelled again');
      mock.setNetwork('target', 'up'); assert.strictEqual((await call('POST', '/api/migrate', { ids, dryRun: true })).status, 200, 'the next run starts');
      assert.strictEqual((await call('POST', '/api/jobs/nope/cancel')).status, 404);
    } finally { process.env.HM_REQUEST_TIMEOUT_MS = '150'; mock.setNetwork('target', 'up'); }
  });

  test('a run that is paused for the connection can be cancelled too', async () => {
    const ids = await fresh(); const id = await start(ids);
    await until(async () => (await job(id)).done >= 3, 'some items done'); mock.setNetwork('target', 'down');
    await until(() => paused(id), 'paused');
    await call('POST', `/api/jobs/${id}/cancel`); const j = await ends(id); assert.strictEqual(j.status, 'cancelled'); assert.strictEqual(j.pause, null);
    mock.setNetwork('target', 'up');
  });

  test('a run in which nothing happens (a call that never answers, a deadline that never comes) is stopped by the watchdog', async () => {
    process.env.HM_REQUEST_TIMEOUT_MS = '600000';
    try {
      const ids = await fresh(); const id = await start(ids);
      await until(async () => (await job(id)).done >= 3, 'some items done'); mock.setNetwork('target', 'hang');
      const j = await ends(id, 'the watchdog stops it'); // HM_STALL_MS is 0.8 s; the watchdog looks every second
      assert.strictEqual(j.status, 'cancelled'); assert.strictEqual(j.cancelReason, 'stalled'); assert.ok(j.logs.some((l) => /nothing happened for a long time/.test(l.msg)));
      mock.setNetwork('target', 'up'); assert.strictEqual((await call('POST', '/api/migrate', { ids, dryRun: true })).status, 200, 'the slot is free');
    } finally { process.env.HM_REQUEST_TIMEOUT_MS = '150'; mock.setNetwork('target', 'up'); }
  });

  test('a sign-in that cannot refresh because there is no connection is not an expired sign-in', async () => {
    const { AdminSession } = require('../lib/auth/session');
    const { networkError } = require('../lib/errors');
    const s = new AdminSession('target');
    s.begin({ mode: 'oauth', accessToken: 'access-1', refreshToken: 'refresh-1', expiresIn: 1, user: { username: 'u' }, refreshFn: async () => { throw networkError('no answer', 'target'); } });
    await sleep(1100);
    await assert.rejects(s.token('op', true), (e) => e.network === true, 'the run is told there is no connection');
    assert.notStrictEqual(s.status, 'expired', 'the sign-in is still good');
  });

  test('whenConnected and connectionGate on their own: resume, skip, stop, give up, cancel', async () => {
    const mkJob = () => { const j = { logs: [], cancelled: false, pause: null, abort: new AbortController(), log(l, m) { this.logs.push([l, m]); } }; return j; };
    let up = false; const clients = { source: { ping: async () => up }, target: { ping: async () => up } };
    const cfg = { probeMs: 20, offlineMs: 400 };
    const fails = (n) => { let c = 0; return async () => { if (c++ < n) throw Object.assign(new Error('no answer'), { network: true, side: 'target' }); return 'done'; }; };
    // resume when it answers
    let j = mkJob(); setTimeout(() => { up = true; }, 80);
    assert.deepStrictEqual(await whenConnected(j, clients, fails(1), cfg), { value: 'done' }); assert.strictEqual(j.pause, null); up = false;
    // skip, stop
    j = mkJob(); const p1 = whenConnected(j, clients, fails(5), cfg); await until(() => j.pause && j.pause.resolve, 'paused'); j.pause.resolve('continue');
    assert.strictEqual((await p1).action, 'skip');
    j = mkJob(); const p2 = whenConnected(j, clients, fails(5), cfg); await until(() => j.pause && j.pause.resolve, 'paused'); j.pause.resolve('stop');
    assert.strictEqual((await p2).action, 'stop');
    // give up
    j = mkJob(); assert.strictEqual((await whenConnected(j, clients, fails(5), cfg)).action, 'giveup'); assert.ok(j.logs.some(([l, m]) => l === 'error' && /did not answer/.test(m)));
    // an error that is not about the network passes straight through, and so does a cancel
    await assert.rejects(whenConnected(mkJob(), clients, async () => { throw new Error('boom'); }, cfg), /boom/);
    await assert.rejects(whenConnected(mkJob(), clients, async () => { throw Object.assign(new Error('x'), { cancelled: true }); }, cfg), (e) => e.cancelled);
    j = mkJob(); const g = connectionGate(j, Object.assign(new Error('no answer'), { network: true, side: 'source' }), clients, { probeMs: 20, offlineMs: 5000 }); await until(() => j.pause, 'paused'); assert.strictEqual(j.pause.side, 'source');
    j.cancelled = true; j.pause.resolve('stop'); assert.strictEqual(await g, 'stop');
    void runInJob;
  });

  console.log('NETLOSS  A lost connection: deadlines, pause and resume, cancel, watchdog');
  let failed = 0;
  for (const [name, fn] of cases) {
    try { await fn(); console.log(`  ok    ${name}`); } catch (e) { failed++; console.log(`  FAIL  ${name}\n        ${String(e.message).split('\n')[0]}`); if (process.env.VERBOSE) console.log(e.stack); }
  }
  server.close();
  if (failed) { console.log('NETLOSS FAILED'); process.exit(1); }
  console.log('Connection-loss checks passed ✔');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
