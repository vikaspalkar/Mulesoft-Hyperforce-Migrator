'use strict';
/**
 * Single source of truth for "what does this utility do for each MuleSoft capability".
 * Drives the overview page, the capability matrix and the post-scan coverage report.
 *
 * level: auto      → scanned and migrated by the utility
 *        partial   → scanned; some parts migrated, the rest is manual
 *        report    → scanned and listed with next steps; migration is manual
 *        checklist → not scanned in this version; manual steps only
 * types: inventory item types that belong to the capability (used for coverage counts)
 */
const LEVELS = {
  auto: { label: 'Automated', blurb: 'Scanned and migrated by the utility' },
  partial: { label: 'Partly automated', blurb: 'Some parts migrated, the rest by hand' },
  report: { label: 'Scanned, manual move', blurb: 'Inventoried with next steps in the report' },
  checklist: { label: 'Checklist only', blurb: 'Not scanned yet; manual steps listed' },
};

const AREAS = ['Platform foundation', 'API lifecycle', 'Messaging and state', 'Runtime and networking', 'AI, automation and B2B'];

const CAPABILITIES = [
  {
    id: 'org', name: 'Organization structure', area: 'Platform foundation', level: 'auto', types: ['businessGroup', 'environment', 'team'],
    scanned: ['Business group hierarchy', 'Environments with type and production flag', 'Teams and their hierarchy'],
    migrated: ['Business groups (names and hierarchy)', 'Environments', 'Teams and their hierarchy', 'Team roles, matched by role name and scoped to the new business groups and environments (with the admin session)', 'Team members who already exist in the target, matched by username then email (with the admin session)', 'Users invited into the teams they were in: their memberships are mapped to the new team IDs, keeping member or maintainer; users already in the target are added to the teams they lack', 'Federation group mappings, when the same identity provider exists in the target'],
    manual: ['Users who have not signed in to the target yet (federated users appear at first SSO login)', 'Entitlements of new business groups (vCore and static IP allocations, sub-group and environment permissions): only an admin of the parent can set them, not a Connected App, so they are listed as an org-admin step', 'Team roles and members for users who have not accepted their invitation yet (a re-run adds them)'],
    watch: ['Signed in with Anypoint, team roles and members are written as that user. With a service credential they need an admin sign-in; without one the team is created and its roles and members are listed as skipped', 'Business groups need an owner: pick one from the target org users on the Connect page, and it is checked before anything is created', 'New business groups and environments are not covered by the Connected App scopes. The run pauses after creating them so you can add the scopes in Access Management, then re-check', 'The source root org maps to the target root org', 'Items are matched by name, so renamed items are created again'],
  },
  {
    id: 'identity', name: 'Identity and access', area: 'Platform foundation', level: 'partial', types: ['identityProvider', 'clientProvider', 'connectedApp', 'user', 'roleGroup', 'userPermission', 'orgSetting'],
    scanned: ['Identity providers (SAML / OIDC), names and types', 'Client providers', 'Connected Apps: names and grant types, never secrets', 'Users: name, email, username and whether they are enabled, never passwords', 'Legacy role groups and their roles (admin session)', 'Which role groups each user holds directly (admin session)', 'Organization security settings the API exposes (MFA, session timeout)'],
    migrated: ['Connected Apps, recreated with the same grant types and scopes remapped to the new business groups and environments (with the admin session: a Connected App may not create them); the utility\'s own Connected Apps are skipped', 'New Connected App secrets held in memory, to reveal once and store in your CI/CD vault', 'Users, invited into their teams (admin session), in batches. Open invitations are shown as pending acceptance; an expired one is sent again on a re-run. A team that is not in the target yet is reported and the membership is added on a later run, as it is for users who accept after the run', 'Legacy role groups, recreated by name with their roles matched by name and scoped to the new business groups and environments (admin session)'],
    manual: ['Register the new org as a service provider in your IdP (new entity ID and ACS URL)', 'Recreate client providers', 'Put the new Connected App secrets into CI/CD', 'Users accept their invitations themselves', 'Move direct user permissions to teams; consider converting role groups to teams', 'Organization security settings (MFA policy, session timeout, IP allowlist): no documented API, so set them in Access Management › Settings', 'Group mappings when the target has no identity provider yet: register one, then run again'],
    watch: ['Creating Connected Apps, inviting users and role groups need a signed-in user: that is the default (Sign in with Anypoint). With a service credential and no admin sign-in they are skipped, never attempted', 'Invitations expire after 7 days; the API has no resend, so a re-run posts a new one', 'Secrets and private keys cannot be read from any API', 'IdP changes usually need a change request with the IdP team', 'Model wallets and JWT policies depend on the IdP being ready first'],
  },
  {
    id: 'secrets', name: 'Secrets Manager', area: 'Platform foundation', level: 'partial', types: ['secretGroup'],
    scanned: ['Secret group names per environment'],
    migrated: ['Secret groups, created empty with the same names and download setting'],
    manual: ['Load keystores, truststores, certificates and shared secrets from your KMS', 'Recreate TLS contexts for ingress and gateways'],
    watch: ['Secret values are write-only and cannot be exported', 'Certificate issuance is often on the critical path, so start early'],
  },
  {
    id: 'exchange', name: 'Anypoint Exchange', area: 'API lifecycle', level: 'auto', types: ['exchangeAsset'],
    scanned: ['Assets owned by each business group, latest version', 'Older versions that API instances still use', 'API specs, fragments, custom policies, connectors, templates, examples, HTTP APIs, application jars, rulesets, IDP action APIs, LLM provider definitions'],
    migrated: ['Every asset type, republished through the Exchange publishing API under the target group ID', 'Dependencies and POMs rewritten to the new group IDs', 'Name and description'],
    manual: ['Categories, custom fields and tags (they must exist in the target org first)', 'Documentation pages and public portal content', 'Asset versions that nothing uses (only the latest and referenced versions are copied)'],
    watch: ['Generated packages (fat RAML, fat OAS, converted specs) are not copied; Exchange rebuilds them', 'App source projects that depend on these assets need their POM groupId updated when you next build them'],
  },
  {
    id: 'apim', name: 'API Manager', area: 'API lifecycle', level: 'auto', types: ['apiInstance', 'automatedPolicy', 'slaTier', 'clientApp', 'contract'],
    scanned: ['API instances per environment with asset, version, endpoint and deployment type', 'Policies on each instance (read at migration time)', 'Automated (environment-level) policies per business group, with the environments they apply to', 'The exact Exchange asset version each instance uses', 'SLA tiers per API instance', 'Client applications: name, grant types and contract count (never their credentials)', 'Contracts per API instance, with their status and SLA tier'],
    migrated: ['API instances at the same asset version', 'Policies in their original order and disabled state, with custom policy group IDs remapped; into an instance that already exists only the missing ones are added (never duplicated, never deleted)', 'Automated policies (experimental), with their environments mapped', 'A Policy check after the run: policy count and names per instance, source against target', 'SLA tiers, created by name before the contracts that use them (experimental)', 'Client applications with the same client ID and secret (default), or new credentials held in memory to reveal once; with an option to fall back to new credentials if the same ones are refused (experimental; needs a signed-in user)', 'Contracts: approved ones are created and approved, pending ones stay pending; revoked, rejected and API Group contracts are reported (experimental)', 'Instances built on assets owned outside the org keep referencing those assets'],
    manual: ['API Group contracts, revoked contracts and the consumers of a client application whose credentials had to change', 'API alerts', 'Autodiscovery api.id in every Mule app', 'New credentials for the consumers of any client application that could not keep its client ID and secret (client IDs are unique across accounts, which can block reuse while the source application exists)'],
    watch: ['Every API gets a new api.id; the ID map lists old to new', 'Values the API returns masked (for example ********) are applied as returned and listed as "re-enter in target" by key name; a policy returned without configuration, or whose custom asset is missing in the target, is reported by name and not applied', 'Endpoint URIs change once apps are redeployed'],
  },
  {
    id: 'governance', name: 'API Governance', area: 'API lifecycle', level: 'partial', types: [],
    scanned: ['Governance rulesets (as Exchange assets)'],
    migrated: ['Rulesets, republished through Exchange'],
    manual: ['Governance profiles and strategies', 'Third-party gateway scanners (Azure APIM, Apigee, Kong) and their credentials', 'Governance notifications'],
    watch: ['Conformance history starts fresh in the target org'],
  },
  {
    id: 'gateways', name: 'Omni Gateway (managed and self-managed)', area: 'API lifecycle', level: 'partial', types: ['gateway'],
    scanned: ['Self-managed gateways registered in each environment (Connected Mode)'],
    migrated: ['A registration kit per gateway with Docker and Helm commands for the target org'],
    manual: ['Copy the registration token from Runtime Manager in the target, then run the kit on the host', 'Re-provision managed gateways in the target', 'Re-link API instances that run on the gateway', 'Local Mode: update the declarative configuration files'],
    watch: ['A gateway is registered to one org at a time; run a second gateway side by side for zero downtime', 'Model Proxies need a managed or Connected Mode gateway'],
  },
  {
    id: 'portals', name: 'Experience Hub and API portals', area: 'API lifecycle', level: 'checklist', types: [],
    scanned: [],
    migrated: [],
    manual: ['Rebuild portals, pages, branding and access rules', 'Republish API products and re-invite portal users'],
    watch: ['No bulk export for portal content was found'],
  },
  {
    id: 'mq', name: 'Anypoint MQ', area: 'Messaging and state', level: 'auto', types: ['mqQueue', 'mqExchange'],
    scanned: ['Queues, FIFO queues, dead-letter links and exchanges in the configured region'],
    migrated: ['Queues and exchanges with TTL, lock TTL, encryption, dead-letter queue and bindings'],
    manual: ['MQ client apps and their credentials', 'Drain or bridge in-flight messages at cutover'],
    watch: ['Messages never migrate', 'Region IDs differ in the Hyperforce region', 'Queues are created before the exchanges that bind to them'],
  },
  {
    id: 'osv2', name: 'Object Store v2', area: 'Messaging and state', level: 'checklist', types: [],
    scanned: [],
    migrated: [],
    manual: ['Per app, decide: start empty, or export and import keys through the OSv2 REST API', 'Reset or seed watermarks for batch jobs'],
    watch: ['Watermark-based jobs reprocess from the beginning unless seeded', 'Make downstream writes idempotent before cutover'],
  },
  {
    id: 'cloudhub', name: 'CloudHub 1.0 and 2.0 applications', area: 'Runtime and networking', level: 'partial', types: ['ch1App', 'ch2App'],
    scanned: ['Applications per environment with region, Mule version, workers or replicas, and status', 'In the Redeploy step: properties, Object Store setting, static IP and persistent queue use, and where the jar is'],
    migrated: ['Redeployed to CloudHub 2.0 in the Hyperforce region (Mule 4 apps)', 'Jar republished to the target Exchange from the source Exchange, or from a jar you upload', 'Workers become replicas, worker size becomes replica size, Object Store v2 setting kept', 'Plain properties copied, api.id rewritten to the new API instance ID', 'Deployed stopped until cutover, or started', 'An Anypoint CLI v4 script for the same redeploy, for your own pipeline', 'Cutover per app: stop the US app, start the target app, wait until it runs, roll back automatically if it does not'],
    manual: ['Secure property values, entered in the Redeploy step or exported as variables for the script', 'The target Private Space and its networking, before you deploy', 'Uploading the jar for CloudHub 1.0 apps that were never published to Exchange', 'Testing, switching DNS or consumers, and the go/no-go decision'],
    watch: ['Mule 3 apps are out of scope', 'Schedulers run on every replica in CloudHub 2.0 unless the app guards them', 'Confirm the runtime version is offered in your region', 'Egress IPs change to the Private Space IPs', 'Persistent VM queues have no CloudHub 2.0 equivalent'],
  },
  {
    id: 'hybrid', name: 'Hybrid servers and Runtime Fabric', area: 'Runtime and networking', level: 'partial', types: ['hybridServer', 'hybridApp', 'rtfFabric', 'rtfApp'],
    scanned: ['Hybrid servers and applications per environment', 'Runtime Fabric instances', 'Runtime Fabric applications per environment'],
    migrated: ['Runtime Fabric instances created in the target, with activation data held in memory', 'A registration kit per Hybrid server with a target registration token', 'Runtime kits downloadable as one script; tokens referenced as variables'],
    manual: ['Run the kits on each host or cluster (side-by-side runtimes recommended)', 'Deploy Hybrid and Runtime Fabric apps with the new api.id and credentials', 'Runtime Fabric applications: redeploy after the target fabric is registered', 'Allow outbound traffic to the target control plane'],
    watch: ['A runtime or fabric belongs to one org at a time'],
  },
  {
    id: 'network', name: 'Networking', area: 'Runtime and networking', level: 'report', types: ['privateSpace'],
    scanned: ['Private Spaces with name, region and status'],
    migrated: [],
    manual: ['Create Private Spaces with non-overlapping CIDRs (never 100.64.0.0/10)', 'VPN or Transit Gateway, static IPs, ingress TLS and vanity domains', 'DNS cutover and downstream IP allowlists'],
    watch: ['Allowlist and VPN change requests usually set the critical path; start in week one'],
  },
  {
    id: 'monitoring', name: 'Monitoring and alerting', area: 'Runtime and networking', level: 'checklist', types: [],
    scanned: [],
    migrated: [],
    manual: ['Recreate dashboards, Runtime Manager alerts and API alerts', 'Configure telemetry or log forwarding to your SIEM', 'Export logs and analytics before decommissioning the US org'],
    watch: ['Logs, metrics and API analytics history do not move'],
  },
  {
    id: 'agentfabric', name: 'Agent Fabric: Model Proxies, semantic services, model wallets', area: 'AI, automation and B2B', level: 'checklist', types: [],
    scanned: [],
    migrated: [],
    manual: ['Recreate model proxies and routes on a target Omni Gateway', 'Re-enter provider connections and external vault providers', 'Recreate semantic routing services and repopulate their vector databases', 'Recreate semantic caching services (the cache starts empty)', 'Recreate model costs, budgets and wallets after the IdP and proxies exist'],
    watch: ['No documented export API was found for these features yet', 'Model Proxies run on managed or Connected Mode Omni Gateway only', 'Check feature availability in your Hyperforce region'],
  },
  {
    id: 'idp', name: 'Intelligent Document Processing (IDP)', area: 'AI, automation and B2B', level: 'checklist', types: [],
    scanned: ['Published document action APIs appear among Exchange assets'],
    migrated: [],
    manual: ['Recreate each document action (schema, prompts, model, reviewers) and publish it', 'Grant document action permissions in the target', 'Point RPA and Mule consumers at the new action ID, version and regional IDP API URL'],
    watch: ['Republishing the Exchange API is not expected to recreate the action itself; verify', 'Execution history and pending reviews stay behind', 'Confirm IDP availability and Automation Credits in your region'],
  },
  {
    id: 'b2b', name: 'Partner Manager (B2B)', area: 'AI, automation and B2B', level: 'checklist', types: [],
    scanned: [],
    migrated: [],
    manual: ['Recreate host profile, partners, identifiers, certificates, endpoints, message types, maps and message flows', 'Redeploy message flows from the target Partner Manager', 'Point payload storage at region-resident storage', 'Agree new AS2 / SFTP endpoints and certificates with every trading partner'],
    watch: ['Partner-side changes take longest; cut over partner by partner', 'Plan EDI control number continuity', 'Transaction history stays behind'],
  },
  {
    id: 'design', name: 'Design Center and Code Builder projects', area: 'AI, automation and B2B', level: 'checklist', types: [],
    scanned: [],
    migrated: [],
    manual: ['Keep project source in Git and re-import into the target', 'Republish specs from source rather than from the US Exchange'],
    watch: [],
  },
];

