'use strict';
// PR-014. Real error (2026-11-09): Exchange asset failed with "Download failed (404) for …/assets/…/<version>/icon/png".
// Cause: the asset's file list includes its icon, whose download URL can 404; the icon isn't needed to publish.
// Fix: icon files are not downloaded.
const { assert, setup, migrate, spy, rejected, contract } = require('./helpers');

const ASSET = 'asset:bg-retail:order-api-spec:2.4.0';

contract('PR-014', 'Asset icons are not downloaded, so a 404 icon does not fail the asset', [
  ['old: downloading the icon listed in the asset detail fails with 404', async () => {
    const env = await setup();
    const detail = await env.src.request('GET', '/exchange/api/v2/assets/bg-retail/order-api-spec/2.4.0');
    const icon = detail.files.find((f) => f.classifier === 'icon');
    assert.ok(icon, 'the asset lists an icon file');
    await rejected(() => env.src.download(icon.downloadURL), { status: 404, match: /Download failed \(404\)/ });
  }],
  ['current: the asset is published without touching the icon', async () => {
    const env = await setup();
    let res;
    const calls = await spy(async () => { res = await migrate(env, [ASSET]); });
    assert.strictEqual(res.byId(ASSET).status, 'created', res.byId(ASSET).message);
    assert.ok(!calls.some((c) => c.fn === 'download' && /\/icon\//.test(c.path)), 'icon not downloaded');
  }],
]);
