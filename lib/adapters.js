'use strict';
/**
 * One place for everything that talks to Anypoint APIs.
 * - buildInventory(): reads a source org into a flat list of items
 * - migrators[type](ctx, item): writes one item into the target org (idempotent, dry-run aware)
 *
 * Endpoint paths are the documented Platform API v1/v2 shapes but MUST be verified against the
 * Hyperforce region control plane (see README → "Validate before first real run").
 */
const { ApiError, NeedsAdminError } = require('./errors');
const exchange = require('./exchange');
const { redact, register } = require('./auth/redact');
const P = require('./policies');
const { MULE_GROUP, readList, matchPolicies, pickTemplate, policyText, pl, matchKey } = P;

const isDry = (id) => typeof id === 'string' && id.startsWith('DRYRUN:');
const dry = (type, name) => `DRYRUN:${type}:${name}`;

const TYPES = {
  businessGroup: { label: 'Business groups', rank: 10, support: 'auto' },
  environment: { label: 'Environments', rank: 20, support: 'auto' },
  team: { label: 'Teams', rank: 30, support: 'auto' },
  exchangeAsset: { label: 'Exchange assets', rank: 40, support: 'experimental' },
  apiInstance: { label: 'API instances', rank: 50, support: 'auto' },
  slaTier: { label: 'SLA tiers', rank: 51, support: 'experimental' },
  automatedPolicy: { label: 'Automated policies', rank: 55, support: 'experimental' },
  clientApp: { label: 'Client applications', rank: 56, support: 'experimental' },
  contract: { label: 'API contracts', rank: 58, support: 'experimental' },
  mqQueue: { label: 'MQ queues', rank: 60, support: 'auto' },
  mqExchange: { label: 'MQ exchanges', rank: 65, support: 'auto' },
  privateSpace: { label: 'Private Spaces', rank: 90, support: 'advisory' },
  ch1App: { label: 'CloudHub 1.0 apps', rank: 91, support: 'advisory' },
  ch2App: { label: 'CloudHub 2.0 apps', rank: 92, support: 'advisory' },
  hybridServer: { label: 'Hybrid servers', rank: 72, support: 'auto' },
  hybridApp: { label: 'Hybrid applications', rank: 94, support: 'advisory' },
  rtfApp: { label: 'Runtime Fabric applications', rank: 95, support: 'advisory' },
  rtfFabric: { label: 'Runtime Fabrics', rank: 70, support: 'auto' },
  identityProvider: { label: 'Identity providers', rank: 80, support: 'advisory' },
  clientProvider: { label: 'Client providers', rank: 81, support: 'advisory' },
  connectedApp: { label: 'Connected Apps', rank: 32, support: 'auto' },
  secretGroup: { label: 'Secret groups', rank: 35, support: 'auto' },
  user: { label: 'Users', rank: 31, support: 'auto' }, // after teams: an invitation puts the user in their target teams (PR-029)
  roleGroup: { label: 'Role groups', rank: 26, support: 'auto' },
  userPermission: { label: 'User role group assignments', rank: 82, support: 'advisory' },
  orgSetting: { label: 'Organization security settings', rank: 83, support: 'advisory' },
  gateway: { label: 'Self-managed gateways', rank: 45, support: 'auto' },
};

// inventory type → capability id (see lib/capabilities.js)
const CAP_OF = {
  businessGroup: 'org', environment: 'org', team: 'org', exchangeAsset: 'exchange', apiInstance: 'apim', automatedPolicy: 'apim', slaTier: 'apim', clientApp: 'apim', contract: 'apim',
  mqQueue: 'mq', mqExchange: 'mq', privateSpace: 'network', ch1App: 'cloudhub', ch2App: 'cloudhub',
  hybridServer: 'hybrid', hybridApp: 'hybrid', rtfFabric: 'hybrid', rtfApp: 'hybrid', identityProvider: 'identity',
  clientProvider: 'identity', connectedApp: 'identity', secretGroup: 'secrets', gateway: 'gateways',
  user: 'identity', roleGroup: 'identity', userPermission: 'identity', orgSetting: 'identity',
};

const ADVISORY = {
  privateSpace: 'Recreate in the Hyperforce region org (new CIDR, TLS context, VPN or Transit Gateway, static IPs). Connectivity and certificates are manual.',
  ch1App: 'Redeploy it to CloudHub 2.0 in the Hyperforce region from the Redeploy step: the jar is republished to the target Exchange, workers become replicas, plain properties and api.id are carried over. Secure property values are entered by you.',
  ch2App: 'Redeploy it from the Redeploy step: the artifact is republished to the target Exchange and deployed with the same replicas, size and plain properties. Secure property values are entered by you.',
  hybridServer: 'Register a new runtime to the target org (new registration token); a runtime can belong to only one org.',
  hybridApp: 'Redeploy through the target control plane after the server is registered; update api.id and credentials.',
  rtfApp: 'Redeploy to Runtime Fabric in the target org after the fabric is registered; update api.id and credentials.',
  rtfFabric: 'Install Runtime Fabric against the target org on a new or reset cluster, then redeploy apps.',
  identityProvider: 'Register the target org as a new service provider in this IdP (new entity ID and ACS URL), then recreate group mappings.',
  clientProvider: 'Recreate the client provider in the target org and re-register its metadata.',
  connectedApp: 'Create a new Connected App in the target org; it gets a new client ID and secret, so update every pipeline or system that uses it.',
  secretGroup: 'Recreate the secret group and load its keystores, truststores and secrets from your KMS; values cannot be exported.',
  gateway: 'Register a gateway with a target registration token (side by side for zero downtime), then re-link API instances.',
  userPermission: 'Roles given to a user directly (through role groups) are reported, not copied. Move them to teams in the target: add the user to a team that has those roles.',
  orgSetting: 'No documented API sets organization security settings (MFA policy, session timeout, IP allowlist). Set them by hand in the target: Access Management › Settings.',
};

// Organization record fields that hold security settings, if the API returns them (names are an assumption)
const ORG_SETTINGS = { mfaRequired: 'MFA required', sessionTimeout: 'Session timeout (minutes)', ipAllowlist: 'IP allowlist', idprovider_id: 'Identity provider' };

const RANK_ASSET = { 'raml-fragment': 0, 'oas-fragment': 0, 'soap-fragment': 0, policy: 1, custom: 1, connector: 2, extension: 2, template: 2, example: 2 };

/* ------------------------------ helpers ------------------------------ */

async function pmap(arr, limit, fn) {
  const out = new Array(arr.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, arr.length) }, async () => {
    while (i < arr.length) { const k = i++; out[k] = await fn(arr[k], k); }
  });
  await Promise.all(workers);
  return out;
}

const listOf = (r) => (Array.isArray(r) ? r : (r && (r.data || r.items || r.content)) || []);
const policiesPath = (b, e, id) => `/apimanager/api/v1/organizations/${b}/environments/${e}/apis/${id}/policies`;
const automatedPath = (b) => `/apimanager/api/v1/organizations/${b}/automated-policies`;
// Client applications (Exchange), SLA tiers and contracts (API Manager). PR-027, PR-028.
// The application list carries every client ID and secret: each page is registered with the redactor as it arrives, before
// anything else can fail with an error that echoes them
const pickApps = (r) => { const page = listOf(r); for (const x of page) { register(x.clientSecret); register(x.clientId); } return page; };
const appsPath = (org) => `/exchange/api/v2/organizations/${org}/applications`;
const tiersPath = (b, e, id) => `/apimanager/api/v1/organizations/${b}/environments/${e}/apis/${id}/tiers`;
const contractsPath = (b, e, id) => `/apimanager/api/v1/organizations/${b}/environments/${e}/apis/${id}/contracts`;

async function loadHierarchy(client, rootId) {
  let tree = null;
  try { tree = await client.request('GET', `/accounts/api/organizations/${rootId}/hierarchy`); } catch { tree = null; }
  if (!tree) {
    const build = async (id) => {
      const o = await client.request('GET', `/accounts/api/organizations/${id}`);
      const subs = await pmap(o.subOrganizationIds || [], 4, build);
      return { id: o.id, name: o.name, subOrganizations: subs };
    };
    tree = await build(rootId);
  }
  const flat = [];
  const walk = (n, parentId, path, depth) => {
    const p = path ? `${path} / ${n.name}` : n.name;
    flat.push({ id: n.id, name: n.name, parentId, path: p, depth });
    (n.subOrganizations || []).forEach((c) => walk(c, n.id, p, depth + 1));
  };
  walk(tree, null, '', 0);
  return flat;
}

/* ------------------------------ inventory ------------------------------ */

