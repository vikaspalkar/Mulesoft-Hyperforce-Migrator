'use strict';
// PR-009. Real error: INVALID_ASSET_METADATA "exchange.json … do not correspond". The package's exchange.json
// still had the source groupId, and a defaulted apiVersion v1 didn't match the package's v1.0.
// Fix: rewritePackage (groupId, assetId, version, exchange_modules paths) and send exactly what exchange.json
// declares (fromPackage disables defaults).
const { assert, setup, migrate, rejected, part, exchangePost, contract } = require('./helpers');
const { rewritePackage } = require('../../lib/exchange');

const A = 'customer-api-spec'; const V = '1.0.3'; const ID = `asset:bg-retail:${A}:${V}`;

async function prepared() {
  const env = await setup();
  await migrate(env, ['bg:bg-retail']);
  const bgMap = env.idmap().bg;
  const dg = bgMap['bg-retail'];
  const original = await env.src.download(`mock://exchange/bg-retail/${A}/${V}/raml.zip`);
  const rewritten = await rewritePackage(original, { dstGroup: dg, assetId: A, version: V, bgMap });
  const body = (pkg, extra = {}) => ({ name: rewritten.meta.name, type: 'rest-api', 'properties.mainFile': rewritten.meta.main, 'properties.apiVersion': rewritten.meta.apiVersion, 'files.raml.zip': part(pkg, `${A}.zip`), ...extra });
  return { env, dg, bgMap, original, rewritten, body };
}

contract('PR-009', 'Spec packages are rewritten and published with exactly what exchange.json declares', [
  ['old: the package with the source groupId is rejected', async () => {
    const { dg, original, body } = await prepared();
    await rejected(() => exchangePost(dg, A, V, body(original)), { status: 400, match: /INVALID_ASSET_METADATA.*groupId\/assetId\/version/ });
  }],
  ['old: a defaulted apiVersion v1 against the package\'s v1.0 is rejected', async () => {
    const { dg, rewritten, body } = await prepared();
    assert.strictEqual(rewritten.meta.apiVersion, 'v1.0');
    await rejected(() => exchangePost(dg, A, V, body(rewritten.buf, { 'properties.apiVersion': 'v1' })), { status: 400, match: /INVALID_ASSET_METADATA.*apiVersion/ });
  }],
  ['old: exchange_modules paths left on the source group are rejected', async () => {
    const { dg, original, body } = await prepared();
    const noPaths = await rewritePackage(original, { dstGroup: dg, assetId: A, version: V, bgMap: {} });
    await rejected(() => exchangePost(dg, A, V, body(noPaths.buf)), { status: 400, match: /broken reference: exchange_modules\// });
  }],
  ['control: the same request with the fix applied is accepted', async () => {
    const { dg, rewritten, body } = await prepared();
    const r = await exchangePost(dg, A, V, body(rewritten.buf));
    assert.strictEqual(r.status, 'completed');
  }],
  ['current: republish aligns exchange.json and publishes', async () => {
    const env = await setup();
    const { byId } = await migrate(env, [ID]);
    assert.strictEqual(byId(ID).status, 'created', byId(ID).message);
    assert.ok(/exchange\.json aligned/.test(byId(ID).message), byId(ID).message);
  }],
]);