const LIMITATIONS = [
  { title: 'Not an official MuleSoft tool', text: 'It uses documented Platform APIs. Run it against a sandbox in your Hyperforce region before production, because endpoints can differ by region.' },
  { title: 'Configuration, not runtimes or data', text: 'Applications, networking and stored data are redeployed or rebuilt. The utility lists them so nothing is forgotten.' },
  { title: 'Every ID changes', text: 'Org, business group, environment, API and client IDs are new in the target. The ID map lists old to new for apps, pipelines and consumers.' },
  { title: 'Secrets cannot be copied', text: 'Client secrets, passwords, private keys, certificate keys and MFA enrolments are not readable, so they are re-entered from your vault.' },
  { title: 'History stays behind', text: 'Logs, API analytics, audit trails, MQ messages, Object Store data and B2B transactions remain in the US org. Export what you must retain.' },
  { title: 'Features vary by region', text: 'Not every product is available in every Hyperforce region at the same time. Confirm availability before committing dates.' },
  { title: 'Run both orgs side by side', text: 'During dual-run, enable schedulers, pollers and subscribers in one org at a time to avoid processing a message twice.' },
  { title: 'Large orgs take longer', text: 'Platform APIs are rate limited. The utility retries with backoff, and a run can be repeated safely if it stops.' },
  { title: 'Corporate networks', text: 'Behind a proxy, start the utility with HTTPS_PROXY set. If a proxy inspects TLS, add its CA with NODE_EXTRA_CA_CERTS. Network errors show the real cause, such as DNS or timeout.' },
];

