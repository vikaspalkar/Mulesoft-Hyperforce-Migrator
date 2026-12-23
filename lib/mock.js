'use strict';
/**
 * Simulated US cloud and Hyperforce region Anypoint orgs, used by "Demo mode" and the smoke test.
 * Mimics the response shapes the adapters expect and keeps writes in memory,
 * so the whole select → dry-run → migrate flow can be exercised without credentials.
 */
const crypto = require('crypto');
const JSZip = require('jszip');
const { ApiError } = require('./errors');

const SRC_ROOT = 'DEMO-US-ROOT';
const DST_ROOT = 'DEMO-HF-ROOT';
const MULE_GROUP = '68ef9520-24e9-4cf2-b2f5-620025690913';
const DEMO_PASSWORD = 'demo-pass'; // demo only: the password of every demo user for /accounts/login

/**
 * One simulated pair of orgs (source and target) with its own state. Demo mode and the tests use the default instance
 * exported below; a hosted workspace gets its own with createMock(), so sessions never see each other's orgs.
 * (The body is not re-indented, to keep the diff reviewable.)
 */
// PR-033 (hypothesis, from the 2026-11-18 sample): a real Runtime Fabric app reports provider 'MC', like a CloudHub 2.0 app, and its target is the fabric's UUID:
// nothing in the text says RTF. The demo fabric has a UUID too, so the scan has to tell the app by the fabrics it has found (or by target.subtype).
const RTF_FABRIC_ID = '7c1e2b9a-3d4f-4a6b-8c1d-5e6f7a8b9c0d';
function createMock() {

let db = null;
let seq = 5000;
const hex = () => crypto.randomBytes(12).toString('hex'); // generated, so no secret is written as a literal
const clone = (x) => (x === undefined ? x : JSON.parse(JSON.stringify(x)));
const envId = (org, name) => `${org}-${name.toLowerCase()}`;
const mkEnvs = (org, defs) => defs.map(([n, prod]) => ({ id: envId(org, n), name: n, type: prod ? 'production' : 'sandbox', isProduction: prod, organizationId: org }));

function seed() {
  seq = 5000;
  const src = {
    orgs: {
      [SRC_ROOT]: { id: SRC_ROOT, name: 'Acme Corp', parent: null, settings: { mfaRequired: true, sessionTimeout: 60 } },
      'bg-retail': { id: 'bg-retail', name: 'Retail', parent: SRC_ROOT, entitlements: { vCoresProduction: { assigned: 2 }, vCoresSandbox: { assigned: 1 }, staticIps: { assigned: 2 } } },
      'bg-fin': { id: 'bg-fin', name: 'Finance', parent: SRC_ROOT, entitlements: { vCoresProduction: { assigned: 4 }, vCoresSandbox: { assigned: 1 } } },
      'bg-pay': { id: 'bg-pay', name: 'Payments', parent: 'bg-fin' },
    },
    envs: [
      ...mkEnvs(SRC_ROOT, [['Design', false], ['Sandbox', false]]),
      ...mkEnvs('bg-retail', [['Dev', false], ['QA', false], ['Prod', true]]),
      ...mkEnvs('bg-fin', [['Dev', false], ['Prod', true]]),
      ...mkEnvs('bg-pay', [['Dev', false], ['Prod', true]]),
    ],
    teams: [
      { team_id: 't-root', team_name: 'Acme Corp', team_type: 'system', parent_team_id: null, org: SRC_ROOT },
      { team_id: 't-platform', team_name: 'Platform Engineering', team_type: 'internal', parent_team_id: 't-root', org: SRC_ROOT },
      { team_id: 't-sre', team_name: 'SRE', team_type: 'internal', parent_team_id: 't-platform', org: SRC_ROOT },
      { team_id: 't-retail', team_name: 'Retail', team_type: 'system', parent_team_id: null, org: 'bg-retail' },
      { team_id: 't-retail-devs', team_name: 'Retail Developers', team_type: 'internal', parent_team_id: 't-retail', org: 'bg-retail' },
      { team_id: 't-fin', team_name: 'Finance', team_type: 'system', parent_team_id: null, org: 'bg-fin' },
      { team_id: 't-fin-devs', team_name: 'Finance Developers', team_type: 'internal', parent_team_id: 't-fin', org: 'bg-fin' },
    ],
    assets: [
      { groupId: SRC_ROOT, assetId: 'shared-error-fragment', version: '1.1.0', type: 'raml-fragment', name: 'Shared error fragment' },
      { groupId: 'bg-retail', assetId: 'customer-types-fragment', version: '1.0.0', type: 'raml-fragment', name: 'Customer types fragment' },
      { groupId: 'bg-retail', assetId: 'custom-oauth-policy', version: '1.2.0', type: 'policy', name: 'Custom OAuth policy' },
      { groupId: 'bg-retail', assetId: 'acme-erp-connector', version: '2.0.1', type: 'connector', name: 'Acme ERP connector' },
      { groupId: 'bg-retail', assetId: 'customer-api-spec', version: '1.0.2', type: 'rest-api', name: 'Customer API' },
      { groupId: 'bg-retail', assetId: 'customer-api-spec', version: '1.0.3', type: 'rest-api', name: 'Customer API' },
      { groupId: 'bg-retail', assetId: 'customer-sapi', version: '1.0.3', type: 'app', name: 'customer-sapi' },
      { groupId: 'bg-fin', assetId: 'notify-sapi', version: '2.0.0', type: 'app', name: 'notify-sapi' },
      { groupId: 'bg-fin', assetId: 'payments-http-api', version: '1.0.0', type: 'http-api', name: 'Payments HTTP API' },
      { groupId: 'bg-fin', assetId: 'lending_mockapis', version: '1.0.8', type: 'rest-api', name: 'Lending_MockAPIs', format: 'oas' },
      { groupId: 'bg-retail', assetId: 'order-api-spec', version: '2.4.0', type: 'rest-api', name: 'Order API', icon: true },
      { groupId: 'bg-fin', assetId: 'pci-masking-fragment', version: '1.0.0', type: 'raml-fragment', name: 'PCI masking fragment' },
      { groupId: 'bg-fin', assetId: 'payments-api-spec', version: '2.1.0', type: 'rest-api', name: 'Payments API' },
      { groupId: 'bg-pay', assetId: 'ledger-api-spec', version: '1.0.0', type: 'rest-api', name: 'Ledger API' },
    ],
    apis: [
      { id: 1001, org: 'bg-retail', env: envId('bg-retail', 'Dev'), groupId: 'bg-retail', assetId: 'customer-api-spec', assetVersion: '1.0.2', instanceLabel: 'customer-api-dev', endpointUri: 'http://customer-sapi-dev.sg-s1.cloudhub.io', deployment: 'CH' },
      { id: 1002, org: 'bg-retail', env: envId('bg-retail', 'Prod'), groupId: 'bg-retail', assetId: 'customer-api-spec', assetVersion: '1.0.3', instanceLabel: 'customer-api-prod', endpointUri: 'https://customer-sapi.sg-s1.cloudhub.io', deployment: 'CH' },
      { id: 1003, org: 'bg-retail', env: envId('bg-retail', 'Prod'), groupId: 'bg-retail', assetId: 'order-api-spec', assetVersion: '2.4.0', instanceLabel: 'order-api-prod', endpointUri: 'https://order-papi.sg-s1.cloudhub.io', deployment: 'CH' },
      { id: 1004, org: 'bg-fin', env: envId('bg-fin', 'Prod'), groupId: 'bg-fin', assetId: 'payments-api-spec', assetVersion: '2.1.0', instanceLabel: 'payments-api-prod', endpointUri: 'https://dc-mumbai-hsa-01.acme.internal:8082/payments', deployment: 'HY' },
      { id: 1005, org: 'bg-pay', env: envId('bg-pay', 'Prod'), groupId: 'bg-pay', assetId: 'ledger-api-spec', assetVersion: '1.0.0', instanceLabel: 'ledger-api-prod', endpointUri: 'https://dc-mumbai-hsa-01.acme.internal:8082/ledger', deployment: 'HY' },
    ],
    policies: {
      1002: [
        { id: 1, order: 1, policyTemplateId: 'client-id-enforcement', groupId: MULE_GROUP, assetId: 'client-id-enforcement', assetVersion: '1.3.2', configurationData: { credentialsOriginHasHttpBasicAuthenticationHeader: 'customExpression', clientIdExpression: '#[attributes.headers["client_id"]]', clientSecretExpression: '#[attributes.headers["client_secret"]]' }, pointcutData: null },
        // real policies can carry their asset coordinates under `template` instead of at the top level
        { id: 2, order: 2, policyTemplateId: 'rate-limiting', template: { groupId: MULE_GROUP, assetId: 'rate-limiting', assetVersion: '1.4.0' }, configurationData: { rateLimits: [{ maximumRequests: 100, timePeriodInMilliseconds: 60000 }], clusterizable: true, exposeHeaders: true }, pointcutData: null },
      ],
      1003: [
        // PR-025: some responses name the configuration `configuration` and keep the identity under `template`
        { id: 3, policyId: 3, order: 1, policyTemplateId: 'custom-oauth-policy', template: { groupId: 'bg-retail', assetId: 'custom-oauth-policy', assetVersion: '1.2.0' }, configuration: { scopes: 'orders.read' }, pointcutData: null },
      ],
      1005: [
        { id: 4, order: 1, policyTemplateId: 'jwt-validation', groupId: MULE_GROUP, assetId: 'jwt-validation', assetVersion: '1.2.1', configurationData: { jwtOrigin: 'httpBearerAuthenticationHeader', signingMethod: 'rsa' }, pointcutData: null },
      ],
    },
    // PR-026: automated (environment-level) policies; the rule says where they apply
    automatedPolicies: [{ id: 'ap-1', org: 'bg-retail', ruleOfApplication: { organizationId: 'bg-retail', environmentId: envId('bg-retail', 'Prod') }, groupId: MULE_GROUP, assetId: 'client-id-enforcement', assetVersion: '1.3.2', configurationData: { credentialsOriginHasHttpBasicAuthenticationHeader: 'customExpression', clientIdExpression: '#[attributes.headers["client_id"]]', clientSecretExpression: '#[attributes.headers["client_secret"]]' }, pointcutData: null, order: 1, disabled: false }],
    // PR-027 / PR-028: client applications (with credentials only for a signed-in user, from the root org), SLA tiers per API
    // instance and contracts. The secrets are generated when the demo orgs are reset.
    clientApps: [
      { id: 301, name: 'Mobile App', url: 'https://mobile.example.invalid', description: 'Consumer mobile app', masterOrganizationId: SRC_ROOT, clientId: `app-${hex()}`, clientSecret: hex(), grantTypes: ['client_credentials', 'refresh_token'], redirectUri: ['https://mobile.example.invalid/callback'] },
      { id: 302, name: 'Partner Portal', url: 'https://partner.example.invalid', description: 'Partner-facing portal', masterOrganizationId: SRC_ROOT, clientId: `app-${hex()}`, clientSecret: hex(), grantTypes: [], redirectUri: [] },
      { id: 303, name: 'Batch Jobs', url: '', description: 'Nightly batch consumer', masterOrganizationId: SRC_ROOT, clientId: `app-${hex()}`, clientSecret: hex(), grantTypes: ['client_credentials'], redirectUri: [] },
    ],
    tiers: {
      1002: [{ id: 11, name: 'Gold', description: 'High volume', autoApprove: false, status: 'ACTIVE', limits: [{ visible: true, timePeriodInMilliseconds: 60000, maximumRequests: 1000 }] }, { id: 12, name: 'Silver', description: 'Standard', autoApprove: true, status: 'ACTIVE', limits: [{ visible: true, timePeriodInMilliseconds: 60000, maximumRequests: 100 }] }],
      1003: [{ id: 13, name: 'Gold', description: 'High volume', autoApprove: false, status: 'ACTIVE', limits: [{ visible: true, timePeriodInMilliseconds: 60000, maximumRequests: 500 }] }],
      1004: [{ id: 14, name: 'Silver', description: 'Standard', autoApprove: true, status: 'ACTIVE', limits: [{ visible: true, timePeriodInMilliseconds: 60000, maximumRequests: 50 }] }],
    },
    contracts: [
      { id: 701, apiId: 1002, applicationId: 301, status: 'APPROVED', requestedTierId: 11 },
      { id: 702, apiId: 1003, applicationId: 301, status: 'PENDING', requestedTierId: 13 },
      { id: 703, apiId: 1004, applicationId: 302, status: 'APPROVED', requestedTierId: 14 },
      { id: 704, apiId: 1005, applicationId: 302, status: 'REVOKED' },
    ],
    mqDest: {},
    bindings: { 'orders-ex': [{ exchangeId: 'orders-ex', queueId: 'orders-q', rules: {} }] },
    ch1: [
      { env: envId('bg-retail', 'Prod'), org: 'bg-retail', domain: 'customer-sapi', status: 'STARTED', region: 'ap-southeast-1', muleVersion: { version: '4.4.0' }, workers: { amount: 2, type: { name: 'Micro', weight: 0.2 } },
        fileName: 'customer-sapi-1.0.3-mule-application.jar', objectStoreV1: false, persistentQueues: false, staticIPsEnabled: true,
        properties: { 'api.id': '1002', 'db.host': 'db.retail.internal', 'http.port': '8081', 'db.password': '*****', 'anypoint.platform.client_id': 'src-env-client' } },
      { env: envId('bg-retail', 'Prod'), org: 'bg-retail', domain: 'order-papi', status: 'STARTED', region: 'ap-southeast-1', muleVersion: { version: '4.4.0' }, workers: { amount: 1, type: { name: 'Small', weight: 0.5 } },
        fileName: 'order-papi-2.4.0-mule-application.jar', objectStoreV1: true, persistentQueues: false, staticIPsEnabled: false,
        properties: { 'api.id': '1003', 'orders.queue': 'orders-q' } },
      { env: envId('bg-retail', 'Dev'), org: 'bg-retail', domain: 'customer-sapi-dev', status: 'STARTED', region: 'ap-southeast-1', muleVersion: { version: '3.9.5' }, workers: { amount: 1, type: { name: 'Micro', weight: 0.2 } }, fileName: 'customer-sapi-dev.zip', properties: {} },
    ],
    ch2: [
      { env: envId('bg-fin', 'Dev'), org: 'bg-fin', id: 'd-1', name: 'notify-sapi', status: 'APPLIED', target: { provider: 'MC', targetId: 'sg-shared', replicas: 1, deploymentSettings: { runtimeVersion: '4.6.0' } },
        application: { ref: { groupId: 'bg-fin', artifactId: 'notify-sapi', version: '2.0.0', packaging: 'jar' }, vCores: 0.2, status: 'RUNNING',
          configuration: { 'mule.agent.application.properties.service': { properties: { 'smtp.host': 'mail.internal' }, secureProperties: { 'smtp.password': '****' } } },
          integrations: { services: { objectStoreV2: { enabled: true } } } } },
      { env: envId('bg-fin', 'Prod'), org: 'bg-fin', id: 'd-rtf-1', name: 'payments-rtf-eapi', status: 'APPLIED', target: { provider: 'MC', targetId: RTF_FABRIC_ID, replicas: 2, deploymentSettings: { runtimeVersion: '4.6.2' } },
        application: { ref: { groupId: 'bg-fin', artifactId: 'payments-api-spec', version: '2.1.0', packaging: 'jar' }, vCores: 0.5, status: 'RUNNING',
          configuration: { 'mule.agent.application.properties.service': { properties: { 'api.id': '1004' }, secureProperties: {} } },
          integrations: { services: { objectStoreV2: { enabled: false } } } } },
    ],
    hybridServers: [
      { env: envId('bg-fin', 'Prod'), org: 'bg-fin', id: 501, name: 'dc-mumbai-hsa-01', status: 'RUNNING', muleVersion: '4.4.0' },
      { env: envId('bg-pay', 'Prod'), org: 'bg-pay', id: 502, name: 'dc-mumbai-hsa-02', status: 'RUNNING', muleVersion: '4.4.0' },
    ],
    hybridApps: [
      { env: envId('bg-fin', 'Prod'), org: 'bg-fin', id: 601, name: 'payments-eapi', status: 'STARTED', target: { name: 'dc-mumbai-hsa-01' } },
      { env: envId('bg-pay', 'Prod'), org: 'bg-pay', id: 602, name: 'ledger-sapi', status: 'STARTED', target: { name: 'dc-mumbai-hsa-02' } },
    ],
    privateSpaces: [{ org: SRC_ROOT, id: 'ps-1', name: 'sg-prod-space', region: 'ap-southeast-1', status: 'Running' }],
    fabrics: [{ org: 'bg-fin', id: RTF_FABRIC_ID, name: 'dc-k8s-prod', status: 'Active', version: '2.4.0', vendor: 'eks' }],
    idps: [{ provider_id: 'idp-1', name: 'Corporate Entra ID', type: { name: 'saml', description: 'SAML 2.0' } }, { provider_id: 'idp-2', name: 'Okta Workforce', type: { name: 'openid', description: 'OpenID Connect' } }],
    clientProviders: [{ provider_id: 'cp-1', name: 'Okta API clients', type: { name: 'openid', description: 'OpenID Connect dynamic client registration' } }],
    connectedApps: [{ client_id: 'ca-cicd-prod', client_name: 'Jenkins CI/CD (prod)', grant_types: ['client_credentials'] }, { client_id: 'ca-monitor', client_name: 'Splunk telemetry', grant_types: ['client_credentials'] }],
    secretGroups: { [envId('bg-retail', 'Prod')]: [{ name: 'retail-prod-tls', downloadable: false, meta: { id: 'sg-1' } }], [envId('bg-fin', 'Prod')]: [{ name: 'payments-mtls', downloadable: false, meta: { id: 'sg-2' } }] },
    gateways: { [envId('bg-fin', 'Prod')]: [{ id: 'gw-1', name: 'omni-dc-mumbai-01', status: 'CONNECTED', version: '1.13.5', mode: 'Connected Mode' }] },
    users: [
      { id: 'src-user-1', username: 'platform.admin', firstName: 'Platform', lastName: 'Admin', email: 'platform.admin@example.invalid', orgAdmin: true, enabled: true },
      { id: 'src-user-2', username: 'integration.lead', firstName: 'Integration', lastName: 'Lead', email: 'integration.lead@example.invalid', enabled: true },
      { id: 'src-user-3', username: 'new.hire', firstName: 'New', lastName: 'Hire', email: 'new.hire@example.invalid', enabled: true },
      { id: 'src-user-4', username: 'pending.person', firstName: 'Pending', lastName: 'Person', email: 'pending.person@example.invalid', enabled: true },
      { id: 'src-user-5', username: 'expired.person', firstName: 'Expired', lastName: 'Person', email: 'expired.person@example.invalid', enabled: true },
      { id: 'src-user-6', username: 'contractor.x', firstName: 'Contractor', lastName: 'X', email: 'contractor.x@example.invalid', enabled: false },
    ],
    // Legacy role groups and who holds them (PR-023). Role names are included so they can be matched in the target.
    roleGroups: [{ role_group_id: 'rg-1', name: 'Legacy Integrators', description: 'Role group from before teams', external_names: [], roles: [
      { role_id: 'r-chdev', name: 'CloudHub Developer', context_params: { org: 'bg-retail', envId: envId('bg-retail', 'Dev') } },
      { role_id: 'r-orgadmin', name: 'Organization Administrator', context_params: { org: SRC_ROOT } }] }],
    userRoleGroups: { 'src-user-2': [{ role_group_id: 'rg-1', name: 'Legacy Integrators' }] },
    teamRoles: {
      't-platform': [{ role_id: 'r-orgadmin', name: 'Organization Administrator', context_params: { org: SRC_ROOT } }, { role_id: 'r-chdev', name: 'CloudHub Developer', context_params: { org: 'bg-retail', envId: envId('bg-retail', 'Prod') } }],
      't-retail-devs': [{ role_id: 'r-chdev', name: 'CloudHub Developer', context_params: { org: 'bg-retail', envId: envId('bg-retail', 'Dev') } }, { role_id: 'r-legacy', name: 'Legacy Role Group', context_params: { org: 'bg-retail' } }],
    },
    teamMembers: {
      't-platform': [{ id: 'src-user-1', username: 'platform.admin', membership_type: 'maintainer' }, { id: 'src-user-9', username: 'contractor.x', membership_type: 'member' }, { id: 'src-user-3', username: 'new.hire', membership_type: 'maintainer' }, { id: 'src-user-5', username: 'expired.person', membership_type: 'member' }],
      't-retail-devs': [{ id: 'src-user-3', username: 'new.hire', membership_type: 'member' }],
      't-root': [{ id: 'src-user-3', username: 'new.hire', membership_type: 'member' }], // the system team "Everyone at <org>": never sent
    },
    teamMaps: { 't-platform': [{ external_group_name: 'anypoint-platform', provider_id: 'idp-1', membership_type: 'member' }, { external_group_name: 'okta-platform-admins', provider_id: 'idp-2', membership_type: 'maintainer' }] },
    capps: { 'ca-cicd-prod': { client_id: 'ca-cicd-prod', client_name: 'Jenkins CI/CD (prod)', grant_types: ['client_credentials'], audience: 'internal', scopes: [{ scope: 'read:applications', context_params: { org: 'bg-retail', envId: envId('bg-retail', 'Prod') } }, { scope: 'admin:cloudhub', context_params: { org: 'bg-retail', envId: envId('bg-retail', 'Prod') } }, { scope: 'profile' }] },
      'ca-monitor': { client_id: 'ca-monitor', client_name: 'Splunk telemetry', grant_types: ['client_credentials'], audience: 'internal', scopes: [{ scope: 'read:stats', context_params: { org: 'bg-fin', envId: envId('bg-fin', 'Prod') } }] } },
    targets: [{ id: 'sg-shared', name: 'Shared space (ap-southeast-1)', type: 'shared-space' }],
    deployments: [],
    published: {},
  };
  // MQ (same destinations in Retail Dev/Prod)
  const dests = [
    { queueId: 'orders-q', type: 'queue', defaultTtl: 604800000, defaultLockTtl: 120000, encrypted: false, deadLetterQueueId: 'orders-dlq', maxDeliveries: 10 },
    { queueId: 'orders-dlq', type: 'queue', defaultTtl: 1209600000, defaultLockTtl: 120000, encrypted: false },
    { queueId: 'invoices-fifo', type: 'fifo-queue', fifo: true, defaultTtl: 604800000, defaultLockTtl: 120000, encrypted: true },
    // PR-034 (hypothesis, from the 2026-11-19 screenshot): an exchange in the destinations list is named by `exchangeId`; it has no `queueId`
    { exchangeId: 'orders-ex', type: 'exchange', encrypted: false },
  ];
  src.mqDest[envId('bg-retail', 'Dev')] = clone(dests);
  src.mqDest[envId('bg-retail', 'Prod')] = clone(dests);

  const dst = {
    orgs: { [DST_ROOT]: { id: DST_ROOT, name: 'Acme Corp (Hyperforce)', parent: null, capacity: { vCoresProduction: 5, vCoresSandbox: 4, staticIps: 4 } } },
    envs: mkEnvs(DST_ROOT, [['Sandbox', false]]), // already exists → demonstrates idempotency
    teams: [{ team_id: 'hf-t-root', team_name: 'Acme Corp (Hyperforce)', team_type: 'system', parent_team_id: null, org: DST_ROOT }],
    assets: [], apis: [], policies: {}, automatedPolicies: [], clientApps: [], tiers: {}, contracts: [], mqDest: {}, bindings: {}, ch1: [], ch2: [], hybridServers: [], hybridApps: [], privateSpaces: [], fabrics: [], idps: [], clientProviders: [], connectedApps: [], secretGroups: {}, gateways: {}, published: {}, deployments: [],
    users: [{ id: 'demo-owner-user', username: 'platform.admin', firstName: 'Platform', lastName: 'Admin', email: 'platform.admin@example.invalid', orgAdmin: true },
      { id: 'demo-user-2', username: 'integration.lead', firstName: 'Integration', lastName: 'Lead', email: 'integration.lead@example.invalid', orgAdmin: false },
      { id: 'demo-user-3', username: 'mfa.user', firstName: 'Mfa', lastName: 'User', email: 'mfa.user@example.invalid', orgAdmin: true, mfa: true }],
    teamRoles: {}, teamMembers: {}, teamMaps: {}, capps: {}, roleGroups: [], userRoleGroups: {},
    // PR-022: invitations in the target. One still open, one that expired a week after it was sent.
    invites: [
      { id: 'inv-1', invited_email: 'pending.person@example.invalid', invited_at: Date.now() - 2 * 864e5, expires_at: Date.now() + 5 * 864e5 },
      { id: 'inv-2', invited_email: 'expired.person@example.invalid', invited_at: Date.now() - 10 * 864e5, expires_at: Date.now() - 3 * 864e5 },
    ],
    // PR-017: MuleSoft policy versions offered in the Hyperforce region's Exchange differ from the US cloud
    // (rate-limiting 1.4.0 used by the source isn't offered; 1.4.3 and 1.5.0 are)
    policyTemplates: [
      { groupId: MULE_GROUP, assetId: 'client-id-enforcement', version: '1.3.2' },
      { groupId: MULE_GROUP, assetId: 'rate-limiting', version: '1.4.3' }, { groupId: MULE_GROUP, assetId: 'rate-limiting', version: '1.5.0' },
      { groupId: MULE_GROUP, assetId: 'jwt-validation', version: '1.2.1' },
    ],
    roleCatalog: [{ role_id: 'hf-orgadmin', name: 'Organization Administrator' }, { role_id: 'hf-chdev', name: 'CloudHub Developer' }],
    idpsTarget: [{ provider_id: 'hf-idp-1', name: 'Corporate Entra ID' }],
    targets: [{ id: 'ps-hf-prod', name: 'hf-prod-space', type: 'private-space' }, { id: 'ps-hf-nonprod', name: 'hf-nonprod-space', type: 'private-space' }, { id: 'shared-hf', name: 'Shared space (Hyperforce region)', type: 'shared-space' }],
  };
  // PR-020 / PR-021: user sessions (authorization codes, access and refresh tokens) live per side, in memory
  for (const side of [src, dst]) { side.authCodes = new Map(); side.authTokens = new Map(); side.refreshTokens = new Map(); }
  src.root = SRC_ROOT; dst.root = DST_ROOT;
  return { source: src, target: dst };
}

function reset() { db = seed(); }
const cmpVer = (a, b) => { const pa = a.split('.').map(Number); const pb = b.split('.').map(Number); for (let i = 0; i < 3; i++) { if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0); } return 0; };

