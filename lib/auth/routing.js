'use strict';
/**
 * Which credential each operation uses. The one place that decides it.
 *
 * service  the client-credentials Connected App of that org (what the utility always used)
 * admin    the admin session: a user signed in on the Connect page (authorization code, pasted bearer token or,
 *          if enabled, username and password)
 *
 * Code asks for a credential with client.as(credentialFor(op), op). Anything not routed to admin uses the service
 * credential. If an operation needs the admin session and there is none, client.as('admin') throws NeedsAdminError
 * before any request is sent, and the item is reported `skipped` (never `failed`).
 */
const OPERATIONS = {
  // service credential
  'scan.read': { cred: 'service', label: 'reading the org' },
  businessGroups: { cred: 'service', label: 'business groups' },
  environments: { cred: 'service', label: 'environments' },
  teams: { cred: 'service', label: 'teams' },
  exchange: { cred: 'service', label: 'Exchange' },
  'apim.instances': { cred: 'service', label: 'API instances' },
  'apim.policies': { cred: 'service', label: 'API policies' },
  'apim.slaTiers': { cred: 'service', label: 'SLA tiers' },
  'apim.alerts': { cred: 'service', label: 'API alerts' },
  mq: { cred: 'service', label: 'Anypoint MQ' },
  secrets: { cred: 'service', label: 'Secrets Manager' },
  runtimes: { cred: 'service', label: 'runtimes' },
  rtf: { cred: 'service', label: 'Runtime Fabric' },
  redeploy: { cred: 'service', label: 'redeploy' },
  cutover: { cred: 'service', label: 'cutover' },
  // admin session
  'teams.roles': { cred: 'admin', label: 'team roles' },
  'teams.members': { cred: 'admin', label: 'team members' },
  'users.invite': { cred: 'admin', label: 'user invitations' },
  'connectedApps.create': { cred: 'admin', label: 'creating Connected Apps' },
  'connectedApps.scopes': { cred: 'admin', label: 'Connected App scopes' },
  'clientApps.read': { cred: 'admin', label: 'reading client applications and their credentials' },
  'clientApps.create': { cred: 'admin', label: 'creating client applications' },
  contracts: { cred: 'admin', label: 'contracts and approvals' },
  roleGroups: { cred: 'admin', label: 'role groups' },
  orgSettings: { cred: 'admin', label: 'organization settings' },
  // PR-019: with no admin session the update is still tried once with the service credential (and refused)
  'businessGroups.entitlements': { cred: 'admin', fallback: 'service', label: 'business group entitlements' },
};

function op(name) {
  const o = OPERATIONS[name];
  if (!o) throw new Error(`Unknown operation "${name}": add it to lib/auth/routing.js`);
  return o;
}
const credentialFor = (name) => op(name).cred;
const labelOf = (name) => op(name).label;
const needsAdminMessage = (name) => `Needs an admin session for ${labelOf(name)}: sign in on the Connect page`;

/**
 * What an inventory item needs from the admin session: [{ side, op, whole }].
 * whole: true   the item is only admin work; without the session it is skipped and no call is made
 * whole: false  part of the item (team roles, members) needs it; the rest runs and the item is `partial`
 */
const TYPE_NEEDS = {
  connectedApp: () => [{ side: 'target', op: 'connectedApps.create', whole: true }],
  // a user who already exists in the target needs nothing; only an invitation does (PR-022)
  user: () => [{ side: 'target', op: 'users.invite', whole: true }],
  roleGroup: () => [{ side: 'target', op: 'roleGroups', whole: true }],
  // PR-027 / PR-028: the credentials are read with the source admin credential and the application is created with the target's
  clientApp: () => [{ side: 'source', op: 'clientApps.read', whole: true }, { side: 'target', op: 'clientApps.create', whole: true }],
  contract: () => [{ side: 'target', op: 'contracts', whole: true }],
  team: (item, opts = {}) => {
    const a = opts.access || {};
    return [
      ...(a.roles !== false ? [{ side: 'target', op: 'teams.roles', whole: false }] : []),
      ...(a.members !== false ? [{ side: 'target', op: 'teams.members', whole: false }] : []),
    ];
  },
};
function adminNeeds(item, opts) { const f = TYPE_NEEDS[item.type]; return f ? f(item, opts) : []; }

/** Summary for the Select basket and the dry run: how many items need the admin session, per side and operation. */
function adminSummary(items, opts, signedIn = {}, modes = {}) {
  const out = { total: 0, whole: 0, bySide: { source: 0, target: 0 }, ops: {}, missing: { source: 0, target: 0 } };
  for (const it of items) {
    // a side signed in with Anypoint (authMode 'user') has one credential: nothing there needs a separate admin session
    const needs = adminNeeds(it, opts).filter((n) => modes[n.side] !== 'user');
    if (!needs.length) continue;
    out.total++;
    if (needs.some((n) => n.whole)) out.whole++;
    for (const side of new Set(needs.map((n) => n.side))) {
      out.bySide[side]++;
      if (!signedIn[side]) out.missing[side]++;
    }
    for (const n of needs) out.ops[labelOf(n.op)] = (out.ops[labelOf(n.op)] || 0) + 1;
  }
  return out;
}

module.exports = { OPERATIONS, credentialFor, labelOf, needsAdminMessage, adminNeeds, adminSummary };
