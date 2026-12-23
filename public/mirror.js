'use strict';
/* global S, $, esc, api, toast, icon, saveForm, reloadConnect, renderConnect, renderRoute, renderSteps, renderScan */
/* exported hmAfterScan, hmAfterJob, hmProfileBar, hmSavedWorkCard, hmKeepPrompt, renderSettings, hmBoot, hmOpenWipe */
/* Hyperforce Migrator: what this browser keeps (ADR-006, Phase 3). Loaded before app.js; uses its helpers ($, esc, api, toast, S) at run time.
 *
 * Kept here, and nothing else:
 *   - connection profiles and preferences, in localStorage (a client ID, a URL, an org ID; NEVER a client secret or a token);
 *   - saved work, in IndexedDB: signed copies of the scan, the ID map and the last run summary, exactly as the server gave them.
 *     The page can't make or change one: the server only takes back a copy it signed (lib/mirror.js).
 * Saving is the person's choice (asked once, after the first scan). "Clear browser data" removes all of it.
 */
const HM_PROFILES = 'hm-profiles';
const HM_PREFS = 'hm-prefs';
const HM_FIELDS = ['baseUrl', 'orgId', 'adminClientId', 'adminScopes', 'mqRegion', 'mavenBaseUrl', 'ownerId']; // what a connection profile holds
const HM_KINDS = ['scan', 'idmap', 'run'];
const hmId = () => (window.crypto && window.crypto.randomUUID ? window.crypto.randomUUID() : `p${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`);
const hmStr = (v, max = 2048) => (typeof v === 'string' ? v.slice(0, max) : '');

/* ---------------- localStorage: profiles and preferences ---------------- */
const hmLocal = {
  read(key, fallback) { try { const t = localStorage.getItem(key); return t ? JSON.parse(t) : fallback; } catch { return fallback; } },
  write(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch { return false; } },
  remove(key) { try { localStorage.removeItem(key); } catch { /* storage unavailable */ } },
};
/** A control-plane or Maven address as it is kept: https only, no user name or password, just the origin. Anything else becomes empty. */
function hmCleanUrl(v) {
  const s = hmStr(v).trim();
  if (!s) return '';
  try { const u = new URL(s); return u.protocol === 'https:' && !u.username && !u.password && u.hostname ? u.origin : ''; } catch { return ''; }
}
/** A profile as it is kept: known fields only, as text, bounded; addresses checked. A stored or imported one is cleaned the same way. */
function hmCleanProfile(p) {
  if (!p || typeof p !== 'object') return null;
  const o = { id: hmStr(p.id, 64) || hmId(), label: hmStr(p.label, 80).trim() };
  if (!o.label) return null;
  for (const k of HM_FIELDS) o[k] = hmStr(p[k]);
  o.baseUrl = hmCleanUrl(o.baseUrl); o.mavenBaseUrl = hmCleanUrl(o.mavenBaseUrl);
  o.side = p.side === 'source' || p.side === 'target' ? p.side : ''; // a connection is for one org (empty: either)
  o.imported = p.imported === true; // it came from a project file, not from this person's own Connect page
  o.updatedAt = Number.isFinite(p.updatedAt) ? p.updatedAt : Date.now();
  return o;
}
const hmProfiles = {
  list() { const d = hmLocal.read(HM_PROFILES, null); return d && Array.isArray(d.items) ? d.items.map(hmCleanProfile).filter(Boolean).slice(0, 100) : []; },
  save(items) { return hmLocal.write(HM_PROFILES, { v: 1, items: items.slice(0, 100) }); },
  upsert(p) { const c = hmCleanProfile(p); if (!c) return null; const all = this.list().filter((x) => x.id !== c.id && !(x.label === c.label && x.side === c.side)); all.push(c); this.save(all); return c; },
  remove(id) { this.save(this.list().filter((x) => x.id !== id)); },
  forSide(side) { return this.list().filter((p) => !p.side || p.side === side); },
};
const hmPrefs = {
  get() { const p = hmLocal.read(HM_PREFS, {}); return { saveWork: p.saveWork === true ? true : p.saveWork === false ? false : null }; },
  set(patch) { hmLocal.write(HM_PREFS, { v: 1, ...this.get(), ...patch }); },
};