const tree = (s, id) => ({ id, name: s.orgs[id].name, subOrganizations: Object.values(s.orgs).filter((o) => o.parent === id).map((o) => tree(s, o.id)) });
const need = (cond, status, msg) => { if (!cond) throw new ApiError(status, msg, msg); };
const dst404 = (what) => new ApiError(404, `${what} not found`, `${what} not found`);
// PR-012: a Connected App's scopes are granted per business group and environment. Business groups and environments
// created during a run are not covered until a person adds them, so calls in them return 403.
// MOCK_UNSCOPED_NEW_ENVS=1 turns this on (read at request time); grantScopes() simulates the person adding the scopes.
const unscoped = (s, ...ids) => (s.unscoped || []).some((x) => ids.includes(x));
const deny403 = (label, body) => new ApiError(403, `${label} → 403`, body);
const APIM_UNAUTHORIZED = '{"name":"AuthorizationError","message":"Unauthorized"}';
// The parent must have room for the allocations its children get (vCores, static IPs)
function checkCapacity(s, parentId, ents, selfId) {
  const cap = (s.orgs[parentId] || {}).capacity || {};
  for (const [k, v] of Object.entries(ents)) {
    if (!v || typeof v.assigned !== 'number' || cap[k] === undefined) continue;
    const used = Object.values(s.orgs).filter((o) => o.parent === parentId && o.id !== selfId).reduce((n, o) => n + (((o.entitlements || {})[k] || {}).assigned || 0), 0);
    need(used + v.assigned <= cap[k], 400, `Insufficient ${k}: ${cap[k] - used} available`);
  }
}
// PR-025: API Manager rejects a policy without configuration (an assumption from the brief: the exact error is not yet seen)
const hasConfig = (c) => !!c && typeof c === 'object' && Object.keys(c).length > 0;
// PR-017: policy templates an org can apply: MuleSoft's as offered in the region, plus its own custom policies
// MOCK_POLICY_GROUP=<id>: the target keeps MuleSoft's out-of-the-box policies under another group than the US cloud does
const policyGroup = () => process.env.MOCK_POLICY_GROUP || MULE_GROUP;
// Exchange's view of those policies in a region (the target only): what GET /exchange/api/v2/assets can find
const mulePolicyAssets = (s) => (s.policyTemplates ? s.policyTemplates.filter((t) => t.groupId === MULE_GROUP).map((t) => ({ ...t, groupId: policyGroup(), type: 'policy' })) : []);
const policyCatalog = (s) => [...(s.policyTemplates ? s.policyTemplates.map((t) => (t.groupId === MULE_GROUP ? { ...t, groupId: policyGroup() } : t)) : [{ groupId: MULE_GROUP, assetId: 'client-id-enforcement', version: '1.3.2' }, { groupId: MULE_GROUP, assetId: 'rate-limiting', version: '1.4.0' }, { groupId: MULE_GROUP, assetId: 'jwt-validation', version: '1.2.1' }]),
  ...s.assets.filter((a) => a.type === 'policy').map((a) => ({ groupId: a.groupId, assetId: a.assetId, version: a.version }))];
