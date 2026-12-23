'use strict';
// PR-006. Real error: POM_VALIDATION_ERROR "Cannot specify asset's property, if a pom file was attached".
// Fix: jar-based types (app, connector, policy) send files + POM only.
const { assert, mock, setup, migrate, spy, rejected, part, exchangePost, contract } = require('./helpers');

const JAR_ASSETS = ['asset:bg-retail:acme-erp-connector:2.0.1', 'asset:bg-retail:customer-sapi:1.0.3', 'asset:bg-retail:custom-oauth-policy:1.2.0'];

contract('PR-006', 'Jar-based assets are published with files and POM only', [
  ['old: jar + POM + name/description is rejected', async () => {
    await setup();
    await rejected(() => exchangePost(mock.DST_ROOT, 'old-app', '1.0.0', {
      name: 'old-app', description: 'demo', 'files.mule-application.jar': part('JAR', 'app.jar'), 'files.pom.xml': part('<project/>', 'pom.xml'),
    }), { status: 400, match: /POM_VALIDATION_ERROR/ });
  }],
  ['current: connector, app and policy publish with only files.* parts', async () => {
    const env = await setup();
    let res;
    const calls = await spy(async () => { res = await migrate(env, JAR_ASSETS); });
    for (const id of JAR_ASSETS) assert.strictEqual(res.byId(id).status, 'created', `${id}: ${res.byId(id).message}`);
    const posts = calls.filter((c) => c.side === 'target' && c.method === 'POST' && c.path.includes('/exchange/api/v2/organizations/') && c.body && c.body['files.pom.xml']);
    assert.strictEqual(posts.length, JAR_ASSETS.length, 'one POM publish per jar asset');
    for (const p of posts) assert.deepStrictEqual(Object.keys(p.body).filter((k) => !k.startsWith('files.')), [], `only files.* in ${p.path}`);
  }],
]);
