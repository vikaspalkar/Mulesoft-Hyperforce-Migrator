'use strict';
// PR-003. Real error: Exchange "fetch failed" because files were downloaded through externalLink.
// Fix: download through downloadURL; describe the real network cause.
const { assert, setup, spy, rejected, contract } = require('./helpers');
const { collectSource } = require('../../lib/exchange');

contract('PR-003', 'Exchange files are downloaded through downloadURL, not externalLink', [
  ['old: downloading an asset file through externalLink fails', async () => {
    const env = await setup();
    const detail = await env.src.request('GET', '/exchange/api/v2/assets/bg-retail/customer-types-fragment/1.0.0');
    const f = detail.files.find((x) => x.externalLink);
    assert.ok(f, 'asset detail lists an externalLink');
    await rejected(() => env.src.download(f.externalLink), { match: /fetch failed/ });
  }],
  ['current: collectSource downloads every file through downloadURL', async () => {
    const env = await setup();
    let src;
    const calls = await spy(async () => { src = await collectSource(env.src, 'bg-retail', 'customer-types-fragment', '1.0.0'); });
    const downloads = calls.filter((c) => c.fn === 'download');
    assert.ok(downloads.length > 0, 'files were downloaded');
    assert.ok(downloads.every((c) => c.path.startsWith('mock://exchange/')), 'only downloadURL used: ' + downloads.map((c) => c.path).join(', '));
    assert.ok(src && (src.files || []).length > 0, 'files collected');
  }],
]);
