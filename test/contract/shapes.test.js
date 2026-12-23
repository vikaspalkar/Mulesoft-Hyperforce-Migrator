'use strict';
// Real response shapes (test/fixtures/real-shapes/) versus what lib/mock.js returns.
// Both must have every field the code reads; extra real fields missing from the mock are printed as drift.
const fs = require('fs');
const path = require('path');
const JSZip = require('jszip');
const { assert, setup, contract } = require('./helpers');

const FIX = path.join(__dirname, '..', 'fixtures', 'real-shapes');
const fixture = (f) => JSON.parse(fs.readFileSync(path.join(FIX, f), 'utf8'));
const hasAll = (obj, keys, what) => { for (const k of keys) assert.ok(obj && Object.prototype.hasOwnProperty.call(obj, k), `${what} is missing "${k}"`); };
const drift = (real, mocked, what) => {
  const missing = Object.keys(real).filter((k) => !(k in (mocked || {})));
  if (missing.length) console.log(`        drift: mock ${what} lacks ${missing.join(', ')} (present in the real shape)`);
};

contract('SHAPES', 'Mock responses match the sanitised real shapes', [
  ['policies: { total, policies } with the fields the migrator reads', async () => {
    const env = await setup();
    const real = fixture('apim-policies.json');
    const mocked = await env.src.request('GET', '/apimanager/api/v1/organizations/bg-retail/environments/bg-retail-prod/apis/1002/policies');
    for (const [o, what] of [[real, 'fixture'], [mocked, 'mock']]) {
      hasAll(o, ['total', 'policies'], what);
      assert.ok(Array.isArray(o.policies), `${what}.policies is an array`);
      for (const p of o.policies) {
        hasAll(p, ['order', 'policyTemplateId', 'configurationData', 'pointcutData'], `${what} policy`);
        // asset coordinates at the top level or under `template` (the real run used `template`)
        hasAll(p.template || p, ['groupId', 'assetId', 'assetVersion'], `${what} policy coordinates`);
      }
    }
    drift(real.policies[0], mocked.policies[0], 'policy');
  }],
  ['API instance detail: endpoint object with the fields the migrator copies', async () => {
    const env = await setup();
    const real = fixture('apim-api-instance.json');
    const mocked = await env.src.request('GET', '/apimanager/api/v1/organizations/bg-retail/environments/bg-retail-prod/apis/1002');
    for (const [o, what] of [[real, 'fixture'], [mocked, 'mock']]) {
      hasAll(o, ['id', 'instanceLabel', 'technology', 'endpoint'], what);
      hasAll(o.endpoint, ['type', 'uri', 'deploymentType'], `${what}.endpoint`);
    }
    hasAll(real.endpoint, ['proxyUri'], 'fixture.endpoint');
    drift(real.endpoint, mocked.endpoint, 'endpoint');
  }],
  ['exchange.json: the mock package declares exactly the real keys, including organizationId', async () => {
    const env = await setup();
    const real = fixture('exchange-json-with-organizationId.json');
    const zip = await JSZip.loadAsync(await env.src.download('mock://exchange/bg-fin/lending_mockapis/1.0.8/oas.zip'));
    const mocked = JSON.parse(await zip.file('exchange.json').async('string'));
    assert.deepStrictEqual(Object.keys(mocked).sort(), Object.keys(real).sort());
  }],
]);