/* ---------------- IndexedDB: saved work (with a memory fallback, so a private window still works for the session) ---------------- */
const hmWork = (() => {
  const DB = 'hm-saved-work'; const STORE = 'work'; const mem = new Map();
  let dbp = null;
  const usable = () => typeof indexedDB !== 'undefined' && indexedDB !== null;
  const open = () => dbp || (dbp = new Promise((resolve, reject) => {
    let req; try { req = indexedDB.open(DB, 1); } catch (e) { reject(e); return; }
    req.onupgradeneeded = () => { req.result.createObjectStore(STORE, { keyPath: 'key' }); };
    req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
  }).catch((e) => { dbp = null; throw e; }));
  const run = async (mode, fn) => {
    const db = await open();
    return new Promise((resolve, reject) => {
      const t = db.transaction(STORE, mode); let out;
      try { out = fn(t.objectStore(STORE)); } catch (e) { reject(e); return; }
      t.oncomplete = () => resolve(out && 'result' in out ? out.result : undefined); t.onerror = () => reject(t.error); t.onabort = () => reject(t.error);
    });
  };
  return {
    persistent: usable,
    async all() { if (!usable()) return [...mem.values()]; try { return (await run('readonly', (s) => s.getAll())) || []; } catch { return [...mem.values()]; } },
    async put(rec) { if (!usable()) { mem.set(rec.key, rec); return; } try { await run('readwrite', (s) => s.put(rec)); } catch { mem.set(rec.key, rec); } },
    // Removing must not pretend: a failure is reported, so the page never says "cleared" over data that is still there
    async del(key) { mem.delete(key); if (usable()) await run('readwrite', (s) => s.delete(key)); },
    async clear() { mem.clear(); if (usable()) await run('readwrite', (s) => s.clear()); },
  };
})();

/* ---------------- what is saved ---------------- */
const hmKeyOf = (env) => (env.kind === 'scan' ? `scan|${env.orgs.source}` : `${env.kind}|${env.orgs.source}|${env.orgs.target}`);
const hmRecord = (env) => ({ key: hmKeyOf(env), kind: env.kind, orgs: env.orgs, savedAt: env.savedAt, size: JSON.stringify(env).length, envelope: env });
const hmWorkRecs = () => (S.hm && S.hm.work) || [];
/** Is this the shape the page draws? (The server judges the content when it is restored; this keeps a damaged or foreign entry from breaking a page.) */
function hmShapeOk(e) {
  const isMap = (x) => x && typeof x === 'object' && !Array.isArray(x);
  if (!isMap(e) || !HM_KINDS.includes(e.kind) || typeof e.sig !== 'string' || !isMap(e.orgs) || typeof e.orgs.source !== 'string' || !isMap(e.data)) return false;
  if (e.kind !== 'scan' && typeof e.orgs.target !== 'string') return false;
  if (e.kind === 'scan') return Array.isArray(e.data.items);
  if (e.kind === 'run') return Array.isArray(e.data.results);
  return Object.values(e.data).every(isMap);
}
async function hmLoadWork() {
  const all = await hmWork.all(); S.hm = S.hm || {};
  S.hm.work = all.filter((r) => r && HM_KINDS.includes(r.kind) && Number.isFinite(r.savedAt) && Number.isFinite(r.size) && hmShapeOk(r.envelope)).sort((a, b) => b.savedAt - a.savedAt);
}
/** The server can hand out signed copies (hosted, with a signing key). */
const hmServerCan = () => !!(S.state && S.state.mirror && S.state.mirror.enabled);
const hmKeeping = () => hmServerCan() && hmPrefs.get().saveWork === true;