async function buildInventory(client, cfg, hooks = {}) {
  const log = hooks.log || (() => {});
  const progress = hooks.progress || (() => {});
  const items = [];
  const warnings = [];
  const coverage = {}; // capability id → { reads, unavailable, errors }
  const adminSkipped = new Set(); // reads that need the source admin session (PR-020) and there is none
  const cov = (cap) => (coverage[cap] = coverage[cap] || { reads: 0, unavailable: 0, errors: 0, items: 0 });
  const safe = async (label, cap, fn, quiet = []) => {
    try { const r = await fn(); cov(cap).reads++; return r; } catch (e) {
      if (e instanceof NeedsAdminError) { cov(cap).unavailable++; adminSkipped.add(e.label); log('info', `${label}: needs the admin session (${e.label}); sign in on the Connect page to include it`); return null; }
      if (quiet.includes(e.status)) { cov(cap).unavailable++; return null; }
      cov(cap).errors++;
      const w = `${label}: ${e.message}${e.body ? ' — ' + String(e.body).slice(0, 160) : ''}`;
      warnings.push(w); log('warn', w);
      return null;
    }
  };

  log('info', 'Reading business group hierarchy');
  const bgs = await loadHierarchy(client, cfg.orgId);
  cov('org').reads++;
  const bgById = new Map(bgs.map((b) => [b.id, b]));
  const root = bgs[0];
  for (const b of bgs) {
    items.push({
      id: `bg:${b.id}`, type: 'businessGroup', name: b.name, location: b.path,
      summary: b.parentId ? `Sub-group of ${bgById.get(b.parentId).name}` : 'Root organization (maps to the target root)',
      deps: b.parentId ? [`bg:${b.parentId}`] : [],
      meta: { id: b.id, parentId: b.parentId, depth: b.depth, isRoot: b.id === cfg.orgId },
    });
  }

  log('info', `Found ${bgs.length} business group(s); reading environments`);
  const envs = [];
  await pmap(bgs, 4, (b) => safe(`Environments of ${b.name}`, 'org', async () => {
    const list = listOf(await client.request('GET', `/accounts/api/organizations/${b.id}/environments`));
    for (const e of list) {
      const env = { id: e.id, name: e.name, type: e.type || (e.isProduction ? 'production' : 'sandbox'), bg: b };
      envs.push(env);
      items.push({
        id: `env:${e.id}`, type: 'environment', name: e.name, location: b.path,
        summary: env.type, deps: [`bg:${b.id}`],
        meta: { id: e.id, bgId: b.id, type: env.type, isProduction: !!e.isProduction },
      });
    }
  }));

  const adv = (type, id, name, location, summary, meta = {}) => items.push({ id: `${type}:${id}`, type, name, location, summary, deps: [], meta, note: ADVISORY[type] });
  const tasks = []; // [label, capability, fn, quietStatuses]

  // Org-level identity (root org only)
  tasks.push(['Identity providers', 'identity', async () => {
    for (const p of listOf(await client.request('GET', `/accounts/api/organizations/${root.id}/identityProviders`))) {
      adv('identityProvider', p.provider_id || p.id, p.name, root.path, [p.type && (p.type.description || p.type.name || p.type)].filter(Boolean).join(' · ') || 'Identity provider', { bgId: root.id });
    }
  }, [403, 404]]);
  tasks.push(['Client providers', 'identity', async () => {
    for (const p of listOf(await client.request('GET', `/accounts/api/organizations/${root.id}/clientProviders`))) {
      adv('clientProvider', p.provider_id || p.id, p.name, root.path, [p.type && (p.type.description || p.type.name || p.type)].filter(Boolean).join(' · ') || 'Client provider', { bgId: root.id });
    }
  }, [403, 404]]);
  tasks.push(['Connected Apps', 'identity', async () => {
    for (const a of listOf(await client.request('GET', '/accounts/api/connectedApplications'))) {
      items.push({ id: `connectedApp:${a.client_id}`, type: 'connectedApp', name: a.client_name || a.client_id, location: root.path, summary: (a.grant_types || []).join(', ') || 'Connected App', deps: [`bg:${root.id}`], meta: { bgId: root.id, clientId: a.client_id } });
    }
  }, [403, 404]]);

  // Users of the root org (local users; never passwords). Migrated by invitation.
  tasks.push(['Users', 'identity', async () => {
    for (const u of await client.paginate(`/accounts/api/organizations/${root.id}/users`, { pick: listOf })) {
      const full = [u.firstName, u.lastName].filter(Boolean).join(' ') || u.username;
      items.push({ id: `user:${u.id}`, type: 'user', name: full, location: root.path, summary: [u.username, u.enabled === false ? 'disabled' : null].filter(Boolean).join(' · '), deps: [`bg:${root.id}`], meta: { id: u.id, bgId: root.id, username: u.username, email: u.email, enabled: u.enabled !== false, fullName: full } });
    }
  }, [403, 404]]);
  // Legacy role groups (orgs that use roles instead of teams). Reading them is an admin operation.
  tasks.push(['Role groups', 'identity', async () => {
    const c = client.forOp('roleGroups');
    for (const g of listOf(await c.request('GET', `/accounts/api/organizations/${root.id}/rolegroups`))) {
      let roles = [];
      try { roles = listOf(await c.request('GET', `/accounts/api/organizations/${root.id}/rolegroups/${g.role_group_id}/roles`)); } catch (e) { if (e.status !== 403 && e.status !== 404) throw e; }
      items.push({ id: `roleGroup:${g.role_group_id}`, type: 'roleGroup', name: g.name, location: root.path, summary: `${roles.length} role${roles.length === 1 ? '' : 's'}${g.external_names && g.external_names.length ? ` · mapped to ${g.external_names.length} external group(s)` : ''}`, deps: [`bg:${root.id}`], meta: { id: g.role_group_id, bgId: root.id, description: g.description || '', externalNames: g.external_names || [], roles: roles.map((r) => ({ role_id: r.role_id, name: r.name, context_params: r.context_params || {} })) } });
    }
  }, [403, 404]]);
  // Organization security settings: reported, never applied (no documented API)
  tasks.push(['Organization settings', 'identity', async () => {
    const o = await client.request('GET', `/accounts/api/organizations/${root.id}`);
    const seen = Object.entries(ORG_SETTINGS).filter(([k]) => o && o[k] !== undefined).map(([k, label]) => `${label}: ${typeof o[k] === 'boolean' ? (o[k] ? 'on' : 'off') : o[k]}`);
    items.push({ id: `orgSetting:${root.id}`, type: 'orgSetting', name: 'Organization security settings', location: root.path, summary: seen.length ? seen.join(' · ') : 'Not exposed by the API: check Access Management › Settings', deps: [], meta: { bgId: root.id, settings: seen }, note: ADVISORY.orgSetting });
  }, [403, 404]]);

  // Client applications of the root organization (PR-027). Reading them with their credentials is an admin operation. The
  // credentials are in the response, so only the name, the grant types and the contract count are kept: nothing else of the
  // response leaves this function, and the secret is read again when (and only when) the application is migrated.
  const appNames = new Map();
  tasks.push(['Client applications', 'apim', async () => {
    const c = client.forOp('clientApps.read');
    const apps = await c.paginate(appsPath(root.id), { query: { targetAdminSite: true }, pick: pickApps });
    await pmap(apps, 4, async (a) => {
      let contractCount = 0;
      try { contractCount = listOf(await c.request('GET', `${appsPath(root.id)}/${a.id}/contracts`)).length; } catch (e) { if (e.status !== 403 && e.status !== 404) throw e; }
      appNames.set(String(a.id), a.name);
      items.push({ id: `clientApp:${a.id}`, type: 'clientApp', name: a.name, location: root.path, summary: `${contractCount} contract${contractCount === 1 ? '' : 's'} · ${(a.grantTypes || []).join(', ') || 'Anypoint client provider'}`, deps: [`bg:${root.id}`], meta: { id: String(a.id), bgId: root.id, contractCount, grantTypes: a.grantTypes || [] } });
    });
  }, [403, 404]]);

  for (const b of bgs) {
    tasks.push([`Teams of ${b.name}`, 'org', async () => {
      const list = await client.paginate(`/accounts/api/organizations/${b.id}/teams`, { pick: listOf });
      const byId = new Map(list.map((t) => [t.team_id, t]));
      const depthOf = (t) => { let d = 0; let c = t; while (c && c.parent_team_id && byId.get(c.parent_team_id) && d < 20) { c = byId.get(c.parent_team_id); d++; } return d; };
      for (const t of list.filter((x) => x.team_type !== 'system')) {
        const parent = byId.get(t.parent_team_id);
        items.push({
          id: `team:${t.team_id}`, type: 'team', name: t.team_name, location: b.path,
          summary: parent ? `Under ${parent.team_name}` : 'Top-level team',
          deps: [`bg:${b.id}`, ...(parent && parent.team_type !== 'system' ? [`team:${parent.team_id}`] : [])],
          meta: { id: t.team_id, bgId: b.id, parentTeamId: t.parent_team_id, parentTeamType: parent && parent.team_type, depth: depthOf(t) },
        });
      }
    }, []]);
    // (client applications are read once, for the root organization; see below)
    // Automated policies apply to every API in the environments of their rule (PR-026). Their configuration is read again
    // at migration time and never kept in the inventory.
    tasks.push([`Automated policies of ${b.name}`, 'apim', async () => {
      for (const p of readList(await client.request('GET', automatedPath(b.id)))) {
        const envIds = [].concat((p.rule && (p.rule.environmentId ?? p.rule.environmentIds)) || []).filter(Boolean);
        const envNames = envIds.map((id) => (envs.find((e) => e.id === id) || {}).name || id);
        items.push({ id: `automatedPolicy:${b.id}:${p.id}`, type: 'automatedPolicy', name: p.name, location: b.path, summary: [p.assetVersion, envNames.length ? envNames.join(', ') : 'all environments', p.disabled ? 'disabled' : null].filter(Boolean).join(' · '), deps: [`bg:${b.id}`, ...envIds.map((id) => `env:${id}`)], meta: { id: p.id, bgId: b.id, envId: envIds[0], envIds } });
      }
    }, [400, 403, 404]]);
    tasks.push([`Exchange assets of ${b.name}`, 'exchange', async () => {
      const list = await client.paginate('/exchange/api/v2/assets', { query: { organizationId: b.id }, pick: listOf });
      for (const a of list.filter((x) => !x.groupId || x.groupId === b.id)) {
        items.push({
          id: `asset:${b.id}:${a.assetId}:${a.version}`, type: 'exchangeAsset', name: a.name || a.assetId, location: b.path,
          summary: `${a.type || 'asset'} · ${a.assetId} ${a.version}`, deps: [`bg:${b.id}`],
          meta: { groupId: b.id, assetId: a.assetId, version: a.version, assetType: a.type, subRank: RANK_ASSET[a.type] ?? 3 },
        });
      }
    }, [403, 404]]);
    tasks.push([`Private Spaces of ${b.name}`, 'network', async () => {
      for (const p of listOf(await client.request('GET', `/runtimefabric/api/organizations/${b.id}/privatespaces`))) {
        adv('privateSpace', p.id, p.name, b.path, [p.region, p.status].filter(Boolean).join(' · '), { id: p.id, bgId: b.id });
      }
    }, [400, 403, 404]]);
    tasks.push([`Runtime Fabrics of ${b.name}`, 'hybrid', async () => {
      for (const f of listOf(await client.request('GET', `/runtimefabric/api/organizations/${b.id}/fabrics`))) {
        items.push({ id: `rtfFabric:${f.id}`, type: 'rtfFabric', name: f.name, location: b.path, summary: [f.status, f.version && `v${f.version}`, f.vendor].filter(Boolean).join(' · '), deps: [`bg:${b.id}`], meta: { id: f.id, bgId: b.id, vendor: f.vendor, region: f.region } });
      }
    }, [400, 403, 404]]);
  }
  for (const e of envs) {
    const b = e.bg;
    const loc = `${b.path} › ${e.name}`;
    const hdr = { 'X-ANYPNT-ORG-ID': b.id, 'X-ANYPNT-ENV-ID': e.id };
    tasks.push([`API instances in ${loc}`, 'apim', async () => {
      const assets = await client.paginate(`/apimanager/api/v1/organizations/${b.id}/environments/${e.id}/apis`, { pick: (r) => (r && r.assets) || [] });
      for (const a of assets) {
        for (const api of a.apis || []) {
          const dep = (api.deployment && api.deployment.type) || api.deploymentType || '';
          items.push({
            id: `api:${api.id}`, type: 'apiInstance', name: api.instanceLabel || `${a.assetId} (${api.id})`, location: loc,
            summary: `${a.assetId} ${api.assetVersion || ''}${dep ? ' · ' + dep : ''}`.trim(),
            deps: [`env:${e.id}`, `asset:${a.groupId}:${a.assetId}:${api.assetVersion}`],
            meta: { id: api.id, bgId: b.id, envId: e.id, groupId: a.groupId, assetId: a.assetId, version: api.assetVersion, endpointUri: api.endpointUri, deployment: dep },
          });
        }
      }
    }, [403, 404]]);
    if (cfg.mqRegion) {
      tasks.push([`Anypoint MQ in ${loc}`, 'mq', async () => {
        const dests = listOf(await client.request('GET', `/mq/admin/api/v1/organizations/${b.id}/environments/${e.id}/regions/${cfg.mqRegion}/destinations`));
        const dlqs = new Set(dests.map((d) => d.deadLetterQueueId).filter(Boolean));
        for (const d of dests) {
          // PR-034: an exchange is named by `exchangeId` (it has no `queueId`), a queue by `queueId`; the kind is part of the id, so a queue and an exchange of one name stay two items
          const isEx = !!d.exchangeId || /exchange/i.test(d.type || '');
          const name = isEx ? (d.exchangeId || d.queueId) : d.queueId;
          if (!name) { warnings.push(`A message destination in ${loc} has no name (${isEx ? 'an exchange' : 'a queue'}), so it was left out`); continue; }
          items.push({
            id: `${isEx ? 'mqx' : 'mq'}:${e.id}:${name}`, type: isEx ? 'mqExchange' : 'mqQueue', name, location: loc,
            summary: isEx ? 'Message exchange' : [d.fifo || /fifo/i.test(d.type || '') ? 'FIFO queue' : 'Queue', d.deadLetterQueueId ? `DLQ ${d.deadLetterQueueId}` : (dlqs.has(name) ? 'is a DLQ' : '')].filter(Boolean).join(' · '),
            deps: [`env:${e.id}`, ...(!isEx && d.deadLetterQueueId ? [`mq:${e.id}:${d.deadLetterQueueId}`] : [])],
            meta: { bgId: b.id, envId: e.id, destName: name, queueId: isEx ? undefined : name, exchangeId: isEx ? name : undefined, config: d, isExchange: isEx, subRank: !isEx && dlqs.has(name) ? 0 : 1 },
          });
        }
      }, [400, 403, 404]]);
    }
    tasks.push([`Secret groups in ${loc}`, 'secrets', async () => {
      for (const g of listOf(await client.request('GET', `/secrets-manager/api/v1/organizations/${b.id}/environments/${e.id}/secretGroups`))) {
        const id = (g.meta && g.meta.id) || g.id || g.name;
        items.push({ id: `secretGroup:${e.id}:${id}`, type: 'secretGroup', name: g.name, location: loc, summary: g.downloadable ? 'Downloadable' : 'Not downloadable', deps: [`env:${e.id}`], meta: { bgId: b.id, envId: e.id, downloadable: !!g.downloadable } });
      }
    }, [400, 403, 404]]);
    tasks.push([`Gateways in ${loc}`, 'gateways', async () => {
      for (const g of listOf(await client.request('GET', `/standalone/api/v1/organizations/${b.id}/environments/${e.id}/gateways`))) {
        items.push({ id: `gateway:${e.id}:${g.id}`, type: 'gateway', name: g.name, location: loc, summary: [g.status, g.version && `v${g.version}`, g.mode].filter(Boolean).join(' · ') || 'Gateway', deps: [`env:${e.id}`], meta: { bgId: b.id, envId: e.id, version: g.version } });
      }
    }, [400, 403, 404]]);
    tasks.push([`Hybrid runtimes in ${loc}`, 'hybrid', async () => {
      for (const s of listOf(await client.request('GET', '/hybrid/api/v1/servers', { headers: hdr }))) {
        items.push({ id: `hybridServer:${e.id}:${s.id}`, type: 'hybridServer', name: s.name, location: loc, summary: [s.status, s.muleVersion && `Mule ${s.muleVersion}`].filter(Boolean).join(' · '), deps: [`env:${e.id}`], meta: { id: s.id, bgId: b.id, envId: e.id, muleVersion: s.muleVersion } });
      }
      for (const a of listOf(await client.request('GET', '/hybrid/api/v1/applications', { headers: hdr }))) {
        const haSt = a.status || a.lastReportedStatus || '';
        adv('hybridApp', `${e.id}:${a.id}`, a.name, loc, [haSt, a.target && a.target.name && `on ${a.target.name}`].filter(Boolean).join(' · '), { id: a.id, bgId: b.id, envId: e.id, status: haSt });
      }
    }, [400, 403, 404]]);
    tasks.push([`CloudHub 1.0 apps in ${loc}`, 'cloudhub', async () => {
      for (const a of listOf(await client.request('GET', '/cloudhub/api/applications', { headers: hdr }))) {
        const mv = a.muleVersion && a.muleVersion.version;
        const w = a.workers ? `${a.workers.amount}× ${a.workers.type && a.workers.type.name}` : '';
        const mule3 = !!(mv && mv.startsWith('3'));
        const st = a.status || '';
        items.push({ id: `ch1App:${e.id}:${a.domain}`, type: 'ch1App', name: a.domain, location: loc, summary: [st, a.region, mv && `Mule ${mv}`, w].filter(Boolean).join(' · '), deps: [], meta: { bgId: b.id, envId: e.id, mule3, domain: a.domain, muleVersion: mv, region: a.region, status: st }, note: ADVISORY.ch1App + (mule3 ? ' Mule 3 detected: out of scope for redeploy.' : '') });
      }
    }, [400, 403, 404]]);
    tasks.push([`CloudHub 2.0 and RTF apps in ${loc}`, 'cloudhub', async () => {
      for (const a of listOf(await client.request('GET', `/amc/application-manager/api/v2/organizations/${b.id}/environments/${e.id}/deployments`))) {
        const appStatus = (a.application && a.application.status) || a.status || '';
        const t = a.target || {};
        const targetType = t.provider || '';
        const targetId = t.targetId || t.id || '';
        // PR-033: the provider is "MC" for a Runtime Fabric target as well, so the text guess below rarely fires. What tells an RTF app is its target: a subtype
        // that says runtime-fabric when the platform gives one, or (after the scan) a target id that is one of the fabrics found. See the end of the scan.
        const isRtf = /runtime-?fabric|rtf/i.test(t.subtype || '') || /RTF|RF/i.test(targetType) || (targetId && /fabric|rtf/i.test(targetId));
        const meta = { bgId: b.id, envId: e.id, deploymentId: a.id, status: appStatus, targetId, targetName: t.name || '', targetStatus: t.status || '' };
        const where = (a.target && (a.target.targetId || targetType)) || '';
        if (isRtf) adv('rtfApp', `${e.id}:${a.id || a.name}`, a.name, loc, [appStatus, where, t.status && `fabric ${t.status}`].filter(Boolean).join(' · '), meta);
        else adv('ch2App', `${e.id}:${a.id || a.name}`, a.name, loc, [appStatus, where].filter(Boolean).join(' · '), meta);
      }
    }, [400, 403, 404]]);
  }

  let done = 0;
  progress(0, tasks.length, 'Scanning');
  await pmap(tasks, 4, async ([label, cap, fn, quiet]) => {
    await safe(label, cap, fn, quiet);
    progress(++done, tasks.length, label);
  });

  // SLA tiers (PR-028) per API instance; contracts (PR-028) per API instance too, which is where API Manager says which API a
  // contract is for. A contract whose application wasn't scanned (another org) is left out.
  const apiItems = items.filter((i) => i.type === 'apiInstance');
  await pmap(apiItems, 4, (api) => safe(`SLA tiers of ${api.name}`, 'apim', async () => {
    const r = await client.forOp('apim.slaTiers').request('GET', tiersPath(api.meta.bgId, api.meta.envId, api.meta.id), { query: { limit: 100 } });
    for (const t of (r && r.tiers) || listOf(r)) {
      items.push({ id: `slaTier:${api.meta.id}:${t.id}`, type: 'slaTier', name: t.name, location: api.location, summary: `${(t.limits || []).map((l) => `${l.maximumRequests} per ${Math.round(l.timePeriodInMilliseconds / 1000)}s`).join(', ') || 'no limits'}${t.autoApprove ? ' · auto-approve' : ''}`, deps: [`api:${api.meta.id}`], meta: { id: t.id, apiId: api.meta.id, bgId: api.meta.bgId, envId: api.meta.envId, description: t.description || '', autoApprove: !!t.autoApprove, status: t.status || 'ACTIVE', limits: (t.limits || []).map((l) => ({ visible: l.visible, timePeriodInMilliseconds: l.timePeriodInMilliseconds, maximumRequests: l.maximumRequests })) } });
    }
  }, [403, 404]));
  await pmap(apiItems, 4, (api) => safe(`Contracts of ${api.name}`, 'apim', async () => {
    const r = await client.forOp('contracts').request('GET', contractsPath(api.meta.bgId, api.meta.envId, api.meta.id));
    for (const c of (r && r.contracts) || listOf(r)) {
      const appId = String(c.applicationId ?? (c.application && c.application.id) ?? '');
      if (!appNames.has(appId)) continue;
      const tierId = c.requestedTierId ?? c.tierId ?? (c.tier && c.tier.id) ?? (c.requestedTier && c.requestedTier.id);
      const tier = tierId == null ? null : items.find((i) => i.type === 'slaTier' && i.id === `slaTier:${api.meta.id}:${tierId}`);
      items.push({ id: `contract:${c.id}`, type: 'contract', name: `${appNames.get(appId)} → ${api.name}`, location: api.location, summary: `${String(c.status || '').toLowerCase() || 'status unknown'}${tier ? ` · tier ${tier.name}` : ' · no SLA tier'}${c.instanceType && c.instanceType !== 'api' ? ' · API group' : ''}`, deps: [`clientApp:${appId}`, `api:${api.meta.id}`, ...(tier ? [tier.id] : [])], meta: { id: String(c.id), appId, apiId: api.meta.id, bgId: api.meta.bgId, envId: api.meta.envId, status: String(c.status || '').toUpperCase(), tierId: tierId == null ? null : String(tierId), tierName: tier ? tier.name : null, instanceType: c.instanceType || 'api' } });
    }
  }, [403, 404]));

  // Direct user permissions: the role groups each user holds (an admin read per user). Reported, not copied.
  await safe('Direct user permissions', 'identity', async () => {
    const c = client.forOp('roleGroups');
    const users = items.filter((i) => i.type === 'user' && i.meta.enabled);
    await pmap(users, 4, async (u) => {
      let list = [];
      try { list = listOf(await c.request('GET', `/accounts/api/organizations/${root.id}/users/${u.meta.id}/rolegroups`)); } catch (e) { if (e.status !== 403 && e.status !== 404) throw e; }
      if (list.length) items.push({ id: `userPermission:${u.meta.id}`, type: 'userPermission', name: u.name, location: root.path, summary: `${list.length} role group${list.length === 1 ? '' : 's'}: ${list.map((g) => g.name).join(', ')}`, deps: [], meta: { bgId: root.id, userId: u.meta.id }, note: ADVISORY.userPermission });
    });
  }, [403, 404]);

  // API instances often use an older version than the latest one listed; scan those exact versions too
  const have = new Set(items.filter((i) => i.type === 'exchangeAsset').map((i) => i.id));
  const wanted = new Map();
  for (const api of items.filter((i) => i.type === 'apiInstance')) {
    const g = api.meta.groupId;
    const depId = `asset:${g}:${api.meta.assetId}:${api.meta.version}`;
    if (!bgById.has(g)) { api.deps = api.deps.filter((d) => d !== depId); api.meta.externalAsset = true; continue; }
    if (!have.has(depId)) wanted.set(depId, api.meta);
  }
  if (wanted.size) log('info', `Reading ${wanted.size} asset version(s) referenced by API instances`);
  await pmap([...wanted.entries()], 4, ([depId, m]) => safe(`Exchange asset ${m.assetId} ${m.version}`, 'exchange', async () => {
    const a = await client.request('GET', `/exchange/api/v2/assets/${m.groupId}/${m.assetId}/${m.version}`);
    const b = bgById.get(m.groupId);
    items.push({
      id: depId, type: 'exchangeAsset', name: a.name || m.assetId, location: b.path,
      summary: `${a.type || 'asset'} · ${m.assetId} ${m.version} · used by an API instance`, deps: [`bg:${m.groupId}`],
      meta: { groupId: m.groupId, assetId: m.assetId, version: m.version, assetType: a.type, subRank: RANK_ASSET[a.type] ?? 3, referenced: true },
    });
  }, [404]));

  // Exchange assets that depend on other assets of this org (fragments, libraries): the list endpoint doesn't return
  // dependencies, so read the detail of package-based assets and make each internal dependency a plan dependency.
  // A dependency version that the list didn't return (older versions) is scanned too. Exchange rejects a publication
  // whose dependencies don't exist in the target (PR-016), so they must be created first.
  const JAR_TYPES = exchange.POM_TYPES; // jar types publish files + POM only, never a dependencies field (PR-006)
  const assetIds = new Set(items.filter((i) => i.type === 'exchangeAsset').map((i) => i.id));
  let pending = items.filter((i) => i.type === 'exchangeAsset' && !JAR_TYPES.has(i.meta.assetType));
  for (let round = 0; pending.length && round < 3; round++) {
    const next = [];
    await pmap(pending, 4, (it) => safe(`Dependencies of ${it.meta.assetId} ${it.meta.version}`, 'exchange', async () => {
      const d = await client.request('GET', `/exchange/api/v2/assets/${it.meta.groupId}/${it.meta.assetId}/${it.meta.version}`);
      for (const dep of d.dependencies || []) {
        if (!bgById.has(dep.groupId)) continue; // outside this org: checked against the target at publish time
        const depId = `asset:${dep.groupId}:${dep.assetId}:${dep.version}`;
        if (!it.deps.includes(depId)) it.deps.push(depId);
        if (assetIds.has(depId)) continue;
        assetIds.add(depId);
        const b = bgById.get(dep.groupId);
        const a = await client.request('GET', `/exchange/api/v2/assets/${dep.groupId}/${dep.assetId}/${dep.version}`);
        const item = {
          id: depId, type: 'exchangeAsset', name: a.name || dep.assetId, location: b.path,
          summary: `${a.type || 'asset'} · ${dep.assetId} ${dep.version} · used by ${it.meta.assetId}`, deps: [`bg:${dep.groupId}`],
          meta: { groupId: dep.groupId, assetId: dep.assetId, version: dep.version, assetType: a.type, subRank: RANK_ASSET[a.type] ?? 3, referenced: true },
        };
        items.push(item);
        if (!JAR_TYPES.has(a.type)) next.push(item);
      }
    }, [403, 404]));
    pending = next;
  }

  // PR-033: a CloudHub 2.0 app whose target is one of the Runtime Fabrics found by this scan is an RTF app (the platform calls both provider MC); its target's name
  // and status (a fabric can be DISCONNECTED while the app is not running) are shown with it
  const fabrics = new Map(items.filter((i) => i.type === 'rtfFabric').map((i) => [i.id.slice('rtfFabric:'.length), i]));
  for (const it of items) {
    if (it.type !== 'ch2App' || !it.meta.targetId || !fabrics.has(it.meta.targetId)) continue;
    const f = fabrics.get(it.meta.targetId);
    it.type = 'rtfApp'; it.id = it.id.replace(/^ch2App:/, 'rtfApp:'); it.note = ADVISORY.rtfApp;
    it.summary = [it.meta.status, it.meta.targetName || f.name, (it.meta.targetStatus || (f.summary || '').split(' · ')[0]) && `fabric ${it.meta.targetStatus || (f.summary || '').split(' · ')[0]}`].filter(Boolean).join(' · ');
  }
  // No two items may share an id: the Select page tracks what is selected by id, so a pair would be listed twice and selected together. A repeat is dropped, with a
  // warning that says what it was, so a field the scan does not read (PR-034) is noticed instead of showing up as a mystery duplicate.
  { const seenIds = new Set(); const unique = [];
    for (const it of items) {
      if (seenIds.has(it.id)) { warnings.push(`Two items had the id ${it.id} (${it.type} "${it.name || ''}" in ${it.location || 'the organization'}); the second was left out. The platform's list may name this kind of item with a field the scan does not read`); continue; }
      seenIds.add(it.id); unique.push(it);
    }
    items.length = 0; items.push(...unique); }
  for (const it of items) {
    it.support = TYPES[it.type].support;
    it.capability = CAP_OF[it.type];
    cov(it.capability).items++;
  }
  // governance rulesets live in Exchange
  const rulesets = items.filter((i) => i.type === 'exchangeAsset' && /ruleset/i.test(i.meta.assetType || '')).length;
  if (coverage.exchange) coverage.governance = { reads: coverage.exchange.reads, unavailable: 0, errors: 0, items: rulesets };
  log('info', `Inventory complete: ${items.length} item(s), ${warnings.length} warning(s)`);
  return { items, warnings, coverage, adminSkipped: [...adminSkipped], takenAt: Date.now(), orgId: cfg.orgId };
}

