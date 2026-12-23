'use strict';
/**
 * API Manager policy helpers (pure functions; no network, no ID maps).
 *
 * A policy read from the platform is normalised first (PR-025):
 *   - identity (group, asset, version) is at the top level or under `template`;
 *   - configuration is `configurationData` or `configuration`;
 *   - `undefined` configuration means "not read" and is never sent as an empty one.
 * Existing policies are matched by asset and pointcut, one source policy to one target policy, so repeats (two
 * rate-limiting policies with different pointcuts) are kept and nothing is duplicated or deleted (PR-026).
 * Nothing here returns a configuration value to a caller that could show it: masked values are reported by key name only.
 */
const MULE_GROUP = '68ef9520-24e9-4cf2-b2f5-620025690913'; // MuleSoft-owned org id used by out-of-the-box policies

const asList = (r) => (Array.isArray(r) ? r : (r && (r.policies || r.automatedPolicies || r.data || r.items)) || []);

// A masked value is what the platform returns instead of a secret: "********"
const isMasked = (v) => typeof v === 'string' && /^[*•●]{3,}$/.test(v.trim());
/** Key paths (never values) of the masked values in a configuration, e.g. ['clientSecretExpression', 'tls.keyPassword']. */
function findMasked(obj, path = '', out = []) {
  if (isMasked(obj)) { out.push(path || '(value)'); return out; }
  if (Array.isArray(obj)) obj.forEach((v, i) => findMasked(v, `${path}[${i}]`, out));
  else if (obj && typeof obj === 'object') for (const [k, v] of Object.entries(obj)) findMasked(v, path ? `${path}.${k}` : k, out);
  return out;
}

const stable = (v) => {
  if (v === null || v === undefined) return '';
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${k}:${stable(v[k])}`).join(',')}}`;
  return String(v);
};

function normalize(p) {
  const t = (p && p.template) || {};
  const assetId = p.assetId || t.assetId;
  const config = p.configurationData ?? p.configuration; // undefined / null: the platform did not return one
  return {
    id: p.policyId ?? p.id,
    order: Number(p.order) || 0,
    disabled: !!p.disabled,
    templateId: p.policyTemplateId,
    groupId: p.groupId || t.groupId,
    assetId,
    assetVersion: p.assetVersion || t.assetVersion,
    config,
    hasConfig: config !== undefined && config !== null,
    pointcut: p.pointcutData ?? null,
    rule: p.ruleOfApplication || null,
    name: assetId || p.policyTemplateId || `policy ${p.policyId ?? p.id}`,
    masked: config === undefined || config === null ? [] : findMasked(config),
  };
}

const sortByOrder = (list) => list.slice().sort((a, b) => a.order - b.order);
/** Normalised policies of an API instance response ({ total, policies } or a bare array), in their order. */
const readList = (r) => sortByOrder(asList(r).map(normalize));

/** Identity for matching: the asset and where it applies. The version is not part of it (the target may offer another). */
const matchKey = (n) => `${n.assetId}|${stable(n.pointcut)}`;

/**
 * Pair each source policy with an unused target policy of the same key (first come, first served). Returns the pairs in
 * source order and the target policies nothing matched (left alone: the sync is additive, ADR-004).
 */
function matchPolicies(source, target) {
  const buckets = new Map();
  for (const t of target) { const k = matchKey(t); if (!buckets.has(k)) buckets.set(k, []); buckets.get(k).push(t); }
  const pairs = source.map((s) => { const b = buckets.get(matchKey(s)); return { src: s, tgt: b && b.length ? b.shift() : null }; });
  const extra = [...buckets.values()].flat();
  return { pairs, extra };
}

const vparts = (v) => String(v || '').split('.').map((x) => parseInt(x, 10) || 0);
const newer = (a, b) => { const x = vparts(a); const y = vparts(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]; return false; };
/**
 * PR-017: the template (group, asset, version) to apply from the target's catalogue: the exact version, else the highest
 * with the same major.minor, else the highest with the same major. MuleSoft's policies may match on asset ID when the
 * group differs. `{ missing: true, available }` when nothing is compatible.
 */
function pickTemplate(templates, c, groupId) {
  const sameAsset = templates.filter((t) => t.assetId === c.assetId);
  const pool = sameAsset.filter((t) => t.groupId === groupId).length ? sameAsset.filter((t) => t.groupId === groupId) : (groupId === MULE_GROUP ? sameAsset : []);
  const [maj, min] = vparts(c.assetVersion);
  const best = (list) => list.reduce((acc, t) => (!acc || newer(t.version, acc.version) ? t : acc), null);
  return pool.find((t) => t.version === c.assetVersion)
    || best(pool.filter((t) => vparts(t.version)[0] === maj && vparts(t.version)[1] === min))
    || best(pool.filter((t) => vparts(t.version)[0] === maj))
    || { missing: true, available: [...new Set(pool.map((t) => t.version))].sort() };
}

const pl = (n) => `${n} polic${n === 1 ? 'y' : 'ies'}`;
/**
 * The result text of a policy sync. Names every policy: applied, already in place, version changed, to re-enter (masked
 * values: the key names only), failed with the reason.
 */
function policyText({ applied = [], inPlace = [], changed = [], reenter = [], failed = [], notes = [] }) {
  const parts = [`${pl(applied.length)} applied${applied.length ? ` (${applied.join(', ')})` : ''}`];
  if (inPlace.length) parts.push(`${inPlace.length} already in place (${inPlace.join(', ')})`);
  if (changed.length) parts.push(`${changed.join('; ')}: the Hyperforce region doesn't offer the source version, so review the configuration`);
  if (reenter.length) parts.push(`re-enter in target: ${reenter.map((r) => `${r.name} (${r.keys.join(', ')})`).join('; ')}: the source returned these values masked`);
  if (failed.length) parts.push(`${failed.length} failed: ${failed.join('; ')}`);
  return [...parts, ...notes].join('; ');
}

module.exports = { MULE_GROUP, asList, isMasked, findMasked, normalize, readList, matchKey, matchPolicies, pickTemplate, policyText, pl, sortByOrder };
