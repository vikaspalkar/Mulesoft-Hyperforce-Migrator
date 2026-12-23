'use strict';
// PR-030 (hypothesis). Real error (cross-org run, 2026-11-16, a custom Mule connector): Exchange 400 INVALID_FILE_IDENTIFIER_ERROR "Invalid form-data
// field's name. The fields that have an attached file must respect the following convention: files.classifier.packaging or files.packaging. The file
// identifier 'files.extension-model-4.1.1.json' is not valid" (files sent: extension-model-4.1.1.json, mule-plugin.jar; no other fields).
// The source lists a file whose classifier carries the Mule version it was modelled for. With a dot in the classifier the field name can't be told from
// classifier.packaging. Fix: that file is derived by Exchange from the jar, so it is not sent (like the fat-* packages): the jar and the POM are.
// Confirm with a sandbox run; retire the rule if Exchange needs the file.
const { assert, mock, setup, migrate, spy, rejected, part, exchangePost, contract } = require('./helpers');

const CONNECTOR = { groupId: 'bg-fin', assetId: 'plm-app-connector', version: '1.0.2', type: 'extension', name: 'PLM custom connector' };
const ID = 'asset:bg-fin:plm-app-connector:1.0.2';
const seed = (src) => { src.assets.push({ ...CONNECTOR }); };

contract('PR-030', 'A file whose classifier has a dot cannot be named in a form field: Exchange derives it, so it is not sent', [
  ['old: the extension model sent as files.extension-model-4.1.1.json is refused', async () => {
    await setup({ seed });
    await rejected(() => exchangePost(mock.DST_ROOT, 'plm-app-connector', '1.0.2', { 'files.extension-model-4.1.1.json': part('{}', 'extension-model-4.1.1.json'), 'files.mule-plugin.jar': part('PK', 'mule-plugin.jar'), 'files.pom.xml': part('<project/>', 'pom.xml') }),
      { status: 400, match: /INVALID_FILE_IDENTIFIER_ERROR[\s\S]*files\.extension-model-4\.1\.1\.json/ });
  }],
  ['old: a classifier without a dot is a valid field name', async () => {
    await setup({ seed });
    await exchangePost(mock.DST_ROOT, 'plm-app-connector', '1.0.2', { 'files.mule-plugin.jar': part('PK', 'mule-plugin.jar'), 'files.pom.xml': part('<project/>', 'pom.xml') });
  }],
  ['current: the connector is published with its jar and POM, and the derived file is left for Exchange', async () => {
    const env = await setup({ seed });
    assert.ok(env.inventory.items.some((i) => i.id === ID), 'the connector is in the scan');
    let res;
    const calls = await spy(async () => { res = await migrate(env, [ID]); });
    const r = res.byId(ID);
    assert.strictEqual(r.status, 'created', r.message);
    const post = calls.find((c) => c.side === 'target' && c.method === 'POST' && c.path.endsWith('/plm-app-connector/1.0.2'));
    const files = Object.keys(post.body).filter((k) => k.startsWith('files.'));
    assert.deepStrictEqual(files.sort(), ['files.mule-plugin.jar', 'files.pom.xml'], 'no file with a dotted classifier is sent');
  }],
  ['current: when Exchange does refuse something, the message carries what the source listed and why a file was not sent', async () => {
    const env = await setup({ seed });
    const orig = mock.handle; // Exchange refuses this publication for another reason
    mock.handle = (side, method, path, ...rest) => { if (side === 'target' && method === 'POST' && /plm-app-connector/.test(path)) { const e = new Error('x'); e.status = 400; e.body = '{"status":400,"code":"SOMETHING_ELSE","message":"Refused"}'; throw Object.assign(e, { name: 'ApiError' }); } return orig(side, method, path, ...rest); };
    let res;
    try { res = await migrate(env, [ID]); } finally { mock.handle = orig; }
    const r = res.byId(ID);
    assert.strictEqual(r.status, 'failed');
    assert.ok(/Source files listed: .*extension-model-4\.1\.1\.json \[derived\]/.test(r.message), r.message);
  }],
]);