/* ------------------------------ target resolution ------------------------------ */

async function targetBgs(ctx) {
  if (!ctx.cache.bgs) ctx.cache.bgs = await loadHierarchy(ctx.dst, ctx.dstCfg.orgId);
  return ctx.cache.bgs;
}
async function findTargetBg(ctx, name, parentId) {
  return (await targetBgs(ctx)).find((b) => b.parentId === parentId && b.name === name) || null;
}
async function targetEnvs(ctx, bgId) {
  ctx.cache.envs = ctx.cache.envs || {};
  if (!ctx.cache.envs[bgId]) ctx.cache.envs[bgId] = listOf(await ctx.dst.request('GET', `/accounts/api/organizations/${bgId}/environments`));
  return ctx.cache.envs[bgId];
}
async function targetTeams(ctx, bgId) {
  ctx.cache.teams = ctx.cache.teams || {};
  if (!ctx.cache.teams[bgId]) ctx.cache.teams[bgId] = await ctx.dst.paginate(`/accounts/api/organizations/${bgId}/teams`, { pick: listOf });
  return ctx.cache.teams[bgId];
}

// Resolve a source BG id to the target BG id: idmap first, then by name in the target (so partial runs work).
async function resolveBg(ctx, srcId) {
  const known = ctx.idmap.bg[srcId];
  if (known) return known;
  const item = ctx.index.get(`bg:${srcId}`);
  if (!item) return null;
  if (item.meta.isRoot) { ctx.idmap.bg[srcId] = ctx.dstCfg.orgId; return ctx.dstCfg.orgId; }
  const parent = await resolveBg(ctx, item.meta.parentId);
  if (!parent || isDry(parent)) return null;
  const f = await findTargetBg(ctx, item.name, parent);
  if (f) { ctx.idmap.bg[srcId] = f.id; return f.id; }
  return null;
}
async function resolveEnv(ctx, srcEnvId) {
  const known = ctx.idmap.env[srcEnvId];
  if (known) return known;
  const item = ctx.index.get(`env:${srcEnvId}`);
  if (!item) return null;
  const bg = await resolveBg(ctx, item.meta.bgId);
  if (!bg || isDry(bg)) return null;
  const f = (await targetEnvs(ctx, bg)).find((e) => e.name === item.name);
  if (f) { ctx.idmap.env[srcEnvId] = f.id; return f.id; }
  return null;
}

const envVar = (...parts) => parts.join('_').toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
const bgName = (ctx, srcBgId) => (ctx.index.get(`bg:${srcBgId}`) || {}).name || 'org';

// Entitlement allocations of a source business group: every entitlement with a numeric `assigned` value
// A business group's entitlements: permission flags (booleans) and capacity allocations ({ assigned })
const ENT_FLAGS = { createSubOrgs: 'can create sub-groups', createEnvironments: 'can create environments', globalDeployment: 'global deployment' };
async function sourceEntitlements(ctx, srcBgId) {
  try {
    const o = await ctx.src.request('GET', `/accounts/api/organizations/${srcBgId}`);
    const flags = {}; const alloc = {};
    for (const [k, v] of Object.entries((o && o.entitlements) || {})) {
      if (typeof v === 'boolean' && k in ENT_FLAGS) flags[k] = v;
      else if (v && typeof v.assigned === 'number' && v.assigned > 0) alloc[k] = { assigned: v.assigned };
    }
    return { flags, alloc };
  } catch { return { flags: {}, alloc: {} }; }
}
const entText = (ents) => Object.entries(ents).map(([k, v]) => (typeof v === 'boolean' ? `${ENT_FLAGS[k] || k}: ${v ? 'on' : 'off'}` : `${k} ${v.assigned}`)).join(', ');

// Map role / scope context ({ org, envId }) to target IDs. Returns null when something isn't in the target.
async function remapContext(ctx, cp) {
  const out = { ...cp };
  if (cp.org) { const g = ctx.index.has(`bg:${cp.org}`) ? await resolveBg(ctx, cp.org) : null; if (!g) return null; out.org = g; }
  if (cp.envId) { const e = await resolveEnv(ctx, cp.envId); if (!e) return null; out.envId = e; }
  return out;
}
const sameCtx = (a = {}, b = {}) => (a.org || '') === (b.org || '') && (a.envId || '') === (b.envId || '');

