'use strict';
// The control planes offered on the Connect page (lib/regions.js): every entry is a plain https host that a hosted server's default allowlist accepts, none
// is listed twice, the page gets them with the capabilities, and the one place a region is named is that file (README and docs stay free of region names).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { REGIONS, regionsFor } = require('../lib/regions');
const { createGuard } = require('../lib/outbound');
const app = require('../server');
const { startServer } = require('./lib/http');

(async () => {
  const guard = createGuard({ allowed: ['mulesoft.com'] }); // what a hosted server allows unless the operator extends it
  assert.ok(REGIONS.length >= 8);
  assert.strictEqual(new Set(REGIONS.map((r) => r.id)).size, REGIONS.length, 'ids are unique'); assert.strictEqual(new Set(REGIONS.map((r) => r.host)).size, REGIONS.length, 'hosts are unique');
  for (const r of REGIONS) {
    assert.ok(/^[a-z0-9.-]+$/.test(r.host) && !/\//.test(r.host), `a bare host: ${r.host}`);
    assert.doesNotThrow(() => guard.assertControlPlane(`https://${r.host}`), `${r.label} is accepted by the default allowlist`);
    assert.ok(['source', 'target'].includes(r.side));
  }
  assert.deepStrictEqual(regionsFor('source').map((r) => r.id), ['us', 'eu']);
  assert.deepStrictEqual(regionsFor('target').map((r) => r.id), ['ca', 'gb', 'jp', 'in', 'au', 'gov']);
  assert.ok(regionsFor('target').every((r) => /^https:\/\/[a-z0-9.-]+$/.test(r.url)), 'urls are https origins with no path');
  assert.strictEqual(regionsFor('target').find((r) => r.id === 'gb').url, 'https://gb1.platform.mulesoft.com', 'the United Kingdom host is gb1');
  const { server, call } = await startServer(app);
  const caps = (await call('GET', '/api/capabilities')).json;
  assert.deepStrictEqual(caps.regions, { source: regionsFor('source'), target: regionsFor('target') }, 'the page gets the list with the capabilities');
  server.close();
  // A region is named in lib/regions.js and nowhere in prose
  const names = REGIONS.filter((r) => r.side === 'target').map((r) => r.label).filter((l) => l !== 'Government Cloud Plus');
  const root = path.join(__dirname, '..');
  for (const f of ['README.md', 'public/index.html', 'lib/capabilities.js', 'lib/howto.js']) {
    const text = fs.readFileSync(path.join(root, f), 'utf8');
    for (const n of names) assert.ok(!new RegExp(`\\b${n}\\b`).test(text), `${f} does not name a region (${n}): it says "the Hyperforce region"`);
  }
  console.log('REGIONS  The control plane list: plain https hosts, allowlisted, unique, served to the page, named only in lib/regions.js');
  console.log('Regions checks passed ✔');
  process.exit(0);
})().catch((e) => { console.error('REGIONS FAILED:', e.message); process.exit(1); });