const SUMMARY = {
  automated: [
    'Business groups (their entitlements are listed for an org admin to set), environments, and teams with roles, members and group mappings',
    'Connected Apps with the same scopes, created with the admin session; new secrets held in memory to reveal once',
    'Users, invited into their teams (pending acceptance is reported separately), and legacy role groups, both with the admin session',
    'Secret groups, created with the same names',
    'Exchange assets of every type, republished with group IDs rewritten',
    'API Manager instances and their policies (in order, with disabled state, added to existing instances without duplicates), automated policies, SLA tiers, client applications (keeping their credentials) and contracts, and a Policy check after the run; at the exact asset version each instance uses',
    'Anypoint MQ queues, FIFO and dead-letter queues, exchanges and bindings',
    'Runtime Fabric instances created in the target; registration kits for Hybrid servers and gateways',
    'CloudHub 1.0 and 2.0 Mule 4 apps redeployed to CloudHub 2.0, plus an Anypoint CLI v4 script of the same plan',
    'Cutover per app from the live state of both apps: switch what is Running, or start and wait; explicit rollback',
    'The ID map (old to new IDs), CSV report, dry runs and safe re-runs',
  ],
  manual: [
    'Registering the new org with your IdP, client providers, and putting new Connected App secrets into CI/CD; users accepting their invitations; organization security settings',
    'Secret values: keystores, truststores, certificates and secure application properties',
    'Private Space networking: CIDR, VPN or Transit Gateway, TLS contexts, vanity domains, DNS and downstream allowlists',
    'Running the registration kits on hosts and clusters; gateway registration tokens',
    'API alerts, API Group and revoked contracts, and new credentials for the consumers of client applications that could not keep theirs',
    'Object Store data, in-flight MQ messages and watermark re-baselining',
    'Monitoring dashboards, alerts and log forwarding',
    'Agent Fabric (Model Proxies, semantic services, model wallets), IDP document actions, Partner Manager and Experience Hub',
    'Testing, switching DNS or consumers at cutover, and decommissioning the US org',
  ],
};