async function targetUsers(ctx) {
  if (!ctx.cache.users) ctx.cache.users = await ctx.dst.paginate(`/accounts/api/organizations/${ctx.dstCfg.orgId}/users`, { pick: listOf });
  return ctx.cache.users;
}
// an invitation is expired when the platform says so, when it ran out, or when it is more than 7 days old (then it is sent again)
const isExpiredInvite = (i) => i.status === 'expired' || (!!i.expires_at && Date.parse(i.expires_at) < Date.now()) || (!!i.invited_at && Date.now() - Date.parse(i.invited_at) > 7 * 864e5);
const day = (t) => { try { return new Date(t).toISOString().slice(0, 10); } catch { return 'an unknown date'; } };
/**
 * The target's invitations (admin read, cached). quiet: return null instead of throwing when the admin session is
 * missing or the read fails (team sync only wants to know who has been invited).
 */
async function targetInvites(ctx, quiet) {
  if (ctx.cache.invites === undefined) {
    try { ctx.cache.invites = listOf(await ctx.dst.forOp('users.invite').request('GET', `/accounts/api/organizations/${ctx.dstCfg.orgId}/invites`)); } catch (e) {
      if (!quiet) throw e;
      return null; // not cached: a later, non-quiet call raises the real reason
    }
  }
  return ctx.cache.invites;
}
async function targetRoleIds(ctx) { // role name → target role_id (null when the catalogue can't be read: keep IDs)
  if (ctx.cache.roles === undefined) {
    try { ctx.cache.roles = new Map(listOf(await ctx.dst.request('GET', `/accounts/api/organizations/${ctx.dstCfg.orgId}/roles`)).map((r) => [r.name, r.role_id])); } catch { ctx.cache.roles = null; }
  }
  return ctx.cache.roles;
}
async function idpNames(ctx, side) { // provider_id → name, and name → provider_id
  const k = `idps:${side}`;
  if (!ctx.cache[k]) {
    const c = side === 'src' ? ctx.src : ctx.dst; const org = side === 'src' ? ctx.srcCfg.orgId : ctx.dstCfg.orgId;
    let list = [];
    try { list = listOf(await c.request('GET', `/accounts/api/organizations/${org}/identityProviders`)); } catch { list = []; }
    ctx.cache[k] = { byId: new Map(list.map((p) => [p.provider_id || p.id, p.name])), byName: new Map(list.map((p) => [p.name, p.provider_id || p.id])) };
  }
  return ctx.cache[k];
}

// Copy a team's roles, members and federation group mappings. Additive: never removes anything in the target.
async function syncTeamAccess(ctx, item, newBg, newTeam) {
  const want = ctx.opts.access || {};
  const notes = []; let issues = 0;
  const live = newTeam && !isDry(newTeam) && !ctx.dryRun;
  const src = `/accounts/api/organizations/${item.meta.bgId}/teams/${item.meta.id}`;
  const dst = newTeam ? `/accounts/api/organizations/${newBg}/teams/${newTeam}` : null;
  const n = (c, one, many) => `${c} ${c === 1 ? one : many}`;
  const did = (c, one, many, done, todo) => `${n(c, one, many)} ${live ? done : todo}`;

  // Team roles and members are written with the admin session (lib/auth/routing.js, PR-020). Without one, that part
  // is reported and nothing is attempted; an expired session is thrown on so the run can pause for a new sign-in.
  const routed = (op) => { try { return { c: ctx.dst.forOp(op) }; } catch (e) { if (e instanceof NeedsAdminError && !e.expired) return { why: e.message }; throw e; } };

  if (want.roles !== false) {
    const roles = listOf(await ctx.src.request('GET', `${src}/roles`));
    const a = roles.length ? routed('teams.roles') : null;
    if (a && a.why) { notes.push(`${n(roles.length, 'role', 'roles')} not assigned: ${a.why}`); issues++; }
    else if (roles.length) {
      const cat = await targetRoleIds(ctx);
      const have = live ? listOf(await a.c.request('GET', `${dst}/roles`)) : [];
      const add = []; let skipped = 0;
      for (const r of roles) {
        const roleId = (cat && cat.get(r.name)) || r.role_id;
        const cp = await remapContext(ctx, r.context_params || {});
        if (!cp || (cat && !cat.has(r.name))) { skipped++; continue; }
        if (!have.some((x) => x.role_id === roleId && sameCtx(x.context_params, cp))) add.push({ role_id: roleId, context_params: cp, roleName: r.name });
      }
      // One role at a time: a role bound to a business group or environment the signed-in admin may not manage is
      // denied on its own (PR-012) instead of failing the whole team.
      const denied = [];
      let assigned = add.length;
      if (live && add.length) {
        assigned = 0;
        for (const r of add) {
          try { await a.c.request('POST', `${dst}/roles`, { body: [{ role_id: r.role_id, context_params: r.context_params }] }); assigned++; } catch (e) {
            if (e.status !== 401 && e.status !== 403) throw e;
            denied.push(`${r.roleName || r.role_id}${r.context_params && r.context_params.envId ? ' (environment-scoped)' : ''}`);
          }
        }
      }
      // Without the target role catalogue the source role IDs are sent as they are; the target only knows some of them
      const why = !cat
        ? `refused: ${denied.join(', ')}. The target role catalogue couldn't be read, so roles were sent with their US cloud IDs, which the Hyperforce region may not have. Give the Connected App permission to read roles (Access Management), then run again`
        : `permission denied: ${denied.join(', ')}. The signed-in user may not assign roles in those business groups and environments: sign in as an organization administrator of the Hyperforce region org (or ask one to give this user those roles), then run again`;
      notes.push(`${did(assigned, 'role', 'roles', 'assigned', 'to assign')}${skipped ? `, ${skipped} skipped (role or scope not in the target)` : ''}${denied.length ? `, ${denied.length} could not be assigned (${why})` : ''}`);
      if (skipped || denied.length) issues++;
    }
  }
  if (want.members !== false) {
    const members = listOf(await ctx.src.request('GET', `${src}/members`));
    const a = members.length ? routed('teams.members') : null;
    if (a && a.why) { notes.push(`${n(members.length, 'member', 'members')} not added: ${a.why}`); issues++; }
    else if (members.length) {
      const users = await targetUsers(ctx);
      const have = live ? new Set(listOf(await a.c.request('GET', `${dst}/members`)).map((x) => x.id)) : new Set();
      const invited = new Set(((await targetInvites(ctx, true)) || []).filter((i) => !isExpiredInvite(i)).map((i) => String(i.invited_email || '').toLowerCase()));
      let added = 0; let missing = 0; let awaiting = 0;
      for (const mem of members) {
        const email = lc(memberEmail(ctx, mem)); // invited users have an email before they have a username in the target
        const u = users.find((x) => (email && lc(x.email) === email) || (mem.username && x.username === mem.username));
        if (!u) { if (email && invited.has(email)) awaiting++; else missing++; continue; }
        if (have.has(u.id)) continue;
        if (live) await a.c.request('PUT', `${dst}/members/${u.id}`, { body: { membership_type: mem.membership_type || 'member' } });
        added++;
      }
      notes.push(`${did(added, 'member', 'members', 'added', 'to add')}${awaiting ? `, ${awaiting} pending acceptance of their invitation (run again once they have joined)` : ''}${missing ? `, ${missing} not in the target yet (invite them with the Users items, or they appear after their first SSO login)` : ''}`);
      if (missing) issues++;
    }
  }
  if (want.mappings !== false) {
    const maps = listOf(await ctx.src.request('GET', `${src}/groupmappings`));
    if (maps.length) {
      const s = await idpNames(ctx, 'src'); const d = await idpNames(ctx, 'dst');
      const mapped = []; let missing = 0;
      for (const mp of maps) {
        const pid = d.byName.get(s.byId.get(mp.provider_id));
        if (pid) mapped.push({ external_group_name: mp.external_group_name, provider_id: pid, membership_type: mp.membership_type || 'member' }); else missing++;
      }
      if (live && mapped.length) {
        const have = listOf(await ctx.dst.request('GET', `${dst}/groupmappings`));
        const key = (x) => `${x.provider_id}|${x.external_group_name}`;
        const merged = [...have, ...mapped.filter((x) => !have.some((h) => key(h) === key(x)))];
        await ctx.dst.request('PUT', `${dst}/groupmappings`, { body: merged });
      }
      const noIdp = d.byName.size === 0; // nothing to map to: not a problem of this team
      notes.push(`${did(mapped.length, 'group mapping', 'group mappings', 'copied', 'to copy')}${missing ? (noIdp ? `, ${missing} skipped: no identity provider configured in the target` : `, ${missing} skipped (that identity provider is not configured in the target)`) : ''}`);
      if (missing && !noIdp) issues++;
    }
  }
  return { text: notes.join('; '), issues };
}

/* ------------------------------ user invitations (PR-022, PR-029) ------------------------------ */

// CONFIRMED against a real org (teams-based target), PR-029:
//   POST /accounts/api/organizations/{TARGET ROOT org ID}/invites
//   body: a top-level ARRAY  [ { "email": "…", "teams": [ { "team_id": "…", "membership_type": "member" | "maintainer" } ] } ]
// Not /accounts/api/invites, and not a business group ID. Sent with the signed-in user (the admin credential).
// Users move into the teams they were in: their source team memberships are mapped to target team IDs through the ID map, so
// users are migrated after teams. A team that isn't in the target yet is reported, and the membership is added on a later run.
const INVITE_BATCH = 25; // users per call: this utility's own limit, not a documented one
const SEVEN_DAYS = 7 * 864e5;
const lc = (v) => String(v || '').toLowerCase();
const teamsWord = (n) => `${n} team${n === 1 ? '' : 's'}`;

/** The email of a source team member: from the member record if it has one, else from the scanned user of that ID or username. */
function memberEmail(ctx, mem) {
  if (mem.email) return mem.email;
  if (!ctx.cache.userEmails) {
    ctx.cache.userEmails = new Map();
    for (const i of ctx.index.values()) if (i.type === 'user' && i.meta.email) { ctx.cache.userEmails.set(`id:${i.meta.id}`, i.meta.email); if (i.meta.username) ctx.cache.userEmails.set(`un:${i.meta.username}`, i.meta.email); }
  }
  return ctx.cache.userEmails.get(`id:${mem.id}`) || ctx.cache.userEmails.get(`un:${mem.username}`) || '';
}

/** Source user (by ID, username or email, lower case) → the source teams they are in and as what. Read once per run. */
async function sourceMemberships(ctx) {
  if (ctx.cache.srcMemberships) return ctx.cache.srcMemberships;
  const byKey = new Map();
  // Only the teams in the inventory: the system teams (the root "Everyone at <org>" team and each business group's) are not
  // there, and a name check keeps one out if it ever is
  const teams = [...ctx.index.values()].filter((i) => i.type === 'team' && !/^Everyone at /i.test(i.name));
  await pmap(teams, 4, async (t) => {
    let members = [];
    try { members = listOf(await ctx.src.request('GET', `/accounts/api/organizations/${t.meta.bgId}/teams/${t.meta.id}/members`)); } catch { members = []; }
    for (const mem of members) {
      const type = mem.membership_type === 'maintainer' ? 'maintainer' : 'member';
      for (const k of new Set([mem.id, mem.username, mem.email].filter(Boolean).map(lc))) { if (!byKey.has(k)) byKey.set(k, []); byKey.get(k).push({ team: t, type }); }
    }
  });
  ctx.cache.srcMemberships = byKey;
  return byKey;
}

/** The teams of one user: mapped to target team IDs (kept with the membership type) and the ones not in the target yet. */
function teamsFor(ctx, it, byKey) {
  const seen = new Set(); const mapped = []; const missing = [];
  for (const k of [it.meta.id, it.meta.username, it.meta.email].filter(Boolean).map(lc)) {
    for (const { team, type } of byKey.get(k) || []) {
      if (seen.has(team.id)) continue;
      seen.add(team.id);
      const targetId = (ctx.idmap.team || {})[team.meta.id];
      if (targetId) mapped.push({ team, type, targetId }); else missing.push(team.name);
    }
  }
  return { mapped, missing };
}
const teamsPhrase = (t) => (t.mapped.length ? `with ${teamsWord(t.mapped.length)}` : 'without a team');
const missingNote = (t) => (t.missing.length ? `; team not in target yet (${t.missing.join(', ')}); membership added on a later run` : '');

/** Add a user who is already in the target to the mapped teams they are missing from (admin credential). Never removes. */
async function addMemberships(ctx, targetUserId, teams) {
  const added = [];
  if (!teams.mapped.length) return { added, note: '' };
  let c;
  try { c = ctx.dst.forOp('teams.members'); } catch (e) { if (e instanceof NeedsAdminError && !e.expired) return { added, note: '; team memberships need the admin sign-in' }; throw e; }
  for (const { team, type, targetId } of teams.mapped) {
    if (isDry(targetId)) { added.push(team.name); continue; }
    const bg = await resolveBg(ctx, team.meta.bgId);
    if (!bg || isDry(bg)) continue;
    const key = `members:${targetId}`;
    if (!ctx.cache[key]) ctx.cache[key] = new Set(listOf(await c.request('GET', `/accounts/api/organizations/${bg}/teams/${targetId}/members`)).map((x) => x.id));
    if (ctx.cache[key].has(targetUserId)) continue;
    if (!ctx.dryRun) { await c.request('PUT', `/accounts/api/organizations/${bg}/teams/${targetId}/members/${targetUserId}`, { body: { membership_type: type } }); ctx.cache[key].add(targetUserId); }
    added.push(team.name);
  }
  return { added, note: '' };
}

/**
 * Send invitations in batches of 25. A refused batch (400 or 409) is retried user by user, so one bad user fails alone with the
 * platform's reason. A user with no team is sent as { email }; if the platform wants the key, the same user is sent again with
 * teams: [] and every later such user is sent that way.
 */
