'use strict';
// Shared helpers for tests that drive the app over HTTP in demo mode (test/smoke.js, test/golden/).
// Extracted from test/smoke.js without changing behaviour.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Start the Express app on a random localhost port and return small HTTP helpers bound to it. */
async function startServer(app) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, url, body) => {
    const res = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, json };
  };
  // onPause(pause) is called once per pause (PR-012 scope check) and returns the decision: recheck | continue | stop
  const waitJob = async (id, onPause) => {
    let seen = null;
    for (let i = 0; i < 200; i++) {
      const { json } = await call('GET', `/api/jobs/${id}`);
      if (json.status !== 'running') return json;
      if (json.pause && onPause && json.pause.since !== seen) { seen = json.pause.since; await call('POST', `/api/jobs/${id}/continue`, { action: await onPause(json.pause) }); }
      await sleep(50);
    }
    throw new Error('job timeout');
  };
  // PR-020: the demo admin sign-in, the way a browser does it: start, open the authorize URL (the demo consent page
  // redirects to /oauth/callback/<side>, which exchanges the code), then read the session from /api/state.
  const signInAdmin = async (side = 'target', { loginHint } = {}) => {
    const r = await call('POST', `/api/auth/${side}/start`);
    if (r.status !== 200) throw new Error(`sign-in start failed: ${JSON.stringify(r.json)}`);
    const url = new URL(r.json.authorizeUrl); if (loginHint) url.searchParams.set('login_hint', loginHint);
    const page = await fetch(url, { redirect: 'follow' });
    const html = await page.text();
    const st = (await call('GET', '/api/state')).json;
    return { status: page.status, html, admin: st.admin[side], authorizeUrl: r.json.authorizeUrl };
  };
  return { server, base, call, waitJob, signInAdmin };
}

/** Count job results by status, e.g. { created: 3, skipped: 1 }. */
const sum = (j) => j.results.reduce((a, x) => ((a[x.status] = (a[x.status] || 0) + 1), a), {});

module.exports = { sleep, startServer, sum };