// Recommended order. `who`: tool | you | both. `where`: the step in this utility that does the tool part.
// Keep each step's `text` to one short line (about 90 characters or less, like the longest original): the steps are boxes of equal size. Say what the
// utility does first, then what the person does ("You: …") and, where it helps, the route (CI/CD, IdP, …).
const SEQUENCE = {
  parallel: [
    { title: 'Target org and entitlements', text: 'MuleSoft provisions the org for the dual-org period. Confirm vCores, static IPs, Private Spaces and feature availability in your region.' },
    { title: 'Network change requests', text: 'VPN or Transit Gateway, downstream IP allowlists, outbound access to the new control plane, DNS plans.' },
    { title: 'Certificates', text: 'TLS and mutual TLS certificates for vanity domains, issued by your PKI team.' },
    { title: 'IdP change request', text: 'Register the new org as a service provider with its new entity ID and ACS URL.' },
    { title: 'Partner and consumer notice', text: 'Tell B2B partners and external API consumers about new endpoints and credentials.' },
  ],
  steps: [
    { title: 'Org structure', text: 'Business groups (entitlements set when an org admin is signed in), then environments', who: 'tool', where: 'Run' },
    { title: 'Identity and access', text: 'Teams, members, Connected Apps, users invited into teams. You: IdP, secrets to CI/CD', who: 'both', where: 'Run' },
    { title: 'Secrets and security', text: 'Secret groups, then keystores, truststores and TLS contexts', who: 'both', where: 'Run' },
    { title: 'Networking', text: 'Private Spaces, VPN or Transit Gateway, static IPs, ingress TLS; test every backend', who: 'you' },
    { title: 'Exchange', text: 'Fragments, specs, custom policies, connectors, templates, app jars, rulesets', who: 'tool', where: 'Run' },
    { title: 'Gateways', text: 'Register self-managed gateways with the generated kits; provision managed gateways', who: 'both', where: 'Run (kits)' },
    { title: 'API Manager', text: 'Instances, policies, SLA tiers, client apps, contracts. You: alerts, api.id in apps', who: 'both', where: 'Run' },
    { title: 'Messaging', text: 'Dead-letter queues, queues, exchanges and bindings; MQ client apps', who: 'tool', where: 'Run' },
    { title: 'Object Store', text: 'Per app: start empty, or export and import; reset watermarks', who: 'you' },
    { title: 'Runtimes', text: 'Register Hybrid servers and Runtime Fabric with the kits; redeploy CloudHub apps, stopped', who: 'both', where: 'Run (kits), Redeploy' },
    { title: 'AI and B2B', text: 'Model Proxies, semantic services and wallets; IDP actions; Partner Manager', who: 'you' },
    { title: 'Observability', text: 'Alerts, dashboards and log forwarding to your SIEM', who: 'you' },
    { title: 'Consumers', text: 'Portals and API products; new credentials only for apps that could not keep theirs', who: 'you' },
    { title: 'Cutover per wave', text: 'Stop each US app once its target app is Running; rollback is explicit; switch DNS', who: 'both', where: 'Cutover' },
    { title: 'Decommission', text: 'Export history, revoke credentials, close the US org with MuleSoft', who: 'you' },
  ],
  rules: [
    'Run the whole sequence for non-production first, then for production.',
    'Finish API Manager before redeploying apps, so each app gets its new api.id.',
    'Deploy apps stopped, then start them at cutover one wave at a time.',
  ],
};

