'use strict';
/**
 * Saved work for a hosted server (ADR-006, Phase 3).
 *
 * The browser may keep a copy of a session's non-secret state: the scan, the ID map and the last run summary. After the server
 * forgets the session (a restart, an idle expiry) the person reconnects and restores it. The browser is not trusted to hand
 * back an honest copy: a scan's IDs end up in API paths, so a crafted file given to a colleague could make this server act on
 * IDs of the attacker's choosing with the colleague's token. So the server SIGNS what it gives out (HMAC-SHA256, with a key
 * the operator sets and keeps across restarts, HM_MIRROR_KEY) and takes back only what carries a valid signature for this
 * deployment. Shape, size and "does it look like a secret" checks stay on as well: they guard against our own mistakes.
 *
 * Nothing secret is ever in an envelope: the scan and the ID map hold identifiers and names; a key that looks like a secret
 * (token, password, credential ...) makes the copy refuse to be made.
 */
const crypto = require('crypto');
const { TYPES } = require('./adapters');
const { ID_MAP_KINDS } = require('./engine');

const VERSION = 1;
const KINDS = ['scan', 'idmap', 'run'];
const MAX_ITEMS = 20000;
const MAX_RESULTS = 50000;
const MAX_STRING = 4096;
const MAX_DEPTH = 6;
const SECRETISH = /secret|token|passw|pwd|credential|activation|assertion|authorization|bearer|cookie|jwt|session|otp|(api|private|signing|encryption|access)[_-]?key/i;
// A key like these would set the object's prototype instead of making a field
const PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
// An identifier that ends up in an API path: no separator, query, fragment, escape or control character, and no "." or ".." part
const SAFE_ID = /^[^/\\?#%]*$/;
const hasControl = (s) => { for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) < 32) return true; return false; };
const safeId = (v, where) => { if (typeof v !== 'string' || !SAFE_ID.test(v) || hasControl(v) || v.split(':').some((x) => x === '..' || x === '.')) throw bad(`${where} is not a valid identifier`); return v; };
const ID_KEY = /^(id|[a-z]+Id|version|domain)$/;

class MirrorError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const bad = (msg) => new MirrorError(400, msg);

