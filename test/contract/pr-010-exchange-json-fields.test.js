'use strict';
// PR-010. Real error: INVALID_ASSET_METADATA again, after PR-009. exchange.json also carries organizationId;
// assets can list a converted package (RAML next to an OAS original) that isn't flagged as generated;
// description was sent but isn't in exchange.json. The error text was truncated, hiding the field list.
// Fix: rewrite organizationId; upload only the original package under its exchange.json classifier; send only
// declared fields; on a remaining mismatch retry once without exchange.json; show Exchange's full details.errors.
process.env.MOCK_STRICT_EXCHANGEJSON = 'shared-error-fragment';
const JSZip = require('jszip');
const { assert, setup, migrate, rejected, part, exchangePost, contract } = require('./helpers');
const { rewritePackage } = require('../../lib/exchange');

const A = 'lending_mockapis'; const V = '1.0.8'; const ID = `asset:bg-fin:${A}:${V}`;
const FALLBACK = 'asset:DEMO-US-ROOT:shared-error-fragment:1.1.0';

async function prepared() {
  const env = await setup();
  await migrate(env, ['bg:bg-fin']);
  const bgMap = env.idmap().bg;
  const dg = bgMap['bg-fin'];
  const oas = await env.src.download(`mock://exchange/bg-fin/${A}/${V}/oas.zip`);
  const raml = await env.src.download(`mock://exchange/bg-fin/${A}/${V}/raml.zip`);
  const rOas = await rewritePackage(oas, { dstGroup: dg, assetId: A, version: V, bgMap });
  const rRaml = await rewritePackage(raml, { dstGroup: dg, assetId: A, version: V, bgMap });
  const m = rOas.meta;
  const body = (files, extra = {}) => ({ name: m.name, type: 'rest-api', 'properties.mainFile': m.main, 'properties.apiVersion': m.apiVersion, ...files, ...extra });
  return { env, dg, oas, rOas, rRaml, body };
}

contract('PR-010', 'exchange.json organizationId, declared fields, classifier, converted packages and fallback', [
  ['old: organizationId left on the source group is rejected', async () => {
    const { dg, oas, body } = await prepared();
    const zip = await JSZip.loadAsync(oas);
    const j = JSON.parse(await zip.file('exchange.json').async('string'));
    assert.ok('organizationId' in j, 'package carries organizationId');
    zip.file('exchange.json', JSON.stringify({ ...j, groupId: dg }));
    const pkg = await zip.generateAsync({ type: 'nodebuffer' });
    await rejected(() => exchangePost(dg, A, V, body({ 'files.oas.zip': part(pkg, 'oas.zip') })), { status: 400, match: /organizationId/ });
  }],
  ['old: sending a description that exchange.json does not declare is rejected', async () => {
    const { dg, rOas, body } = await prepared();
    await rejected(() => exchangePost(dg, A, V, body({ 'files.oas.zip': part(rOas.buf, 'oas.zip') }, { description: 'Lending_MockAPIs (demo)' })), { status: 400, match: /description/ });
  }],
  ['old: a name different from exchange.json is rejected', async () => {
    const { dg, rOas, body } = await prepared();
    await rejected(() => exchangePost(dg, A, V, body({ 'files.oas.zip': part(rOas.buf, 'oas.zip') }, { name: 'Lending MockAPIs (renamed)' })), { status: 400, match: /name/ });
  }],
  ['old: the package uploaded under a classifier exchange.json does not declare is rejected', async () => {
    const { dg, rOas, body } = await prepared();
    await rejected(() => exchangePost(dg, A, V, body({ 'files.raml.zip': part(rOas.buf, 'raml.zip') })), { status: 400, match: /classifier/ });
  }],
  ['old: uploading the converted RAML next to the OAS original is rejected', async () => {
    const { dg, rOas, rRaml, body } = await prepared();
    await rejected(() => exchangePost(dg, A, V, body({ 'files.oas.zip': part(rOas.buf, 'oas.zip'), 'files.raml.zip': part(rRaml.buf, 'raml.zip') })), { status: 400, match: /mainFile/ });
  }],
  ['current: only the original package is published, aligned', async () => {
    const env = await setup();
    const { byId } = await migrate(env, [ID]);
    assert.strictEqual(byId(ID).status, 'created', byId(ID).message);
    assert.ok(/original package only/.test(byId(ID).message), byId(ID).message);
  }],
  ['old: with a strict Exchange, publishing with the package exchange.json is rejected', async () => {
    const env = await setup();
    const pkg = await env.src.download('mock://exchange/DEMO-US-ROOT/shared-error-fragment/1.1.0/frag.zip');
    const r = await rewritePackage(pkg, { dstGroup: 'DEMO-HF-ROOT', assetId: 'shared-error-fragment', version: '1.1.0', bgMap: { 'DEMO-US-ROOT': 'DEMO-HF-ROOT' } });
    await rejected(() => exchangePost('DEMO-HF-ROOT', 'shared-error-fragment', '1.1.0', { name: r.meta.name, type: 'raml-fragment', 'properties.mainFile': r.meta.main, 'files.raml-fragment.zip': part(r.buf, 'frag.zip') }), { status: 400, match: /INVALID_ASSET_METADATA/ });
  }],
  ['current: falls back to publishing without exchange.json and reports Exchange\'s full reason', async () => {
    const env = await setup();
    const { byId } = await migrate(env, [FALLBACK]);
    const r = byId(FALLBACK);
    assert.strictEqual(r.status, 'created', r.message);
    assert.ok(/published without the package's exchange\.json/.test(r.message), r.message);
    assert.ok(/do not correspond/.test(r.message), 'Exchange details.errors text is shown, not truncated: ' + r.message);
  }],
]);