// Routes beyond this utility: infrastructure as code, CI/CD and integrations
const RECOMMENDATIONS = [
  { route: 'Integrations', area: 'Secrets', rec: 'Read secure properties, Connected App secrets and keystores from HashiCorp Vault, AWS Secrets Manager or Azure Key Vault by naming convention', removes: 'Typing secret values in the Redeploy step' },
  { route: 'Integrations', area: 'Certificates', rec: 'Issue through ACME, cert-manager, Venafi or your PKI API, then push to Secrets Manager with expiry alerts', removes: 'Manual certificate requests and uploads' },
  { route: 'Integrations', area: 'Identity provider', rec: 'Create the SAML or OIDC app for the new org with the Okta or Entra ID Terraform provider', removes: 'Manual IdP configuration' },
  { route: 'Integrations', area: 'API consumers', rec: 'Move client management to an external client provider (OIDC) so client IDs survive this and future moves', removes: 'Re-issuing credentials for applications that could not keep theirs' },
  { route: 'Integrations', area: 'Change requests', rec: 'Raise allowlist and firewall changes through your ITSM API (for example ServiceNow) from the scan output', removes: 'Hand-written change tickets' },
  { route: 'Infrastructure as code', area: 'Networking', rec: 'Terraform for Private Spaces, VPN or Transit Gateway attachments and cloud security groups', removes: 'Console networking setup' },
  { route: 'Infrastructure as code', area: 'DNS cutover', rec: 'Weighted DNS records in Terraform or your DNS provider API, switched per wave', removes: 'Editing DNS by hand at cutover' },
  { route: 'Infrastructure as code', area: 'Runtimes', rec: 'Run the generated registration kits with Ansible (Hybrid servers) and Helm (Runtime Fabric, Omni Gateway)', removes: 'Logging in to each host' },
  { route: 'Infrastructure as code', area: 'Observability', rec: 'Dashboards and alerts as code in Splunk, Datadog or ELK; log forwarding set at deploy time', removes: 'Rebuilding dashboards by hand' },
  { route: 'CI/CD', area: 'App repositories', rec: 'A codemod that opens a pull request per repo: groupId, Exchange repository, cloudhub2Deployment block, Connected App auth, api.id per environment', removes: 'Editing every POM and pipeline' },
  { route: 'CI/CD', area: 'API specs', rec: 'Keep specs in Git and publish them from CI with the Exchange API or Maven', removes: 'Migrating Design Center projects' },
  { route: 'CI/CD', area: 'Testing', rec: 'Regression tests in the pipeline (MUnit, Postman or Newman) against both orgs during dual-run', removes: 'Manual test passes for each wave' },
  { route: 'CI/CD', area: 'Experience Hub', rec: 'Move portal site metadata with Salesforce CLI deploys (verify how it links to the new org)', removes: 'Rebuilding portal pages' },
];

