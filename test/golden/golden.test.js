'use strict';
// Golden snapshots of the generated scripts: the Anypoint CLI redeploy script and the runtime registration kits.
// The snapshots are the user-facing samples docs/sample-redeploy.sh and docs/sample-runtime-kits.sh (one copy each).
// Regenerates both in demo mode, normalises timestamps, compares with the samples, and fails if any demo secret
// value appears.
//   npm run test:golden      compare
//   npm run golden:update    rewrite docs/sample-*.sh from the current code
process.env.MOCK_LATENCY_MS = '0';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const engine = require('../../lib/engine');
const app = require('../../server');
const { startServer } = require('../lib/http');

engine.idmapStore.save = () => {}; // never write data/idmap.json from this test

const UPDATE = process.argv.includes('--update') || process.env.UPDATE_GOLDEN === '1';
const ROOT = path.join(__dirname, '..', '..');
const SNAP = { redeploy: path.join(ROOT, 'docs', 'sample-redeploy.sh'), kits: path.join(ROOT, 'docs', 'sample-runtime-kits.sh') };
// Values the demo flow feeds in as secrets, plus the shapes of demo tokens and secrets from lib/mock.js.
const DEMO_SECRETS = ['S3cr3t-DB-value', 'smtp-secret', 'hf-env-client'];
const DEMO_SECRET_SHAPES = /demo-hybrid-token|demo-activation|demo-secret|hf-ca-secret/;
const normalise = (s) => s.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, '<timestamp>');

async function generate() {
  const { server, base, call, waitJob } = await startServer(app);
  try {
    await call('POST', '/api/demo', { on: true });
    assert.ok((await call('POST', '/api/test/source')).json.ok, 'source connects');
    assert.ok((await call('POST', '/api/test/target')).json.ok, 'target connects');
    let r = await call('POST', '/api/inventory'); assert.strictEqual((await waitJob(r.json.jobId)).status, 'done');
    const items = (await call('GET', '/api/inventory')).json.items;
    r = await call('POST', '/api/migrate', { ids: items.map((i) => i.id), dryRun: false }); await waitJob(r.json.jobId);
    const kits = await (await fetch(`${base}/api/kits`)).text();

    const plans = (await call('POST', '/api/redeploy/prepare')).json.plans;
    const P = (n) => plans.find((p) => p.name === n);
    await call('PUT', `/api/redeploy/plans/${encodeURIComponent(P('customer-sapi').id)}`, { targetId: 'ps-hf-prod', secrets: { 'db.password': DEMO_SECRETS[0], 'anypoint.platform.client_id': DEMO_SECRETS[2] } });
    await call('PUT', `/api/redeploy/plans/${encodeURIComponent(P('notify-sapi').id)}`, { targetId: 'ps-hf-nonprod', start: true, secrets: { 'smtp.password': DEMO_SECRETS[1] } });
    await fetch(`${base}/api/redeploy/plans/${encodeURIComponent(P('order-papi').id)}/artifact?name=order-papi-2.4.0-mule-application.jar`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: Buffer.from('PK\u0003\u0004demo-jar') });
    await call('PUT', `/api/redeploy/plans/${encodeURIComponent(P('order-papi').id)}`, { targetId: 'ps-hf-prod' });
    const redeploy = await (await fetch(`${base}/api/redeploy/script`)).text();
    return { redeploy: normalise(redeploy), kits: normalise(kits) };
  } finally { server.close(); }
}

(async () => {
  const out = await generate();
  let failed = 0;
  const check = (name, fn) => { try { fn(); console.log(`  ok    ${name}`); } catch (e) { failed++; console.log(`  FAIL  ${name}\n        ${e.message.split('\n')[0]}`); } };
  console.log('GOLDEN  Generated scripts');
  for (const k of Object.keys(SNAP)) {
    check(`${k}: no demo secret values`, () => {
      for (const s of DEMO_SECRETS) assert.ok(!out[k].includes(s), `${k} contains a secret value fed in by the demo flow`);
      assert.ok(!DEMO_SECRET_SHAPES.test(out[k]), `${k} contains a demo token or secret`);
    });
  }
  if (UPDATE) {
    for (const k of Object.keys(SNAP)) fs.writeFileSync(SNAP[k], out[k]);
    console.log('  updated docs/sample-*.sh');
  } else {
    for (const k of Object.keys(SNAP)) {
      check(`${k}: matches docs/${path.basename(SNAP[k])}`, () => {
        assert.ok(fs.existsSync(SNAP[k]), 'snapshot missing: run npm run golden:update');
        const want = fs.readFileSync(SNAP[k], 'utf8');
        if (want !== out[k]) {
          const a = want.split('\n'); const b = out[k].split('\n');
          const i = a.findIndex((l, n) => l !== b[n]);
          throw new Error(`differs at line ${i + 1}: expected ${JSON.stringify(a[i])}, got ${JSON.stringify(b[i])}. If the change is intended, run npm run golden:update`);
        }
      });
    }
  }
  if (failed) { console.log('GOLDEN FAILED'); process.exit(1); }
  console.log('Golden checks passed ✔');
  process.exit(0);
})().catch((e) => { console.error('GOLDEN FAILED:', e.message); process.exit(1); });