/** Stable text of a value: keys sorted, so the same data always signs the same. */
function canon(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`;
}

/**
 * A copy that is plain JSON, bounded in depth and string length. Throws a MirrorError. Unless `ownKeys`, no key may look like a secret:
 * that is the net under what the platform's data can put into an item. `ownKeys` is for the reports this app builds itself, whose
 * keys are our own words (a capability called "secrets", a column called "credentials" that says "preserved").
 */
function plain(v, where, depth = 0, ownKeys = false) {
  if (v === null || typeof v === 'boolean') return v;
  if (typeof v === 'number') { if (!Number.isFinite(v)) throw bad(`${where}: a number is not finite`); return v; }
  if (typeof v === 'string') { if (v.length > MAX_STRING) throw bad(`${where}: a text value is too long`); return v; }
  if (depth >= MAX_DEPTH) throw bad(`${where}: nested too deeply`);
  if (Array.isArray(v)) { if (v.length > MAX_ITEMS) throw bad(`${where}: too many entries`); return v.map((x, i) => plain(x, `${where}[${i}]`, depth + 1, ownKeys)); }
  if (typeof v === 'object') {
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      if (x === undefined) continue;
      if (PROTO_KEYS.has(k)) throw bad(`${where}: a field named ${k} is not allowed`);
      if (!ownKeys && SECRETISH.test(k)) throw bad(`${where}.${k}: a field named like a secret is never saved`);
      if (k.length > 256) throw bad(`${where}: a field name is too long`);
      out[k] = plain(x, `${where}.${k}`, depth + 1, ownKeys);
    }
    return out;
  }
  throw bad(`${where}: a value of an unsupported kind`);
}
const str = (v, where, max = 512) => { if (typeof v !== 'string' || v.length > max) throw bad(`${where} is not valid`); return v; };

/* ----------------------------- what each kind holds ----------------------------- */
const ITEM_KEYS = ['id', 'type', 'capability', 'name', 'location', 'summary', 'support', 'note', 'deps', 'meta'];

function cleanScan(d) {
  if (!d || typeof d !== 'object' || !Array.isArray(d.items)) throw bad('The scan is not valid');
  if (d.items.length > MAX_ITEMS) throw bad('The scan has too many items');
  const seen = new Set();
  const items = d.items.map((raw, i) => {
    if (!raw || typeof raw !== 'object') throw bad(`Item ${i} is not valid`);
    const it = { id: safeId(str(raw.id, `Item ${i} id`), `Item ${i} id`), type: raw.type };
    if (!Object.prototype.hasOwnProperty.call(TYPES, it.type)) throw bad(`Item ${i} has an unknown type`);
    if (seen.has(it.id)) throw bad(`Item ${i} repeats an id`);
    seen.add(it.id);
    for (const k of ITEM_KEYS) {
      if (k === 'id' || k === 'type' || raw[k] === undefined) continue;
      if (k === 'deps') { if (!Array.isArray(raw.deps) || raw.deps.length > 500) throw bad(`Item ${i} dependencies are not valid`); it.deps = raw.deps.map((x) => str(x, `Item ${i} dependency`)); } else if (k === 'meta') { it.meta = plain(raw.meta, `Item ${i} meta`, 0); for (const [mk, mv] of Object.entries(it.meta)) if (ID_KEY.test(mk) && typeof mv === 'string') safeId(mv, `Item ${i} ${mk}`); }
      else it[k] = typeof raw[k] === 'string' ? str(raw[k], `Item ${i} ${k}`, MAX_STRING) : raw[k] === null ? null : (() => { throw bad(`Item ${i} ${k} is not valid`); })();
    }
    it.deps = it.deps || []; it.meta = it.meta || {}; it.name = it.name || ''; it.location = it.location || ''; it.summary = it.summary || '';
    return it;
  });
  return {
    items,
    warnings: Array.isArray(d.warnings) ? d.warnings.slice(0, 2000).map((w) => (typeof w === 'string' ? w.slice(0, MAX_STRING) : plain(w, 'A warning'))) : [],
    coverage: d.coverage ? plain(d.coverage, 'coverage', 0, true) : {},
    adminSkipped: Array.isArray(d.adminSkipped) ? d.adminSkipped.slice(0, 2000).map((w) => plain(w, 'adminSkipped')) : [],
    takenAt: Number.isFinite(d.takenAt) ? d.takenAt : Date.now(),
    orgId: str(d.orgId || '', 'The scan\'s organization', 256),
  };
}

function cleanIdmap(d) {
  if (!d || typeof d !== 'object' || Array.isArray(d)) throw bad('The ID map is not valid');
  const out = {}; let total = 0;
  for (const kind of ID_MAP_KINDS) {
    out[kind] = {};
    const m = d[kind];
    if (m === undefined) continue;
    if (!m || typeof m !== 'object' || Array.isArray(m)) throw bad(`The ID map's ${kind} entries are not valid`);
    for (const [k, v] of Object.entries(m)) {
      if (typeof v !== 'string' || v.length > 512 || k.length > 512 || PROTO_KEYS.has(k)) throw bad(`The ID map has an entry that is not valid (${kind})`);
      if (v.startsWith('DRYRUN:')) continue; // a dry run's placeholder is never saved
      if (++total > 200000) throw bad('The ID map has too many entries');
      out[kind][k] = v;
    }
  }
  for (const k of Object.keys(d)) if (!ID_MAP_KINDS.includes(k)) throw bad(`The ID map has an unknown part (${k})`);
  return out;
}