/** Ask the server for a signed copy and keep it. Quiet when there is nothing to keep; says so when the server refuses one. */
async function hmSave(kind) {
  if (!hmKeeping()) return false;
  try {
    const env = await api('GET', `/api/mirror/${kind}`);
    if (!hmShapeOk(env)) return false;
    // Never replace better work with worse: an emptier ID map, a dry run over a real run, an older scan (two tabs can save out of order)
    const old = hmWorkRecs().find((r) => r.key === hmKeyOf(env));
    if (old) {
      const n = (e) => Object.values(e.data).reduce((a, m) => a + Object.keys(m).length, 0);
      if (kind === 'idmap' && n(env) < n(old.envelope)) return false;
      if (kind === 'run' && !old.envelope.data.dryRun && env.data.dryRun) return false;
      if (kind === 'scan' && env.data.takenAt < old.envelope.data.takenAt) return false;
    }
    await hmWork.put(hmRecord(env)); await hmLoadWork();
    if (navigator.storage && navigator.storage.persist) { try { navigator.storage.persist(); } catch { /* a request only */ } }
    return true;
  } catch (e) {
    if (/can't be saved in the browser/.test(e.message)) toast(e.message);
    return false;
  }
}
/** Called by app.js: a scan finished, a job ticked, a job ended. */
async function hmAfterScan() { if (hmServerCan() && hmPrefs.get().saveWork === null) { S.hm.ask = true; } else await hmSave('scan'); }
function hmAfterJob(j) {
  if (!hmKeeping() || !j) return;
  S.hm = S.hm || {};
  const moved = typeof j.idmapTotal === 'number' && j.idmapTotal !== S.hm.idmapTotal;
  if (moved) { S.hm.idmapTotal = j.idmapTotal; clearTimeout(S.hm.t); S.hm.t = setTimeout(() => hmSave('idmap'), 1500); } // while a run goes: the ID map, at most every 1.5 s
  if (j.status !== 'running' && j.kind !== 'inventory') { clearTimeout(S.hm.t); hmSave('idmap').then(() => hmSave('run')); }
}

/* ---------------- restore ---------------- */
const hmMatches = (r) => {
  const c = S.state.config; const o = r.orgs || {};
  return r.kind === 'scan' ? !!c.source.orgId && c.source.orgId === o.source : !!c.source.orgId && !!c.target.orgId && c.source.orgId === o.source && c.target.orgId === o.target;
};
async function hmRestore(recs) {
  const send = (replace) => api('POST', '/api/restore', { envelopes: recs.map((r) => r.envelope), replace });
  try {
    let res;
    try { res = await send(false); } catch (e) {
      if (!/Replace it to use the saved one/.test(e.message) || !confirm(`${e.message}\n\nReplace what this session has with the saved copy?`)) throw e;
      res = await send(true);
    }
    S.state = await api('GET', '/api/state');
    if (res.restored.some((x) => x.kind === 'scan')) { S.inv = await api('GET', '/api/inventory'); S.selected.clear(); S.plan = null; S.page = 1; }
    renderRoute(); renderSteps(); rerenderHm();
    toast(`Restored: ${res.restored.map((x) => ({ scan: 'scan', idmap: 'ID map', run: 'run summary' }[x.kind])).join(', ')}`);
  } catch (e) { toast(e.message); }
}
function rerenderHm() { if (S.step === 'connect') renderConnect(); if (S.step === 'settings') renderSettings(); if (S.step === 'scan') renderScan(); }

/* ---------------- pieces of the pages ---------------- */
const hmDate = (t) => new Date(t).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
const hmKb = (n) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1048576).toFixed(1)} MB`);
function hmDescribe(r) {
  try {
    const d = r.envelope.data;
    if (r.kind === 'scan') return `Scan of ${d.items.length} items`;
    if (r.kind === 'idmap') return `ID map, ${Object.values(d).reduce((n, m) => n + Object.keys(m).length, 0)} entries`;
    return `Last ${d.dryRun ? 'dry run' : 'run'}, ${d.results.length} results`;
  } catch { return 'Saved copy (unreadable)'; }
}
/** The saved connections picker above an org's settings. */
function hmProfileBar(side) {
  const list = hmProfiles.forSide(side); const mock = S.state.config[side].mock;
  return `<div class="profile-bar" data-side="${side}">
    ${list.length ? `<label class="profile-pick"><span class="muted">Saved connections</span>
      <select id="${side}-profile" aria-label="Saved connections for this org" ${mock ? 'disabled' : ''}><option value="">Choose…</option>${list.map((p) => `<option value="${esc(p.id)}">${esc(p.label)}${p.orgId ? ` (${esc(p.orgId)})` : ''}${p.imported ? ' · from a file' : ''}</option>`).join('')}</select></label>
      <button class="btn sm" type="button" data-hm="profile-use" ${mock ? 'disabled' : ''}>Use</button>` : ''}
    <input type="text" id="${side}-profileName" placeholder="Name this connection" maxlength="80" aria-label="Name to save this connection under" ${mock ? 'disabled' : ''}>
    <button class="btn sm" type="button" data-hm="profile-save" ${mock ? 'disabled' : ''}>Save</button>
    <span class="muted profile-hint">Keeps the URL, org ID and client ID in this browser. Never the secret.</span></div>`;
}
/** The saved work that could be restored, on the Connect page. */
function hmSavedWorkCard() {
  const recs = hmWorkRecs();
  if (!hmServerCan() || !recs.length) return '';
  const rows = recs.map((r) => {
    const ok = hmMatches(r);
    return `<tr class="saved-row" data-key="${esc(r.key)}"><td><b>${esc(hmDescribe(r))}</b><div class="muted">${r.kind === 'scan' ? `Org ${esc(r.orgs.source)}` : `${esc(r.orgs.source)} → ${esc(r.orgs.target)}`}</div></td>
      <td>${esc(hmDate(r.savedAt))}</td><td>${esc(hmKb(r.size))}</td>
      <td class="saved-actions"><button class="btn sm ${ok ? 'primary' : ''}" type="button" data-hm="work-restore" ${ok ? '' : 'disabled'} title="${ok ? '' : 'Connect these organizations first'}">Restore</button>
      <button class="btn sm" type="button" data-hm="work-delete">Delete</button></td></tr>`;
  }).join('');
  return `<section class="saved-work" id="savedWork"><h3>Saved work in this browser</h3>
    <p class="muted">Copies of your scan and ID map, kept so you can carry on after the server forgets this session. Connect the same organizations, then restore.</p>
    <div class="tablewrap"><table><tbody>${rows}</tbody></table></div></section>`;
}
/** The one-time question after the first scan. */
function hmKeepPrompt() {
  if (!(S.hm && S.hm.ask) || !hmServerCan() || hmPrefs.get().saveWork !== null) return '';
  return `<div class="result note" id="keepWorkPrompt">${icon.warn}<span><b>Keep this scan in this browser?</b> The server forgets a session after ${S.state.hosted ? S.state.hosted.idleMinutes : 120} idle minutes and on every restart. A saved copy lets you restore it.
    It includes names and user email addresses from your organization, and stays here until you clear it (Settings).
    <span class="row" style="margin-top:8px"><button class="btn primary sm" type="button" data-hm="keep-yes">Keep it</button><button class="btn sm" type="button" data-hm="keep-later">Not now</button><button class="btn sm" type="button" data-hm="keep-never">Don't ask again</button></span></span></div>`;
}