/* ---- PR-020 / PR-021: two credentials per org ----
 * The service credential (a client-credentials Connected App) sends the token "mock-token". An admin session sends a
 * token this mock issued for a user (authorization code, refresh, /accounts/login) or, in demo mode, a pasted token
 * that starts with "demo-bearer-". Expired or unknown user tokens get 401 on every route (PR-021).
 * MOCK_ADMIN_TOKEN_TTL_MS sets the access token lifetime (default one hour, like the default session timeout).
 */
const rnd = () => crypto.randomBytes(12).toString('hex');
const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const tokenTtl = () => Number(process.env.MOCK_ADMIN_TOKEN_TTL_MS) || 3600000;
const UNAUTHORIZED = '{"message":"Unauthorized"}';
function issue(s, { userId, orgId, clientId, refresh, ttlMs, scope }) {
  const life = ttlMs || tokenTtl();
  const access = `mock-admin-${rnd()}`;
  s.authTokens.set(access, { userId, orgId: orgId || s.root, exp: Date.now() + life, scope });
  const out = { access_token: access, token_type: 'bearer', expires_in: Math.max(1, Math.round(life / 1000)) };
  if (scope) out.scope = scope; // the scopes the platform granted (OAuth token responses carry them)
  if (refresh) { const r = `mock-refresh-${rnd()}`; s.refreshTokens.set(r, { userId, orgId: orgId || s.root, clientId, scope }); out.refresh_token = r; }
  return out;
}
function caller(s, h) {
  const raw = String((h && (h.Authorization || h.authorization)) || '').replace(/^Bearer\s+/i, '');
  if (!raw || raw === 'mock-token') return { kind: 'service' };
  let t = s.authTokens.get(raw);
  if (!t && /^demo-bearer-/.test(raw)) { // demo convenience: a pasted demo token acts as the org admin
    const u = s.users.find((x) => x.orgAdmin && !x.mfa);
    t = { userId: u.id, orgId: s.root, exp: Date.now() + tokenTtl() }; s.authTokens.set(raw, t);
  }
  // PR-021: user access tokens expire with the session; the platform answers 401 until the client refreshes
  if (!t || t.exp <= Date.now()) throw new ApiError(401, 'Unauthorized → 401', UNAUTHORIZED);
  // MOCK_USER_API_NEEDS_SCOPE=<scope>: a user token without that scope is refused by every API (offline_access alone grants nothing)
  if (process.env.MOCK_USER_API_NEEDS_SCOPE && typeof t.scope === 'string' && !t.scope.split(/\s+/).includes(process.env.MOCK_USER_API_NEEDS_SCOPE)) throw new ApiError(401, 'Unauthorized → 401', UNAUTHORIZED);
  return { kind: 'admin', user: s.users.find((u) => u.id === t.userId) || { id: t.userId }, orgId: t.orgId, scope: t.scope };
}
// PR-024: in user mode the signed-in user is the only credential; see gap() below for what it may reach
// PR-020: operations a client-credentials Connected App is refused, whatever its scopes (real 403 wording, OQ-007)
const NOT_AUTHORIZED = '{"message":"Not authorized to access this resource"}';
const adminOnly = (who, label) => { if (who.kind !== 'admin') throw new ApiError(403, `${label} → 403`, NOT_AUTHORIZED); };
// PR-028: an API instance must exist in that business group and environment
const apiOf = (s, bg, env, id) => { const a = s.apis.find((x) => String(x.id) === String(id) && x.env === env && x.org === bg); need(a, 404, '{"message":"API instance not found in this environment"}'); return a; };
const tierOf = (s, c) => (c.requestedTierId == null ? undefined : (s.tiers[c.apiId] || []).find((t) => t.id === c.requestedTierId));
// MOCK_ME_NEEDS_PROFILE=1: a user token without the profile scope is refused on /me and /profile (an assumption: offline_access
// alone grants no permissions). A token with no recorded scope (a pasted demo token) is not affected.
const needProfile = (who, label) => { if (process.env.MOCK_ME_NEEDS_PROFILE && who.kind === 'admin' && typeof who.scope === 'string' && !/(^|\s)profile(\s|$)/.test(who.scope)) throw new ApiError(401, `${label} → 401`, UNAUTHORIZED); };
const isOrgAdmin = (who) => !!(who && who.kind === 'admin' && who.user && who.user.orgAdmin);
// PR-024: the PR-012 gap applies to a Connected App and to a signed-in user who is not an organization administrator
const gap = (who, s, ...ids) => !isOrgAdmin(who) && unscoped(s, ...ids);

// PR-016: public assets that exist in the US cloud Exchange but not in the Hyperforce region's Exchange
const PUBLIC_GROUPS_MISSING_IN_REGION = ['org.mule.examples'];

