'use strict';
// PR-033 (hypothesis). Real finding (2026-11-18, a scan of an org with Runtime Fabric apps): the apps showed up under "CloudHub 2.0 apps", not under Runtime
// Fabric applications. A sample from the Runtime Manager page's own API shows why: an RTF app's target is { type: "MC", subtype: "runtime-fabric", provider: "MC",
// id: <the fabric's UUID>, name, status: "DISCONNECTED" }: the provider is "MC" as for CloudHub 2.0, and nothing in the text says RTF, so the scan's guess
// (provider or target id containing RTF) never fired. Fix: an app is an RTF app if its target says runtime-fabric, or its target is one of the fabrics the scan
// found; its target's name and status are shown (a fabric can be DISCONNECTED while the app is not running).
// Unconfirmed: whether the Application Manager list carries `subtype` as the page's API does (OQ-014); the fabric match works without it.
const { assert, setup, contract } = require('./helpers');

const FAB = '2f1d6a3c-9b7e-4c58-a0d1-6e3b5c7f9a11';
const dep = (id, name, target, status = 'NOT_RUNNING') => ({ env: 'bg-fin-prod-env', org: 'bg-fin', id, name, status: 'APPLIED', target, application: { ref: { groupId: 'bg-fin', artifactId: name, version: '1.0.0', packaging: 'jar' }, vCores: 0.2, status, configuration: {}, integrations: {} } });
const seed = (src) => {
  src.fabrics.push({ org: 'bg-fin', id: FAB, name: 'rtf-eks-demo', status: 'DISCONNECTED', version: '2.4.0', vendor: 'eks' });
  const e = src.ch2[0].env; // an environment of bg-fin that exists in the demo orgs
  src.ch2.push(
    { ...dep('d-a', 'rtf-by-fabric-id', { provider: 'MC', targetId: FAB, name: 'rtf-eks-demo', status: 'DISCONNECTED' }), env: e },
    { ...dep('d-b', 'rtf-by-subtype', { type: 'MC', subtype: 'runtime-fabric', provider: 'MC', targetId: '00000000-0000-4000-8000-000000000000', name: 'another-fabric', status: 'CONNECTED' }), env: e },
    { ...dep('d-c', 'plain-cloudhub2', { provider: 'MC', targetId: 'ps-0000-demo' }, 'RUNNING'), env: e },
  );
};
const typeOf = (env, name) => (env.inventory.items.find((i) => i.name === name) || {}).type;

contract('PR-033', 'A Runtime Fabric app is told by its target (a fabric the scan found, or a runtime-fabric subtype), not by the word RTF', [
  ['old: the provider is MC for an RTF app as well, so the text guess had nothing to match', async () => {
    const MC = /RTF|RF/i; // what the scan looked for in the provider
    assert.ok(!MC.test('MC'), 'provider "MC" does not say RTF');
    assert.ok(!/fabric|rtf/i.test(FAB), 'and a UUID target id does not either');
  }],
  ['current: an app whose target is a fabric the scan found is a Runtime Fabric app, with the fabric\'s status', async () => {
    const env = await setup({ seed });
    assert.strictEqual(typeOf(env, 'rtf-by-fabric-id'), 'rtfApp');
    const it = env.inventory.items.find((i) => i.name === 'rtf-by-fabric-id');
    assert.ok(/^rtfApp:/.test(it.id), `the id follows the type: ${it.id}`);
    assert.ok(/NOT_RUNNING/.test(it.summary) && /fabric DISCONNECTED/.test(it.summary), `the app's status and the fabric's: ${it.summary}`);
    assert.strictEqual(it.support, 'advisory'); assert.ok(it.note && /Runtime Fabric/.test(it.note));
  }],
  ['current: a runtime-fabric subtype is enough, even for a fabric the scan did not list', async () => {
    const env = await setup({ seed });
    assert.strictEqual(typeOf(env, 'rtf-by-subtype'), 'rtfApp');
  }],
  ['current: a CloudHub 2.0 app stays a CloudHub 2.0 app, and the demo\'s own RTF app is still an RTF app', async () => {
    const env = await setup({ seed });
    assert.strictEqual(typeOf(env, 'plain-cloudhub2'), 'ch2App');
    assert.strictEqual(typeOf(env, 'payments-rtf-eapi'), 'rtfApp', 'the demo org\'s RTF app reports provider MC and its fabric\'s UUID: no text says RTF');
    assert.strictEqual(new Set(env.inventory.items.map((i) => i.id)).size, env.inventory.items.length, 'ids are unique');
  }],
]);
