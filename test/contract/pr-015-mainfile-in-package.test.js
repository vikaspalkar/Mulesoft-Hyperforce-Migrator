'use strict';
// PR-015. Real error (2026-11-09, both cross-org runs, an MCP server asset): INVALID_ASSET_METADATA "The mainFile:
// mcp-metadata.json could not be found within the package" (sent files: mcp-metadata.json, mcp-metadata.zip). In the
// second run the .zip did contain mcp-metadata.json and Exchange still rejected it.
// Fix: (1) properties.mainFile is sent only when the uploaded zip contains it; (2) an MCP asset is published as its
// metadata .json only, without the .zip (hypothesis until a sanitised MCP asset detail is recorded).
const { assert, mock, setup, migrate, spy, rejected, part, exchangePost, contract } = require('./helpers');

const MCP = { groupId: 'bg-fin', assetId: 'loan-mcp', version: '1.0.0', type: 'mcp', name: 'Loan MCP server' };
const ID = 'asset:bg-fin:loan-mcp:1.0.0';
const seed = (src) => { src.assets.push({ ...MCP }); };

contract('PR-015', 'The declared mainFile must be inside the package; MCP assets publish their metadata .json only', [
  ['old: a mainFile that is not inside the zip is rejected', async () => {
    const env = await setup({ seed });
    const zip = await env.src.download('mock://exchange/bg-fin/loan-mcp/1.0.0/mcp.zip'); // a real zip without exchange.json
    await rejected(() => exchangePost(mock.DST_ROOT, 'some-api', '1.0.0', { name: 'x', type: 'rest-api', 'properties.mainFile': 'missing.raml', 'files.raml.zip': part(zip, 'raml.zip') }), { status: 400, match: /The mainFile: missing\.raml could not be found within the package/ });
  }],
  ['old: an MCP asset uploaded with its .zip is rejected even though the zip contains the .json', async () => {
    const env = await setup({ seed });
    const zip = await env.src.download('mock://exchange/bg-fin/loan-mcp/1.0.0/mcp.zip');
    await rejected(() => exchangePost(mock.DST_ROOT, 'loan-mcp', '1.0.0', { name: MCP.name, type: 'mcp', 'properties.mainFile': 'mcp-metadata.json', 'files.mcp-metadata.json': part('{}', 'mcp-metadata.json'), 'files.mcp-metadata.zip': part(zip, 'mcp-metadata.zip') }), { status: 400, match: /The mainFile: mcp-metadata\.json could not be found within the package/ });
  }],
  ['current: the MCP asset is published with its metadata .json only, and the result says so', async () => {
    const env = await setup({ seed });
    let res;
    const calls = await spy(async () => { res = await migrate(env, [ID]); });
    const r = res.byId(ID);
    assert.strictEqual(r.status, 'created', r.message);
    assert.ok(/metadata file only/.test(r.message), r.message);
    const post = calls.find((c) => c.side === 'target' && c.method === 'POST' && c.path.endsWith('/loan-mcp/1.0.0'));
    assert.ok(post && !Object.keys(post.body).some((k) => k.endsWith('.zip')), 'no zip uploaded');
  }],
]);
