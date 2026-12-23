'use strict';
// What the browser keeps (ADR-006, Phase 3: public/mirror.js), end to end: the real page (jsdom) talks to the real hosted server
// (signing, restoring) and keeps its copies in a real IndexedDB implementation (fake-indexeddb). Demo mode only.
process.env.MOCK_LATENCY_MS = '0';
process.env.HM_MODE = 'hosted';
process.env.HM_TEST = '1';
process.env.PUBLIC_URL = 'https://hm.example.invalid';
process.env.HM_NEW_SESSIONS_PER_IP_HOUR = '50';
process.env.HM_MIRROR_KEY = require('crypto').randomBytes(24).toString('hex');
for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']) delete process.env[k];
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');
const { indexedDB } = require('fake-indexeddb');
const app = require('../server');
const { hostedBrowser } = require('./lib/hosted');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, label, ms = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { try { const v = await fn(); if (v) return v; } catch { /* retry */ } await sleep(40); }
  throw new Error(`timeout waiting for: ${label}`);
}
const cases = [];
const test = (name, fn) => cases.push([name, fn]);
const PUB = path.join(__dirname, '..', 'public');

(async () => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const registry = app.locals.registry;
  const browser = hostedBrowser(server.address().port); // one person's browser: the cookie jar survives a wiped session

  /** A page load: the real index.html and scripts in jsdom, its fetch going to the hosted server the way a browser behind the proxy would. */
  async function openPage() {
    const html = fs.readFileSync(path.join(PUB, 'index.html'), 'utf8').replace(/<link[^>]+fonts[^>]+>/g, '').replace('<script src="mirror.js"></script>', '').replace('<script src="app.js"></script>', '');
    const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://hm.example.invalid/', pretendToBeVisual: true });
    const w = dom.window;
    w.fetch = async (u, o = {}) => {
      const url = new URL(u, 'https://hm.example.invalid/');
      const r = await browser.raw(o.method || 'GET', url.pathname + url.search, o.body, { headers: o.headers || {} });
      return { ok: r.status < 400, status: r.status, headers: { get: (h) => r.headers[h.toLowerCase()] || null }, text: async () => r.text };
    };
    w.confirm = () => true; w.scrollTo = () => {}; w.indexedDB = indexedDB;
    w.reloaded = 0;
    for (const f of ['mirror.js', 'app.js']) vm.runInContext(fs.readFileSync(path.join(PUB, f), 'utf8'), dom.getInternalVMContext());
    w.eval('S.reloadPage = () => { window.reloaded++; }');
    const $ = (s) => w.document.querySelector(s); const $$ = (s) => [...w.document.querySelectorAll(s)];
    const click = (el) => el.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
    await until(() => $('#matrix details.cap') && w.eval('S.state'), 'the page boots');
    return { dom, w, $, $$, click, S: w.eval('S'), work: () => w.eval('hmWork.all()') };
  }
  const typeIn = (w, el, v) => { el.value = v; el.dispatchEvent(new w.Event('input', { bubbles: true })); };
  const allStored = (p) => JSON.stringify({ local: Object.fromEntries(Object.keys(p.w.localStorage).map((k) => [k, p.w.localStorage.getItem(k)])) });

  let p1; let typedSecret; let leakStrings = [];
  test('connections are saved by name with the client ID, never the secret, and used again later', async () => {
    p1 = await openPage(); typedSecret = crypto.randomBytes(16).toString('hex');
    assert.strictEqual(p1.S.state.hosted.idleMinutes, 120); assert.ok(p1.S.state.mirror.enabled, 'this server keeps saved work');
    p1.click(p1.$('#steps button[data-step="connect"]')); await until(() => p1.$('#source-adminClientId'), 'connect form');
    typeIn(p1.w, p1.$('#source-orgId'), 'ORG_ID_SOURCE'); typeIn(p1.w, p1.$('#source-adminClientId'), 'client-id-one'); typeIn(p1.w, p1.$('#source-adminClientSecret'), typedSecret);
    typeIn(p1.w, p1.$('#source-profileName'), 'Retail US'); p1.click(p1.$('[data-hm="profile-save"][type="button"]'));
    await until(() => JSON.parse(p1.w.localStorage.getItem('hm-profiles') || 'null'), 'a profile is stored');
    const saved = JSON.parse(p1.w.localStorage.getItem('hm-profiles')).items[0];
    assert.deepStrictEqual([saved.label, saved.orgId, saved.adminClientId], ['Retail US', 'ORG_ID_SOURCE', 'client-id-one']);
    assert.ok(!allStored(p1).includes(typedSecret), 'the client secret is not in the browser\'s storage'); assert.ok(!('adminClientSecret' in saved) && !('clientSecret' in saved));
    await until(() => p1.$('#source-profile'), 'the saved connection is offered');
    typeIn(p1.w, p1.$('#source-orgId'), 'ORG_ID_OTHER'); await p1.w.eval("saveForm('source')");
    p1.$('#source-profile').value = saved.id; p1.click(p1.$('[data-hm="profile-use"]'));
    await until(() => p1.S.state.config.source.orgId === 'ORG_ID_SOURCE' && p1.$('#source-orgId') && p1.$('#source-orgId').value === 'ORG_ID_SOURCE', 'the connection is applied');
    assert.strictEqual(p1.S.state.config.source.adminClientId, 'client-id-one'); assert.strictEqual(p1.S.state.config.source.hasAdminSecret, true, 'the secret typed earlier is still only on the server');
  });

  test('after the first scan the person is asked once; "Keep it" saves signed copies in the browser', async () => {
    await p1.w.eval("api('POST', '/api/demo', { on: true })"); await p1.w.eval('refresh()'); await p1.w.eval('S.state.hosted && 0');
    p1.click(p1.$('#steps button[data-step="scan"]')); await until(() => p1.$('#doScan'), 'scan view');
    assert.ok(!p1.$('#keepWorkPrompt'), 'no question before there is something to keep');
    p1.click(p1.$('#doScan')); await until(() => p1.$('#keepWorkPrompt'), 'the question after the scan');
    assert.ok(/email/.test(p1.$('#keepWorkPrompt').textContent), 'it says what is in the copy');
    assert.strictEqual((await p1.work()).length, 0, 'nothing is saved before the person says yes');
    p1.click(p1.$('[data-hm="keep-yes"]')); await until(async () => (await p1.work()).some((r) => r.kind === 'scan'), 'the scan is saved');
    assert.ok(!p1.$('#keepWorkPrompt'), 'and the question goes away'); assert.strictEqual(JSON.parse(p1.w.localStorage.getItem('hm-prefs')).saveWork, true);
    const rec = (await p1.work()).find((r) => r.kind === 'scan'); assert.strictEqual(rec.key, `scan|${rec.orgs.source}`); assert.ok(rec.envelope.sig && rec.envelope.deployment === 'https://hm.example.invalid');
  });

  test('a run saves the ID map and the run summary as it goes and at its end', async () => {
    const inv = await p1.w.eval("api('GET', '/api/inventory')"); const ids = inv.items.filter((i) => i.support !== 'advisory').map((i) => i.id);
    const { jobId } = await p1.w.eval(`api('POST', '/api/migrate', ${JSON.stringify({ ids, dryRun: false })})`);
    await p1.w.eval(`poll(${JSON.stringify(jobId)}, () => {})`);
    await until(async () => { const k = (await p1.work()).map((r) => r.kind); return k.includes('idmap') && k.includes('run'); }, 'the ID map and the run are saved');
    const recs = await p1.work(); assert.deepStrictEqual(recs.map((r) => r.kind).sort(), ['idmap', 'run', 'scan']);
    assert.ok(recs.find((r) => r.kind === 'idmap').envelope.data.bg && Object.keys(recs.find((r) => r.kind === 'idmap').envelope.data.bg).length > 0);
    const ws = [...registry.byId.values()][0];
    leakStrings = [ws.config.source.adminClientSecret, ws.config.target.adminClientSecret, ws.admin.source._access, ws.admin.source._refresh, ws.admin.target._access, ws.admin.target._refresh, typedSecret].filter((s) => typeof s === 'string' && s.length >= 8);
    assert.ok(leakStrings.length >= 5);
  });

  test('Settings lists what is kept, exports it as a project file and reads one back', async () => {
    p1.click(p1.$('#steps button[data-step="settings"]')); await until(() => p1.$('#setWork') && p1.$('#setProfiles'), 'settings');
    assert.strictEqual(p1.$$('#setWork .saved-row').length, 3); assert.ok(/Retail US/.test(p1.$('#setProfiles').textContent));
    let blob = null; const downloads = [];
    p1.w.URL.createObjectURL = (b) => { blob = b; return 'blob:test'; }; p1.w.URL.revokeObjectURL = () => {};
    p1.w.HTMLAnchorElement.prototype.click = function () { downloads.push(this.download); };
    p1.click(p1.$('[data-hm="export"]')); await until(() => blob, 'a file is made');
    assert.ok(/^hyperforce-migrator-project-\d{4}-\d{2}-\d{2}\.json$/.test(downloads[0]));
    const text = await new Promise((res) => { const r = new p1.w.FileReader(); r.onload = () => res(r.result); r.readAsText(blob); }); const file = JSON.parse(text);
    assert.strictEqual(file.format, 'hm-project'); assert.strictEqual(file.profiles.length, 1); assert.strictEqual(file.work.length, 3);
    for (const s of leakStrings) assert.ok(!text.includes(s), 'the project file holds no secret or token');
    // clear everything, then read the file back
    p1.click(p1.$('[data-hm="clear-all"]')); await until(async () => (await p1.work()).length === 0 && !p1.w.localStorage.getItem('hm-profiles'), 'browser data cleared');
    await until(() => /None yet/.test(p1.$('#view-settings').textContent), 'Settings shows it is empty');
    const input = p1.$('#importFile'); Object.defineProperty(input, 'files', { configurable: true, value: [new p1.w.File([text], 'p.json', { type: 'application/json' })] });
    input.dispatchEvent(new p1.w.Event('change', { bubbles: true }));
    await until(async () => (await p1.work()).length === 3 && JSON.parse(p1.w.localStorage.getItem('hm-profiles') || 'null'), 'the file is read back');
    assert.strictEqual(JSON.parse(p1.w.localStorage.getItem('hm-profiles')).items[0].label, 'Retail US');
    const bad = (body) => { const el = p1.$('#importFile'); /* Settings was drawn again after the import: use the current input */ Object.defineProperty(el, 'files', { configurable: true, value: [new p1.w.File([body], 'x.json')] }); el.dispatchEvent(new p1.w.Event('change', { bubbles: true })); };
    bad('not json'); await until(() => /not valid JSON/.test(p1.$('#toast').textContent), 'a clear message for a bad file');
    bad(JSON.stringify({ format: 'other', version: 1 })); await until(() => /not a Hyperforce Migrator project file/.test(p1.$('#toast').textContent), 'and for another kind of file');
    assert.strictEqual((await p1.work()).length, 3, 'a bad file changes nothing');
  });

  test('wiping keeps the browser\'s copies unless asked, and "also remove" clears them', async () => {
    p1.click(p1.$('#wipeSession')); assert.ok(!p1.$('#wipeDialog').hidden); assert.ok(!p1.$('#wipeAlsoRow').hidden && p1.$('#wipeAlso').checked, 'the choice is offered, and starts ticked');
    p1.$('#wipeAlso').checked = false; p1.click(p1.$('#wipeConfirm'));
    await until(() => p1.w.reloaded === 1, 'the session is wiped and the page reloads'); assert.strictEqual((await p1.work()).length, 3, 'copies kept when not asked');
    assert.ok(!browser.sid, 'the server cleared the cookie');
  });

  test('a new session: connect the same organizations, restore, and carry on from the saved scan', async () => {
    const p2 = await openPage(); assert.strictEqual(p2.S.state.inventory, null, 'the server remembers nothing');
    assert.strictEqual(p2.S.hm.work.length, 3, 'the browser still has its copies');
    await p2.w.eval("api('POST', '/api/demo', { on: true })"); await p2.w.eval('reloadConnect()'); p2.click(p2.$('#steps button[data-step="connect"]'));
    await until(() => p2.$('#savedWork'), 'the saved work is offered on Connect');
    const rows = p2.$$('#savedWork .saved-row'); assert.strictEqual(rows.length, 3); assert.ok(rows.every((r) => !r.querySelector('[data-hm="work-restore"]').disabled), 'restorable: these are the same organizations');
    for (const [kind, said] of [['scan', 'Restored: scan'], ['idmap', 'Restored: ID map'], ['run', 'Restored: run summary']]) {
      const row = p2.$$('#savedWork .saved-row').find((r) => r.dataset.key.startsWith(kind)); p2.click(row.querySelector('[data-hm="work-restore"]'));
      await until(() => p2.$('#toast').textContent.trim() === said, `${kind} restored`); // each message is different, so each restore is really waited for
    }
    assert.ok(p2.S.inv && p2.S.inv.items.length > 50, 'the scan is back'); assert.ok(p2.S.state.idmap.bg > 0, 'and the ID map'); assert.ok(p2.S.state.mirror.run, 'and the run summary');
    assert.ok(!p2.$('#steps button[data-step="select"]').disabled, 'Select is available without scanning again');
    const ids = p2.S.inv.items.filter((i) => i.support !== 'advisory').slice(0, 20).map((i) => i.id);
    const plan = await p2.w.eval(`api('POST', '/api/plan', ${JSON.stringify({ ids })})`); assert.ok(plan.total >= 20, 'planning works from the restored scan');
    // restoring again asks before replacing what the session already has
    p2.w.confirm = (m) => { p2.asked = m; return false; }; const scanRow = p2.$$('#savedWork .saved-row').find((r) => r.dataset.key.startsWith('scan'));
    p2.click(scanRow.querySelector('[data-hm="work-restore"]')); await until(() => p2.asked, 'asked before replacing'); assert.ok(/Replace/.test(p2.asked));
    // a copy for other organizations is shown but can't be restored
    p2.S.state.config.source.orgId = 'ORG_ID_ELSEWHERE'; p2.w.eval('renderConnect()');
    assert.ok(p2.$$('#savedWork .saved-row').every((r) => r.querySelector('[data-hm="work-restore"]').disabled), 'not offered for other organizations');
    // wiping with the box ticked clears the browser too
    p2.click(p2.$('#wipeSession')); assert.ok(p2.$('#wipeAlso').checked); p2.click(p2.$('#wipeConfirm'));
    await until(async () => p2.w.reloaded === 1 && (await p2.work()).length === 0 && !p2.w.localStorage.getItem('hm-profiles'), 'the browser\'s data is gone too');
  });

  test('nothing the browser kept holds a secret or a token', async () => {
    const p3 = await openPage();
    await p3.w.eval("api('POST', '/api/demo', { on: true })"); p3.w.eval("hmPrefs.set({ saveWork: true })"); await p3.w.eval('refresh()');
    await p3.w.eval("api('POST', '/api/inventory')").then((r) => p3.w.eval(`poll(${JSON.stringify(r.jobId)}, () => {})`));
    await p3.w.eval("hmSave('scan')"); await p3.w.eval("hmSave('idmap')");
    const recs = await p3.work(); assert.ok(recs.length >= 1);
    const ws = [...registry.byId.values()].find((w) => w.admin.target._access);
    const secrets = [ws.config.source.adminClientSecret, ws.config.target.adminClientSecret, ws.admin.source._access, ws.admin.source._refresh, ws.admin.target._access, ws.admin.target._refresh].filter((s) => typeof s === 'string' && s.length >= 8);
    assert.ok(secrets.length >= 4);
    const everything = JSON.stringify([recs, allStored(p3)]);
    for (const s of [...secrets, ...leakStrings]) assert.ok(!everything.includes(s), 'no registered secret, token or typed client secret is in localStorage or IndexedDB');
    assert.ok(!/__Host-hm_sid/.test(everything) && !everything.includes(browser.sid || '#'), 'and no session id');
  });

  test('a connection from a project file is cleaned, marked, and its addresses confirmed before it is used', async () => {
    const p = await openPage(); await p.w.eval("api('POST', '/api/demo', { on: false })"); await p.w.eval('refresh()'); // the session is shared with the tests before: not in demo mode here
    const unsafe = { format: 'hm-project', version: 1, work: [], profiles: [
      { label: 'Plain http', side: 'source', baseUrl: 'http://evil.example.invalid', orgId: 'O1' },
      { label: 'With a login', side: 'source', baseUrl: 'https://user:pw@evil.example.invalid', orgId: 'O2' },
      { label: 'Elsewhere', side: 'source', baseUrl: 'https://eu2.anypoint.mulesoft.com/some/path?x=1', mavenBaseUrl: 'https://maven.eu2.anypoint.mulesoft.com/x', orgId: 'O3', adminClientId: 'c3', lastUser: { username: 'someone@example.invalid' } },
      { label: 'For the target', side: 'target', baseUrl: 'https://eu1.anypoint.mulesoft.com', orgId: 'O4' }] };
    p.click(p.$('#steps button[data-step="settings"]')); await until(() => p.$('#importFile'), 'settings');
    Object.defineProperty(p.$('#importFile'), 'files', { configurable: true, value: [new p.w.File([JSON.stringify(unsafe)], 'p.json')] }); p.$('#importFile').dispatchEvent(new p.w.Event('change', { bubbles: true }));
    await until(() => p.w.localStorage.getItem('hm-profiles'), 'imported');
    const stored = JSON.parse(p.w.localStorage.getItem('hm-profiles')).items; const by = (l) => stored.find((x) => x.label === l);
    assert.strictEqual(by('Plain http').baseUrl, '', 'a plain-http address is dropped'); assert.strictEqual(by('With a login').baseUrl, '', 'an address with a user name is dropped');
    assert.strictEqual(by('Elsewhere').baseUrl, 'https://eu2.anypoint.mulesoft.com', 'an address is kept as its origin only'); assert.strictEqual(by('Elsewhere').mavenBaseUrl, 'https://maven.eu2.anypoint.mulesoft.com');
    assert.ok(stored.every((x) => x.imported === true) && !JSON.stringify(stored).includes('someone@example.invalid'), 'marked as imported, and no user name or email is kept');
    // using one asks first, and shows where the sign-in would go
    p.click(p.$('#steps button[data-step="connect"]')); await until(() => p.$('#source-profile'), 'connect');
    const pick = p.$$('#source-profile option').find((o) => /Elsewhere/.test(o.textContent)); assert.ok(/from a file/.test(pick.textContent), 'the list says it came from a file');
    p.$('#source-profile').value = pick.value; let asked = ''; p.w.confirm = (m) => { asked = m; return false; };
    const before = p.S.state.config.source.baseUrl; p.click(p.$('[data-hm="profile-use"]'));
    await until(() => asked, 'the person is asked').catch((e) => { throw new Error(`${e.message} (the page said: ${p.$('#toast').textContent})`); }); assert.ok(/https:\/\/eu2\.anypoint\.mulesoft\.com/.test(asked) && /maven\.eu2\.anypoint\.mulesoft\.com/.test(asked) && /client ID and secret/.test(asked) && /project file/.test(asked));
    await sleep(150); assert.strictEqual((await p.w.eval("api('GET', '/api/state')")).config.source.baseUrl, before, 'declined: nothing was applied');
    assert.ok(!p.$$('#source-profile option').some((o) => /For the target/.test(o.textContent)), 'a target connection is not offered for the source');
    p.w.confirm = () => true; p.click(p.$('[data-hm="profile-use"]'));
    await until(async () => (await p.w.eval("api('GET', '/api/state')")).config.source.baseUrl === 'https://eu2.anypoint.mulesoft.com', 'accepted: it is applied');
    // (the server of a hosted deployment still refuses an address that is not on its list)
    const refused = await p.w.eval("api('PUT', '/api/config/source', { baseUrl: 'https://evil.example.invalid' }).then(() => 'accepted', (e) => e.message)");
    assert.ok(/control planes/.test(refused), `the server's own list still applies: ${refused}`);
  });

  test('saving never replaces better work with worse, and a damaged entry cannot break a page', async () => {
    const p = await openPage(); await p.w.eval("api('POST', '/api/demo', { on: true })"); p.w.eval("hmPrefs.set({ saveWork: true })"); await p.w.eval('refresh()');
    const inv = await p.w.eval("api('POST', '/api/inventory')").then((r) => p.w.eval(`poll(${JSON.stringify(r.jobId)}, () => {})`).then(() => p.w.eval("api('GET', '/api/inventory')")));
    const ids = inv.items.filter((i) => i.support !== 'advisory').map((i) => i.id);
    const real = await p.w.eval(`api('POST', '/api/migrate', ${JSON.stringify({ ids, dryRun: false })})`); await p.w.eval(`poll(${JSON.stringify(real.jobId)}, () => {})`);
    await until(async () => (await p.work()).some((r) => r.kind === 'run'), 'the real run is saved');
    const runOf = async () => (await p.work()).find((r) => r.kind === 'run').envelope.data;
    assert.strictEqual((await runOf()).dryRun, false);
    const dry = await p.w.eval(`api('POST', '/api/migrate', ${JSON.stringify({ ids: ids.slice(0, 3), dryRun: true })})`); await p.w.eval(`poll(${JSON.stringify(dry.jobId)}, () => {})`); await sleep(400);
    assert.strictEqual((await runOf()).dryRun, false, 'a dry run does not replace the saved summary of a real run');
    // an emptier ID map (a fresh session that restored only the scan) does not replace a full one
    const full = (await p.work()).find((r) => r.kind === 'idmap'); const entries = (r) => Object.values(r.envelope.data).reduce((n, m) => n + Object.keys(m).length, 0); assert.ok(entries(full) > 0);
    await p.w.eval("api('POST', '/api/idmap/reset')"); // the session's map is now empty, as after a restart where only the scan was restored
    await p.w.eval("hmSave('idmap')"); assert.ok(entries((await p.work()).find((r) => r.kind === 'idmap')) >= entries(full));
    // a damaged or foreign entry is ignored rather than breaking the page
    await p.w.eval("hmWork.put({ key: 'scan|junk', kind: 'scan', orgs: { source: 'x' }, savedAt: 1, size: 5, envelope: { kind: 'scan', sig: 's', orgs: { source: 'x' }, data: {} } })");
    await p.w.eval("hmWork.put({ key: 'idmap|junk', kind: 'idmap', orgs: { source: 'x', target: 'y' }, savedAt: 1, size: 5, envelope: { kind: 'idmap', sig: 's', orgs: { source: 'x', target: 'y' }, data: { bg: 7 } } })");
    await p.w.eval('hmLoadWork()'); assert.ok(!p.S.hm.work.some((r) => /junk/.test(r.key)), 'it is not listed');
    p.click(p.$('#steps button[data-step="settings"]')); await until(() => p.$('#setWork'), 'settings still draws'); p.click(p.$('#steps button[data-step="connect"]')); await until(() => p.$('#savedWork'), 'and so does Connect');
    // unticking asks whether to remove what is saved, and clearing says so when it fails
    p.click(p.$('#steps button[data-step="settings"]')); await until(() => p.$('#keepWork'), 'settings'); let asked = ''; p.w.confirm = (m) => { asked = m; return false; };
    p.$('#keepWork').checked = false; p.$('#keepWork').dispatchEvent(new p.w.Event('change', { bubbles: true })); await until(() => asked, 'asked');
    assert.ok(/remove the copies/.test(asked)); assert.ok((await p.work()).length > 0, 'declined: they stay'); assert.strictEqual(JSON.parse(p.w.localStorage.getItem('hm-prefs')).saveWork, false);
    p.w.confirm = () => true; p.w.eval("hmWork.clear = async () => { throw new Error('This browser refused to clear its storage.'); }");
    p.click(p.$('[data-hm="clear-all"]')); await until(() => /refused to clear/.test(p.$('#toast').textContent), 'a failed clear is reported, not hidden');
    assert.ok(!/Browser data cleared/.test(p.$('#toast').textContent));
  });

  console.log('SAVED WORK  What the browser keeps, end to end');
  let failed = 0;
  for (const [name, fn] of cases) {
    try { await fn(); console.log(`  ok    ${name}`); } catch (e) { failed++; console.log(`  FAIL  ${name}\n        ${String(e.message).split('\n')[0]}`); if (process.env.VERBOSE) console.log(e.stack); }
  }
  server.close();
  if (failed) { console.log('SAVED WORK FAILED'); process.exit(1); }
  console.log('Saved-work checks passed ✔');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