/* ---------------- Settings ---------------- */
function renderSettings() {
  const v = $('#view-settings'); if (!v) return;
  const profiles = hmProfiles.list(); const recs = hmWorkRecs(); const can = hmServerCan(); const keep = hmPrefs.get().saveWork === true;
  const total = recs.reduce((n, r) => n + r.size, 0);
  v.innerHTML = `
    <div class="section-head"><div><h2>Settings</h2><p class="lead">What this browser keeps for you. It never keeps a client secret, a token or a password.</p></div></div>
    <section class="set-card"><h3>Saved connections</h3>
      ${profiles.length ? `<div class="tablewrap"><table id="setProfiles"><thead><tr><th>Name</th><th>Control plane</th><th>Org</th><th>Client ID</th><th></th></tr></thead><tbody>${profiles.map((p) => `<tr data-id="${esc(p.id)}"><td><b>${esc(p.label)}</b>${p.side ? `<div class="muted">${p.side === 'source' ? 'US cloud' : 'Hyperforce region'}${p.imported ? ' · from a file' : ''}</div>` : p.imported ? '<div class="muted">from a file</div>' : ''}</td><td class="mono">${esc(p.baseUrl)}</td><td class="mono">${esc(p.orgId)}</td><td class="mono">${esc(p.adminClientId)}</td><td><button class="btn sm" type="button" data-hm="profile-delete">Delete</button></td></tr>`).join('')}</tbody></table></div>`
    : '<p class="muted">None yet. On the Connect page, fill in an org and choose Save next to its name field.</p>'}
    </section>
    <section class="set-card"><h3>Saved work</h3>
      ${can ? `<label class="opt"><input type="checkbox" id="keepWork" ${keep ? 'checked' : ''}><span>Keep my scan, ID map and last run in this browser<div class="hint">So you can restore them after the server forgets the session. They include names and user email addresses from your organization.</div></span></label>
        ${recs.length ? `<div class="tablewrap"><table id="setWork"><tbody>${recs.map((r) => `<tr class="saved-row" data-key="${esc(r.key)}"><td><b>${esc(hmDescribe(r))}</b><div class="muted">${r.kind === 'scan' ? `Org ${esc(r.orgs.source)}` : `${esc(r.orgs.source)} → ${esc(r.orgs.target)}`}</div></td><td>${esc(hmDate(r.savedAt))}</td><td>${esc(hmKb(r.size))}</td><td class="saved-actions"><button class="btn sm" type="button" data-hm="work-restore" ${hmMatches(r) ? '' : 'disabled'}>Restore</button><button class="btn sm" type="button" data-hm="work-delete">Delete</button></td></tr>`).join('')}</tbody></table></div><p class="muted">${esc(hmKb(total))} in this browser.${hmWork.persistent() ? '' : ' This browser does not offer storage that lasts: saved work is kept only until you close the page.'}</p>` : '<p class="muted">Nothing saved yet.</p>'}`
      : '<p class="muted">This server does not keep saved work (it is turned off, or this is a local copy that already keeps its ID map on disk).</p>'}
    </section>
    <section class="set-card"><h3>Project file</h3>
      <p class="muted">Your saved connections${can ? ' and saved work' : ''} in one file, to open on another computer that uses the same server. It holds no secrets or tokens${can ? ', but saved work includes names and user email addresses from your organization, so keep the file as private as the data' : ''}. Connections read from a file ask you to confirm their addresses before they are used.</p>
      <div class="row"><button class="btn" type="button" data-hm="export" ${profiles.length || recs.length ? '' : 'disabled'}>Export a project file</button>
        <label class="btn" for="importFile">Import a project file</label><input type="file" id="importFile" accept="application/json,.json" hidden></div>
    </section>
    <section class="set-card"><h3>Clear browser data</h3>
      <p class="muted">Removes saved connections, saved work and these choices from this browser. The theme stays.</p>
      <button class="btn" type="button" data-hm="clear-all">Clear browser data</button>
    </section>`;
}
async function hmClearAll() {
  hmLocal.remove(HM_PROFILES); hmLocal.remove(HM_PREFS);
  await hmWork.clear(); await hmLoadWork();
  // Say so if anything is still there, rather than report a clean browser
  if (hmWorkRecs().length || hmProfiles.list().length) throw new Error('This browser did not let everything be removed. Clear the site\'s data in the browser\'s own settings.');
}