async function sendInvites(ctx, list, out, known) {
  const path = `/accounts/api/organizations/${ctx.dstCfg.orgId}/invites`;
  const c = ctx.dst.forOp('users.invite');
  const bodyOf = (x, withKey) => ({ email: x.email, ...(x.teams.mapped.length ? { teams: x.teams.mapped.map((t) => ({ team_id: t.targetId, membership_type: t.type })) } : (withKey || ctx.cache.teamsKey) ? { teams: [] } : {}) });
  const post = (group, withKey) => c.request('POST', path, { body: group.map((x) => bodyOf(x, withKey)) });
  const done = (x) => {
    out.set(x.it.id, { status: 'pending', message: `${x.resend ? 'The earlier invitation expired; invited again' : 'Invited'} ${teamsPhrase(x.teams)} (valid for 7 days): pending acceptance${missingNote(x.teams)}` });
    known.push({ invited_email: x.email, invited_at: new Date().toISOString(), expires_at: new Date(Date.now() + SEVEN_DAYS).toISOString(), status: 'pending' });
  };
  const one = async (x) => {
    try { await post([x]); done(x); return; } catch (e) {
      if (e.status === 400 && /RAML|validat/i.test(`${e.message} ${e.body || ''}`) && !x.teams.mapped.length && !ctx.cache.teamsKey) {
        try { await post([x], true); ctx.cache.teamsKey = true; done(x); return; } catch (e2) { out.set(x.it.id, { error: e2 }); return; }
      }
      out.set(x.it.id, { error: e });
    }
  };
  for (let i = 0; i < list.length; i += INVITE_BATCH) {
    const group = list.slice(i, i + INVITE_BATCH);
    try { await post(group); group.forEach(done); } catch (e) {
      if (e.status === 400 || e.status === 409) { for (const x of group) await one(x); } else group.forEach((x) => out.set(x.it.id, { error: e }));
    }
  }
}

/**
 * Decide what happens to every user of the run, once, when the first user is reached (teams are done by then): disabled and
 * no-email users are reported; a user already in the target is "already a member" (matched by email, then username) and is
 * added to the mapped teams they lack; an open invitation is "invite pending"; an older one (7 days) is sent again; the rest are
 * invited in batches. Results are kept per item; a failure is kept as the error to throw.
 */
async function planInvites(ctx) {
  if (ctx.cache.invitePlan) return ctx.cache.invitePlan;
  const out = new Map();
  ctx.cache.invitePlan = out;
  const users = (ctx.planItems || []).filter((i) => i.type === 'user');
  const existing = await targetUsers(ctx);
  const byKey = await sourceMemberships(ctx);
  (ctx.idmap.user = ctx.idmap.user || {});
  const toInvite = [];
  for (const it of users) {
    const m = it.meta; const email = lc(m.email);
    if (m.enabled === false) { out.set(it.id, { status: 'advisory', message: 'Disabled in the US cloud org, so no invitation is sent' }); continue; }
    const teams = teamsFor(ctx, it, byKey);
    const found = existing.find((x) => (email && lc(x.email) === email) || (m.username && x.username === m.username));
    if (found) {
      ctx.idmap.user[m.id] = found.id;
      try {
        const { added, note } = await addMemberships(ctx, found.id, teams);
        out.set(it.id, { status: 'exists', newId: found.id, message: `Already a member of the target org${added.length ? `; ${ctx.dryRun ? 'would add' : 'added'} to ${teamsWord(added.length)} (${added.join(', ')})` : ''}${note}${missingNote(teams)}` });
      } catch (e) { out.set(it.id, { error: e }); }
      continue;
    }
    if (!email) { out.set(it.id, { status: 'skipped', message: 'The source user has no email address, so an invitation cannot be sent' }); continue; }
    toInvite.push({ it, email, teams });
  }
  if (!toInvite.length) return out;
  let known;
  try { known = await targetInvites(ctx, false); } catch (e) { for (const x of toInvite) out.set(x.it.id, { error: e }); return out; } // no admin sign-in: they are skipped
  const send = [];
  for (const x of toInvite) {
    const mine = known.filter((i) => lc(i.invited_email) === x.email);
    const live = mine.find((i) => !isExpiredInvite(i));
    if (live) { out.set(x.it.id, { status: 'pending', message: `Invite pending: sent on ${day(live.invited_at)}, open until ${day(live.expires_at)}. Run again after the user accepts to add their team memberships${missingNote(x.teams)}` }); continue; }
    x.resend = mine.length > 0;
    if (ctx.dryRun) { out.set(x.it.id, { status: 'would-create', message: `Would invite${x.resend ? ' again (the earlier invitation expired)' : ''} ${teamsPhrase(x.teams)}${missingNote(x.teams)}` }); continue; }
    send.push(x);
  }
  if (send.length) await sendInvites(ctx, send, out, known);
  return out;
}

/* ------------------------------ policies (PR-017, PR-025, PR-026) ------------------------------ */

const noAssetBody = (e) => e.status === 400 && /no asset matching/i.test(String(e.body || ''));

// PR-017: the policy versions (and possibly MuleSoft's policy group) offered by the Hyperforce region's Exchange differ from
// the US cloud. Read the target catalogue once per business group; null when it can't be read.
async function policyTemplates(ctx, bg) {
  const key = `policyTemplates:${bg}`;
  if (ctx.cache[key] === undefined) {
    try { ctx.cache[key] = listOf(await ctx.dst.request('GET', `/apimanager/api/v1/organizations/${bg}/exchange-policy-templates`, { query: { includeAllVersions: true } })); } catch (e) {
      ctx.cache[key] = null;
      ctx.cache[`${key}:why`] = e.status ? `HTTP ${e.status}` : redact(e.message); // said in the result, not swallowed
    }
  }
  return ctx.cache[key];
}

/**
 * The target's catalogue could not be read, so ask the target Exchange which versions of a policy it has and under which group
 * (MuleSoft's out-of-the-box policies are public assets). Tries the group the policy came with, then searches by asset ID in
 * case the region keeps MuleSoft's policies under another group. Returns [{ groupId, assetId, version }], possibly empty.
 */
async function discoverPolicy(ctx, p, mapped) {
  const key = `policyAsset:${mapped}:${p.assetId}`;
  if (ctx.cache[key]) return ctx.cache[key];
  const out = [];
  const tryGroup = async (g, latest) => {
    try {
      const d = await ctx.dst.request('GET', `/exchange/api/v2/assets/${g}/${p.assetId}`);
      const versions = new Set([d && d.version, ...[].concat((d && d.versions) || [], (d && d.otherVersions) || []).map((v) => (typeof v === 'string' ? v : v && v.version))].filter(Boolean));
      for (const v of versions) out.push({ groupId: (d && d.groupId) || g, assetId: p.assetId, version: v });
    } catch (e) { if (e.status !== 404 && e.status !== 403) throw e; }
    if (!out.some((t) => t.groupId === g) && latest) out.push({ groupId: g, assetId: p.assetId, version: latest });
  };
  try {
    await tryGroup(mapped);
    if (!out.length) {
      const hits = listOf(await ctx.dst.request('GET', '/exchange/api/v2/assets', { query: { search: p.assetId, type: 'policy', limit: 50 } })).filter((a) => a.assetId === p.assetId);
      for (const a of hits) await tryGroup(a.groupId || a.organizationId, a.version);
    }
  } catch { /* nothing found: the caller says so */ }
  ctx.cache[key] = out;
  return out;
}

const customAssetMissing = (p) => `${p.name} ${p.assetVersion}: policy asset not found in the target Exchange. It is a custom policy: migrate that Exchange asset (${p.assetId}) first, then run again`;

/**
 * The source client application with its credentials, read when it is migrated (PR-027). The list is kept in the run's
 * memory only, the credentials are registered with the redactor so no error text can carry them, and the secret is dropped
 * as soon as the application has been created.
 */
async function sourceApp(ctx, id) {
  if (!ctx.cache.srcApps) {
    const list = await ctx.src.forOp('clientApps.read').paginate(appsPath(ctx.srcCfg.orgId), { query: { targetAdminSite: true }, pick: pickApps });
    ctx.cache.srcApps = new Map(list.map((a) => [String(a.id), a]));
  }
  return ctx.cache.srcApps.get(String(id)) || null;
}
async function targetApps(ctx) {
  if (!ctx.cache.dstApps) {
    const list = await ctx.dst.forOp('clientApps.read').paginate(appsPath(ctx.dstCfg.orgId), { query: { targetAdminSite: true }, pick: pickApps });
    ctx.cache.dstApps = list.map((a) => ({ id: a.id, name: a.name, clientId: a.clientId })); // no secrets kept
  }
  return ctx.cache.dstApps;
}

/** The group and version to send for a policy, from the target catalogue or, if that can't be read, from the target Exchange. { ok, groupId, version, changed, note } or { ok: false, error }. */
async function targetTemplate(ctx, bg, p) {
  const mapped = p.groupId && p.groupId !== MULE_GROUP ? (await resolveBg(ctx, p.groupId)) || p.groupId : p.groupId;
  let templates = await policyTemplates(ctx, bg);
  let note = null;
  if (!templates) {
    const found = await discoverPolicy(ctx, p, mapped);
    if (found.length) templates = found;
    else note = `the target's policy catalogue could not be read (${ctx.cache[`policyTemplates:${bg}:why`] || 'no answer'}) and the target Exchange has no ${p.assetId} policy to confirm it against, so the source's group and version were sent as they are`;
  }
  if (!templates) return { ok: true, groupId: mapped, version: p.assetVersion, note };
  const t = pickTemplate(templates, p, mapped);
  if (t.missing) {
    // PR-025: a custom policy whose asset isn't in the target Exchange says so; MuleSoft's list the versions the region offers
    if (p.groupId !== MULE_GROUP) return { ok: false, error: customAssetMissing(p) };
    return { ok: false, error: `${p.name} ${p.assetVersion} isn't offered in the Hyperforce region's Exchange (available: ${t.available.join(', ') || 'none'}); apply a supported version by hand and check its configuration` };
  }
  const otherGroup = t.groupId !== mapped;
  return { ok: true, groupId: t.groupId, version: t.version, changed: t.version !== p.assetVersion || otherGroup ? `${p.name} applied as ${t.version} (the source used ${p.assetVersion}${otherGroup ? ", from another policy group: the target's own MuleSoft policy group" : ''})` : null };
}

/**
 * Apply source policies (normalised, lib/policies.js) to a target API instance. One by one, so one failure names itself and
 * the rest still go in. A policy the source returned without configuration is not sent (API Manager rejects an empty
 * configurationData, PR-025). Masked values are applied as returned and flagged for re-entering. A policy that was disabled
 * in the source is disabled after it is created (PR-026). Never deletes or replaces anything.
 */
async function applyPolicies(ctx, scope, list) {
  const { bg, env, apiId } = scope;
  const out = { applied: [], changed: [], reenter: [], failed: [], notes: [], created: [] };
  for (const p of list) {
    if (!p.hasConfig) { out.failed.push(`${p.name}: the source returned no configuration for it, so it can't be applied. Apply it by hand`); continue; }
    const t = await targetTemplate(ctx, bg, p);
    if (!t.ok) { out.failed.push(t.error); continue; }
    if (t.changed) out.changed.push(t.changed);
    let reply;
    try {
      reply = await ctx.dst.request('POST', policiesPath(bg, env, apiId), { body: { policyTemplateId: p.templateId, groupId: t.groupId, assetId: p.assetId, assetVersion: t.version, configurationData: p.config, pointcutData: p.pointcut } });
    } catch (e) {
      out.failed.push(noAssetBody(e) && p.groupId !== MULE_GROUP ? customAssetMissing(p) : `${p.name}: ${e.message}${e.body ? ` (${String(e.body).slice(0, 300)})` : ''}${t.note ? `. Note: ${t.note}` : ''}`);
      continue;
    }
    out.applied.push(p.name);
    if (p.masked.length) out.reenter.push({ name: p.name, keys: p.masked });
    const id = reply && (reply.id ?? reply.policyId);
    out.created.push({ p, id });
    if (p.disabled) {
      try {
        if (id == null) throw new Error('the platform did not return the policy ID');
        await ctx.dst.request('POST', `/apimanager/xapi/v1/organizations/${bg}/environments/${env}/apis/${apiId}/policies/${id}/disable`);
      } catch (e) { out.notes.push(`${p.name} was disabled in the source but is enabled in the target (${redact(e.message)}): disable it by hand`); }
    }
  }
  return out;
}

/** Set the order of the policies this run created to the source order (the platform appends new ones). */
async function fixOrder(ctx, scope, out) {
  if (!out.created.length) return;
  let target;
  try { target = readList(await ctx.dst.request('GET', policiesPath(scope.bg, scope.env, scope.apiId))); } catch { return; }
  for (const { p, id } of out.created) {
    const t = target.find((x) => String(x.id) === String(id));
    if (!t || !p.order || t.order === p.order) continue;
    try { await ctx.dst.request('PATCH', `${policiesPath(scope.bg, scope.env, scope.apiId)}/${id}`, { body: { order: p.order } }); } catch (e) { out.notes.push(`${p.name}: its order (${p.order}) could not be set (${redact(e.message)}): check the order in API Manager`); }
  }
}

/**
 * The Policy check of a run (PR-026): for every API instance the run created or found, the policy count and names in the
 * source and in the target, what is missing, what exists only in the target, what is disabled differently, and which
 * values need re-entering (key names only). Reads only. Never shows a configuration value.
 */
async function policyCheck(ctx, ordered, results) {
  const done = new Map(results.map((r) => [r.id, r]));
  const rows = [];
  for (const it of ordered.filter((i) => i.type === 'apiInstance')) {
    const r = done.get(it.id);
    if (!r || !['created', 'exists', 'partial'].includes(r.status) || !r.newId || isDry(r.newId)) continue;
    const row = { id: it.id, name: it.name, location: it.location, newId: r.newId };
    try {
      const bg = await resolveBg(ctx, it.meta.bgId); const env = await resolveEnv(ctx, it.meta.envId);
      const src = readList(await ctx.src.request('GET', policiesPath(it.meta.bgId, it.meta.envId, it.meta.id)));
      const tgt = readList(await ctx.dst.request('GET', policiesPath(bg, env, r.newId)));
      const { pairs, extra } = matchPolicies(src, tgt);
      Object.assign(row, {
        sourceCount: src.length, targetCount: tgt.length, sourceNames: src.map((n) => n.name), targetNames: tgt.map((n) => n.name),
        missing: pairs.filter((x) => !x.tgt).map((x) => x.src.name), extra: extra.map((n) => n.name),
        disabledDiffers: pairs.filter((x) => x.tgt && x.tgt.disabled !== x.src.disabled).map((x) => x.src.name),
        reenter: src.filter((n) => n.masked.length).map((n) => `${n.name} (${n.masked.join(', ')})`),
      });
      row.result = row.missing.length ? 'missing in target' : row.disabledDiffers.length ? 'disabled state differs' : row.extra.length ? 'extra in target' : row.reenter.length ? 're-enter values' : 'match';
    } catch (e) { row.result = 'could not be read'; row.error = redact(e.message); }
    rows.push(row);
  }
  return rows;
}

