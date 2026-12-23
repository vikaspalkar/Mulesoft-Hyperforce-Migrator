'use strict';
// PR-017. Real error (second cross-org run, 2026-11-09): every MuleSoft out-of-the-box policy (client-id-enforcement,
// rate-limiting, message-logging, OIDC, external OAuth2) failed with 400 BadRequestError "Error while trying to retrieve
// asset. Reason: There is no asset matching given parameters."
// Cause: the policy version used in the US cloud isn't offered by the Hyperforce region's Exchange.
// Fix: read the target's policy template catalogue and apply the same version, else the closest one (same major.minor,
// then same major), flagging the change; if none is compatible, say which versions the region offers.
const { assert, mock, setup, migrate, spy, rejected, contract } = require('./helpers');

const MULE = '68ef9520-24e9-4cf2-b2f5-620025690913';
const policyPosts = (calls) => calls.filter((c) => c.side === 'target' && c.method === 'POST' && /\/policies$/.test(c.path));

contract('PR-017', 'Policies are applied with a version the Hyperforce region offers', [
  ['old: applying a policy version the region does not offer is rejected', async () => {
    await setup();
    await rejected(() => mock.handle('target', 'POST', '/apimanager/api/v1/organizations/DEMO-HF-ROOT/environments/demo-hf-root-sandbox/apis/1/policies', {}, { policyTemplateId: 'rate-limiting', groupId: MULE, assetId: 'rate-limiting', assetVersion: '1.4.0', configurationData: {} }), { status: 400, match: /no asset matching given parameters/ });
  }],
  ['current: the closest offered version is used and the change is flagged', async () => {
    const env = await setup();
    let res;
    const calls = await spy(async () => { res = await migrate(env, ['api:1002']); });
    const r = res.byId('api:1002');
    assert.strictEqual(r.status, 'partial', r.message);
    assert.ok(/^2 policies applied/.test(r.message) && /rate-limiting applied as 1\.4\.3 \(the source used 1\.4\.0\)/.test(r.message), r.message);
    const rl = policyPosts(calls).find((c) => c.body.assetId === 'rate-limiting');
    assert.strictEqual(rl.body.assetVersion, '1.4.3', 'same major.minor, highest patch');
    assert.strictEqual(policyPosts(calls).find((c) => c.body.assetId === 'client-id-enforcement').body.assetVersion, '1.3.2', 'exact version kept when offered');
  }],
  ['current: with no compatible version, the result lists what the region offers', async () => {
    const env = await setup({ seed: (src, dst) => { dst.policyTemplates = dst.policyTemplates.filter((t) => t.assetId !== 'rate-limiting').concat({ groupId: MULE, assetId: 'rate-limiting', version: '2.0.0' }); } });
    const { byId } = await migrate(env, ['api:1002']);
    const r = byId('api:1002');
    assert.strictEqual(r.status, 'partial');
    assert.ok(/rate-limiting 1\.4\.0 isn't offered in the Hyperforce region's Exchange \(available: 2\.0\.0\)/.test(r.message), r.message);
  }],
  // Seen in a real run (2026-11-10): every MuleSoft policy of every API instance failed with 400 "There is no asset matching given
  // parameters" although PR-017 was fixed. The failures named no catalogue problem; the catalogue endpoint is an assumed one.
  ['old: with the policy group of the region different, the source group and version are refused', async () => {
    process.env.MOCK_POLICY_GROUP = 'REGION-POLICY-GROUP';
    try {
      await setup();
      await rejected(() => mock.handle('target', 'POST', '/apimanager/api/v1/organizations/DEMO-HF-ROOT/environments/demo-hf-root-sandbox/apis/1/policies', {}, { policyTemplateId: 'client-id-enforcement', groupId: MULE, assetId: 'client-id-enforcement', assetVersion: '1.3.2', configurationData: { x: 1 } }), { status: 400, match: /no asset matching given parameters/ });
    } finally { delete process.env.MOCK_POLICY_GROUP; }
  }],
  ['current: if the catalogue cannot be read, the versions come from the target Exchange (same group)', async () => {
    process.env.MOCK_NO_POLICY_CATALOG = '1';
    try {
      const env = await setup();
      let res;
      const calls = await spy(async () => { res = await migrate(env, ['api:1002']); });
      assert.strictEqual(res.byId('api:1002').status, 'partial', res.byId('api:1002').message);
      assert.ok(/^2 policies applied/.test(res.byId('api:1002').message.replace(/^Instance created; /, '')) && /rate-limiting applied as 1\.4\.3 \(the source used 1\.4\.0\)/.test(res.byId('api:1002').message), res.byId('api:1002').message);
      assert.strictEqual(policyPosts(calls).find((c) => c.body.assetId === 'rate-limiting').body.assetVersion, '1.4.3');
      assert.ok(calls.some((c) => c.side === 'target' && c.method === 'GET' && /\/exchange\/api\/v2\/assets\/[^/]+\/rate-limiting$/.test(c.path)), 'the Exchange was asked');
    } finally { delete process.env.MOCK_NO_POLICY_CATALOG; }
  }],
  ["current: if the region keeps MuleSoft's policies under another group, that group is found and used", async () => {
    for (const noCatalog of [true, false]) {
      process.env.MOCK_POLICY_GROUP = 'REGION-POLICY-GROUP'; if (noCatalog) process.env.MOCK_NO_POLICY_CATALOG = '1';
      try {
        const env = await setup();
        let res;
        const calls = await spy(async () => { res = await migrate(env, ['api:1002']); });
        assert.ok(policyPosts(calls).length === 2 && policyPosts(calls).every((c) => c.body.groupId === 'REGION-POLICY-GROUP'), `${noCatalog ? 'catalogue unreadable' : 'catalogue readable'}: ` + JSON.stringify(policyPosts(calls).map((c) => c.body.groupId)));
        assert.ok(/from another policy group: the target's own MuleSoft policy group/.test(res.byId('api:1002').message), res.byId('api:1002').message);
        assert.strictEqual(res.byId('api:1002').status, 'partial');
      } finally { delete process.env.MOCK_POLICY_GROUP; delete process.env.MOCK_NO_POLICY_CATALOG; }
    }
  }],
  ['current: if neither the catalogue nor the Exchange knows the policy, the failure says why the version could not be checked', async () => {
    process.env.MOCK_NO_POLICY_CATALOG = '1';
    try {
      const seed = (src) => { src.policies[1002].push({ id: 20, order: 3, policyTemplateId: 'no-such-policy', groupId: MULE, assetId: 'no-such-policy', assetVersion: '1.0.0', configurationData: { x: 1 }, pointcutData: null }); };
      const env = await setup({ seed });
      const { byId } = await migrate(env, ['api:1002']);
      assert.ok(/no-such-policy: [\s\S]*no asset matching given parameters[\s\S]*\. Note: the target's policy catalogue could not be read \(HTTP 404\) and the target Exchange has no no-such-policy policy to confirm it against, so the source's group and version were sent as they are/.test(byId('api:1002').message), byId('api:1002').message);
    } finally { delete process.env.MOCK_NO_POLICY_CATALOG; }
  }],
]);