const RESULT_KEYS = ['id', 'type', 'name', 'location', 'status', 'message', 'newId', 'ms', 'dryRun', 'info'];
function cleanRun(d) {
  if (!d || typeof d !== 'object' || !Array.isArray(d.results)) throw bad('The run summary is not valid');
  if (d.results.length > MAX_RESULTS) throw bad('The run summary has too many results');
  const results = d.results.map((raw, i) => {
    if (!raw || typeof raw !== 'object' || !Object.prototype.hasOwnProperty.call(TYPES, raw.type)) throw bad(`Result ${i} is not valid`);
    const r = {};
    for (const k of RESULT_KEYS) if (raw[k] !== undefined) r[k] = plain(raw[k], `Result ${i} ${k}`, 0, k === 'info'); // `info` is the app's own per-item report (credentials: 'preserved')
    return r;
  });
  return {
    at: Number.isFinite(d.at) ? d.at : Date.now(), dryRun: !!d.dryRun, results,
    policyCheck: d.policyCheck ? plain(d.policyCheck, 'policyCheck', 0, true) : null,
    appReport: d.appReport ? plain(d.appReport, 'appReport', 0, true) : null,
  };
}
const CLEAN = { scan: cleanScan, idmap: cleanIdmap, run: cleanRun };

/* ----------------------------- exporting from a workspace ----------------------------- */
function scanData(inv) {
  return { items: inv.items.map((i) => { const o = {}; for (const k of ITEM_KEYS) if (i[k] !== undefined) o[k] = i[k]; return o; }), warnings: inv.warnings || [], coverage: inv.coverage || {}, adminSkipped: inv.adminSkipped || [], takenAt: inv.takenAt, orgId: inv.orgId || '' };
}
const runData = (r) => ({ at: r.at, dryRun: !!r.dryRun, results: r.results, policyCheck: r.policyCheck || null, appReport: r.appReport || null });

/**
 * `key`: the operator's signing key (at least 32 characters). `deployment`: this server's PUBLIC_URL, signed into every
 * envelope so one deployment can't be fed another's. `maxBytes`: the largest envelope accepted.
 */
function createMirror({ key, deployment, maxBytes = 20 * 1024 * 1024 }) {
  if (typeof key !== 'string' || key.length < 32 || new Set(key).size < 12) throw new Error('HM_MIRROR_KEY must be at least 32 characters and look random (for example the output of: openssl rand -hex 32)');
  const sign = (body) => crypto.createHmac('sha256', key).update(canon(body)).digest('base64url');
  return {
    maxBytes,
    /** Whether an envelope fits what restore accepts: checked when one is made, so a copy that could never be restored is not kept. */
    fits(env) { return Buffer.byteLength(JSON.stringify(env)) <= maxBytes; },
    /** An envelope for `kind`: { v, kind, deployment, savedAt, orgs, data, sig }. `data` is checked as it will be checked on the way back. */
    seal(kind, { orgs, data }) {
      if (!KINDS.includes(kind)) throw bad('Unknown kind');
      const clean = CLEAN[kind](kind === 'scan' ? scanData(data) : kind === 'run' ? runData(data) : data);
      const body = { v: VERSION, kind, deployment, savedAt: Date.now(), orgs: orgs || {}, data: clean };
      return { ...body, sig: sign(body) };
    },
    /** The checked contents of an envelope, or a MirrorError (400) saying why not. */
    open(env) {
      if (!env || typeof env !== 'object' || Array.isArray(env)) throw bad('That is not a saved copy');
      const { v, kind, deployment: dep, savedAt, orgs, data, sig } = env;
      if (v !== VERSION || !KINDS.includes(kind) || typeof sig !== 'string') throw bad('That is not a saved copy this server understands');
      // The exact text, not its decoded bytes: a lenient decoder reads several spellings as one signature
      const given = Buffer.from(sig, 'utf8'); const want = Buffer.from(sign({ v, kind, deployment: dep, savedAt, orgs, data }), 'utf8');
      if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) throw bad('That saved copy was not made by this server, or it was changed. Scan again instead.');
      if (dep !== deployment) throw bad('That saved copy belongs to another server.');
      if (!orgs || typeof orgs !== 'object') throw bad('That saved copy has no organization');
      return { kind, savedAt, orgs: { source: orgs.source || '', target: orgs.target || '' }, data: CLEAN[kind](data) };
    },
  };
}

module.exports = { createMirror, MirrorError, KINDS, canon, SECRETISH };
