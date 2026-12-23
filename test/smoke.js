'use strict';
// End-to-end smoke test in demo mode: connect → scan → plan → dry-run → migrate → re-run (idempotency)
const assert = require('assert');
const fs = require('fs');
const path = require('path');
process.env.MOCK_LATENCY_MS = '0';
process.env.MOCK_STRICT_EXCHANGEJSON = 'shared-error-fragment'; // forces the publish-without-exchange.json fallback once
process.env.MOCK_DENY_SECRETS = 'Prod'; // the target Connected App lacks Secrets Manager permission in Prod environments, like the real run
process.env.MOCK_FAIL_START = 'order-papi'; // forces one target app to fail at cutover, to prove automatic rollback
const app = require('../server');
const { startServer, sum } = require('./lib/http');

(async () => {
  const { server, base, call, waitJob: waitJob0, signInAdmin } = await startServer(app);
  const step = (m) => console.log('•', m);
  // Everything the app hands out (job results and logs) is kept for the admin-secret sweep at the end (PR-020)
  const outputs = [];
  const appCreds = []; // client IDs and secrets of the demo applications, checked against every output at the end (PR-027)
  const waitJob = async (...a) => { const j = await waitJob0(...a); outputs.push(JSON.stringify(j)); return j; };
  // Record every user token the mock issues, to prove none of them reaches any output
  const mk0 = require('../lib/mock'); const issued = [];
  const handle0 = mk0.handle;
  mk0.handle = (...a) => { const r = handle0(...a); if (r && typeof r === 'object' && (r.access_token || r.refresh_token)) issued.push(r.access_token, r.refresh_token); return r; };

  await call('POST', '/api/demo', { on: true, authMode: 'service' }); // service mode: the user-mode leg is at the end
  let r = await call('POST', '/api/test/source'); assert.ok(r.json.ok, 'source connects'); step(`source OK: ${r.json.orgName}, ${r.json.businessGroups} business groups`);
  r = await call('POST', '/api/test/target'); assert.ok(r.json.ok, 'target connects'); assert.ok(r.json.owner && r.json.owner.ok, 'owner user validated'); step(`target OK: ${r.json.orgName}, owner ${r.json.owner.name}`);
  assert.ok(Array.isArray(r.json.permissions), 'permissions pre-check returned');
  assert.strictEqual(r.json.permissions.length, 0, 'no permission denials before migration (target has only Sandbox)');
  step('permissions pre-check: no denials (target has no Prod envs yet)');

  r = await call('POST', '/api/inventory'); const inv = await waitJob(r.json.jobId); assert.strictEqual(inv.status, 'done', inv.error);
  r = await call('GET', '/api/inventory'); let items = r.json.items;
  const by = items.reduce((a, i) => ((a[i.type] = (a[i.type] || 0) + 1), a), {});
  step('inventory: ' + JSON.stringify(by));
  assert.ok(by.businessGroup === 4 && by.environment === 9 && by.exchangeAsset === 14 && by.apiInstance === 5 && by.mqQueue >= 6 && by.ch1App === 3);
  assert.strictEqual(by.rtfApp, 1, 'RTF app scanned');
  assert.ok(items.some((i) => i.id === 'asset:bg-retail:customer-api-spec:1.0.2'), 'older asset version referenced by an API instance is scanned');
  // app status is in meta
  const ch1s = items.filter((i) => i.type === 'ch1App');
  assert.ok(ch1s.every((i) => i.meta && typeof i.meta.status === 'string'), 'CH1 apps have status in meta');
  assert.ok(ch1s.some((i) => i.meta.status === 'STARTED'), 'at least one CH1 app is STARTED');
  const rtfApps = items.filter((i) => i.type === 'rtfApp');
  assert.ok(rtfApps.length === 1 && rtfApps[0].meta.status === 'RUNNING', 'RTF app status is RUNNING');
  step('app statuses: ' + [...ch1s, ...rtfApps].map((i) => `${i.name}=${i.meta.status}`).join(', '));
  assert.strictEqual(r.json.warnings.length, 0, 'no warnings: ' + r.json.warnings.join('|'));
  const cov = r.json.coverage;
  assert.ok(cov.secrets.items === 2 && cov.identity.items === 12 && cov.gateways.items === 1 && cov.hybrid.items === 6, 'coverage per capability: ' + JSON.stringify(cov));
  step('coverage: ' + Object.entries(cov).map(([k, v]) => `${k}=${v.items}`).join(' '));
  // PR-022 / PR-023: users, org settings and the report-only items scan with the service credential; role groups and the
  // role groups each user holds are admin reads, so without a US cloud admin session they are reported, not warned about
  assert.strictEqual(by.user, 6, 'users scanned'); assert.strictEqual(by.orgSetting, 1, 'org security settings scanned');
  assert.ok(!by.roleGroup && !by.userPermission, 'no role groups without the source admin session');
  assert.ok(r.json.adminSkipped.includes('role groups'), 'the scan says role groups need the admin session: ' + JSON.stringify(r.json.adminSkipped));
  const os = items.find((i) => i.type === 'orgSetting');
  assert.ok(/MFA required: on/.test(os.summary) && /Session timeout \(minutes\): 60/.test(os.summary), 'org settings summary: ' + os.summary);
  assert.ok(items.filter((i) => i.type === 'user').every((u) => !JSON.stringify(u).includes('password')), 'no passwords in users');
  // Sign in the US cloud admin session (an organization administrator) and scan again: role groups and direct permissions appear
  await call('PUT', '/api/config/source', { adminClientId: 'demo-admin-app' });
  const srcSi = await signInAdmin('source');
  assert.ok(srcSi.admin.status === 'active' && srcSi.admin.user.isOrgAdmin === true, 'US cloud admin session: ' + JSON.stringify(srcSi.admin));
  r = await call('POST', '/api/inventory'); await waitJob(r.json.jobId);
  r = await call('GET', '/api/inventory'); items = r.json.items;
  assert.strictEqual(r.json.warnings.length, 0, 'no warnings after the rescan: ' + r.json.warnings.join('|'));
  assert.strictEqual(r.json.adminSkipped.length, 0, 'nothing left that needs the admin session');
  assert.ok(items.filter((i) => i.type === 'roleGroup').length === 1 && items.filter((i) => i.type === 'userPermission').length === 1, 'role groups and direct permissions scanned with the admin session');
  step('scan with the US cloud admin session: ' + items.filter((i) => ['roleGroup', 'userPermission'].includes(i.type)).map((i) => `${i.type} ${i.name} (${i.summary})`).join('; '));

  // dependency-aware plan: selecting one API instance should pull in env, BG chain, asset
  const api = items.find((i) => i.name === 'ledger-api-prod');
  r = await call('POST', '/api/plan', { ids: [api.id], includeDeps: true });
  step(`plan for ledger-api-prod adds ${r.json.added.length} dependencies: ` + r.json.added.map((a) => a.type).join(','));
  assert.ok(r.json.added.some((a) => a.type === 'exchangeAsset') && r.json.added.some((a) => a.type === 'businessGroup'));
  r = await call('POST', '/api/plan', { ids: [api.id], includeDeps: false }); assert.ok(r.json.warnings.length >= 2, 'warnings without deps');

  const supported = items.filter((i) => i.support !== 'advisory').map((i) => i.id);
  const advisory = items.filter((i) => i.support === 'advisory').map((i) => i.id);

  // dry run changes nothing
  r = await call('POST', '/api/migrate', { ids: [...supported, ...advisory], dryRun: true }); let job = await waitJob(r.json.jobId);
  step('dry run: ' + JSON.stringify(sum(job)));
  assert.strictEqual(job.results.filter((x) => x.status === 'failed').length, 0, 'dry run has no failures: ' + JSON.stringify(job.results.filter((x) => x.status === 'failed')));
  assert.ok(job.results.some((x) => x.status === 'exists' && x.name === 'Sandbox'), 'Sandbox env already exists in target');
  assert.strictEqual(Object.keys(require('../lib/engine').idmapStore.data.bg).length, 0, 'dry run must not touch the real ID map');
  // PR-020: without an admin session, Connected Apps are skipped (not failed) and the run says how many items need it
  const dryCapps = job.results.filter((x) => x.type === 'connectedApp');
  assert.ok(dryCapps.length === 2 && dryCapps.every((x) => x.status === 'skipped' && x.message === 'Needs an admin session for creating Connected Apps: sign in on the Connect page'), 'Connected Apps need the admin session: ' + JSON.stringify(dryCapps));
  assert.ok(job.logs.some((l) => /item\(s\) need the admin session/.test(l.msg) && /No admin session is signed in for the Hyperforce region org/.test(l.msg)), 'dry run counts the admin items');
  r = await call('POST', '/api/plan', { ids: supported });
  assert.ok(r.json.admin && r.json.admin.missing.target >= 2 && r.json.admin.signedIn.target === false, 'plan counts admin items: ' + JSON.stringify(r.json.admin));
  step(`admin session: ${r.json.admin.total} selected items need it (${Object.keys(r.json.admin.ops).join(', ')}); without it, Connected Apps are skipped`);

  // Sign in the target admin session through the demo authorization code flow (state + PKCE, code exchanged server side)
  const ADMIN_APP_SECRET = require('crypto').randomBytes(16).toString('hex');
  await call('PUT', '/api/config/target', { adminClientSecret: ADMIN_APP_SECRET });
  // The signed-in user is not an Organization Administrator: Connected Apps, team roles and members go through the
  // session, while business group entitlements are still refused (PR-019 stays an org-admin step; the org-admin path
  // is in test/contract/pr-020-admin-only-operations.test.js).
  await call('PUT', '/api/config/target', { adminScopes: 'full profile offline_access' }); // this sign-in tests the refresh token
  const si = await signInAdmin('target', { loginHint: 'integration.lead' });
  assert.ok(si.admin.status === 'active' && si.admin.user.username === 'integration.lead' && si.admin.user.isOrgAdmin === false && si.admin.refreshes, 'admin session active: ' + JSON.stringify(si.admin));
  assert.ok(si.admin.warnings.some((w) => /not an Organization Administrator/.test(w)), 'warns that the user is not an org admin');
  assert.ok(/Signed in as integration.lead/.test(si.html), 'callback page confirms the sign-in');
  assert.ok(issued.length >= 2 && issued.filter(Boolean).every((t) => !si.html.includes(t)), 'the callback page never contains a token');
  step(`admin session: signed in as ${si.admin.user.username} (${si.admin.mode}, refreshes: ${si.admin.refreshes})`);

  // real migration: after creating business groups and environments the run re-checks the Connected App scopes and
  // pauses on the Prod Secrets Manager denials (PR-012); this test continues anyway, so those secret groups fail below
  let pauseSeen = null;
  r = await call('POST', '/api/migrate', { ids: [...supported, ...advisory], dryRun: false });
  job = await waitJob(r.json.jobId, (p) => { pauseSeen = p; return 'continue'; });
  assert.ok(pauseSeen && pauseSeen.denied.some((d) => d.capability === 'secrets' && /Prod/.test(d.where)), 'run paused at the scope check for the Prod Secrets Manager denials');
  assert.ok(job.logs.some((l) => /Paused: the Connected App is missing permissions/.test(l.msg)), 'pause is in the activity log');
  assert.ok(job.logs.some((l) => /“payments-mtls”.*→ failed: Permission denied/.test(l.msg)), 'failed results carry their message in the activity log');
  step(`scope check paused the run: ${pauseSeen.denied.map((d) => `${d.capabilityName} in ${d.where}`).join('; ')}; continued anyway`);
  step('migrate: ' + JSON.stringify(sum(job)));
  const failed = job.results.filter((x) => x.status === 'failed');
  assert.deepStrictEqual(failed.map((x) => x.name).sort(), ['payments-mtls', 'retail-prod-tls'], 'only the permission-denied secret groups fail: ' + JSON.stringify(failed));
  assert.ok(failed.every((x) => x.message.startsWith('Permission denied: the Connected App has no Secrets Manager permission in ')));
  step('permission failure explained: ' + failed[0].message.slice(0, 120) + '…');
  const partial = job.results.filter((x) => x.status === 'partial').map((x) => x.name).sort();
  // customer-api-prod: rate-limiting is applied with the version the Hyperforce region offers (PR-017)
  // Finance and Retail: created without entitlements; their allocations are an org-admin step (PR-019)
  assert.deepStrictEqual(partial, ['Finance', 'Platform Engineering', 'Retail', 'Retail Developers', 'customer-api-prod', 'omni-dc-mumbai-01'], 'expected partials only: ' + partial);
  const R = (n) => job.results.find((x) => x.name === n);
  assert.ok(['Finance', 'Retail'].every((n) => /^Created without entitlements/.test(R(n).message) && /org admin/.test(R(n).message)), 'business group entitlements left to an org admin');
  assert.strictEqual(R('Payments').status, 'created', 'a business group with nothing to set is created: ' + R('Payments').message);
  step('Finance: ' + R('Finance').message);
  step('Retail: ' + R('Retail').message.slice(0, 90) + '…');
  step('Platform Engineering team: ' + R('Platform Engineering').message);
  step('Jenkins Connected App: ' + R('Jenkins CI/CD (prod)').message.slice(0, 110) + '…');
  // PR-022: users who exist are recorded, new ones are invited, open invitations stay pending, expired ones are sent again
  assert.strictEqual(R('Platform Admin').status, 'exists'); assert.strictEqual(R('Integration Lead').status, 'exists');
  // PR-029: teams are migrated first, so the invitation carries the user's target teams (the body is an array of { email, teams })
  assert.ok(R('New Hire').status === 'pending' && /^Invited with 2 teams \(valid for 7 days\): pending acceptance$/.test(R('New Hire').message), R('New Hire').message);
  assert.ok(R('Pending Person').status === 'pending' && /^Invite pending: sent on/.test(R('Pending Person').message), R('Pending Person').message);
  assert.ok(R('Expired Person').status === 'pending' && /^The earlier invitation expired; invited again with 1 team/.test(R('Expired Person').message), R('Expired Person').message);
  assert.ok(!/@/.test(JSON.stringify(job.results.filter((x) => x.type === 'user').map((x) => [x.name, x.message]))), 'no email address in the user results');
  assert.strictEqual(R('Contractor X').status, 'advisory'); assert.ok(/Disabled/.test(R('Contractor X').message));
  assert.ok(!job.results.some((x) => x.type === 'user' && x.status === 'failed'), 'pending acceptance is not a failure');
  // PR-023: the legacy role group is recreated with its roles matched by name
  assert.ok(['created', 'partial'].includes(R('Legacy Integrators').status) && /role/.test(R('Legacy Integrators').message) && /converting this one to a team/.test(R('Legacy Integrators').message), R('Legacy Integrators').message);
  assert.ok(job.results.filter((x) => x.type === 'userPermission').every((x) => x.status === 'advisory') && R('Organization security settings').status === 'advisory', 'direct permissions and org settings are report-only');
  step(`users: ${['Platform Admin', 'New Hire', 'Pending Person', 'Expired Person', 'Contractor X'].map((n) => `${n}=${R(n).status}`).join(', ')}; role group: ${R('Legacy Integrators').status}`);
  const mk = require('../lib/mock');
  const teamId = R('Platform Engineering').newId;
  const troles = mk.handle('target', 'GET', `/accounts/api/organizations/x/teams/${teamId}/roles`, {}, undefined, {}).data;
  assert.ok(troles.some((r) => r.role_id === 'hf-orgadmin' && r.context_params.org === 'DEMO-HF-ROOT') && troles.some((r) => r.role_id === 'hf-chdev' && r.context_params.envId && r.context_params.envId.startsWith('mock-env')), 'roles mapped by name with remapped scope');
  const tmaps = mk.handle('target', 'GET', `/accounts/api/organizations/x/teams/${teamId}/groupmappings`, {}, undefined, {}).data;
  assert.ok(tmaps.length === 1 && tmaps[0].provider_id === 'hf-idp-1');
  const cappId = R('Jenkins CI/CD (prod)').newId;
  const csc = mk.handle('target', 'GET', `/accounts/api/connectedApplications/${cappId}/scopes`, {}, undefined, {}).scopes;
  assert.ok(csc.length === 3 && csc.every((x) => !x.context_params || x.context_params.org !== 'bg-retail'), 'connected app scopes remapped');
  assert.ok(R('dc-k8s-prod').status === 'created' && R('dc-mumbai-hsa-01').status === 'created');
  // jar-based Exchange assets are published with only files + POM (the mock rejects extra fields like the real API)
  for (const n of ['customer-sapi', 'notify-sapi', 'Acme ERP connector', 'Custom OAuth policy']) assert.strictEqual(R(n).status, 'created', n + ': ' + R(n).message);
  assert.ok(/original package only/.test(R('Lending_MockAPIs').message), 'OAS asset publishes original package only: ' + R('Lending_MockAPIs').message);
  assert.ok(/published without the package's exchange.json/.test(R('Shared error fragment').message), 'fallback used: ' + R('Shared error fragment').message);
  step('Lending_MockAPIs: ' + R('Lending_MockAPIs').message.slice(0, 110) + '…');
  step('fallback: ' + R('Shared error fragment').message.slice(0, 120) + '…');
  const pubFields = mk.handle('target', 'GET', '/exchange/api/v2/assets', {}, undefined, {}).length; void pubFields;
  // API instances read { policies: [...] } and endpoint objects
  assert.ok(R('customer-api-prod').message.startsWith('2 policies applied') && R('order-api-prod').message.startsWith('1 policy applied'), R('customer-api-prod').message);
  step('API instance: ' + R('customer-api-prod').message.slice(0, 80) + '…');
  // PR-025 / PR-026: every policy is named in the result; the order-api-prod policy is returned as `configuration` and still applied
  assert.ok(/1 policy applied \(custom-oauth-policy\)/.test(R('order-api-prod').message) && /2 policies applied \(client-id-enforcement, rate-limiting\)/.test(R('customer-api-prod').message), R('order-api-prod').message + ' | ' + R('customer-api-prod').message);
  // automated (environment-level) policies are a type of their own
  const autoPol = job.results.filter((x) => x.type === 'automatedPolicy');
  assert.ok(autoPol.length === 1 && autoPol[0].status === 'created' && /Created for 1 environment/.test(autoPol[0].message), 'automated policy: ' + JSON.stringify(autoPol));
  // the Policy check: policies per API instance, source against target, names and counts only
  assert.ok(job.policyCheck && job.policyCheck.length === 5 && job.policyCheck.every((x) => x.result === 'match' && x.sourceCount === x.targetCount), 'policy check: ' + JSON.stringify(job.policyCheck));
  assert.ok(job.logs.some((l) => /Policy check: 5 API instance\(s\) compared; policies match/.test(l.msg)), 'policy check is in the activity log');
  const reportCsv = await (await fetch(base + '/api/export/report')).text();
  assert.ok(/policy check","API instance"/.test(reportCsv) && /policy check","customer-api-prod"/.test(reportCsv), 'the report CSV carries the Policy check');
  outputs.push(reportCsv);
  // PR-027 / PR-028: SLA tiers, client applications (same credentials) and contracts
  const tiersDone = job.results.filter((x) => x.type === 'slaTier'); const appsDone = job.results.filter((x) => x.type === 'clientApp'); const ctDone = job.results.filter((x) => x.type === 'contract');
  assert.ok(tiersDone.length === 4 && tiersDone.every((x) => x.status === 'created'), 'SLA tiers: ' + JSON.stringify(tiersDone.map((x) => [x.name, x.status])));
  assert.ok(appsDone.length === 3 && appsDone.every((x) => x.status === 'created' && x.message === 'Created with the same client ID and secret'), 'client applications: ' + JSON.stringify(appsDone.map((x) => [x.name, x.status, x.message])));
  assert.deepStrictEqual(ctDone.map((x) => x.status).sort(), ['advisory', 'created', 'created', 'pending'], 'contracts: ' + JSON.stringify(ctDone.map((x) => [x.name, x.status])));
  assert.ok(job.appReport && job.appReport.length === 3 && job.appReport.every((x) => x.credentials === 'preserved'), 'application report: ' + JSON.stringify(job.appReport));
  for (const a of require('../lib/mock').state('source').clientApps) appCreds.push(a.clientId, a.clientSecret);
  step('client applications: ' + job.appReport.map((x) => `${x.name} (${x.credentials}; ${x.summary})`).join('; '));
  step('policies: named in every result; automated policy created; policy check ' + job.policyCheck.map((x) => `${x.name} ${x.targetCount}/${x.sourceCount}`).join(', '));

  // credentials: listed without values, reveal once
  r = await call('GET', '/api/credentials');
  step('credentials held in memory: ' + r.json.map((c) => c.kind).join(', '));
  assert.strictEqual(r.json.length, 5); assert.ok(r.json.every((c) => c.value === undefined && c.available));
  const cid = r.json[0].id;
  const rv = await call('POST', `/api/credentials/${cid}/reveal`); assert.ok(rv.json.value && rv.json.value.startsWith('demo-'));
  const rv2 = await call('POST', `/api/credentials/${cid}/reveal`); assert.strictEqual(rv2.status, 410, 'reveal works once');
  // runtime kits
  const kres = await fetch(`${base}/api/kits`); const ks = await kres.text();
  assert.ok(ks.includes('amc_setup -H "${HYBRID_TOKEN_FINANCE_PROD}"') && ks.includes('rtfctl install "${RTF_ACTIVATION_DC_K8S_PROD}"') && ks.includes('registration create --organization='));
  assert.ok(!/demo-hybrid-token|demo-activation|demo-secret/.test(ks), 'kits never contain token values');
  // docs/sample-runtime-kits.sh is produced by test/golden (npm run golden:update), not here
  step(`runtime kits: ${(ks.match(/^# ── /gm) || []).length} sections, tokens referenced as variables only`);
  const map = (await call('GET', '/api/export/idmap')).json;
  step('id map: ' + JSON.stringify(Object.fromEntries(Object.entries(map).map(([k, v]) => [k, Object.keys(v).length]))));
  assert.strictEqual(Object.keys(map.bg).length, 4);
  assert.ok(map.api['1005'] && !map.api['1005'].startsWith('DRYRUN'));

  // idempotent re-run
  // the permission check runs on every real run, so the re-run pauses again for the Prod Secrets Manager denials
  let rerunPause = null;
  r = await call('POST', '/api/migrate', { ids: supported.filter((i) => !/^(hybridServer|gateway):/.test(i)), dryRun: false });
  job = await waitJob(r.json.jobId, (pz) => { rerunPause = pz; return 'continue'; });
  assert.ok(rerunPause && rerunPause.created.length === 0, 'the re-run (nothing created) still pauses for missing permissions');
  step('re-run: ' + JSON.stringify(sum(job)));
  assert.ok(!job.results.some((x) => x.status === 'created'), 're-run creates nothing');
  assert.ok(job.results.filter((x) => x.type === 'user' && x.status === 'pending').length === 3, 're-run: invitations stay pending');
  assert.strictEqual(require('../lib/mock').state('target').invites.filter((i) => /new.hire/.test(i.invited_email)).length, 1, 'the new hire was invited exactly once');
  assert.strictEqual(job.results.filter((x) => x.status === 'failed').length, 2, 'only the permission-denied items still fail: ' + JSON.stringify(job.results.filter((x) => x.status === 'failed').map((x) => [x.type, x.name, x.message.slice(0, 160)])));

  // permissions pre-check after migration: target now has Prod envs, MOCK_DENY_SECRETS=Prod fires
  r = await call('POST', '/api/test/target');
  assert.ok(r.json.permissions.length > 0, 'permission denials detected after Prod envs exist');
  assert.ok(r.json.permissions.some((p) => p.capability === 'secrets'), 'Secrets Manager denial detected');
  assert.ok(r.json.permissions.some((p) => /Prod/.test(p.envName)), 'denial is in a Prod environment');
  step('permissions pre-check after migration: ' + r.json.permissions.map((p) => `${p.capabilityName} denied in ${p.where}`).join('; '));

  // ---- Exchange: published through the v2 API, generated packages skipped (the mock rejects fat-* uploads)
  const mock = require('../lib/mock');
  const pub = mock.handle('target', 'GET', '/exchange/api/v2/assets', {}, undefined, {});
  step(`target Exchange now has ${pub.length} assets (latest versions), incl. types: ${[...new Set(pub.map((a) => a.type))].join(', ')}`);
  assert.ok(pub.some((a) => a.type === 'http-api') && pub.some((a) => a.type === 'app'));

  // ---- Redeploy
  r = await call('GET', '/api/target/users'); assert.ok(r.json.some((u) => u.id === 'demo-owner-user'));
  r = await call('GET', '/api/target/targets'); assert.strictEqual(r.json.length, 3); step('deployment targets: ' + r.json.map((t) => t.name).join(', '));
  r = await call('POST', '/api/redeploy/prepare'); const plans = r.json.plans; assert.strictEqual(r.json.errors.length, 0, JSON.stringify(r.json.errors));
  const P = (n) => plans.find((p) => p.name === n);
  const cs = P('customer-sapi'); const op = P('order-papi'); const dv = P('customer-sapi-dev'); const ns = P('notify-sapi');
  assert.ok(cs.artifact.source === 'exchange' && cs.replicas === 2 && cs.replicaSize === 0.2 && cs.objectStoreV2, 'ch1 settings mapped');
  assert.ok(cs.rewrites.some((x) => x.key === 'api.id' && x.from === '1002' && x.to === map.api['1002']), 'api.id rewritten from ID map');
  assert.deepStrictEqual(cs.secureNames, ['anypoint.platform.client_id', 'db.password']);
  assert.ok(op.artifact.source === 'missing' && dv.blocked && ns.artifact.source === 'exchange' && ns.secureNames.includes('smtp.password'));
  // Java version detection: customer-sapi runs on Mule 4.4.0 (< 4.6) → Java 8 with default runtime 4.6.37
  assert.strictEqual(cs.javaVersion, '8', 'Mule 4.4.0 app detected as Java 8');
  assert.strictEqual(cs.runtimeVersion, '4.6.37', 'Java 8 app defaults to runtime 4.6.37');
  assert.ok(cs.warnings && cs.warnings.some((w) => /Java 8/.test(w)), 'Java 8 warning present');
  assert.strictEqual(ns.javaVersion, '17', 'CloudHub 2.0 app with runtime 4.6.0 detected as Java 17');
  step(`java versions: customer-sapi=${cs.javaVersion} (rt ${cs.runtimeVersion}), notify-sapi=${ns.javaVersion}`);
  step(`redeploy plans: ${plans.map((p) => `${p.name} [${p.blocked ? 'blocked' : p.artifact.source}]`).join(', ')}`);

  const ids = plans.map((p) => p.id);
  r = await call('POST', '/api/redeploy/run', { ids, dryRun: true }); job = await waitJob(r.json.jobId);
  step('redeploy dry run before setup: ' + JSON.stringify(sum(job)));
  assert.ok(job.results.find((x) => x.name === 'customer-sapi').message.includes('deployment target'));

  const SECRET = 'S3cr3t-DB-value';
  await call('PUT', `/api/redeploy/plans/${encodeURIComponent(cs.id)}`, { targetId: 'ps-hf-prod', secrets: { 'db.password': SECRET, 'anypoint.platform.client_id': 'hf-env-client' } });
  await call('PUT', `/api/redeploy/plans/${encodeURIComponent(ns.id)}`, { targetId: 'ps-hf-nonprod', start: true, secrets: { 'smtp.password': 'smtp-secret' } });
  const up = await fetch(`${base}/api/redeploy/plans/${encodeURIComponent(op.id)}/artifact?name=order-papi-2.4.0-mule-application.jar`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: Buffer.from('PK\u0003\u0004demo-jar') });
  const upj = await up.json(); assert.ok(upj.artifact.source === 'upload' && upj.artifact.version === '2.4.0', 'jar upload parsed');
  r = await call('PUT', `/api/redeploy/plans/${encodeURIComponent(op.id)}`, { targetId: 'ps-hf-prod' });
  assert.ok(!JSON.stringify(r.json).includes(SECRET), 'plans never echo secrets');

  r = await call('POST', '/api/redeploy/run', { ids, dryRun: true }); job = await waitJob(r.json.jobId);
  step('redeploy dry run: ' + JSON.stringify(sum(job)));
  assert.strictEqual(sum(job)['would-create'], 3);
  r = await call('POST', '/api/redeploy/run', { ids, dryRun: false }); job = await waitJob(r.json.jobId);
  step('redeploy: ' + JSON.stringify(sum(job)));
  assert.strictEqual(sum(job).created, 3, JSON.stringify(job.results.filter((x) => x.status !== 'created' && x.status !== 'skipped')));
  const deps = mock.handle('target', 'GET', `/amc/application-manager/api/v2/organizations/x/environments/${map.env['bg-retail-prod']}/deployments`, {}, undefined, {}).items;
  const dcs = deps.find((d) => d.name === 'customer-sapi');
  const conf = dcs.application.configuration['mule.agent.application.properties.service'];
  assert.ok(dcs.application.desiredState === 'STOPPED' && conf.properties['api.id'] === map.api['1002'] && conf.secureProperties['db.password'] === SECRET && dcs.target.replicas === 2);
  assert.strictEqual(dcs.target.deploymentSettings.javaVersion, '8', 'javaVersion included in deployment settings');
  step(`customer-sapi deployed stopped to ${dcs.target.targetId}, api.id ${conf.properties['api.id']}, ${dcs.target.replicas} × ${dcs.application.vCores} vCore, java ${dcs.target.deploymentSettings.javaVersion}`);
  r = await call('POST', '/api/redeploy/run', { ids, dryRun: false }); job = await waitJob(r.json.jobId);
  assert.strictEqual(sum(job).exists, 3, 'redeploy is idempotent'); step('redeploy re-run: ' + JSON.stringify(sum(job)));

  // ---- cutover (order-papi is forced to fail its start in the mock). Default mode: verify and switch; only an app whose Hyperforce app is Running is switched.
  r = await call('GET', '/api/cutover/apps'); assert.strictEqual(r.json.length, 3);
  assert.ok(r.json.every((a) => a.targetStatus && a.sourceStatus), 'cutover apps include the live status of both apps');
  step('cutover statuses: ' + r.json.map((a) => `${a.name}: US ${a.sourceStatus}, Hyperforce ${a.targetStatus} (${a.readiness})`).join('; '));
  assert.deepStrictEqual(Object.fromEntries(r.json.map((a) => [a.name, a.readiness])), { 'customer-sapi': 'waiting', 'order-papi': 'waiting', 'notify-sapi': 'ready' }, 'one Hyperforce app was deployed started, two stopped');
  const cut = r.json.map((a) => a.id);
  r = await call('POST', '/api/cutover/run', { ids: cut, action: 'cutover', dryRun: true }); job = await waitJob(r.json.jobId);
  assert.deepStrictEqual(sum(job), { 'would-create': 1, pending: 2 }, 'dry run: one ready, two waiting for their Hyperforce app'); step('cutover dry run: ' + JSON.stringify(sum(job)));
  const usStatus = (d) => mk.handle('source', 'GET', '/cloudhub/api/applications', {}, undefined, { 'X-ANYPNT-ENV-ID': 'bg-retail-prod' }).find((a) => a.domain === d).status;
  r = await call('POST', '/api/cutover/run', { ids: cut, action: 'cutover', dryRun: false }); job = await waitJob(r.json.jobId);
  step('cutover (verify and switch): ' + JSON.stringify(sum(job)));
  assert.deepStrictEqual(sum(job), { switched: 1, pending: 2 }, 'only the app whose Hyperforce app is Running was switched');
  const live = Object.fromEntries((await call('GET', '/api/cutover/apps')).json.map((x) => [x.name, x]));
  assert.strictEqual(live['notify-sapi'].sourceState, 'stopped', 'its US app is stopped'); assert.strictEqual(live['notify-sapi'].readiness, 'switched'); assert.strictEqual(usStatus('customer-sapi'), 'STARTED', 'the others were not touched'); assert.strictEqual(usStatus('order-papi'), 'STARTED');
  assert.ok(/Start it, by hand/.test(job.results.find((x) => x.name === 'customer-sapi').message), 'and it says what to do');
  r = await call('POST', '/api/cutover/run', { ids: cut, action: 'cutover', dryRun: false }); job = await waitJob(r.json.jobId);
  assert.deepStrictEqual(sum(job), { exists: 1, pending: 2 }, 'running it again is safe: the switched app is reported as already switched');
  // Start the Hyperforce apps for me: customer-sapi starts; order-papi is reported Failed by the platform and rolled back
  const rest = cut.filter((id) => id !== cut[2]);
  r = await call('POST', '/api/cutover/run', { ids: rest, action: 'cutover', dryRun: false, mode: 'start', autoRollback: true }); job = await waitJob(r.json.jobId);
  step('cutover (start for me): ' + JSON.stringify(sum(job)) + ' | order-papi: ' + job.results.find((x) => x.name === 'order-papi').message);
  assert.strictEqual(sum(job).switched, 1); assert.strictEqual(sum(job).failed, 1);
  const srcApps = mk.handle('source', 'GET', '/cloudhub/api/applications', {}, undefined, { 'X-ANYPNT-ENV-ID': 'bg-retail-prod' });
  assert.strictEqual(srcApps.find((a) => a.domain === 'order-papi').status, 'STARTED', 'a Hyperforce app the platform reported Failed was rolled back: the US app is running');
  assert.strictEqual(srcApps.find((a) => a.domain === 'customer-sapi').status, 'UNDEPLOYED', 'switched US app is stopped');
  r = await call('POST', '/api/cutover/run', { ids: [cs.id], action: 'rollback', dryRun: false }); job = await waitJob(r.json.jobId);
  assert.strictEqual(sum(job)['rolled-back'], 1); step('rollback customer-sapi: ' + job.results[0].message);
  r = await call('GET', '/api/cutover/apps'); step('cutover states: ' + r.json.map((a) => `${a.name}=${a.cutover}`).join(', '));

  // restart: customer-sapi was rolled back (target stopped); restart it without touching the source
  const srcBefore = mk.handle('source', 'GET', '/cloudhub/api/applications', {}, undefined, { 'X-ANYPNT-ENV-ID': 'bg-retail-prod' });
  const csSrcBefore = srcBefore.find((a) => a.domain === 'customer-sapi').status;
  r = await call('POST', '/api/cutover/run', { ids: [cs.id], action: 'restart', dryRun: false }); job = await waitJob(r.json.jobId);
  assert.strictEqual(sum(job).switched, 1, 'restart succeeded'); step('restart customer-sapi: ' + job.results[0].message);
  r = await call('GET', '/api/cutover/apps'); const csAfter = r.json.find((a) => a.id === cs.id);
  assert.strictEqual(csAfter.cutover, 'switched', 'restarted app state is switched');
  const srcAfter = mk.handle('source', 'GET', '/cloudhub/api/applications', {}, undefined, { 'X-ANYPNT-ENV-ID': 'bg-retail-prod' });
  assert.strictEqual(srcAfter.find((a) => a.domain === 'customer-sapi').status, csSrcBefore, 'restart did not touch the US source app');

  const sh = await (await fetch(`${base}/api/redeploy/script`)).text();
  assert.ok(sh.includes('runtime-mgr:application:deploy') && sh.includes('exchange:asset:upload') && sh.includes('${SECURE_CUSTOMER_SAPI_DB_PASSWORD'));
  assert.ok(!sh.includes(SECRET) && !sh.includes('smtp-secret') && !sh.includes('hf-env-client'), 'script never contains secret values');
  assert.ok(sh.includes(`api.id:${map.api['1002']}`) && sh.includes('# Skipped: Mule 3'));
  // docs/sample-redeploy.sh is produced by test/golden (npm run golden:update), not here
  step(`CLI script: ${sh.split('\n').length} lines, secrets referenced as variables only`);

  const rep = await fetch(base + '/api/export/report'); assert.strictEqual(rep.status, 200);
  const csv = await rep.text(); assert.ok(csv.includes('customer-sapi')); step('report.csv ok (' + csv.split('\n').length + ' lines)');

  // failure path: owner missing → BG creation fails and dependants are skipped
  await call('POST', '/api/idmap/reset');
  await call('PUT', '/api/config/target', { ownerId: '' });
  // reset demo target store by toggling demo
  await call('POST', '/api/demo', { on: true, authMode: 'service' });
  await call('PUT', '/api/config/target', { ownerId: '' });
  await call('POST', '/api/test/source'); await call('POST', '/api/test/target');
  r = await call('POST', '/api/inventory'); await waitJob(r.json.jobId);
  const inv2 = (await call('GET', '/api/inventory')).json.items;
  const pay = inv2.find((i) => i.type === 'businessGroup' && i.name === 'Payments');
  r = await call('POST', '/api/migrate', { ids: [pay.id], dryRun: false }); job = await waitJob(r.json.jobId);
  step('missing-owner path: ' + JSON.stringify(sum(job)));
  assert.ok(job.results.some((x) => x.status === 'failed' && /owner/i.test(x.message)));
  assert.ok(job.results.some((x) => x.status === 'skipped'));

  // ---- Sign in with Anypoint (the default, PR-024): the same migration with one credential per side. Both sides sign in as
  // the demo organization administrator; nothing is skipped for credential reasons.
  await call('POST', '/api/demo', { on: true });
  let st = (await call('GET', '/api/state')).json;
  assert.ok(st.config.source.authMode === 'user' && st.config.target.authMode === 'user', 'user mode is the default');
  assert.ok(st.status.source.ok && st.status.target.ok && st.status.target.me.isOrgAdmin === true && st.admin.target.status === 'active', 'both sides connected by the sign-in alone: ' + JSON.stringify(st.status.target.me));
  r = await call('POST', '/api/inventory'); await waitJob(r.json.jobId);
  items = (await call('GET', '/api/inventory')).json.items;
  assert.ok(items.some((i) => i.type === 'roleGroup') && items.some((i) => i.type === 'userPermission'), 'the signed-in organization administrator can scan role groups and direct permissions');
  const everything = items.map((i) => i.id);
  r = await call('POST', '/api/plan', { ids: items.filter((i) => i.support !== 'advisory').map((i) => i.id) });
  assert.strictEqual(r.json.admin.total, 0, 'user mode: nothing needs a separate admin session');
  r = await call('POST', '/api/migrate', { ids: everything, dryRun: false });
  job = await waitJob(r.json.jobId, () => 'continue'); // the Prod Secrets Manager denial (MOCK_DENY_SECRETS) still pauses the run
  step('user mode migrate: ' + JSON.stringify(sum(job)));
  assert.ok(!job.results.some((x) => /Needs an admin session|Not signed in/.test(x.message)), 'nothing is skipped for credential reasons');
  assert.deepStrictEqual(job.results.filter((x) => x.status === 'failed').map((x) => x.name).sort(), ['payments-mtls', 'retail-prod-tls'], 'only the permission-denied secret groups fail');
  const U = (n) => job.results.find((x) => x.name === n);
  assert.ok(['created', 'partial'].includes(U('Jenkins CI/CD (prod)').status) && /^New client ID/.test(U('Jenkins CI/CD (prod)').message), U('Jenkins CI/CD (prod)').message);
  assert.ok(U('Finance').status === 'created' && /entitlements set/.test(U('Finance').message), 'an organization administrator sets entitlements: ' + U('Finance').message);
  assert.ok(job.results.filter((x) => x.type === 'clientApp').length === 3 && job.appReport.length === 3, 'user mode: client applications and their report'); for (const a of require('../lib/mock').state('source').clientApps) appCreds.push(a.clientId, a.clientSecret);
  assert.ok(U('New Hire').status === 'pending' && ['created', 'partial'].includes(U('Legacy Integrators').status), 'users are invited and the role group is created');
  step('user mode: Connected Apps created, ' + U('Finance').message.slice(0, 60) + '…, ' + U('New Hire').status + ' invitations, role group ' + U('Legacy Integrators').status);

  // PR-020: no admin access token, refresh token or admin app secret in anything the app hands out or writes
  outputs.push(JSON.stringify((await call('GET', '/api/state')).json), JSON.stringify((await call('GET', '/api/credentials')).json), csv, ks, sh,
    JSON.stringify((await call('GET', '/api/export/idmap')).json), JSON.stringify((await call('GET', '/api/export/inventory')).json));
  const idmapFile = path.join(__dirname, '..', 'data', 'idmap.json');
  if (fs.existsSync(idmapFile)) outputs.push(fs.readFileSync(idmapFile, 'utf8'));
  const adminSecrets = [...issued.filter(Boolean), ADMIN_APP_SECRET];
  assert.ok(adminSecrets.length >= 3, 'tokens were issued');
  assert.ok(adminSecrets.every((sec) => outputs.every((o) => !o.includes(sec))), 'admin tokens and the admin app secret never appear in state, results, logs, report, ID map, inventory, kits or script');
  assert.ok(appCreds.length >= 12 && appCreds.every((sec) => outputs.every((o) => !o.includes(sec))), 'client application IDs and secrets (kept the same in the target) never appear in state, results, logs, report, ID map, inventory, kits or script');
  step(`admin secrets: ${adminSecrets.length} tokens and secrets checked against ${outputs.length} outputs, none found`);

  fs.rmSync(path.join(__dirname, '..', 'data', 'idmap.json'), { force: true });
  server.close();
  console.log('\nAll smoke checks passed ✔');
  process.exit(0);
})().catch((e) => { console.error('\nSMOKE FAILED:', e.message); process.exit(1); });