// Lightweight GET probes to verify Connected App permissions before a run.
// Each returns { path, headers? } given (bgId, envId, cfg). Per-BG probes use envId = null.
const PERMISSION_PROBES = {
  org:      { perEnv: false, probe: (bg) => ({ path: `/accounts/api/organizations/${bg}/environments` }) },
  identity: { perEnv: false, probe: () => ({ path: '/accounts/api/connectedApplications' }), once: true },
  // team roles are matched by name in the target role catalogue; without it, source role IDs are sent as they are
  roleCatalog: { capability: 'org', label: 'Access Management (role catalogue)', perEnv: false, once: true, probe: (bg) => ({ path: `/accounts/api/organizations/${bg}/roles` }) },
  exchange: { perEnv: false, probe: (bg) => ({ path: '/exchange/api/v2/assets', query: { organizationId: bg, limit: 1 } }) },
  network:  { perEnv: false, probe: (bg) => ({ path: `/runtimefabric/api/organizations/${bg}/privatespaces` }) },
  apim:     { perEnv: true,  probe: (bg, env) => ({ path: `/apimanager/api/v1/organizations/${bg}/environments/${env}/apis` }) },
  secrets:  { perEnv: true,  probe: (bg, env) => ({ path: `/secrets-manager/api/v1/organizations/${bg}/environments/${env}/secretGroups` }) },
  hybrid:   { perEnv: true,  probe: (bg, env) => ({ path: '/hybrid/api/v1/servers', headers: { 'X-ANYPNT-ORG-ID': bg, 'X-ANYPNT-ENV-ID': env } }) },
  cloudhub: { perEnv: true,  probe: (bg, env) => ({ path: '/cloudhub/api/applications', headers: { 'X-ANYPNT-ORG-ID': bg, 'X-ANYPNT-ENV-ID': env } }) },
  gateways: { perEnv: true,  probe: (bg, env) => ({ path: `/standalone/api/v1/organizations/${bg}/environments/${env}/gateways` }) },
  mq:       { perEnv: true,  probe: (bg, env, cfg) => cfg.mqRegion ? { path: `/mq/admin/api/v1/organizations/${bg}/environments/${env}/regions/${cfg.mqRegion}/destinations` } : null },
};

