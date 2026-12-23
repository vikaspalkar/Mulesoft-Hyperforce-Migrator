'use strict';
// PR-031 (hypothesis). Real error (cross-org run, 2026-11-16, an agent asset): INVALID_ASSET_METADATA "The asset is invalid: The mainFile: a2a-card.json could not be
// found within the package" (fields sent: name, type="agent", properties.mainFile="a2a-card.json"; files: a2a-card.json, agent-metadata.json,
// original-a2a-card.json, original-agent-metadata.json, a2a-card.zip). It is the same failure as the MCP server asset (PR-015): the metadata .json files are
// the asset, and the .zip listed next to them is rejected even though it holds the .json. Fix: an agent is published with its .json files only.
// Confirm with a sandbox run; retire the rule if it is wrong.
const { assert, mock, setup, migrate, spy, rejected, part, exchangePost, contract } = require('./helpers');

const AGENT = { groupId: 'bg-fin', assetId: 'faq-agent', version: '2.0.0', type: 'agent', name: 'FAQ Agent' };
const ID = 'asset:bg-fin:faq-agent:2.0.0';
const seed = (src) => { src.assets.push({ ...AGENT }); };

contract('PR-031', 'An agent asset is published with its metadata .json files only, not with the .zip listed next to them', [
  ['old: an agent uploaded with its a2a-card .zip is rejected on the main file', async () => {
    const env = await setup({ seed });
    const zip = await env.src.download('mock://exchange/bg-fin/faq-agent/2.0.0/a2a.zip');
    await rejected(() => exchangePost(mock.DST_ROOT, 'faq-agent', '2.0.0', { name: AGENT.name, type: 'agent', 'properties.mainFile': 'a2a-card.json', 'files.a2a-card.json': part('{}', 'a2a-card.json'), 'files.agent-metadata.json': part('{}', 'agent-metadata.json'), 'files.a2a-card.zip': part(zip, 'a2a-card.zip') }),
      { status: 400, match: /The mainFile: a2a-card\.json could not be found within the package/ });
  }],
  ['current: the agent is published with its .json files only, and the result says so', async () => {
    const env = await setup({ seed });
    let res;
    const calls = await spy(async () => { res = await migrate(env, [ID]); });
    const r = res.byId(ID);
    assert.strictEqual(r.status, 'created', r.message);
    assert.ok(/agent metadata files only/.test(r.message), r.message);
    const post = calls.find((c) => c.side === 'target' && c.method === 'POST' && c.path.endsWith('/faq-agent/2.0.0'));
    const files = Object.keys(post.body).filter((k) => k.startsWith('files.'));
    assert.deepStrictEqual(files.sort(), ['files.a2a-card.json', 'files.agent-metadata.json', 'files.original-a2a-card.json', 'files.original-agent-metadata.json'], 'every .json file, no .zip');
    assert.strictEqual(post.body.type, 'agent');
  }],
]);