/* ---------------- project file ---------------- */
async function hmExport() {
  const file = { format: 'hm-project', version: 1, exportedAt: Date.now(), origin: location.origin, profiles: hmProfiles.list(), work: hmWorkRecs().map((r) => r.envelope) };
  const blob = new Blob([JSON.stringify(file)], { type: 'application/json' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `hyperforce-migrator-project-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
/** Read a project file: profiles are merged, saved copies are kept as they are (the server checks them when they are restored). */
const hmReadText = (file) => (file.text ? file.text() : new Promise((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(r.result); r.onerror = () => reject(r.error); r.readAsText(file); }));
async function hmImport(file) {
  if (file.size > 60 * 1024 * 1024) throw new Error('That file is too large to be a project file.');
  let d; try { d = JSON.parse(await hmReadText(file)); } catch { throw new Error('That is not a project file (it is not valid JSON).'); }
  if (!d || d.format !== 'hm-project' || d.version !== 1) throw new Error('That is not a Hyperforce Migrator project file.');
  let p = 0; let w = 0;
  // A profile from a file is marked, and its addresses are cleaned (https only, no user name): the person confirms them before it is used
  for (const x of (Array.isArray(d.profiles) ? d.profiles : []).slice(0, 100)) if (hmProfiles.upsert({ ...x, id: hmId(), imported: true })) p++;
  for (const e of (Array.isArray(d.work) ? d.work : []).slice(0, 30)) if (hmShapeOk(e)) { await hmWork.put(hmRecord(e)); w++; }
  await hmLoadWork();
  return { profiles: p, work: w };
}

/* ---------------- wipe dialog ---------------- */
function hmOpenWipe() {
  const d = $('#wipeDialog'); const row = $('#wipeAlsoRow');
  row.hidden = !(hmProfiles.list().length || hmWorkRecs().length);
  $('#wipeAlso').checked = true; d.hidden = false; $('#wipeCancel').focus();
}
function hmCloseWipe() { $('#wipeDialog').hidden = true; $('#wipeSession').focus(); }

/* ---------------- events (delegated: no inline handlers) ---------------- */
document.addEventListener('click', async (e) => {
  const b = e.target.closest ? e.target.closest('[data-hm]') : null;
  if (!b || b.disabled) return;
  const act = b.dataset.hm; const side = b.closest('.profile-bar') ? b.closest('.profile-bar').dataset.side : null;
  try {
    if (act === 'profile-save') {
      const name = ($(`#${side}-profileName`).value || '').trim();
      if (!name) { toast('Give the connection a name first.'); return; }
      await saveForm(side); S.state = await api('GET', '/api/state');
      const c = S.state.config[side];
      const p = { label: name, side }; // no user name or email is kept with a connection
      for (const k of HM_FIELDS) p[k] = c[k] || '';
      hmProfiles.upsert(p); toast(`Saved “${name}”. The secret is not kept.`); renderConnect();
    } else if (act === 'profile-use') {
      const id = $(`#${side}-profile`).value; const p = hmProfiles.forSide(side).find((x) => x.id === id);
      if (!p) { toast('Choose a saved connection first.'); return; }
      // Where the sign-in goes (and the Connected App's client secret with it) is set by this connection: the person sees the addresses first
      const cur = S.state.config[side];
      const changes = (p.baseUrl && p.baseUrl !== cur.baseUrl) || (p.mavenBaseUrl && p.mavenBaseUrl !== cur.mavenBaseUrl);
      if ((p.imported || changes) && !confirm(`Use “${p.label}”?\n\nControl plane: ${p.baseUrl || '(unchanged)'}\nMaven: ${p.mavenBaseUrl || '(the default)'}\n\nWhen you sign in, your sign-in and the Connected App's client ID and secret are sent to these addresses. Only go on if you recognise them.${p.imported ? '\n\nThis connection came from a project file.' : ''}`)) return;
      const body = {}; for (const k of HM_FIELDS) if (k !== 'baseUrl' || p.baseUrl) body[k] = p[k]; // an address that did not pass the check is left out
      await api('PUT', `/api/config/${side}`, body); await reloadConnect(); toast(`Using “${p.label}”. Enter the client secret, then sign in.`);
    } else if (act === 'profile-delete') {
      hmProfiles.remove(b.closest('tr').dataset.id); renderSettings();
    } else if (act === 'work-restore') {
      const rec = hmWorkRecs().find((r) => r.key === b.closest('tr').dataset.key);
      if (rec) await hmRestore([rec]);
    } else if (act === 'work-delete') {
      await hmWork.del(b.closest('tr').dataset.key); await hmLoadWork(); rerenderHm();
    } else if (act === 'keep-yes') {
      hmPrefs.set({ saveWork: true }); S.hm.ask = false; await hmSave('scan'); if (hmServerCan()) { await hmSave('idmap'); } renderScan(); toast('This scan is kept in this browser.');
    } else if (act === 'keep-later') { S.hm.ask = false; renderScan(); } else if (act === 'keep-never') { hmPrefs.set({ saveWork: false }); S.hm.ask = false; renderScan(); } else if (act === 'export') await hmExport();
    else if (act === 'clear-all') { if (confirm('Remove saved connections, saved work and these choices from this browser?')) { await hmClearAll(); rerenderHm(); toast('Browser data cleared.'); } }
  } catch (err) { toast(err.message); }
});
document.addEventListener('change', async (e) => {
  if (e.target.id === 'keepWork') {
    hmPrefs.set({ saveWork: e.target.checked });
    if (e.target.checked) { await hmSave('scan'); await hmSave('idmap'); await hmSave('run'); }
    else if (hmWorkRecs().length && confirm('Also remove the copies already saved in this browser?')) { try { await hmWork.clear(); await hmLoadWork(); } catch (err) { toast(err.message); } } // stopping saving does not remove what is there unless asked
    renderSettings();
  } else if (e.target.id === 'importFile' && e.target.files && e.target.files[0]) {
    try { const r = await hmImport(e.target.files[0]); toast(`Imported ${r.profiles} connection${r.profiles === 1 ? '' : 's'} and ${r.work} saved cop${r.work === 1 ? 'y' : 'ies'}.`); } catch (err) { toast(err.message); }
    e.target.value = ''; rerenderHm();
  }
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && $('#wipeDialog') && !$('#wipeDialog').hidden) hmCloseWipe(); });
document.addEventListener('click', (e) => {
  if (e.target.id === 'wipeCancel' || e.target.id === 'wipeDialog') hmCloseWipe();
  if (e.target.id === 'wipeConfirm') hmDoWipe();
});
async function hmDoWipe() {
  const also = $('#wipeAlso').checked && !$('#wipeAlsoRow').hidden;
  try {
    await api('POST', '/api/session/wipe'); S.sessionEnded = 'This session was wiped.';
    if (also) await hmClearAll();
    S.reloadPage();
  } catch (err) { hmCloseWipe(); toast(err.message); }
}

/** Boot: read what the browser holds. Never blocks the page. */
async function hmBoot() { try { await hmLoadWork(); } catch { S.hm = S.hm || {}; S.hm.work = []; } }