// Read-only probes for what the admin session does (lib/auth/routing.js). Used only by "Check permissions" on Connect,
// never by the run's scope check. `op` is the routed operation the probe stands for. `extra.teamId` is the root org's
// first team (needsTeam).
const ADMIN_PROBES = {
  me:            { label: 'Who is signed in', once: true, probe: () => ({ path: '/accounts/api/me' }) },
  users:         { op: 'teams.members', label: 'Users (read)', once: true, probe: (bg) => ({ path: `/accounts/api/organizations/${bg}/users`, query: { limit: 1 } }) },
  teamRoles:     { op: 'teams.roles', label: 'Team roles (read)', once: true, needsTeam: true, probe: (bg, env, cfg, extra) => (extra.teamId ? { path: `/accounts/api/organizations/${bg}/teams/${extra.teamId}/roles` } : null) },
  teamMembers:   { op: 'teams.members', label: 'Team members (read)', once: true, needsTeam: true, probe: (bg, env, cfg, extra) => (extra.teamId ? { path: `/accounts/api/organizations/${bg}/teams/${extra.teamId}/members` } : null) },
  connectedApps: { op: 'connectedApps.create', label: 'Connected Apps (read)', once: true, probe: () => ({ path: '/accounts/api/connectedApplications' }) },
  clientApps:    { op: 'clientApps.read', label: 'Client applications with credentials (read)', once: true, probe: (bg) => ({ path: `/exchange/api/v2/organizations/${bg}/applications`, query: { targetAdminSite: true, limit: 1 } }) },
  roles:         { op: 'teams.roles', label: 'Role catalogue (read)', once: true, probe: (bg) => ({ path: `/accounts/api/organizations/${bg}/roles` }) },
  invites:       { op: 'users.invite', label: 'User invitations (read)', once: true, probe: (bg) => ({ path: `/accounts/api/organizations/${bg}/invites` }) },
  roleGroups:    { op: 'roleGroups', label: 'Role groups (read)', once: true, probe: (bg) => ({ path: `/accounts/api/organizations/${bg}/rolegroups` }) },
};

// Inventory only, no API: shown on the Cutover page with who has to do each one. Not a gating check.
const CUTOVER_MANUAL = [
  { title: 'Salesforce connections', who: 'the Salesforce admin', text: 'Anypoint Platform links to Salesforce orgs (for example for Experience Hub and single sign-on). There is no API to list or move them: re-create each link against the Hyperforce region org.' },
  { title: 'Trusted organizations', who: 'the partner org admin', text: 'Partner orgs trusted to use your APIs or assets. There is no API: ask each partner org admin to trust the Hyperforce region org, and re-confirm yours.' },
  { title: 'Organization security settings', who: 'an organization administrator', text: 'MFA policy, session timeout and IP allowlist. No documented API sets them: compare Access Management › Settings in both orgs.' },
  { title: 'Invitations still pending', who: 'each invited user', text: 'Users who have not accepted their invitation are not in the target yet. Run the migration again after they join to add their team memberships.' },
];

module.exports = { CAPABILITIES, LEVELS, AREAS, LIMITATIONS, SUMMARY, SEQUENCE, RECOMMENDATIONS, PERMISSION_PROBES, ADMIN_PROBES, CUTOVER_MANUAL };
