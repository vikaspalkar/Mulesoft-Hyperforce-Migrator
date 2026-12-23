'use strict';
// Connecting the two orgs, in either order: saving a side's settings (the page saves both forms when a side is tested or signed in) must leave a
// connected side connected and signed in when nothing about it changed, and must disconnect a side only when its connection really changed.
// The scan needs only the source: whether the Hyperforce org is connected makes no difference to it.
process.env.MOCK_LATENCY_MS = '0';
process.env.HM_TEST = '1';
const assert = require('assert');
const app = require('../server');
const { startServer } = require('./lib/http');

(async () => {
  const { server, call } = await startServer(app);
  const ws = app.locals.testState; // the one local workspace
  const form = (side) => { // what the page sends for a side in "Sign in with Anypoint" mode: every field it shows, secrets blank
    const c = ws.config[side];
    return { baseUrl: c.baseUrl, orgId: c.orgId, mqRegion: c.mqRegion, mavenBaseUrl: c.mavenBaseUrl, adminClientId: c.adminClientId, adminClientSecret: '', adminScopes: c.adminScopes, ...(side === 'target' ? { ownerId: c.ownerId } : {}) };
  };
  const sign = (side, org) => { // as if the person had signed in and the org had been loaded
 ws.config[side].orgId = org; ws.admin[side].begin({ mode: 'bearer', accessToken: `t-${side}`, refreshToken: null, expiresIn: null, user: { username: 'USER_1' } }); ws.status[side] = { ok: true, orgName: 'ORG', at: Date.now() }; };
  await call('PUT', '/api/config/source', { baseUrl: 'https://anypoint.mulesoft.com' });
  await call('PUT', '/api/config/target', { baseUrl: 'https://in1.platform.mulesoft.com' });
  sign('source', 'ORG_ID_SOURCE');
  // 1. the target is connected after the source: both forms are saved as the page does it, and the source stays connected and signed in
  sign('target', 'ORG_ID_TARGET');
  for (const side of ['source', 'target', 'source']) assert.strictEqual((await call('PUT', `/api/config/${side}`, form(side))).status, 200);
  assert.ok(ws.status.source && ws.status.source.ok, 'the source is still connected after both forms were saved');
  assert.ok(ws.status.target && ws.status.target.ok, 'and so is the target');
  assert.ok(ws.admin.source.usable() && ws.admin.target.usable(), 'both sign-ins are still there');
  // 2. the scan needs only the source: what the page reads to enable it says so with the target not connected (a scan itself is run in demo mode elsewhere:
  //    here the base URL is a real control plane, and a test never calls one)
  ws.status.target = null; ws.admin.target.clear();
  const st = (await call('GET', '/api/state')).json;
  assert.ok(st.status.source && st.status.source.ok && !(st.status.target && st.status.target.ok), 'the source is connected and the target is not: the Scan step is enabled by the source alone');
  // 3. a real change does disconnect that side, and only that side
  sign('target', 'ORG_ID_TARGET'); ws.status.source = { ok: true, orgName: 'ORG', at: Date.now() };
  await call('PUT', '/api/config/target', { ...form('target'), baseUrl: 'https://gb1.platform.mulesoft.com' });
  assert.strictEqual(ws.status.target, null, 'a different control plane disconnects the target'); assert.ok(!ws.admin.target.usable(), 'and signs it out');
  assert.ok(ws.status.source && ws.status.source.ok && ws.admin.source.usable(), 'the source is not touched by a change to the target');
  console.log('CONNECT  Saving settings leaves a connected side connected; a real change disconnects only that side; the scan needs only the source');
  console.log('Connect checks passed ✔');
  server.close(); process.exit(0);
})().catch((e) => { console.error('CONNECT FAILED:', e.message); process.exit(1); });
