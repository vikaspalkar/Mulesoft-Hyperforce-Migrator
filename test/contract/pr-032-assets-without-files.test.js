'use strict';
// PR-032 (hypothesis). Real result (cross-org run, 2026-11-16, an LLM asset scanned from an external platform): "No publishable files found for llm-asset-1
// 1.0.0 (type llm)": the source Exchange lists no files for it, only metadata. The publishing API creates an asset from files, so nothing can be sent.
// Fix: an asset with nothing to upload (other than an API spec, which Exchange builds from properties, and a custom asset) is reported as a manual step
// ("register it again in the Hyperforce region") instead of a failure, with the file list the source gave so the shape is on record.
// Confirm with a sandbox run (does Exchange accept a metadata-only publication of this type?); then publish it instead if it does.
const { assert, mock, setup, migrate, spy, rejected, exchangePost, contract } = require('./helpers');

const LLM = { groupId: 'bg-fin', assetId: 'llm-asset-1', version: '1.0.0', type: 'llm', name: 'llm-asset-1' };
const ID = 'asset:bg-fin:llm-asset-1:1.0.0';
const seed = (src) => { src.assets.push({ ...LLM }); };

contract('PR-032', 'An asset that has no files in the source cannot be published: it is a manual step, not a failure', [
  ['old: a publication without any file is refused', async () => {
    await setup({ seed });
    await rejected(() => exchangePost(mock.DST_ROOT, 'llm-asset-1', '1.0.0', { name: LLM.name, type: 'llm' }), { status: 400, match: /no files and no type/ });
  }],
  ['current: the asset is reported as a manual step with the reason, nothing is published and nothing is recorded in the ID map', async () => {
    const env = await setup({ seed });
    let res;
    const calls = await spy(async () => { res = await migrate(env, [ID]); });
    const r = res.byId(ID);
    assert.strictEqual(r.status, 'advisory', r.message);
    assert.ok(/no files in the source Exchange/.test(r.message) && /the source lists: none listed/.test(r.message) && /Register it again in the Hyperforce region/.test(r.message), r.message);
    assert.ok(!calls.some((c) => c.side === 'target' && c.method === 'POST' && /llm-asset-1/.test(c.path)), 'no publication was attempted');
    assert.ok(!env.idmap().asset[`bg-fin:llm-asset-1:1.0.0`], 'nothing was recorded as migrated');
  }],
]);
