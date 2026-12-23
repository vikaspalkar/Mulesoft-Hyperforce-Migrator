'use strict';
// Runs every test/contract/*.test.js in its own Node process, so MOCK_* env vars set by one rule
// never leak into another. Exits non-zero if any rule fails.
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const dir = __dirname;
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.test.js')).sort();
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('MOCK_')));
let failed = 0;
for (const f of files) {
  const r = spawnSync(process.execPath, [path.join(dir, f)], { env, encoding: 'utf8' });
  process.stdout.write(r.stdout);
  if (r.status !== 0) { failed++; if (r.stderr) process.stdout.write(r.stderr); }
}
console.log(`\ncontract: ${files.length - failed} of ${files.length} rule files passed`);
if (failed) { console.log('CONTRACT FAILED'); process.exit(1); }
console.log('Contract checks passed ✔');