const routes = [
  // ---- PR-020 / PR-021: user sessions
  ['POST', /^\/accounts\/api\/v2\/oauth2\/token$/, (s, m, q, b) => {
    const g = b && b.grant_type;
    if (g === 'authorization_code') {
      const c = s.authCodes.get(b.code);
      need(c && !c.used && c.exp > Date.now(), 400, '{"error":"invalid_grant","error_description":"The authorization code is invalid, expired or already used"}');
      c.used = true;
      need(b.client_id === c.clientId && b.client_secret, 401, '{"error":"invalid_client"}');
      need(b.redirect_uri === c.redirectUri, 400, '{"error":"invalid_grant","error_description":"redirect_uri does not match the authorization request"}');
      if (c.challenge) need(b.code_verifier && b64url(crypto.createHash('sha256').update(String(b.code_verifier)).digest()) === c.challenge, 400, '{"error":"invalid_grant","error_description":"PKCE code_verifier does not match"}');
      // documented: without offline_access an authorization-code grant returns no refresh token
      return issue(s, { userId: c.userId, clientId: c.clientId, scope: c.scope, refresh: /(^|\s)offline_access(\s|$)/.test(c.scope || '') });
    }
    if (g === 'refresh_token') {
      const r = s.refreshTokens.get(b.refresh_token);
      need(r && r.clientId === b.client_id, 400, '{"error":"invalid_grant","error_description":"Invalid refresh token"}');
      s.refreshTokens.delete(b.refresh_token); // rotated
      return issue(s, { userId: r.userId, orgId: r.orgId, clientId: r.clientId, scope: r.scope, refresh: true });
    }
    return need(false, 400, '{"error":"unsupported_grant_type"}');
  }],
  ['POST', /^\/accounts\/login$/, (s, m, q, b) => {
    const u = s.users.find((x) => x.username === (b && b.username));
    need(u && b.password === DEMO_PASSWORD, 401, '{"message":"Invalid username or password"}');
    // assumption: an MFA account can't use /accounts/login (MFA can't be waived for user accounts; docs, 2026-11)
    need(!u.mfa, 401, '{"message":"Multi-factor authentication is required for this user"}');
    const t = issue(s, { userId: u.id });
    return { access_token: t.access_token, token_type: 'bearer', redirectUrl: '/home/' };
  }],
  // The response shape is an assumption (not documented): user.organization.id, roles with context_params.org
  ['GET', /^\/accounts\/api\/profile$/, (s, m, q, b, h, side, who) => {
    // what the web app reads; the same user as /me, flat
    needProfile(who, 'GET /accounts/api/profile');
    if (who.kind === 'service') throw new ApiError(403, 'GET /accounts/api/profile → 403', NOT_AUTHORIZED);
    const u = who.user;
    return { id: u.id, username: u.username, firstName: u.firstName, lastName: u.lastName, email: u.email, organization: { id: who.orgId, name: (s.orgs[who.orgId] || {}).name || 'Another organization' }, organizationId: who.orgId };
  }],
  ['GET', /^\/accounts\/api\/me$/, (s, m, q, b, h, side, who) => {
    if (process.env.MOCK_NO_ME) throw new ApiError(404, 'GET /accounts/api/me → 404', '{"message":"Not found"}');
    needProfile(who, 'GET /accounts/api/me');
    if (who.kind === 'service') return { client: { client_id: 'mock-service-app', name: 'Demo Connected App' } };
    const u = who.user;
    return { user: { id: u.id, username: u.username, firstName: u.firstName, lastName: u.lastName, email: u.email, organizationId: who.orgId,
      organization: { id: who.orgId, name: (s.orgs[who.orgId] || {}).name || 'Another organization' },
      roles: u.orgAdmin ? [{ role_id: 'r-org-admin', name: 'Organization Administrator', context_params: { org: who.orgId } }] : [] } };
  }],
  ['GET', /^\/accounts\/api\/organizations\/([^/]+)\/hierarchy$/, (s, m, q, b, h, side) => {
    if (side === 'target') throw dst404('hierarchy'); // forces the client fallback path to be exercised
    need(s.orgs[m[1]], 404, 'org not found'); return tree(s, m[1]);
  }],
  ['GET', /^\/accounts\/api\/organizations\/([^/]+)$/, (s, m) => {
    const o = s.orgs[m[1]]; need(o, 404, 'org not found');
    return { id: o.id, name: o.name, ...(o.settings || {}), entitlements: o.entitlements || {}, subOrganizationIds: Object.values(s.orgs).filter((x) => x.parent === o.id).map((x) => x.id) };
  }],
  ['POST', /^\/accounts\/api\/organizations$/, (s, m, q, b, h, side, who) => {
    need(b && b.name && b.parentOrganizationId && b.ownerId, 400, 'name, parentOrganizationId and ownerId are required');
    need(s.orgs[b.parentOrganizationId], 404, 'parent org not found');
    // PR-001: the owner must be an existing user in the target org (real error: 400 "The user does not exist")
    need((s.users || []).some((u) => u.id === b.ownerId), 400, 'The user does not exist');
    // PR-019: only an admin of the parent can set entitlements, and a Connected App can't be one, even with every scope
    // (real run 2026-11-10). MOCK_ALLOW_ENTITLEMENTS=1 simulates a caller that may (to exercise the allocation path).
    const ents = b.entitlements && Object.keys(b.entitlements).length ? b.entitlements : null;
    // An organization administrator signed in as a user (admin session) is an admin of every parent.
    if (ents) need(!!process.env.MOCK_ALLOW_ENTITLEMENTS || isOrgAdmin(who), 403, 'Only an admin of the parent sub organization can update the entitlements');
    checkCapacity(s, b.parentOrganizationId, ents || {});
    // Entitlements a business group gets when created without any (an assumption until a real one is read back)
    const id = `mock-bg-${++seq}`; s.orgs[id] = { id, name: b.name, parent: b.parentOrganizationId, entitlements: { createSubOrgs: true, createEnvironments: true, globalDeployment: false, ...Object.fromEntries(Object.entries(ents || {}).filter(([, v]) => v && typeof v.assigned === 'number')) } };
    s.teams.push({ team_id: `mock-t-${id}`, team_name: b.name, team_type: 'system', parent_team_id: null, org: id });
    if (process.env.MOCK_UNSCOPED_NEW_ENVS) (s.unscoped = s.unscoped || []).push(id); // PR-012
    return { id, name: b.name, parentOrganizationId: b.parentOrganizationId };
  }],
  // PR-019: updating a business group's entitlements has the same rule as setting them at creation
  ['PUT', /^\/accounts\/api\/organizations\/([^/]+)$/, (s, m, q, b, h, side, who) => {
    const o = s.orgs[m[1]]; need(o, 404, 'org not found');
    const ents = (b && b.entitlements) || {};
    if (Object.keys(ents).length) need(!!process.env.MOCK_ALLOW_ENTITLEMENTS || isOrgAdmin(who), 403, 'Only an admin of the parent sub organization can update the entitlements');
    checkCapacity(s, o.parent, ents, m[1]);
    o.entitlements = { ...(o.entitlements || {}), ...ents };
    return { id: o.id, name: o.name, entitlements: o.entitlements };
  }],
  ['GET', /^\/accounts\/api\/organizations\/([^/]+)\/environments$/, (s, m) => ({ data: s.envs.filter((e) => e.organizationId === m[1]), total: s.envs.filter((e) => e.organizationId === m[1]).length })],
  ['POST', /^\/accounts\/api\/organizations\/([^/]+)\/environments$/, (s, m, q, b) => {
    need(s.orgs[m[1]], 404, 'org not found'); need(b && b.name, 400, 'name required');
    // seen in a real run: an existing business group whose entitlements don't allow new environments
    if (s.orgs[m[1]].entitlements && s.orgs[m[1]].entitlements.createEnvironments === false) throw new ApiError(403, `POST ${m[0]} → 403`, 'The organization is not entitled to be able to create new environments.');
    const e = { id: `mock-env-${++seq}`, name: b.name, type: b.type || 'sandbox', isProduction: !!b.isProduction, organizationId: m[1] }; s.envs.push(e);
    if (process.env.MOCK_UNSCOPED_NEW_ENVS) (s.unscoped = s.unscoped || []).push(e.id); // PR-012
    return e;
  }],
  ['GET', /^\/accounts\/api\/organizations\/([^/]+)\/teams$/, (s, m) => ({ data: s.teams.filter((t) => t.org === m[1]).map(({ org, ...t }) => t), total: s.teams.filter((t) => t.org === m[1]).length })],
  ['POST', /^\/accounts\/api\/organizations\/([^/]+)\/teams$/, (s, m, q, b) => {
    need(b && b.team_name && b.parent_team_id, 400, 'team_name and parent_team_id required');
    const t = { team_id: `mock-team-${++seq}`, team_name: b.team_name, team_type: 'internal', parent_team_id: b.parent_team_id, org: m[1] }; s.teams.push(t); return { team_id: t.team_id, team_name: t.team_name };
  }],
  ['GET', /^\/exchange\/api\/v2\/assets\/([^/]+)\/([^/]+)$/, (s, m) => { // an asset without a version: its latest version and the versions it has
    const all = mulePolicyAssets(s).filter((t) => t.groupId === m[1] && t.assetId === m[2]);
    need(all.length, 404, 'asset not found');
    const top = all.reduce((a, t) => (cmpVer(t.version, a.version) > 0 ? t : a));
    return { groupId: m[1], assetId: m[2], type: 'policy', version: top.version, versions: all.map((t) => ({ version: t.version })) };
  }],
  ['GET', /^\/exchange\/api\/v2\/assets$/, (s, m, q) => {
    if (q.search) { // search by text: the latest version of each matching MuleSoft policy
      const top = {};
      for (const t of mulePolicyAssets(s).filter((x) => x.assetId.includes(String(q.search)))) if (!top[t.assetId] || cmpVer(t.version, top[t.assetId].version) > 0) top[t.assetId] = t;
      return Object.values(top).map((t) => ({ ...t, organizationId: t.groupId }));
    }
    // like Exchange search: latest version per asset
    const latest = {};
    for (const a of s.assets.filter((x) => !q.organizationId || x.groupId === q.organizationId)) {
      const k = `${a.groupId}/${a.assetId}`;
      if (!latest[k] || cmpVer(a.version, latest[k].version) > 0) latest[k] = a;
    }
    return Object.values(latest).map((a) => ({ ...a, organizationId: a.groupId }));
  }],
  ['GET', /^\/exchange\/api\/v2\/assets\/([^/]+)\/([^/]+)\/([^/]+)$/, (s, m) => {
    const a = s.assets.find((x) => x.groupId === m[1] && x.assetId === m[2] && x.version === m[3]); need(a, 404, 'asset not found');
    const base = `mock://exchange/${m[1]}/${m[2]}/${m[3]}`;
    const pom = { classifier: '', packaging: 'pom', downloadURL: `${base}/pom` };
    const files = a.format === 'oas' ? [
      { classifier: 'oas', packaging: 'zip', downloadURL: `${base}/oas.zip`, mainFile: 'lending.yaml' },
      { classifier: 'raml', packaging: 'zip', downloadURL: `${base}/raml.zip`, mainFile: 'lending.raml' }, // converted, not flagged as generated
      { classifier: 'fat-oas', packaging: 'zip', downloadURL: `${base}/fat-oas.zip`, isGenerated: true },
    ] : {
      'rest-api': [{ classifier: 'raml', packaging: 'zip', downloadURL: `${base}/raml.zip`, mainFile: a.main || 'api.raml' }, { classifier: 'fat-raml', packaging: 'zip', downloadURL: `${base}/fat-raml.zip`, isGenerated: true }, { classifier: 'oas', packaging: 'zip', downloadURL: `${base}/oas.zip`, isGenerated: true }],
      'raml-fragment': [{ classifier: 'raml-fragment', packaging: 'zip', downloadURL: `${base}/frag.zip`, mainFile: 'fragment.raml' }],
      policy: [{ classifier: 'policy-definition', packaging: 'yaml', downloadURL: `${base}/def.yaml` }, { classifier: 'mule-plugin', packaging: 'jar', downloadURL: `${base}/impl.jar` }, pom],
      connector: [{ classifier: 'mule-plugin', packaging: 'jar', downloadURL: `${base}/plugin.jar` }, pom],
      app: [{ classifier: 'mule-application', packaging: 'jar', downloadURL: `${base}/app.jar` }, pom],
      'http-api': [],
      // PR-015: MCP server assets list a metadata .json next to a .zip package that doesn't contain that .json
      // (approximation of the real shape until a sanitised asset detail is recorded)
      mcp: [{ classifier: 'mcp-metadata', packaging: 'json', downloadURL: `${base}/mcp.json`, mainFile: 'mcp-metadata.json' }, { classifier: 'mcp-metadata', packaging: 'zip', downloadURL: `${base}/mcp.zip` }],
      // PR-030 (hypothesis, from the 2026-11-16 run): a custom connector lists a file whose classifier has dots (the Mule version it was modelled for);
      // Exchange derives that file from the jar, and a form field named for it is refused
      extension: [{ classifier: 'mule-plugin', packaging: 'jar', downloadURL: `${base}/plugin.jar` }, { classifier: 'extension-model-4.1.1', packaging: 'json', downloadURL: `${base}/ext-model.json` }, pom],
      // PR-031 (hypothesis, the same shape as MCP): an agent lists its JSON files next to an a2a-card .zip; uploading the .zip with the JSON fails on the mainFile
      agent: [
        { classifier: 'a2a-card', packaging: 'json', downloadURL: `${base}/a2a-card.json`, mainFile: 'a2a-card.json' }, { classifier: 'agent-metadata', packaging: 'json', downloadURL: `${base}/agent-metadata.json` },
        { classifier: 'original-a2a-card', packaging: 'json', downloadURL: `${base}/original-a2a-card.json` }, { classifier: 'original-agent-metadata', packaging: 'json', downloadURL: `${base}/original-agent-metadata.json` },
        { classifier: 'a2a-card', packaging: 'zip', downloadURL: `${base}/a2a.zip` },
      ],
      // PR-032 (hypothesis): an LLM asset discovered from an external platform has metadata only: no files to publish
      llm: [],
    }[a.type] || [];
    // PR-014: assets with an icon list it as a file; its download URL can return 404, and it isn't needed to publish
    if (a.icon) files.push({ classifier: 'icon', packaging: 'png', downloadURL: `${base}/icon/png` });
    // PR-003: real asset files also carry an externalLink that is unreliable ("fetch failed"); downloadURL works
    for (const f of files) f.externalLink = f.downloadURL.replace('mock://exchange/', 'mock://external/');
    const deps = a.dependencies || (a.assetId === 'customer-api-spec' ? [{ groupId: 'bg-retail', assetId: 'customer-types-fragment', version: '1.0.0' }, { groupId: SRC_ROOT, assetId: 'shared-error-fragment', version: '1.1.0' }] : []);
    return { ...a, apiVersion: a.type === 'rest-api' ? 'v1' : undefined, description: `${a.name} (demo)`, files, dependencies: deps };
  }],
  ['POST', /^\/exchange\/api\/v2\/organizations\/([^/]+)\/assets\/([^/]+)\/([^/]+)\/([^/]+)$/, async (s, m, q, b, h) => {
    const zipEntries = new Set(); let zips = 0;
    for (const [k, v] of Object.entries(b || {})) {
      if (!k.startsWith('files.') || !k.endsWith('.zip') || !v || !v.buf) continue;
      let zip; try { zip = await JSZip.loadAsync(v.buf); } catch { continue; }
      zips++; for (const n of Object.keys(zip.files)) zipEntries.add(n);
      const ej = zip.file('exchange.json');
      // MOCK_STRICT_EXCHANGEJSON=<assetId>: reject any packaged exchange.json for that asset (exercises the fallback)
      need(!(ej && (process.env.MOCK_STRICT_EXCHANGEJSON || '').split(',').includes(m[3])), 400, '{"status":400,"code":"INVALID_ASSET_METADATA","message":"The asset is invalid","details":{"errors":["The properties of the exchange.json file contained in the package do not correspond to the properties supplied at publication: metadata"]}}');
      if (ej) {
        const j = JSON.parse(await ej.async('string'));
        const bad = [];
        if (j.groupId !== m[2] || j.assetId !== m[3] || j.version !== m[4]) bad.push('groupId/assetId/version');
        if ('organizationId' in j && j.organizationId !== m[2]) bad.push('organizationId');
        if (b.description !== undefined && j.description === undefined) bad.push('description');
        if (b.name !== undefined && j.name !== undefined && b.name !== j.name) bad.push('name');
        const fk = k.split('.')[1]; if (j.classifier && fk !== j.classifier) bad.push(`classifier (${fk} vs ${j.classifier})`);
        if (b['properties.mainFile'] !== undefined && b['properties.mainFile'] !== j.main) bad.push('mainFile');
        if (b['properties.apiVersion'] !== undefined && b['properties.apiVersion'] !== j.apiVersion) bad.push('apiVersion');
        need(!bad.length, 400, `{"status":400,"code":"INVALID_ASSET_METADATA","message":"The asset is invalid","details":{"errors":["The properties of the exchange.json file contained in the package do not correspond to the properties supplied at publication: ${bad.join(', ')}"]}}`);
      }
      for (const f of Object.values(zip.files)) {
        if (f.dir) continue;
        const text = /\.(raml|ya?ml|json)$/.test(f.name) ? await f.async('string') : '';
        for (const ref of [...f.name.matchAll(/exchange_modules\/([^/]+)\//g), ...text.matchAll(/exchange_modules\/([^/]+)\//g)]) need(s.orgs[ref[1]], 400, `broken reference: exchange_modules/${ref[1]} is not a group in this org`);
      }
    }
    // PR-015: the declared mainFile must be a file inside the uploaded package
    const main = b && b['properties.mainFile'];
    if (main && zips) need(zipEntries.has(main), 400, `{"status":400,"code":"INVALID_ASSET_METADATA","message":"The asset is invalid","details":{"errors":["The mainFile: ${main} could not be found within the package"]}}`);
    // PR-015: an MCP asset is its metadata .json; uploading the .zip next to it fails even though the zip contains it
    if (b && b.type === 'mcp' && zips) need(false, 400, `{"status":400,"code":"INVALID_ASSET_METADATA","message":"The asset is invalid","details":{"errors":["The mainFile: ${main || 'mcp-metadata.json'} could not be found within the package"]}}`);
    // PR-031 (hypothesis, the same shape as MCP): an agent is its metadata .json files; the a2a-card .zip next to them is refused the same way
    if (b && b.type === 'agent' && zips) need(false, 400, `{"status":400,"code":"INVALID_ASSET_METADATA","message":"The asset is invalid","details":{"errors":["The mainFile: ${main || 'a2a-card.json'} could not be found within the package"]}}`);
    // PR-018 (hypothesis from the 2026-11-09 run): a main file name with spaces or parentheses gets a bare 400
    if (main && /[\s()]/.test(main)) need(false, 400, '{"status":400,"message":"Bad Request"}');
    // PR-016: every dependency must resolve in the target Exchange (assets in this org, or public assets the region has)
    for (const d of [].concat((b && b.dependencies) || [])) {
      const [dg, da, dv] = String(d).split(':');
      const found = s.assets.some((x) => x.groupId === dg && x.assetId === da && x.version === dv) || (!s.orgs[dg] && !PUBLIC_GROUPS_MISSING_IN_REGION.includes(dg));
      need(found, 400, `{"status":400,"code":"DEPENDENCIES_RETRIEVER_ERROR","message":"Some of the requested dependencies could not be found","details":{"errors":["The following asset couldn't be found: {\\"groupId\\":\\"${dg}\\",\\"assetId\\":\\"${da}\\",\\"version\\":\\"${dv}\\"}"]}}`);
    }
    need(h['x-sync-publication'] === 'true', 400, 'x-sync-publication header expected');
    need(s.orgs[m[2]], 404, `group ${m[2]} is not an org or business group in this organization`);
    const fileKeys = Object.keys(b || {}).filter((k) => k.startsWith('files.'));
    need(!fileKeys.some((k) => /fat-/.test(k)), 400, 'generated packages (fat-raml / fat-oas) must not be uploaded');
    // PR-030: a file part is named files.<classifier>.<packaging> or files.<packaging>; a classifier with a dot (extension-model-4.1.1) can't be told from the packaging
    const badId = fileKeys.find((k) => !/^files\.([A-Za-z0-9_-]+\.)?[A-Za-z0-9]+$/.test(k));
    need(!badId, 400, `{"status":400,"code":"INVALID_FILE_IDENTIFIER_ERROR","message":"Invalid form-data field's name. The fields that have an attached file must respect the following convention: files.classifier.packaging or files.packaging","details":{"errors":["The file identifier '${badId}' is not valid"]}}`);
    need(fileKeys.length || ['http-api', 'custom'].includes(b.type), 400, 'no files and no type');
    if (fileKeys.some((k) => k.endsWith('.jar'))) need(b['files.pom.xml'], 400, 'jar-based assets need a POM');
    if (b['files.pom.xml']) {
      const extra = Object.keys(b).filter((k) => !k.startsWith('files.'));
      need(!extra.length, 400, `{"status":400,"code":"POM_VALIDATION_ERROR","message":"Cannot specify asset's property, if a pom file was attached","fields":${JSON.stringify(extra)}}`);
    }
    need(!s.assets.some((x) => x.groupId === m[2] && x.assetId === m[3] && x.version === m[4]), 409, 'asset version already exists');
    const type = b.type || (fileKeys.some((k) => k.startsWith('files.mule-application')) ? 'app' : fileKeys.some((k) => k.startsWith('files.raml-fragment')) ? 'raml-fragment' : fileKeys.some((k) => k.startsWith('files.policy-definition')) ? 'policy' : fileKeys.some((k) => k.startsWith('files.mule-plugin')) ? 'connector' : 'rest-api');
    s.assets.push({ groupId: m[2], assetId: m[3], version: m[4], type, name: b.name || m[3] });
    s.published[`${m[2]}/${m[3]}/${m[4]}`] = { fields: Object.fromEntries(Object.entries(b).map(([k, v]) => [k, v && v.buf ? { size: v.size, name: v.name } : v])) };
    return { status: 'completed', groupId: m[2], assetId: m[3], version: m[4] };
  }],
  ['GET', /^\/accounts\/api\/organizations\/([^/]+)\/users$/, (s) => ({ data: s.users, total: s.users.length })],
  // PR-022 / PR-029: invitations. Local users can't be created through the API; they are invited and become users when they
  // accept. Invitations expire after a week; there is no resend (a new invitation is posted). CONFIRMED against a real org
  // (teams-based target): the body is a top-level ARRAY of { email, teams?: [{ team_id, membership_type }] }, sent to the
  // ROOT organization (not a business group, not /accounts/api/invites). Anything else is "Request failed to validate against
  // RAML definition"; a team ID that isn't in the org is refused. 25 users per call is an assumption (the utility's own limit).
  ['GET', /^\/accounts\/api\/organizations\/([^/]+)\/invites$/, (s, m, q, b, h, side, who) => {
    adminOnly(who, `GET ${m[0]}`);
    need(m[1] === s.root, 404, '{"message":"Organization not found: invitations belong to the root organization"}');
    const list = (s.invites || []).map((i) => ({ id: i.id, invited_email: i.invited_email, invited_at: new Date(i.invited_at).toISOString(), expires_at: new Date(i.expires_at).toISOString(), status: i.expires_at < Date.now() ? 'expired' : 'pending' }));
    return { data: list, total: list.length };
  }],
  ['POST', /^\/accounts\/api\/organizations\/([^/]+)\/invites$/, (s, m, q, b, h, side, who) => {
    adminOnly(who, `POST ${m[0]}`);
    need(m[1] === s.root, 404, '{"message":"Organization not found: invitations belong to the root organization"}');
    const RAML = 'Request failed to validate against RAML definition';
    need(Array.isArray(b) && b.length > 0 && b.length <= 25, 400, RAML);
    for (const x of b) {
      const shape = x && typeof x === 'object' && !Array.isArray(x) && typeof x.email === 'string' && /^[^@\s]+@[^@\s]+$/.test(x.email) && Object.keys(x).every((k) => k === 'email' || k === 'teams');
      // MOCK_ECHO_EMAIL=1: the refusal repeats the email (a platform may), to prove emails are masked in results and logs
      need(shape, 400, process.env.MOCK_ECHO_EMAIL && x && x.email ? `${RAML}: invalid invitation for ${x.email}` : RAML);
      if ('teams' in x) {
        need(Array.isArray(x.teams), 400, RAML);
        for (const t of x.teams) {
          need(t && typeof t === 'object' && typeof t.team_id === 'string' && ['member', 'maintainer'].includes(t.membership_type) && Object.keys(t).every((k) => k === 'team_id' || k === 'membership_type'), 400, RAML);
          need(s.teams.some((tt) => tt.team_id === t.team_id), 400, '{"message":"The team does not exist in this organization"}');
        }
      } else if (process.env.MOCK_INVITE_REQUIRES_TEAMS_KEY) need(false, 400, RAML); // MOCK_INVITE_REQUIRES_TEAMS_KEY=1: the key is required
    }
    for (const x of b) {
      const email = x.email.toLowerCase();
      need(!s.users.some((u) => (u.email || '').toLowerCase() === email), 409, '{"message":"This email already belongs to a user of the organization"}');
      need(!(s.invites || []).some((i) => i.invited_email.toLowerCase() === email && i.expires_at >= Date.now()), 409, '{"message":"This email already has a pending invitation"}');
    }
    return b.map((x) => {
      const i = { id: `inv-${++seq}`, invited_email: x.email, invited_at: Date.now(), expires_at: Date.now() + 7 * 864e5 };
      (s.invites = s.invites || []).push(i);
      return { id: i.id, code: `mock-invite-code-${rnd()}`, invited_email: i.invited_email, status: 'pending' };
    });
  }],
  // PR-023: legacy role groups
  ['GET', /^\/accounts\/api\/organizations\/([^/]+)\/rolegroups$/, (s, m, q, b, h, side, who) => { adminOnly(who, `GET ${m[0]}`); return { data: (s.roleGroups || []).map(({ roles, ...g }) => g), total: (s.roleGroups || []).length }; }],
  ['POST', /^\/accounts\/api\/organizations\/([^/]+)\/rolegroups$/, (s, m, q, b, h, side, who) => {
    adminOnly(who, `POST ${m[0]}`);
    need(b && b.name, 400, 'name required');
    need(!(s.roleGroups || []).some((g) => g.name === b.name), 409, '{"message":"A role group with this name already exists"}');
    const g = { role_group_id: `rg-${++seq}`, name: b.name, description: b.description || '', external_names: b.external_names || [], roles: [] };
    (s.roleGroups = s.roleGroups || []).push(g);
    return { role_group_id: g.role_group_id, name: g.name };
  }],
  ['GET', /^\/accounts\/api\/organizations\/([^/]+)\/rolegroups\/([^/]+)\/roles$/, (s, m, q, b, h, side, who) => {
    adminOnly(who, `GET ${m[0]}`);
    const g = (s.roleGroups || []).find((x) => x.role_group_id === m[2]); need(g, 404, 'role group not found');
    return { data: g.roles };
  }],
  ['POST', /^\/accounts\/api\/organizations\/([^/]+)\/rolegroups\/([^/]+)\/roles$/, (s, m, q, b, h, side, who) => {
    adminOnly(who, `POST ${m[0]}`);
    const g = (s.roleGroups || []).find((x) => x.role_group_id === m[2]); need(g, 404, 'role group not found');
    need(Array.isArray(b), 400, 'array of roles expected');
    for (const r of b) { need(!s.roleCatalog || s.roleCatalog.some((x) => x.role_id === r.role_id), 400, `unknown role ${r.role_id}`); if (r.context_params && r.context_params.org) need(s.orgs[r.context_params.org], 400, `unknown org ${r.context_params.org}`); }
    g.roles.push(...b.map((r) => ({ ...r, name: ((s.roleCatalog || []).find((x) => x.role_id === r.role_id) || {}).name })));
    return {};
  }],
  ['GET', /^\/accounts\/api\/organizations\/([^/]+)\/users\/([^/]+)\/rolegroups$/, (s, m, q, b, h, side, who) => { adminOnly(who, `GET ${m[0]}`); return { data: (s.userRoleGroups || {})[m[2]] || [] }; }],
  ['GET', /^\/accounts\/api\/organizations\/([^/]+)\/roles$/, (s, m, q, b, h, side) => { if (side === 'source') throw dst404('roles'); return { data: s.roleCatalog }; }],
  ['GET', /^\/accounts\/api\/organizations\/([^/]+)\/teams\/([^/]+)\/roles$/, (s, m) => ({ data: s.teamRoles[m[2]] || [] })],
  ['POST', /^\/accounts\/api\/organizations\/([^/]+)\/teams\/([^/]+)\/roles$/, (s, m, q, b, h, side, who) => {
    need(Array.isArray(b), 400, 'array of role assignments expected');
    for (const r of b) { need(s.roleCatalog.some((x) => x.role_id === r.role_id), 400, `unknown role ${r.role_id}`); if (r.context_params.org) need(s.orgs[r.context_params.org], 400, `unknown org ${r.context_params.org}`); }
    // PR-020: a Connected App may assign Exchange roles only; other team roles need a user (admin session).
    // Assumption from the brief, not yet seen in a real run (the Connected App assigned team roles in existing
    // environments in the 2026-11-09 run): verify in a sandbox.
    const roleName = (r) => (s.roleCatalog.find((x) => x.role_id === r.role_id) || {}).name || '';
    if (who.kind === 'service' && !b.every((r) => /^Exchange /.test(roleName(r)))) throw new ApiError(403, `POST ${m[0]} → 403`, NOT_AUTHORIZED);
    // PR-012: assigning a role bound to a business group or environment the caller isn't scoped for: a Connected App's
    // scopes, or a signed-in user who isn't an organization administrator
    if (b.some((r) => gap(who, s, r.context_params && r.context_params.org, r.context_params && r.context_params.envId))) throw deny403(`POST ${m[0]}`, 'Forbidden');
    (s.teamRoles[m[2]] = s.teamRoles[m[2]] || []).push(...b); return {};
  }],
  ['GET', /^\/accounts\/api\/organizations\/([^/]+)\/teams\/([^/]+)\/members$/, (s, m) => ({ data: s.teamMembers[m[2]] || [] })],
  ['PUT', /^\/accounts\/api\/organizations\/([^/]+)\/teams\/([^/]+)\/members\/([^/]+)$/, (s, m, q, b) => {
    const u = s.users.find((x) => x.id === m[3]); need(u, 404, 'user not found');
    (s.teamMembers[m[2]] = s.teamMembers[m[2]] || []).push({ id: u.id, username: u.username, membership_type: (b && b.membership_type) || 'member' }); return {};
  }],
  ['GET', /^\/accounts\/api\/organizations\/([^/]+)\/teams\/([^/]+)\/groupmappings$/, (s, m) => ({ data: s.teamMaps[m[2]] || [] })],
  ['PUT', /^\/accounts\/api\/organizations\/([^/]+)\/teams\/([^/]+)\/groupmappings$/, (s, m, q, b) => {
    need(Array.isArray(b), 400, 'array expected'); for (const x of b) need((s.idpsTarget || s.idps).some((p) => p.provider_id === x.provider_id), 400, `unknown identity provider ${x.provider_id}`);
    s.teamMaps[m[2]] = b; return {};
  }],
  ['GET', /^\/accounts\/api\/connectedApplications\/([^/]+)\/scopes$/, (s, m) => { const a = s.capps[m[1]]; need(a, 404, 'not found'); return { scopes: a.scopes || [] }; }],
  ['PUT', /^\/accounts\/api\/connectedApplications\/([^/]+)\/scopes$/, (s, m, q, b, h, side, who) => {
    adminOnly(who, `PUT ${m[0]}`); // PR-020
    const a = s.capps[m[1]]; need(a, 404, 'not found');
    for (const sc of b.scopes) if (sc.context_params && sc.context_params.org) need(s.orgs[sc.context_params.org], 400, `unknown org in scope ${sc.scope}`);
    a.scopes = b.scopes; return {};
  }],
  ['GET', /^\/accounts\/api\/connectedApplications\/([^/]+)$/, (s, m) => { const a = s.capps[m[1]]; need(a, 404, 'not found'); const { scopes, secret, ...rest } = a; return rest; }],
  ['POST', /^\/accounts\/api\/connectedApplications$/, (s, m, q, b, h, side, who) => {
    adminOnly(who, 'POST /accounts/api/connectedApplications'); // PR-020: every create got this 403 in the 2026-11-09 run
    need(b && b.client_name && Array.isArray(b.grant_types), 400, 'client_name and grant_types required');
    const id = `hf-ca-${++seq}`; s.capps[id] = { client_id: id, client_name: b.client_name, grant_types: b.grant_types, audience: b.audience, scopes: [] };
    s.connectedApps.push({ client_id: id, client_name: b.client_name, grant_types: b.grant_types });
    return { client_id: id, client_secret: `demo-secret-${seq}-${Math.random().toString(36).slice(2, 10)}` };
  }],
  ['POST', /^\/secrets-manager\/api\/v1\/organizations\/([^/]+)\/environments\/([^/]+)\/secretGroups$/, (s, m, q, b, h, side, who) => {
    if (gap(who, s, m[1], m[2])) throw deny403(`POST ${m[0]}`, '{"message":"Permission denied","errors":[]}'); // PR-012
    need(b && b.name, 400, 'name required'); const g = { name: b.name, downloadable: !!b.downloadable, meta: { id: `sg-${++seq}` } };
    (s.secretGroups[m[2]] = s.secretGroups[m[2]] || []).push(g); return g;
  }],
  ['GET', /^\/hybrid\/api\/v1\/servers\/registrationToken$/, (s, m, q, b, h) => { need(h['X-ANYPNT-ENV-ID'], 400, 'environment header required'); return { data: `demo-hybrid-token-${h['X-ANYPNT-ENV-ID']}-${++seq}` }; }],
  ['POST', /^\/runtimefabric\/api\/organizations\/([^/]+)\/fabrics$/, (s, m, q, b) => {
    need(b && b.name && b.vendor, 400, 'name and vendor required'); const f = { org: m[1], id: `rtf-hf-${++seq}`, name: b.name, vendor: b.vendor, status: 'Unknown' };
    s.fabrics.push(f); return { ...f, activationData: `demo-activation-${seq}-${Math.random().toString(36).slice(2, 12)}` };
  }],
  ['POST', /^\/cloudhub\/api\/applications\/([^/]+)\/status$/, (s, m, q, b) => { const a = s.ch1.find((x) => x.domain === decodeURIComponent(m[1])); need(a, 404, 'app not found'); a.status = b.status === 'start' ? 'STARTED' : 'UNDEPLOYED'; return { status: a.status }; }],
  ['PATCH', /^\/amc\/application-manager\/api\/v2\/organizations\/([^/]+)\/environments\/([^/]+)\/deployments\/([^/]+)$/, (s, m, q, b) => {
    const d = [...s.ch2, ...s.deployments].find((x) => x.id === m[3]); need(d, 404, 'deployment not found');
    const want = b && b.application && b.application.desiredState;
    if (want) {
      d.application.desiredState = want;
      const fail = (process.env.MOCK_FAIL_START || '').split(',').includes(d.name);
      // MOCK_SLOW_START=<app>:<n>,...: the app reports STARTING for n reads before it is RUNNING (a real start can take minutes, and a wait that gives up is not a failed start)
      const slow = Number((String(process.env.MOCK_SLOW_START || '').split(',').map((x) => x.split(':')).find(([n]) => n === d.name) || [])[1]) || 0;
      d.startsIn = want === 'STARTED' && !fail && slow ? slow : 0;
      d.application.status = want === 'STARTED' ? (fail ? 'FAILED' : d.startsIn ? 'STARTING' : 'RUNNING') : 'NOT_RUNNING';
    }
    return { id: d.id, status: 'APPLYING' };
  }],
  ['GET', /^\/runtimefabric\/api\/organizations\/([^/]+)\/targets$/, (s) => s.targets],
  ['GET', /^\/cloudhub\/api\/applications\/([^/]+)$/, (s, m) => { const a = s.ch1.find((x) => x.domain === decodeURIComponent(m[1])); need(a, 404, 'app not found'); return a; }],
  ['GET', /^\/amc\/application-manager\/api\/v2\/organizations\/([^/]+)\/environments\/([^/]+)\/deployments\/([^/]+)$/, (s, m) => {
    const d = [...s.ch2, ...s.deployments].find((x) => x.id === m[3]); need(d, 404, 'deployment not found');
    if (d.startsIn > 0 && --d.startsIn === 0) d.application.status = 'RUNNING'; // a slow start (MOCK_SLOW_START) finishes after this many reads
    return d;
  }],
  ['POST', /^\/amc\/application-manager\/api\/v2\/organizations\/([^/]+)\/environments\/([^/]+)\/deployments$/, (s, m, q, b) => {
    need(b && b.name && b.target && b.target.targetId && b.application && b.application.ref, 400, 'name, target and application.ref are required');
    need(s.targets.some((t) => t.id === b.target.targetId), 400, `unknown target ${b.target.targetId}`);
    const r = b.application.ref;
    need(s.assets.some((x) => x.groupId === r.groupId && x.assetId === r.artifactId && x.version === r.version), 400, `artifact ${r.groupId}:${r.artifactId}:${r.version} not found in Exchange`);
    const sec = b.application.configuration['mule.agent.application.properties.service'].secureProperties || {};
    need(Object.values(sec).every((v) => v && !/^\*+$/.test(v)), 400, 'secure property values missing');
    const d = { id: `dep-${++seq}`, env: m[2], org: m[1], name: b.name, status: 'APPLIED', target: b.target, application: { ...b.application, status: b.application.desiredState === 'STARTED' ? 'RUNNING' : 'NOT_RUNNING' } };
    s.deployments.push(d);
    return { id: d.id, name: d.name, status: 'APPLYING' };
  }],
  ['GET', /^\/apimanager\/api\/v1\/organizations\/([^/]+)\/environments\/([^/]+)\/apis$/, (s, m, q, b, h, side, who) => {
    if (gap(who, s, m[1], m[2])) throw deny403(`GET ${m[0]}`, APIM_UNAUTHORIZED); // PR-012
    const list = s.apis.filter((a) => a.env === m[2]); const groups = {};
    for (const a of list) {
      const k = `${a.groupId}/${a.assetId}`;
      (groups[k] = groups[k] || { id: k, groupId: a.groupId, assetId: a.assetId, exchangeAssetName: a.assetId, apis: [] }).apis.push({ id: a.id, instanceLabel: a.instanceLabel, assetVersion: a.assetVersion, productVersion: 'v1', endpointUri: a.endpointUri, technology: 'mule4', deployment: { type: a.deployment } });
    }
    return { assets: Object.values(groups), total: list.length };
  }],
  ['GET', /^\/apimanager\/api\/v1\/organizations\/([^/]+)\/environments\/([^/]+)\/apis\/(\d+)$/, (s, m) => {
    const a = s.apis.find((x) => String(x.id) === m[3]); need(a, 404, 'api not found');
    const flex = a.technology === 'flexGateway';
    return { id: a.id, instanceLabel: a.instanceLabel, technology: a.technology || 'mule4', endpoint: { type: 'raml', uri: a.endpointUri, proxyUri: null, isCloudHub: flex ? null : false, deploymentType: a.deployment, muleVersion4OrAbove: flex ? null : true }, assetId: a.assetId, assetVersion: a.assetVersion, groupId: a.groupId };
  }],
  ['GET', /^\/apimanager\/api\/v1\/organizations\/([^/]+)\/environments\/([^/]+)\/apis\/(\d+)\/policies$/, (s, m) => ({ total: (s.policies[m[3]] || []).length, policies: s.policies[m[3]] || [] })],
  ['POST', /^\/apimanager\/api\/v1\/organizations\/([^/]+)\/environments\/([^/]+)\/apis$/, (s, m, q, b, h, side, who) => {
    need(b && b.spec && b.instanceLabel, 400, 'spec and instanceLabel required');
    need(!b.endpoint || ['raml', 'http', 'wsdl', 'rest-api'].includes(b.endpoint.type), 400, `bad endpoint type ${b.endpoint && b.endpoint.type}`);
    need(b.endpoint && 'proxyUri' in b.endpoint, 400, `{"name":"Bad Request","errors":[{"path":"/body/endpoint/proxyUri","message":"must have required property 'proxyUri'"}]}`);
    if (gap(who, s, m[1], m[2])) throw deny403(`POST ${m[0]}`, APIM_UNAUTHORIZED); // PR-012
    // PR-013: Flex Gateway instances only accept isCloudHub: null
    if (b.technology === 'flexGateway') need(b.endpoint.isCloudHub === null, 400, `{"name":"InvalidArgumentError","message":"Argument \\"isCloudHub\\" is invalid for an api instance with technology flexGateway. Expected one of \\"[null]\\", received: \\"${b.endpoint.isCloudHub}\\""}`);
    const id = ++seq; s.apis.push({ id, org: m[1], env: m[2], groupId: b.spec.groupId, assetId: b.spec.assetId, assetVersion: b.spec.version, instanceLabel: b.instanceLabel, endpointUri: b.endpoint && b.endpoint.uri, deployment: b.endpoint && b.endpoint.deploymentType });
    return { id, instanceLabel: b.instanceLabel };
  }],
  ['POST', /^\/apimanager\/api\/v1\/organizations\/([^/]+)\/environments\/([^/]+)\/apis\/(\d+)\/policies$/, (s, m, q, b, h, side, who) => {
    if (gap(who, s, m[1], m[2])) throw deny403(`POST ${m[0]}`, APIM_UNAUTHORIZED); // PR-012
    need(b && b.assetId, 400, 'assetId required');
    // PR-017: the policy template (group, asset, version) must exist in this region's Exchange
    if (s.policyTemplates) need(policyCatalog(s).some((t) => t.groupId === b.groupId && t.assetId === b.assetId && t.version === b.assetVersion), 400, '{"name":"BadRequestError","message":"Error while trying to retrieve asset. Reason: There is no asset matching given parameters."}');
    // PR-025: a policy without configuration is rejected
    need(hasConfig(b.configurationData), 400, '{"name":"BadRequestError","message":"configurationData must not be empty"}');
    const list = (s.policies[m[3]] = s.policies[m[3]] || []);
    const order = b.order ?? (Math.max(0, ...list.map((x) => x.order || 0)) + 1); // the platform appends a new policy
    list.push({ id: ++seq, policyId: seq, disabled: false, ...b, order }); return { id: seq };
  }],
  // PR-027: client applications. Reading them WITH credentials (targetAdminSite) and creating them need a user, not a
  // Connected App. The v2 create issues the credentials; only the v1 create accepts a client ID and secret (what the
  // migration docs describe for moving applications). Client IDs are unique: within the org always, and across orgs when
  // MOCK_GLOBAL_CLIENT_IDS=1 (the real rule: "client IDs are unique across accounts").
  ['GET', /^\/exchange\/api\/v2\/organizations\/([^/]+)\/applications$/, (s, m, q, b, h, side, who) => {
    const withCreds = q.targetAdminSite === true || q.targetAdminSite === 'true';
    if (withCreds) adminOnly(who, `GET ${m[0]}`);
    const all = s.clientApps || [];
    const off = Number(q.offset) || 0; const lim = Number(q.limit) || all.length || 1;
    return all.slice(off, off + lim).map((a) => (withCreds ? { ...a } : (({ clientId, clientSecret, ...rest }) => rest)(a)));
  }],
  ['GET', /^\/exchange\/api\/v2\/organizations\/([^/]+)\/applications\/(\d+)\/contracts$/, (s, m, q, b, h, side, who) => {
    adminOnly(who, `GET ${m[0]}`);
    // as in the official client's schema: the status and the tier, not which API
    return (s.contracts || []).filter((c) => String(c.applicationId) === m[2]).map((c) => ({ id: c.id, status: c.status, requestedTier: tierOf(s, c) }));
  }],
  ['POST', /^\/exchange\/api\/v2\/organizations\/([^/]+)\/applications$/, (s, m, q, b, h, side, who) => {
    adminOnly(who, `POST ${m[0]}`);
    need(b && b.name, 400, 'name is required');
    need(!('clientId' in b) && !('clientSecret' in b), 400, '{"message":"clientId and clientSecret cannot be set when creating through v2"}');
    need(!(s.clientApps || []).some((a) => a.name === b.name), 409, '{"message":"An application with this name already exists"}');
    const a = { id: ++seq, name: b.name, description: b.description || '', url: b.url || '', masterOrganizationId: m[1], clientId: `app-${hex()}`, clientSecret: hex(), grantTypes: b.grantTypes || [], redirectUri: b.redirectUri || [] };
    (s.clientApps = s.clientApps || []).push(a);
    return { id: a.id, name: a.name, clientId: a.clientId, clientSecret: a.clientSecret };
  }],
  ['POST', /^\/exchange\/api\/v1\/organizations\/([^/]+)\/applications$/, (s, m, q, b, h, side, who) => {
    adminOnly(who, `POST ${m[0]}`);
    need(b && b.name && b.clientId && b.clientSecret, 400, 'name, clientId and clientSecret are required');
    need(!(s.clientApps || []).some((a) => a.name === b.name), 409, '{"message":"An application with this name already exists"}');
    const other = db[side === 'source' ? 'target' : 'source'];
    const taken = (s.clientApps || []).some((a) => a.clientId === b.clientId) || (process.env.MOCK_GLOBAL_CLIENT_IDS && (other.clientApps || []).some((a) => a.clientId === b.clientId));
    // MOCK_ECHO_CREDENTIALS=1: the error text repeats what was submitted (a platform may), to prove it is redacted
    need(!taken, 409, process.env.MOCK_ECHO_CREDENTIALS ? `{"message":"Client ID ${b.clientId} is taken (submitted secret ${b.clientSecret})"}` : '{"message":"The client ID is already in use"}');
    const a = { id: ++seq, name: b.name, description: b.description || '', url: b.url || '', masterOrganizationId: m[1], clientId: b.clientId, clientSecret: b.clientSecret, grantTypes: b.grantTypes || [], redirectUri: b.redirectUri || [] };
    (s.clientApps = s.clientApps || []).push(a);
    return { id: a.id, name: a.name };
  }],
  // PR-028: SLA tiers and contracts per API instance. A contract needs a valid API instance in that environment and an
  // application of the org; a tier that needs approval leaves it PENDING until it is approved.
  ['GET', /^\/apimanager\/api\/v1\/organizations\/([^/]+)\/environments\/([^/]+)\/apis\/(\d+)\/tiers$/, (s, m, q, b, h, side, who) => {
    if (gap(who, s, m[1], m[2])) throw deny403(`GET ${m[0]}`, APIM_UNAUTHORIZED);
    apiOf(s, m[1], m[2], m[3]);
    return { total: (s.tiers[m[3]] || []).length, tiers: s.tiers[m[3]] || [] };
  }],
  ['POST', /^\/apimanager\/api\/v1\/organizations\/([^/]+)\/environments\/([^/]+)\/apis\/(\d+)\/tiers$/, (s, m, q, b, h, side, who) => {
    if (gap(who, s, m[1], m[2])) throw deny403(`POST ${m[0]}`, APIM_UNAUTHORIZED);
    apiOf(s, m[1], m[2], m[3]);
    need(b && b.name && Array.isArray(b.limits), 400, 'name and limits are required');
    need(!(s.tiers[m[3]] || []).some((t) => t.name === b.name), 409, '{"message":"A tier with this name already exists"}');
    const t = { id: ++seq, name: b.name, description: b.description || '', autoApprove: !!b.autoApprove, status: b.status || 'ACTIVE', limits: b.limits };
    (s.tiers[m[3]] = s.tiers[m[3]] || []).push(t);
    return { id: t.id };
  }],
  ['GET', /^\/apimanager\/api\/v1\/organizations\/([^/]+)\/environments\/([^/]+)\/apis\/(\d+)\/contracts$/, (s, m, q, b, h, side, who) => {
    adminOnly(who, `GET ${m[0]}`);
    if (gap(who, s, m[1], m[2])) throw deny403(`GET ${m[0]}`, APIM_UNAUTHORIZED);
    apiOf(s, m[1], m[2], m[3]);
    const list = (s.contracts || []).filter((c) => String(c.apiId) === m[3]).map((c) => ({ id: c.id, applicationId: c.applicationId, status: c.status, ...(c.requestedTierId != null ? { requestedTierId: c.requestedTierId } : {}), ...(c.instanceType ? { instanceType: c.instanceType } : {}) }));
    return { total: list.length, contracts: list };
  }],
  ['POST', /^\/apimanager\/api\/v1\/organizations\/([^/]+)\/environments\/([^/]+)\/apis\/(\d+)\/contracts$/, (s, m, q, b, h, side, who) => {
    adminOnly(who, `POST ${m[0]}`);
    if (gap(who, s, m[1], m[2])) throw deny403(`POST ${m[0]}`, APIM_UNAUTHORIZED);
    apiOf(s, m[1], m[2], m[3]);
    need(b && b.applicationId != null, 400, 'applicationId is required');
    need((s.clientApps || []).some((a) => String(a.id) === String(b.applicationId)), 400, '{"message":"The application does not exist in this organization"}');
    let tier = null;
    if (b.requestedTierId != null) { tier = (s.tiers[m[3]] || []).find((t) => String(t.id) === String(b.requestedTierId)); need(tier, 400, '{"message":"The SLA tier does not belong to this API"}'); }
    need(!(s.contracts || []).some((c) => String(c.apiId) === m[3] && String(c.applicationId) === String(b.applicationId) && c.status !== 'REVOKED'), 409, '{"message":"This application already has a contract for this API"}');
    const c = { id: ++seq, apiId: Number(m[3]), applicationId: Number(b.applicationId), status: tier && !tier.autoApprove ? 'PENDING' : 'APPROVED', ...(tier ? { requestedTierId: tier.id } : {}) };
    (s.contracts = s.contracts || []).push(c);
    return { id: c.id, status: c.status };
  }],
  ['POST', /^\/apimanager\/xapi\/v1\/organizations\/([^/]+)\/environments\/([^/]+)\/apis\/(\d+)\/contracts\/(\d+)\/approve$/, (s, m, q, b, h, side, who) => {
    adminOnly(who, `POST ${m[0]}`);
    if (gap(who, s, m[1], m[2])) throw deny403(`POST ${m[0]}`, APIM_UNAUTHORIZED);
    apiOf(s, m[1], m[2], m[3]);
    const c = (s.contracts || []).find((x) => String(x.id) === m[4] && String(x.apiId) === m[3]); need(c, 404, 'contract not found');
    need(c.status === 'PENDING', 409, '{"message":"The contract is not pending"}');
    c.status = 'APPROVED'; return {};
  }],
  // PR-026: change a policy (its order), and disable or enable it
  ['PATCH', /^\/apimanager\/api\/v1\/organizations\/([^/]+)\/environments\/([^/]+)\/apis\/(\d+)\/policies\/(\d+)$/, (s, m, q, b, h, side, who) => {
    if (gap(who, s, m[1], m[2])) throw deny403(`PATCH ${m[0]}`, APIM_UNAUTHORIZED);
    const p = (s.policies[m[3]] || []).find((x) => String(x.id) === m[4]); need(p, 404, 'policy not found');
    if (b && b.order !== undefined) p.order = b.order;
    return { id: p.id };
  }],
  ['POST', /^\/apimanager\/xapi\/v1\/organizations\/([^/]+)\/environments\/([^/]+)\/apis\/(\d+)\/policies\/(\d+)\/(disable|enable)$/, (s, m, q, b, h, side, who) => {
    if (gap(who, s, m[1], m[2])) throw deny403(`POST ${m[0]}`, APIM_UNAUTHORIZED);
    need(!process.env.MOCK_FAIL_DISABLE, 404, 'MOCK_FAIL_DISABLE: simulates a platform that does not offer the disable call');
    const p = (s.policies[m[3]] || []).find((x) => String(x.id) === m[4]); need(p, 404, 'policy not found');
    p.disabled = m[5] === 'disable'; return {};
  }],
  // PR-026: automated policies apply to every API in the environments of their rule
  ['GET', /^\/apimanager\/api\/v1\/organizations\/([^/]+)\/automated-policies$/, (s, m) => {
    const list = (s.automatedPolicies || []).filter((p) => p.org === m[1]);
    return { automatedPolicies: list.map(({ org, ...p }) => p), total: list.length };
  }],
  ['POST', /^\/apimanager\/api\/v1\/organizations\/([^/]+)\/automated-policies$/, (s, m, q, b, h, side, who) => {
    need(s.orgs[m[1]], 404, 'org not found');
    need(b && b.assetId && b.ruleOfApplication, 400, 'assetId and ruleOfApplication are required');
    need(b.ruleOfApplication.organizationId === m[1], 400, 'ruleOfApplication.organizationId must be the organization');
    const envIds = [].concat(b.ruleOfApplication.environmentId ?? b.ruleOfApplication.environmentIds ?? []);
    for (const e of envIds) need(s.envs.some((x) => x.id === e && x.organizationId === m[1]), 400, `unknown environment ${e}`);
    if (gap(who, s, m[1], ...envIds)) throw deny403(`POST ${m[0]}`, APIM_UNAUTHORIZED); // PR-012
    if (s.policyTemplates) need(policyCatalog(s).some((t) => t.groupId === b.groupId && t.assetId === b.assetId && t.version === b.assetVersion), 400, '{"name":"BadRequestError","message":"Error while trying to retrieve asset. Reason: There is no asset matching given parameters."}');
    need(hasConfig(b.configurationData), 400, '{"name":"BadRequestError","message":"configurationData must not be empty"}');
    const key = (p) => `${p.assetId}|${JSON.stringify(p.pointcutData ?? null)}|${[].concat(p.ruleOfApplication.environmentId ?? p.ruleOfApplication.environmentIds ?? []).sort().join(',')}`;
    need(!(s.automatedPolicies || []).some((p) => p.org === m[1] && key(p) === key(b)), 409, '{"message":"This automated policy already exists"}');
    const p = { id: `ap-${++seq}`, org: m[1], order: 1, disabled: false, ...b };
    (s.automatedPolicies = s.automatedPolicies || []).push(p); return { id: p.id };
  }],
  // PR-017: the policy templates this org can apply: MuleSoft's (as offered in the region) plus the org's custom policies
  ['GET', /^\/apimanager\/api\/v1\/organizations\/([^/]+)\/exchange-policy-templates$/, (s, m, q, b, h, side) => {
    // MOCK_NO_POLICY_CATALOG=1: the catalogue endpoint is not available in the target (it is an assumed endpoint)
    if (process.env.MOCK_NO_POLICY_CATALOG && side === 'target') throw new ApiError(404, `GET ${m[0]} → 404`, '{"message":"Not found"}');
    return policyCatalog(s).map((t) => ({ ...t, name: t.assetId }));
  }],
  ['GET', /^\/mq\/admin\/api\/v1\/organizations\/([^/]+)\/environments\/([^/]+)\/regions\/([^/]+)\/destinations$/, (s, m) => s.mqDest[m[2]] || []],
  ['PUT', /^\/mq\/admin\/api\/v1\/organizations\/([^/]+)\/environments\/([^/]+)\/regions\/([^/]+)\/destinations\/(queues|exchanges)\/([^/]+)$/, (s, m, q, b) => {
    const list = (s.mqDest[m[2]] = s.mqDest[m[2]] || []);
    if (m[4] === 'queues' && b && b.deadLetterQueueId) need(list.some((d) => d.queueId === b.deadLetterQueueId), 400, `dead letter queue ${b.deadLetterQueueId} does not exist`);
    list.push({ ...(m[4] === 'queues' ? { queueId: m[5] } : { exchangeId: m[5] }), type: m[4] === 'queues' ? (b && b.fifo ? 'fifo-queue' : 'queue') : 'exchange', ...(b || {}) }); return m[4] === 'queues' ? { queueId: m[5] } : { exchangeId: m[5] };
  }],
  ['GET', /^\/mq\/admin\/api\/v1\/organizations\/([^/]+)\/environments\/([^/]+)\/regions\/([^/]+)\/destinations\/exchanges\/([^/]+)\/bindings$/, (s, m) => s.bindings[m[4]] || []],
  ['PUT', /^\/mq\/admin\/api\/v1\/organizations\/([^/]+)\/environments\/([^/]+)\/regions\/([^/]+)\/destinations\/exchanges\/([^/]+)\/bindings\/([^/]+)$/, (s, m) => {
    (s.bindings[m[4]] = s.bindings[m[4]] || []).push({ exchangeId: m[4], queueId: m[5], rules: {} }); return {};
  }],
  ['GET', /^\/hybrid\/api\/v1\/servers$/, (s, m, q, b, h) => ({ data: s.hybridServers.filter((x) => x.env === h['X-ANYPNT-ENV-ID']) })],
  ['GET', /^\/hybrid\/api\/v1\/applications$/, (s, m, q, b, h) => ({ data: s.hybridApps.filter((x) => x.env === h['X-ANYPNT-ENV-ID']) })],
  ['GET', /^\/cloudhub\/api\/applications$/, (s, m, q, b, h) => s.ch1.filter((x) => x.env === h['X-ANYPNT-ENV-ID'])],
  ['GET', /^\/amc\/application-manager\/api\/v2\/organizations\/([^/]+)\/environments\/([^/]+)\/deployments$/, (s, m) => ({ items: [...s.ch2, ...s.deployments].filter((x) => x.env === m[2]) })],
  ['GET', /^\/runtimefabric\/api\/organizations\/([^/]+)\/privatespaces$/, (s, m) => s.privateSpaces.filter((x) => x.org === m[1])],
  ['GET', /^\/runtimefabric\/api\/organizations\/([^/]+)\/fabrics$/, (s, m) => s.fabrics.filter((x) => x.org === m[1])],
  ['GET', /^\/accounts\/api\/organizations\/([^/]+)\/identityProviders$/, (s) => ({ data: s.idpsTarget || s.idps })],
  ['GET', /^\/accounts\/api\/organizations\/([^/]+)\/clientProviders$/, (s) => ({ data: s.clientProviders })],
  ['GET', /^\/accounts\/api\/connectedApplications$/, (s) => ({ data: s.connectedApps })],
  ['GET', /^\/secrets-manager\/api\/v1\/organizations\/([^/]+)\/environments\/([^/]+)\/secretGroups$/, (s, m, q, b, h, side, who) => {
    if (gap(who, s, m[1], m[2])) throw deny403(`GET ${m[0]}`, '{"message":"Permission denied","errors":[]}'); // PR-012
    if (side === 'target' && (process.env.MOCK_DENY_SECRETS || '').split(',').includes((s.envs.find((e) => e.id === m[2]) || {}).name)) throw new ApiError(403, `GET /secrets-manager/api/v1/organizations/${m[1]}/environments/${m[2]}/secretGroups → 403`, '{"message":"Permission denied","errors":[]}');
    return s.secretGroups[m[2]] || [];
  }],
  ['GET', /^\/standalone\/api\/v1\/organizations\/([^/]+)\/environments\/([^/]+)\/gateways$/, (s, m) => ({ content: s.gateways[m[2]] || [] })],
];

function handle(side, method, path, query, body, headers) {
  if (!db) reset();
  const s = db[side];
  for (const [mth, re, fn] of routes) {
    if (mth !== method) continue;
    const m = re.exec(path);
    if (m) {
      const who = caller(s, headers); // PR-020 / PR-021: which credential, and 401 for an expired user token
      const r = fn(s, m, query || {}, body, headers || {}, side, who);
      return r && typeof r.then === 'function' ? r.then(clone) : clone(r);
    }
  }
  throw new ApiError(404, `[demo] no mock route for ${method} ${path}`, '');
}

function maven(side, method, g, a, v, filename, body) {
  if (!db) reset();
  const s = db[side];
  if (method === 'GET') {
    if (filename.endsWith('.pom')) return Buffer.from(`<project><groupId>${g}</groupId><artifactId>${a}</artifactId><version>${v}</version><dependencies><dependency><groupId>${SRC_ROOT}</groupId><artifactId>shared-error-fragment</artifactId><version>1.1.0</version></dependency></dependencies></project>`);
    return Buffer.from('MOCK-ARTIFACT');
  }
  // PR-002: per-file PUTs to the v3 Maven facade are rejected (real error: 412 "runId parameter is missing").
  // Publishing goes through the Exchange v2 multipart API instead.
  need(method !== 'PUT', 412, 'runId parameter is missing');
  need(s.orgs[g] || g.startsWith('mock-bg') || g === DST_ROOT, 404, `unknown group ${g}`);
  s.published[`${g}/${a}/${v}/${filename}`] = Buffer.from(body).toString('utf8').slice(0, 400);
  if (filename.endsWith('.pom') && !s.assets.some((x) => x.groupId === g && x.assetId === a && x.version === v)) {
    const type = /fragment/.test(a) ? 'raml-fragment' : /policy/.test(a) ? 'policy' : /connector/.test(a) ? 'connector' : 'rest-api';
    s.assets.push({ groupId: g, assetId: a, version: v, type, name: a });
  }
  return null;
}

async function specZip(g, a, v, kind) {
  const z = new JSZip();
  if (kind === 'a2a') { // PR-031: the a2a-card .zip contains the card .json, yet Exchange rejects it next to the JSON files
    z.file('a2a-card.json', JSON.stringify({ name: a, version: v }));
    return z.generateAsync({ type: 'nodebuffer' });
  }
  if (kind === 'mcp') { // PR-015: the MCP .zip contains the metadata .json (as in the 2026-11-09 run), yet Exchange rejects it
    z.file('mcp-metadata.json', JSON.stringify({ name: a, version: v, transport: 'streamable-http' }));
    return z.generateAsync({ type: 'nodebuffer' });
  }
  // Per-asset overrides on the source side: a main file name and packages without exchange.json (PR-018)
  const src = db && db.source.assets.find((x) => x.groupId === g && x.assetId === a && x.version === v);
  if (src && src.main) {
    z.file(src.main, `#%RAML 1.0\ntitle: ${a}\n`);
    if (!src.noExchangeJson) z.file('exchange.json', JSON.stringify({ main: src.main, name: a, classifier: 'raml', groupId: g, assetId: a, version: v, apiVersion: 'v1', dependencies: [] }));
    return z.generateAsync({ type: 'nodebuffer' });
  }
  if (a === 'lending_mockapis') { // OAS original + converted RAML, both carrying organizationId like Design Center exports
    const main = kind === 'oas' ? 'lending.yaml' : 'lending.raml';
    z.file('exchange.json', JSON.stringify({ main, name: 'Lending_MockAPIs', classifier: kind, groupId: g, organizationId: g, assetId: a, version: v, apiVersion: '1.0.8', originalFormat: 'oas', dependencies: [] }));
    z.file(main, kind === 'oas' ? 'openapi: 3.0.0\ninfo: { title: Lending, version: 1.0.8 }\npaths: {}\n' : '#%RAML 1.0\ntitle: Lending\n');
    return z.generateAsync({ type: 'nodebuffer' });
  }
  const main = kind === 'frag' ? 'fragment.raml' : 'api.raml';
  const deps = a === 'customer-api-spec' ? [{ groupId: 'bg-retail', assetId: 'customer-types-fragment', version: '1.0.0' }, { groupId: SRC_ROOT, assetId: 'shared-error-fragment', version: '1.1.0' }] : [];
  z.file('exchange.json', JSON.stringify({ main, name: a, classifier: kind === 'frag' ? 'raml-fragment' : 'raml', groupId: g, assetId: a, version: v, apiVersion: kind === 'frag' ? undefined : 'v1.0', dependencies: deps }));
  z.file(main, `#%RAML 1.0\ntitle: ${a}\n${deps.length ? `uses:\n  err: exchange_modules/${SRC_ROOT}/shared-error-fragment/1.1.0/lib.raml\n` : ''}`);
  if (deps.length) z.file(`exchange_modules/${SRC_ROOT}/shared-error-fragment/1.1.0/lib.raml`, '#%RAML 1.0 Library\n');
  return z.generateAsync({ type: 'nodebuffer' });
}

async function download(url) {
  // PR-003: externalLink downloads fail like the real run did (undici "fetch failed" with a network cause)
  if (/^mock:\/\/external\//.test(url)) throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('getaddrinfo ENOTFOUND external.invalid'), { code: 'ENOTFOUND' }) });
  // PR-014: icon downloads can 404 in the real platform
  if (/^mock:\/\/exchange\/.+\/icon\/png$/.test(url)) throw new ApiError(404, `Download failed (404) for ${url}`, '');
  const z = /^mock:\/\/exchange\/([^/]+)\/([^/]+)\/([^/]+)\/(raml|frag|oas|mcp|a2a)\.zip$/.exec(url);
  if (z) return specZip(z[1], z[2], z[3], z[4]);
  const m = /^mock:\/\/exchange\/([^/]+)\/([^/]+)\/([^/]+)\/pom$/.exec(url);
  if (m) return Buffer.from(`<project><groupId>${m[1]}</groupId><artifactId>${m[2]}</artifactId><version>${m[3]}</version><dependencies><dependency><groupId>${SRC_ROOT}</groupId><artifactId>shared-error-fragment</artifactId><version>1.1.0</version></dependency></dependencies></project>`);
  return Buffer.from(`MOCK-FILE ${url}`);
}

// FormData → plain object for the mock (file parts carry their bytes so the mock can inspect packages)
async function formToObject(form) {
  const o = {};
  for (const [k, v] of form.entries()) {
    const val = typeof v === 'string' ? v : { size: v.size, name: v.name, buf: Buffer.from(await v.arrayBuffer()) };
    o[k] = o[k] === undefined ? val : [].concat(o[k], val);
  }
  return o;
}

// Test hooks: the live state of one side (to seed extra demo items before a scan) and PR-012's "a person added the
// Connected App scopes for the new business groups and environments".
function state(side) { if (!db) reset(); return db[side]; }
function grantScopes(side = 'target') { if (!db) reset(); db[side].unscoped = []; }

/**
 * The demo consent page (server.js /oauth/demo-authorize): the demo org admin "signs in" and approves.
 * Returns the authorization code the browser is redirected back with. `username` picks another demo user (tests).
 */
function authorize(side, { clientId, redirectUri, scope, codeChallenge, codeChallengeMethod, username }) {
  if (!db) reset();
  const s = db[side];
  need(clientId && redirectUri, 400, 'client_id and redirect_uri are required');
  if (codeChallenge) need(codeChallengeMethod === 'S256', 400, 'code_challenge_method must be S256');
  const u = username ? s.users.find((x) => x.username === username) : s.users.find((x) => x.orgAdmin && !x.mfa);
  need(u, 400, 'unknown demo user');
  const code = `mock-code-${rnd()}`;
  s.authCodes.set(code, { clientId, redirectUri, scope, challenge: codeChallenge || null, userId: u.id, exp: Date.now() + 60000, used: false });
  return code;
}
/** Test hook: a user token issued directly (for pasted-token tests). `orgId` lets a test pick another org. */
function issueToken(side, { username, orgId, ttlMs, refresh = false, clientId = 'test-admin-app' } = {}) {
  if (!db) reset();
  const s = db[side];
  const u = username ? s.users.find((x) => x.username === username) : s.users.find((x) => x.orgAdmin && !x.mfa);
  return issue(s, { userId: u.id, orgId, ttlMs, refresh, clientId });
}
/** Test hook (PR-022): a person accepted an invitation, so they are now a user of the org. */
function acceptInvite(side, email) {
  if (!db) reset();
  const s = db[side];
  const i = (s.invites || []).find((x) => x.invited_email.toLowerCase() === email.toLowerCase());
  need(i, 404, 'no invitation for that email');
  s.invites = s.invites.filter((x) => x !== i);
  const u = { id: `mock-user-${++seq}`, username: email.split('@')[0], firstName: 'Invited', lastName: 'User', email, enabled: true };
  s.users.push(u);
  return u;
}
/** Test hook (PR-021): every user access token of a side expires now. Refresh tokens stay valid. */
function expireTokens(side = 'target') { if (!db) reset(); for (const t of db[side].authTokens.values()) t.exp = 0; }

/**
 * Test hook: the simulated network of a side. 'up' (default), 'down' (nothing answers, and says so at once) or 'hang' (nothing answers, ever,
 * like a connection a VPN dropped). The client turns this into the same deadline, retry and cancel handling as a real call.
 * Kept apart from the orgs: resetting them does not bring the network back.
 */
const netState = { source: 'up', target: 'up' };
function setNetwork(side, state) {
  if (!['source', 'target'].includes(side) || !['up', 'down', 'hang'].includes(state)) throw new Error('setNetwork(side, state): side is source or target, state is up, down or hang');
  netState[side] = state;
}
const networkState = (side) => netState[side] || 'up';

return { handle, maven, download, formToObject, reset, state, grantScopes, authorize, issueToken, expireTokens, acceptInvite, setNetwork, networkState };
}

// The default instance: the module-level functions demo mode and the tests have always used.
module.exports = { ...createMock(), createMock, DEMO_PASSWORD, SRC_ROOT, DST_ROOT };