const ok = (status, message, extra = {}) => ({ status, message, ...extra });
const fail = (message, extra = {}) => ({ status: 'failed', message, ...extra });

/* ------------------------------ migrators ------------------------------ */

const migrators = {
  async businessGroup(ctx, item) {
    const srcId = item.meta.id;
    if (item.meta.isRoot) {
      ctx.idmap.bg[srcId] = ctx.dstCfg.orgId;
      return ok('mapped', 'Source root organization mapped to the target root', { newId: ctx.dstCfg.orgId });
    }
    const parent = await resolveBg(ctx, item.meta.parentId);
    if (!parent) return fail('Parent business group is not in the target yet — select it too (or enable "add dependencies")');
    if (!isDry(parent)) {
      const f = await findTargetBg(ctx, item.name, parent);
      if (f) { ctx.idmap.bg[srcId] = f.id; return ok('exists', 'Already present in target', { newId: f.id }); }
    }
    const src = await sourceEntitlements(ctx, srcId);
    const wantAlloc = ctx.opts.copyEntitlements === false ? {} : src.alloc;
    if (ctx.dryRun) {
      ctx.idmap.bg[srcId] = dry('bg', item.name);
      const t = entText({ ...src.flags, ...wantAlloc });
      return ok('would-create', `Would create business group${t ? `, then try to set its entitlements (${t}). A Connected App usually may not, which leaves them as an org-admin step` : ''}`);
    }
    if (!ctx.dstCfg.ownerId) return fail('Choose the business group owner on the Connect page; the API requires an owner');
    // PR-019: only an admin of the parent may set entitlements, and a Connected App can't (even with every scope), so
    // create without them, then try one separate update for what differs from the source.
    const created = await ctx.dst.request('POST', '/accounts/api/organizations', { body: { name: item.name, parentOrganizationId: parent, ownerId: ctx.dstCfg.ownerId } });
    const newId = created.id;
    ctx.idmap.bg[srcId] = newId;
    (await targetBgs(ctx)).push({ id: newId, name: item.name, parentId: parent });
    let have = {};
    try { have = ((await ctx.dst.request('GET', `/accounts/api/organizations/${newId}`)) || {}).entitlements || {}; } catch { /* unreadable: treat as none set */ }
    const diff = {};
    for (const [k, v] of Object.entries(src.flags)) if (have[k] !== v) diff[k] = v;
    for (const [k, v] of Object.entries(wantAlloc)) if (!have[k] || have[k].assigned !== v.assigned) diff[k] = v;
    const txt = entText(diff);
    if (!txt) return ok('created', 'Created (its entitlements already match the source)', { newId });
    // With an admin session (an organization administrator) the update goes through it; without one it is tried once
    // with the Connected App, which is refused (lib/auth/routing.js `businessGroups.entitlements` fallback).
    const entClient = ctx.dst.forOp('businessGroups.entitlements');
    const viaAdmin = entClient.actsAsUser; // an admin session, or the signed-in user in user mode
    const adminStep = `Created without entitlements: only an admin of the parent business group may set them${viaAdmin ? ', and the signed-in user was refused' : ", and a Connected App can't (with an organization administrator signed in as the admin session on the Connect page, new business groups get them automatically)"}. An org admin should set these in Access Management › Business groups › ${item.name} › Settings: ${txt}`;
    if (ctx.cache.entitlementsRefused) return ok('partial', adminStep, { newId });
    try {
      await entClient.request('PUT', `/accounts/api/organizations/${newId}`, { body: { entitlements: diff } });
      return ok('created', `Created; entitlements set: ${txt}`, { newId });
    } catch (e) {
      if (e.status === 401 || e.status === 403) { ctx.cache.entitlementsRefused = true; return ok('partial', adminStep, { newId }); }
      if (e.status === 400 || e.status === 409) return ok('partial', `Created without these allocations (${txt}): the target parent can't cover them. Allocate under Access Management, Entitlements`, { newId });
      throw e;
    }
  },

  async environment(ctx, item) {
    const bg = await resolveBg(ctx, item.meta.bgId);
    if (!bg) return fail('Target business group not found — migrate it first');
    if (!isDry(bg)) {
      const f = (await targetEnvs(ctx, bg)).find((e) => e.name === item.name);
      if (f) { ctx.idmap.env[item.meta.id] = f.id; return ok('exists', 'Already present in target', { newId: f.id }); }
    }
    if (ctx.dryRun) { ctx.idmap.env[item.meta.id] = dry('env', item.name); return ok('would-create', `Would create ${item.meta.type} environment`); }
    const created = await ctx.dst.request('POST', `/accounts/api/organizations/${bg}/environments`, {
      body: { name: item.name, type: item.meta.type, isProduction: item.meta.isProduction },
    });
    ctx.idmap.env[item.meta.id] = created.id;
    (ctx.cache.envs[bg] = ctx.cache.envs[bg] || []).push({ id: created.id, name: item.name });
    return ok('created', 'Created', { newId: created.id });
  },

  async team(ctx, item) {
    const bg = await resolveBg(ctx, item.meta.bgId);
    if (!bg) return fail('Target business group not found — migrate it first');
    let existingTeams = [];
    if (!isDry(bg)) {
      existingTeams = await targetTeams(ctx, bg);
      const f = existingTeams.find((t) => t.team_name === item.name);
      if (f) {
        ctx.idmap.team[item.meta.id] = f.team_id;
        const x = await syncTeamAccess(ctx, item, bg, f.team_id);
        return ok(x.issues ? 'partial' : 'exists', `Already present in target${x.text ? `; ${x.text}` : ''}`, { newId: f.team_id });
      }
    }
    let parent = ctx.idmap.team[item.meta.parentTeamId];
    if (!parent && !isDry(bg)) {
      if (item.meta.parentTeamType && item.meta.parentTeamType !== 'system') {
        const pItem = ctx.index.get(`team:${item.meta.parentTeamId}`);
        const f = pItem && existingTeams.find((t) => t.team_name === pItem.name);
        if (f) parent = f.team_id;
      } else {
        const root = existingTeams.find((t) => !t.parent_team_id);
        if (root) parent = root.team_id;
      }
    }
    if (ctx.dryRun) {
      ctx.idmap.team[item.meta.id] = dry('team', item.name);
      const x = await syncTeamAccess(ctx, item, bg, null);
      return ok('would-create', `Would create team${x.text ? `; ${x.text}` : ''}`);
    }
    if (!parent) return fail('Parent team not found in target — migrate the parent team first');
    const created = await ctx.dst.request('POST', `/accounts/api/organizations/${bg}/teams`, { body: { team_name: item.name, team_type: 'internal', parent_team_id: parent } });
    ctx.idmap.team[item.meta.id] = created.team_id;
    existingTeams.push({ team_id: created.team_id, team_name: item.name });
    const x = await syncTeamAccess(ctx, item, bg, created.team_id);
    return ok(x.issues ? 'partial' : 'created', `Created${x.text ? `; ${x.text}` : ''}`, { newId: created.team_id });
  },

  async exchangeAsset(ctx, item) {
    const { groupId, assetId, version } = item.meta;
    const key = `${groupId}:${assetId}:${version}`;
    const newG = await resolveBg(ctx, groupId);
    if (!newG) return fail('Owning business group is not in the target — migrate it first');
    if (!isDry(newG)) {
      try {
        await ctx.dst.request('GET', `/exchange/api/v2/assets/${newG}/${assetId}/${version}`);
        ctx.idmap.asset[key] = `${newG}:${assetId}:${version}`;
        return ok('exists', 'Asset version already published in target', { newId: `${newG}:${assetId}:${version}` });
      } catch (e) { if (e.status !== 404) throw e; }
    }
    if (ctx.dryRun) { ctx.idmap.asset[key] = dry('asset', assetId); return ok('would-create', 'Would republish through the Exchange publishing API under the target group ID'); }
    const realBgMap = Object.fromEntries(Object.entries(ctx.idmap.bg).filter(([, v]) => !isDry(v)));
    const out = await exchange.republish(ctx.src, ctx.dst, { srcGroup: groupId, assetId, version, dstGroup: newG, bgMap: realBgMap });
    if (out.advisory) return ok('advisory', out.advisory); // nothing to publish: a manual step, and nothing is recorded in the ID map
    const { sent, type } = out;
    ctx.idmap.asset[key] = `${newG}:${assetId}:${version}`;
    return ok('created', `Published ${type || 'asset'} with ${sent}. Generated packages are rebuilt by Exchange; categories, tags and documentation pages are not copied`, { newId: `${newG}:${assetId}:${version}` });
  },

  async apiInstance(ctx, item) {
    const m = item.meta;
    const bg = await resolveBg(ctx, m.bgId);
    const env = await resolveEnv(ctx, m.envId);
    if (!bg || !env) return fail('Target business group / environment not found — migrate them first');
    const ownGroup = ctx.index.has(`bg:${m.groupId}`);
    const group = ownGroup ? await resolveBg(ctx, m.groupId) : m.groupId; // assets from outside the org keep their group ID
    if (!group) return fail('The business group that owns the Exchange asset is not in the target yet; migrate it first');
    const placeholders = isDry(bg) || isDry(env) || isDry(group);
    const base = (b, e) => `/apimanager/api/v1/organizations/${b}/environments/${e}/apis`;

    if (!placeholders) {
      const existing = await ctx.dst.paginate(base(bg, env), { pick: (r) => (r && r.assets) || [] });
      for (const a of existing) for (const api of a.apis || []) {
        if (api.instanceLabel !== item.name || a.assetId !== m.assetId) continue;
        const id = String(api.id);
        ctx.idmap.api[String(m.id)] = id;
        // PR-026: sync into an existing instance. Each source policy is matched to one target policy of the same asset and
        // pointcut; only the missing ones are added. Nothing is duplicated, deleted or changed.
        const srcList = readList(await ctx.src.request('GET', policiesPath(m.bgId, m.envId, m.id)));
        const tgtList = readList(await ctx.dst.request('GET', policiesPath(bg, env, id)));
        const { pairs, extra } = matchPolicies(srcList, tgtList);
        const inPlace = pairs.filter((x) => x.tgt).map((x) => x.src.name);
        const missing = pairs.filter((x) => !x.tgt).map((x) => x.src);
        const extraNote = extra.length ? [`${pl(extra.length)} only in the target (${extra.map((n) => n.name).join(', ')}) left as they are`] : [];
        const place = inPlace.length ? `${inPlace.length} already in place (${inPlace.join(', ')})` : '0 policies in place';
        if (ctx.dryRun) {
          if (!missing.length) return ok('exists', `Already present (api.id ${id}); ${place}${extraNote.length ? `; ${extraNote[0]}` : ''}`, { newId: id });
          return ok('would-create', `Already present (api.id ${id}); would apply ${pl(missing.length)} (${missing.map((n) => n.name).join(', ')}); ${place}`, { newId: id });
        }
        if (!missing.length) return ok('exists', `Already present (api.id ${id}); ${place}${extraNote.length ? `; ${extraNote[0]}` : ''}`, { newId: id });
        const scope = { bg, env, apiId: id };
        const out = await applyPolicies(ctx, scope, missing);
        await fixOrder(ctx, scope, out);
        const text = policyText({ applied: out.applied, inPlace, changed: out.changed, reenter: out.reenter, failed: out.failed, notes: [...out.notes, ...extraNote] });
        return ok(out.failed.length || out.changed.length || out.reenter.length || out.notes.length ? 'partial' : 'exists', `Already present (api.id ${id}); ${text}`, { newId: id });
      }
      try { await ctx.dst.request('GET', `/exchange/api/v2/assets/${group}/${m.assetId}/${m.version}`); } catch (e) {
        if (e.status === 404) return fail(ownGroup ? `Exchange asset ${m.assetId} ${m.version} is not in the target yet; migrate that asset version first` : `Exchange asset ${m.groupId}:${m.assetId}:${m.version} is owned outside this org and is not visible to the target org`);
        throw e;
      }
    }

    const policies = readList(await ctx.src.request('GET', policiesPath(m.bgId, m.envId, m.id)));
    if (ctx.dryRun) {
      ctx.idmap.api[String(m.id)] = dry('api', item.name);
      const flags = [policies.filter((p) => !p.hasConfig).length ? `${pl(policies.filter((p) => !p.hasConfig).length)} can't be applied (no configuration returned)` : null, policies.filter((p) => p.masked.length).length ? `${policies.filter((p) => p.masked.length).map((p) => p.name).join(', ')} will need values re-entered` : null].filter(Boolean);
      return ok('would-create', `Would create instance and re-apply ${pl(policies.length)}${policies.length ? ` (${policies.map((p) => p.name).join(', ')})` : ''}${flags.length ? `; ${flags.join('; ')}` : ''}`);
    }

    const detail = await ctx.src.request('GET', `${base(m.bgId, m.envId)}/${m.id}`);
    const ep = detail.endpoint || {};
    const srcDep = ep.deploymentType || (detail.deployment && detail.deployment.type) || m.deployment || 'HY';
    const wanted = ctx.opts.apiDeploymentType && ctx.opts.apiDeploymentType !== 'keep' ? ctx.opts.apiDeploymentType : (srcDep === 'CH' ? 'CH2' : srcDep);
    // Copy the source endpoint definition; API Manager requires these keys even when empty (e.g. proxyUri: null)
    // Flex Gateway instances only accept isCloudHub: null (PR-013), and have no Mule runtime version.
    const flex = detail.technology === 'flexGateway';
    const endpoint = {
      type: ep.type || 'raml',
      uri: ep.uri ?? detail.endpointUri ?? m.endpointUri ?? null,
      proxyUri: ep.proxyUri ?? null,
      isCloudHub: flex ? null : (wanted === 'CH' ? !!ep.isCloudHub : false),
      deploymentType: wanted,
      referencesUserDomain: ep.referencesUserDomain ?? null,
      responseTimeout: ep.responseTimeout ?? null,
      muleVersion4OrAbove: flex ? (ep.muleVersion4OrAbove ?? null) : (ep.muleVersion4OrAbove ?? true),
    };
    if (ep.wsdlConfig) endpoint.wsdlConfig = ep.wsdlConfig;
    if (ep.apiGatewayVersion) endpoint.apiGatewayVersion = ep.apiGatewayVersion;
    const tlsNote = ep.tlsContexts && Object.keys(ep.tlsContexts).length ? ' The source used TLS contexts; re-link them to target secret groups.' : '';
    const body = { instanceLabel: detail.instanceLabel || item.name, spec: { groupId: group, assetId: m.assetId, version: m.version }, endpoint };
    if (detail.technology) body.technology = detail.technology; // e.g. mule4, flexGateway
    const created = await ctx.dst.request('POST', base(bg, env), { body });
    const newId = String(created.id);
    ctx.idmap.api[String(m.id)] = newId;

    const scope = { bg, env, apiId: newId };
    const out = await applyPolicies(ctx, scope, policies);
    await fixOrder(ctx, scope, out);
    const note = `New api.id = ${newId}. Update autodiscovery and the endpoint URI after redeploy. Contracts and SLA tiers are not copied.${tlsNote}`;
    const text = policyText({ applied: out.applied, changed: out.changed, reenter: out.reenter, failed: out.failed, notes: out.notes });
    const problem = out.failed.length || out.changed.length || out.reenter.length || out.notes.length;
    return ok(problem ? 'partial' : 'created', `${out.failed.length ? 'Instance created; ' : ''}${text}. ${note}`, { newId });
  },

  // PR-028: SLA tiers are matched by name in the target API instance and created before the contracts that use them.
  async slaTier(ctx, item) {
    const m = item.meta;
    const bg = await resolveBg(ctx, m.bgId); const env = await resolveEnv(ctx, m.envId);
    const api = ctx.idmap.api[String(m.apiId)];
    if (!bg || !env) return fail('Target business group / environment not found; migrate them first');
    if (!api) return fail('The API instance is not in the target yet; migrate it first');
    const key = `${m.apiId}:${m.id}`;
    if (!isDry(bg) && !isDry(env) && !isDry(api)) {
      const r = await ctx.dst.forOp('apim.slaTiers').request('GET', tiersPath(bg, env, api), { query: { limit: 100 } });
      const found = ((r && r.tiers) || listOf(r)).find((t) => t.name === item.name);
      if (found) { (ctx.idmap.tier = ctx.idmap.tier || {})[key] = String(found.id); return ok('exists', 'An SLA tier with this name already exists in the target API instance', { newId: String(found.id) }); }
    }
    if (ctx.dryRun) { (ctx.idmap.tier = ctx.idmap.tier || {})[key] = dry('tier', item.name); return ok('would-create', 'Would create the SLA tier'); }
    const created = await ctx.dst.forOp('apim.slaTiers').request('POST', tiersPath(bg, env, api), { body: { name: item.name, description: m.description, autoApprove: m.autoApprove, status: m.status, limits: m.limits, apiVersionId: Number(api) } });
    (ctx.idmap.tier = ctx.idmap.tier || {})[key] = String(created.id);
    return ok('created', `Created with ${m.limits.length} limit${m.limits.length === 1 ? '' : 's'}${m.autoApprove ? ', auto-approve' : ''}`, { newId: String(created.id) });
  },

  // PR-027: client applications. Credentials are read from the source when the application is migrated, never at scan, and
  // go straight to the target. "preserve" (the default) sends the same client ID and secret (only the Exchange v1 create
  // documents that); "new" lets the platform issue new ones, which go to the reveal-once store. Neither is ever in a result.
  async clientApp(ctx, item) {
    const m = item.meta;
    const write = ctx.dst.forOp('clientApps.create'); // no admin session: skipped before anything is read
    const app = await sourceApp(ctx, m.id);
    if (!app) return fail('This client application is no longer in the source');
    const mode = ctx.opts.clientAppCredentials === 'new' ? 'new' : 'preserve';
    const org = ctx.dstCfg.orgId;
    const existing = (await targetApps(ctx)).find((a) => a.name === app.name || (mode === 'preserve' && a.clientId && a.clientId === app.clientId));
    if (existing) { (ctx.idmap.clientapp = ctx.idmap.clientapp || {})[m.id] = String(existing.id); app.clientSecret = undefined; return ok('exists', `A client application with the same name or client ID already exists in the target${mode === 'preserve' && existing.clientId !== app.clientId ? ', with a different client ID (created with new credentials, or by hand): it is left as it is' : ''}`, { newId: String(existing.id), info: { credentials: 'existing' } }); }
    if (ctx.dryRun) { (ctx.idmap.clientapp = ctx.idmap.clientapp || {})[m.id] = dry('clientapp', item.name); return ok('would-create', mode === 'preserve' ? 'Would create it with the same client ID and secret' : 'Would create it with new credentials (the new secret is held in memory to reveal once)'); }
    const body = { name: app.name, description: app.description || '', url: app.url || '', redirectUri: app.redirectUri || [], grantTypes: app.grantTypes || [] };
    let created; let creds = 'preserved'; let note = '';
    const makeNew = async () => {
      created = await write.request('POST', appsPath(org), { body });
      creds = 'new';
      if (created && created.clientSecret) { register(created.clientSecret); ctx.credentials.add({ label: `Client application “${app.name}”: client secret`, kind: 'Client application secret', ref: created.clientId, value: created.clientSecret }); }
    };
    if (mode === 'new') await makeNew();
    else {
      try { created = await write.request('POST', `/exchange/api/v1/organizations/${org}/applications`, { body: { ...body, clientId: app.clientId, clientSecret: app.clientSecret } }); } catch (e) {
        if (e.status !== 400 && e.status !== 409) throw e;
        const why = redact(`${e.status}${e.body ? `: ${String(e.body).slice(0, 200)}` : ''}`);
        if (!ctx.opts.fallbackNewCredentials) return fail(`Creating it with the same client ID and secret was refused (${why}). Client IDs must be unique across accounts, so this can fail while the source application still exists during the dual-run. Retire the source application, or enable "fall back to new credentials" and run again.`);
        await makeNew();
        note = ` The same credentials were refused (${why}), so it was created with new ones.`;
      }
    }
    (ctx.idmap.clientapp = ctx.idmap.clientapp || {})[m.id] = String(created.id);
    ctx.cache.dstApps.push({ id: created.id, name: app.name, clientId: creds === 'preserved' ? app.clientId : created.clientId });
    app.clientSecret = undefined; // not needed any more
    return ok('created', creds === 'preserved' ? 'Created with the same client ID and secret' : `Created with new credentials: the new secret is held in memory, reveal it once under Credentials and give it to the consumer.${note}`, { newId: String(created.id), info: { credentials: creds } });
  },

  // PR-028: contracts use the documented API Manager route. A contract approved in the source is approved in the target
  // (created pending when the tier needs approval, then approved); one pending in the source stays pending; revoked,
  // rejected and API Group contracts are reported, not copied.
  async contract(ctx, item) {
    const m = item.meta;
    const info = (outcome) => ({ info: { outcome } });
    if (m.instanceType && m.instanceType !== 'api') return ok('advisory', 'An API Group contract: it is reported, not copied, because the create body for a group is not confirmed. Create it by hand in API Manager', info('skipped'));
    if (m.status === 'REVOKED' || m.status === 'REJECTED') return ok('advisory', `${m.status === 'REVOKED' ? 'Revoked' : 'Rejected'} in the source, so it is not copied`, info('skipped'));
    const write = ctx.dst.forOp('contracts');
    const bg = await resolveBg(ctx, m.bgId); const env = await resolveEnv(ctx, m.envId);
    if (!bg || !env) return fail('Target business group / environment not found; migrate them first');
    const api = ctx.idmap.api[String(m.apiId)]; const app = (ctx.idmap.clientapp || {})[m.appId];
    if (!api) return fail('The API instance is not in the target yet; migrate it first');
    if (!app) return fail('The client application is not in the target yet; migrate it first');
    const live = ![bg, env, api, app].some(isDry);
    let tier = null;
    if (m.tierId != null) {
      tier = (ctx.idmap.tier || {})[`${m.apiId}:${m.tierId}`];
      if (!tier) return fail(`The SLA tier “${m.tierName}” is not in the target yet; migrate it first`);
    }
    if (live) {
      const cr = await write.request('GET', contractsPath(bg, env, api));
      const have = ((cr && cr.contracts) || listOf(cr)).find((c) => String(c.applicationId) === String(app));
      if (have) {
        (ctx.idmap.contract = ctx.idmap.contract || {})[m.id] = String(have.id);
        if (!ctx.dryRun && m.status === 'APPROVED' && String(have.status).toUpperCase() === 'PENDING') {
          await write.request('POST', `/apimanager/xapi/v1/organizations/${bg}/environments/${env}/apis/${api}/contracts/${have.id}/approve`);
          return ok('exists', 'The contract already exists in the target; it was waiting for approval and is approved now', { newId: String(have.id), info: { outcome: 'existing', appId: m.appId } });
        }
        return ok('exists', 'The contract already exists in the target', { newId: String(have.id), info: { outcome: 'existing', appId: m.appId } });
      }
    }
    if (ctx.dryRun) return ok('would-create', `Would create the contract${m.status === 'APPROVED' ? ' and approve it' : ' and leave it pending, as in the source'}`);
    const reply = await write.request('POST', contractsPath(bg, env, api), { body: { applicationId: Number(app), ...(tier ? { requestedTierId: Number(tier) } : {}), requestAccessInfo: { reason: 'Migrated from the US cloud org' } } });
    (ctx.idmap.contract = ctx.idmap.contract || {})[m.id] = String(reply.id);
    if (m.status !== 'APPROVED') return ok('pending', 'Created and left pending approval, as in the source. Approve it in API Manager when the consumer is ready', { newId: String(reply.id), info: { outcome: 'pending', appId: m.appId } });
    if (String(reply.status).toUpperCase() === 'PENDING') {
      await write.request('POST', `/apimanager/xapi/v1/organizations/${bg}/environments/${env}/apis/${api}/contracts/${reply.id}/approve`);
      return ok('created', 'Created and approved (its SLA tier needs approval)', { newId: String(reply.id), info: { outcome: 'approved', appId: m.appId } });
    }
    return ok('created', 'Created and approved', { newId: String(reply.id), info: { outcome: 'created', appId: m.appId } });
  },

  // PR-026: automated (environment-level) policies. Read again from the source at migration time (the configuration is not
  // kept in the inventory), matched in the target by asset, pointcut and environments, created with the environments mapped.
  async automatedPolicy(ctx, item) {
    const m = item.meta;
    const bg = await resolveBg(ctx, m.bgId);
    if (!bg) return fail('Target business group not found; migrate it first');
    const envs = [];
    for (const e of m.envIds) { const t = await resolveEnv(ctx, e); if (!t) return fail('An environment this policy applies to is not in the target; migrate it first'); envs.push(t); }
    const src = readList(await ctx.src.request('GET', automatedPath(m.bgId))).find((x) => String(x.id) === String(m.id));
    if (!src) return fail('This automated policy is no longer in the source');
    if (!src.hasConfig) return fail(`${src.name}: the source returned no configuration for it, so it can't be applied. Apply it by hand`);
    const envsOf = (n) => [].concat((n.rule && (n.rule.environmentId ?? n.rule.environmentIds)) || []).map(String).sort().join(',');
    if (!isDry(bg) && !envs.some(isDry)) {
      const same = readList(await ctx.dst.request('GET', automatedPath(bg))).find((n) => matchKey(n) === matchKey(src) && envsOf(n) === envs.map(String).sort().join(','));
      if (same) return ok('exists', `${src.name} is already in place in the target (id ${same.id})`, { newId: String(same.id) });
    }
    const where = envs.length ? pl(envs.length).replace('polic', 'environment') : 'all environments';
    if (ctx.dryRun) return ok('would-create', `Would create the automated policy ${src.name} for ${where}${src.masked.length ? `; ${src.masked.length} masked value(s) to re-enter` : ''}`);
    const t = await targetTemplate(ctx, bg, src);
    if (!t.ok) return fail(t.error);
    const rule = { ...(src.rule || {}), organizationId: bg };
    for (const k of ['environmentId', 'environmentIds']) if (src.rule && k in src.rule) rule[k] = Array.isArray(src.rule[k]) ? envs : envs[0];
    let reply;
    try {
      reply = await ctx.dst.request('POST', automatedPath(bg), { body: { groupId: t.groupId, assetId: src.assetId, assetVersion: t.version, configurationData: src.config, pointcutData: src.pointcut, ruleOfApplication: rule, ...(src.disabled ? { disabled: true } : {}) } });
    } catch (e) { if (noAssetBody(e) && src.groupId !== MULE_GROUP) return fail(customAssetMissing(src)); throw e; }
    const text = [`Created for ${where}`, t.changed ? `${t.changed}: the Hyperforce region doesn't offer the source version, so review the configuration` : null, src.masked.length ? `re-enter in target: ${src.masked.join(', ')} (the source returned these values masked)` : null].filter(Boolean).join('; ');
    return ok(t.changed || src.masked.length ? 'partial' : 'created', text, { newId: String((reply && (reply.id ?? reply.policyId)) ?? '') });
  },

  async connectedApp(ctx, item) {
    const id = item.meta.clientId;
    if (id === ctx.srcCfg.clientId || (ctx.srcCfg.adminClientId && id === ctx.srcCfg.adminClientId)) return ok('skipped', 'This is a Connected App the utility signs in with, so it is not copied');
    // PR-020: creating Connected Apps and setting their scopes needs a user (the admin session); a Connected App is
    // refused. Without a session this throws before anything is sent and the engine reports the item as skipped.
    const admin = ctx.dst.forOp('connectedApps.create');
    const d = await ctx.src.request('GET', `/accounts/api/connectedApplications/${id}`);
    let scopes = [];
    try { scopes = (await ctx.src.request('GET', `/accounts/api/connectedApplications/${id}/scopes`)).scopes || []; } catch (e) { if (e.status !== 404) throw e; }
    const existing = listOf(await admin.request('GET', '/accounts/api/connectedApplications')).find((a) => a.client_name === d.client_name);
    if (existing) { ctx.idmap.capp[id] = existing.client_id; return ok('exists', `A Connected App named ${d.client_name} already exists in the target`, { newId: existing.client_id }); }
    const mapped = []; let dropped = 0;
    for (const sc of scopes) {
      const cp = sc.context_params ? await remapContext(ctx, sc.context_params) : {};
      if (cp === null) dropped++; else mapped.push({ scope: sc.scope, context_params: cp });
    }
    const dropTxt = dropped ? `, ${dropped} dropped because their business group or environment is not in the target` : '';
    if (ctx.dryRun) return ok('would-create', `Would create it with ${(d.grant_types || []).join(', ') || 'the same'} grant and ${mapped.length} scope(s)${dropTxt}`);
    const created = await admin.request('POST', '/accounts/api/connectedApplications', {
      body: { client_name: d.client_name, grant_types: d.grant_types || ['client_credentials'], audience: d.audience || 'internal', redirect_uris: d.redirect_uris || [], public_keys: d.public_keys || [] },
    });
    if (mapped.length) await ctx.dst.forOp('connectedApps.scopes').request('PUT', `/accounts/api/connectedApplications/${created.client_id}/scopes`, { body: { scopes: mapped } });
    ctx.idmap.capp[id] = created.client_id;
    if (created.client_secret) ctx.credentials.add({ label: `Connected App “${d.client_name}”: client secret`, kind: 'Connected App secret', ref: created.client_id, value: created.client_secret });
    return ok(dropped ? 'partial' : 'created', `New client ID ${created.client_id}; ${mapped.length} scope(s) set${dropTxt}. The new secret is held in memory: reveal it once under Credentials and store it in your CI/CD vault`, { newId: created.client_id });
  },

  // PR-022 / PR-029: local users are invited (the API can't create them), into the teams they were in. The decision for every
  // user of the run is made once (planInvites), in batches; here each user just reports its own outcome.
  async user(ctx, item) {
    const r = (await planInvites(ctx)).get(item.id);
    if (!r) return fail('This user was not part of the run\'s invitation plan');
    if (r.error) throw r.error; // not signed in: skipped; the platform's refusal: failed with its reason
    return ok(r.status, r.message, r.newId ? { newId: r.newId } : {});
  },

  // PR-023: legacy role groups are recreated by name (additive: an existing group only gets roles it lacks). Roles are
  // matched by name in the target catalogue and their scope remapped. Teams are the current model.
  async roleGroup(ctx, item) {
    const m = item.meta;
    const bg = await resolveBg(ctx, m.bgId);
    if (!bg) return fail('Target root organization not found; migrate it first');
    const admin = ctx.dst.forOp('roleGroups');
    const base = `/accounts/api/organizations/${bg}/rolegroups`;
    const existing = isDry(bg) ? null : listOf(await admin.request('GET', base)).find((g) => g.name === item.name);
    const cat = await targetRoleIds(ctx);
    const want = []; let skipped = 0;
    for (const r of m.roles) {
      const roleId = (cat && cat.get(r.name)) || r.role_id;
      const cp = await remapContext(ctx, r.context_params || {});
      if (!cp || (cat && !cat.has(r.name))) { skipped++; continue; }
      want.push({ role_id: roleId, context_params: cp });
    }
    const have = existing ? listOf(await admin.request('GET', `${base}/${existing.role_group_id}/roles`)) : [];
    const add = want.filter((w) => !have.some((x) => x.role_id === w.role_id && sameCtx(x.context_params, w.context_params)));
    const tail = `${skipped ? `; ${skipped} role${skipped === 1 ? '' : 's'} skipped (role or scope not in the target)` : ''}. Role groups are the legacy model: consider converting this one to a team`;
    if (ctx.dryRun) return ok(existing ? 'exists' : 'would-create', `${existing ? 'Already present' : 'Would create the role group'}; ${add.length} role${add.length === 1 ? '' : 's'} to add${tail}`, existing ? { newId: existing.role_group_id } : {});
    let id = existing && existing.role_group_id;
    if (!id) id = (await admin.request('POST', base, { body: { name: item.name, description: m.description || '', external_names: m.externalNames || [] } })).role_group_id;
    if (add.length) await admin.request('POST', `${base}/${id}/roles`, { body: add });
    (ctx.idmap.rolegroup = ctx.idmap.rolegroup || {})[m.id] = id;
    const st = existing ? 'exists' : skipped ? 'partial' : 'created';
    return ok(st, `${existing ? 'Already present' : 'Created'}; ${add.length} role${add.length === 1 ? '' : 's'} added${tail}`, { newId: id });
  },

  async userPermission(ctx, item) { return ok('advisory', item.note); },
  async orgSetting(ctx, item) { return ok('advisory', `${item.summary}. ${item.note}`); },

  async secretGroup(ctx, item) {
    const m = item.meta;
    const bg = await resolveBg(ctx, m.bgId); const env = await resolveEnv(ctx, m.envId);
    if (!bg || !env) return fail('Target business group or environment not found; migrate them first');
    const path = (b, e) => `/secrets-manager/api/v1/organizations/${b}/environments/${e}/secretGroups`;
    if (!isDry(bg) && !isDry(env)) {
      const f = listOf(await ctx.dst.request('GET', path(bg, env))).find((g) => g.name === item.name);
      if (f) { const nid = (f.meta && f.meta.id) || f.id; ctx.idmap.sg[item.id] = nid; return ok('exists', 'Already present in target', { newId: nid }); }
    }
    if (ctx.dryRun) return ok('would-create', 'Would create the secret group (empty)');
    const g = await ctx.dst.request('POST', path(bg, env), { body: { name: item.name, downloadable: !!m.downloadable } });
    const nid = (g && ((g.meta && g.meta.id) || g.id)) || '';
    ctx.idmap.sg[item.id] = nid;
    return ok('created', 'Created empty. Load its keystores, truststores, certificates and shared secrets from your KMS', { newId: nid });
  },

  async rtfFabric(ctx, item) {
    const m = item.meta;
    const bg = await resolveBg(ctx, m.bgId);
    if (!bg) return fail('Target business group not found; migrate it first');
    const path = `/runtimefabric/api/organizations/${bg}/fabrics`;
    if (!isDry(bg)) {
      const f = listOf(await ctx.dst.request('GET', path)).find((x) => x.name === item.name);
      if (f) { ctx.idmap.rtf[m.id] = f.id; return ok('exists', 'A Runtime Fabric with this name already exists; copy its activation data from Runtime Manager to install it', { newId: f.id }); }
    }
    if (ctx.dryRun) return ok('would-create', 'Would create the Runtime Fabric and add an install kit');
    const body = { name: item.name, vendor: m.vendor || 'eks' };
    if (m.region) body.region = m.region;
    const f = await ctx.dst.request('POST', path, { body });
    ctx.idmap.rtf[m.id] = f.id;
    const cred = f.activationData ? ctx.credentials.add({ label: `Runtime Fabric “${item.name}”: activation data`, kind: 'Activation data', ref: f.id, value: f.activationData }) : null;
    ctx.kits.add({ kind: 'rtf', name: item.name, location: item.location, bgName: bgName(ctx, m.bgId), varName: envVar('RTF_ACTIVATION', item.name), credentialId: cred, vendor: m.vendor });
    return ok('created', `Created (${f.id}). Activation data is held in memory under Credentials; the install steps are in the runtime kits`, { newId: f.id });
  },

  async hybridServer(ctx, item) {
    const m = item.meta;
    const bg = await resolveBg(ctx, m.bgId); const env = await resolveEnv(ctx, m.envId);
    if (!bg || !env) return fail('Target business group or environment not found; migrate them first');
    if (ctx.dryRun) return ok('would-create', 'Would fetch a registration token for the target environment and add a registration kit');
    const key = `hybridToken:${env}`;
    const envName = (ctx.index.get(`env:${m.envId}`) || {}).name || 'env';
    const varName = envVar('HYBRID_TOKEN', bgName(ctx, m.bgId), envName);
    if (!ctx.cache[key]) {
      const r = await ctx.dst.request('GET', '/hybrid/api/v1/servers/registrationToken', { headers: { 'X-ANYPNT-ORG-ID': bg, 'X-ANYPNT-ENV-ID': env } });
      const token = (r && (r.data || r.token)) || (typeof r === 'string' ? r : null);
      if (!token) return fail('The target did not return a registration token');
      ctx.cache[key] = ctx.credentials.add({ label: `Hybrid registration token: ${item.location}`, kind: 'Registration token', ref: env, value: token });
    }
    ctx.kits.add({ kind: 'hybrid', name: item.name, location: item.location, bgName: bgName(ctx, m.bgId), envName, varName, credentialId: ctx.cache[key], muleVersion: m.muleVersion });
    return ok('created', 'Registration kit added with a target token (held under Credentials). Run it on the host, ideally on a side-by-side runtime', { newId: varName });
  },

  async gateway(ctx, item) {
    const m = item.meta;
    const bg = await resolveBg(ctx, m.bgId); const env = await resolveEnv(ctx, m.envId);
    if (!bg || !env) return fail('Target business group or environment not found; migrate them first');
    if (ctx.dryRun) return ok('would-create', 'Would add a gateway registration kit for the target');
    const envName = (ctx.index.get(`env:${m.envId}`) || {}).name || 'env';
    ctx.kits.add({ kind: 'gateway', name: item.name, location: item.location, bgName: bgName(ctx, m.bgId), envName, orgId: bg, varName: envVar('GATEWAY_TOKEN', item.name) });
    return ok('partial', 'Registration kit added. Copy a registration token from Runtime Manager, Omni Gateways, in the target and export it before running the kit');
  },

  async mqQueue(ctx, item) { return mqMigrate(ctx, item, false); },
  async mqExchange(ctx, item) { return mqMigrate(ctx, item, true); },

  async privateSpace(ctx, item) { return ok('advisory', item.note); },
  async ch1App(ctx, item) { return ok('advisory', item.note); },
  async ch2App(ctx, item) { return ok('advisory', item.note); },
  async hybridApp(ctx, item) { return ok('advisory', item.note); },
  async rtfApp(ctx, item) { return ok('advisory', item.note); },
  async identityProvider(ctx, item) { return ok('advisory', item.note); },
  async clientProvider(ctx, item) { return ok('advisory', item.note); },
};

async function mqMigrate(ctx, item, isExchange) {
  const m = item.meta;
  const region = ctx.dstCfg.mqRegion;
  if (!region) return fail('Set the target Anypoint MQ region in the target settings');
  const bg = await resolveBg(ctx, m.bgId);
  const env = await resolveEnv(ctx, m.envId);
  if (!bg || !env) return fail('Target business group / environment not found — migrate them first');
  const base = (b, e, r) => `/mq/admin/api/v1/organizations/${b}/environments/${e}/regions/${r}/destinations`;
  const name = m.destName || m.exchangeId || m.queueId; // PR-034: one name for a queue or an exchange
  const key = isExchange ? `${m.envId}:exchange:${name}` : `${m.envId}:${name}`; // a queue and an exchange of one name are two entries
  const sameKind = (d) => (isExchange ? (d.exchangeId === name || (/exchange/i.test(d.type || '') && d.queueId === name)) : (d.queueId === name && !/exchange/i.test(d.type || '')));
  if (!isDry(bg) && !isDry(env)) {
    const k = `mq:${env}`;
    ctx.cache[k] = ctx.cache[k] || listOf(await ctx.dst.request('GET', base(bg, env, region)));
    if (ctx.cache[k].some(sameKind)) { ctx.idmap.mq[key] = name; return ok('exists', 'Already present in target', { newId: name }); }
  }
  if (ctx.dryRun) { ctx.idmap.mq[key] = dry('mq', name); return ok('would-create', isExchange ? 'Would create exchange and copy its bindings' : 'Would create queue (messages are not migrated)'); }

  if (isExchange) {
    await ctx.dst.request('PUT', `${base(bg, env, region)}/exchanges/${name}`, { body: { encrypted: !!m.config.encrypted } });
    const bindings = listOf(await ctx.src.request('GET', `${base(m.bgId, m.envId, ctx.srcCfg.mqRegion)}/exchanges/${name}/bindings`));
    const missing = [];
    for (const b of bindings) {
      try { await ctx.dst.request('PUT', `${base(bg, env, region)}/exchanges/${name}/bindings/${b.queueId}`, { body: { rules: b.rules || {} } }); }
      catch (e) { missing.push(b.queueId); }
    }
    ctx.idmap.mq[key] = name;
    if (missing.length) return ok('partial', `Exchange created; could not bind to ${missing.join(', ')} (queue missing in target?) — migrate those queues and re-run`, { newId: name });
    return ok('created', `Exchange created with ${bindings.length} binding(s)`, { newId: name });
  }
  const c = m.config;
  const body = {};
  for (const k of ['defaultTtl', 'defaultLockTtl', 'encrypted', 'deadLetterQueueId', 'maxDeliveries']) if (c[k] !== undefined) body[k] = c[k];
  if (c.fifo || /fifo/i.test(c.type || '')) body.fifo = true;
  await ctx.dst.request('PUT', `${base(bg, env, region)}/queues/${name}`, { body });
  ctx.idmap.mq[key] = name;
  return ok('created', 'Queue created. Messages in flight are not migrated — drain or bridge them at cutover', { newId: name });
}

module.exports = { TYPES, CAP_OF, buildInventory, migrators, policyCheck, loadHierarchy, isDry, ApiError, resolveBg, resolveEnv, targetEnvs, listOf, pmap };
