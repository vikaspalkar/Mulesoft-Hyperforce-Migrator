'use strict';
// Drives the real front end (public/index.html + app.js) in jsdom against the live server in demo mode.
process.env.MOCK_LATENCY_MS = '0';
process.env.HM_NET_PROBE_MS = '150'; process.env.HM_NET_RETRY_MS = '5'; // a lost connection is checked often, and retried quickly, in this test
process.env.MOCK_DEMO_USER = 'integration.lead'; // the demo signs in a user who is not an organization administrator (PR-012 pause)
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const app = require('../server');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, label, ms = 10000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { try { const v = fn(); if (v) return v; } catch { /* retry */ } await sleep(40); }
  throw new Error('timeout waiting for: ' + label);
}

(async () => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8').replace(/<link[^>]+fonts[^>]+>/g, '').replace('<script src="mirror.js"></script>', '').replace('<script src="app.js"></script>', '');
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: base + '/', pretendToBeVisual: true });
  const w = dom.window;
  w.fetch = (u, o) => fetch(new URL(u, base), o);
  w.confirm = () => true;
  w.scrollTo = () => {};
  w.indexedDB = require('fake-indexeddb').indexedDB; // jsdom has none: the saved-work code runs against a faithful fake
  // Run the page's scripts in its context, in the order the page loads them, as a browser does, so their top-level const (S) is a global the test can read
  for (const f of ['mirror.js', 'app.js']) require('vm').runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8'), dom.getInternalVMContext());
  const $ = (s, el = w.document) => el.querySelector(s);
  const $$ = (s, el = w.document) => [...el.querySelectorAll(s)];
  const click = (el) => el.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  // The page's words, without the lists the regions come from (lib/regions.js is the one place a region is named, and the dropdown the one place it is shown)
  const prose = () => { const c = w.document.body.cloneNode(true); c.querySelectorAll('select').forEach((x) => x.remove()); return c.textContent; };
  const type = (el, v) => { el.value = v; el.dispatchEvent(new w.Event('input', { bubbles: true })); };
  const step = (m) => console.log('•', m);

  // ---- overview
  await until(() => $$('#matrix details.cap').length, 'capability matrix');
  const caps = require('../lib/capabilities').CAPABILITIES;
  assert.strictEqual($$('#matrix details.cap').length, caps.length);
  assert.ok($('.hero h1').textContent.includes('Hyperforce region'));
  assert.strictEqual($$('.limit').length, require('../lib/capabilities').LIMITATIONS.length);
  step(`overview: hero, ${caps.length} capabilities in matrix, ${$$('.limit').length} limitations`);
  const sum = require('../lib/capabilities').SUMMARY;
  assert.strictEqual($$('.g-auto li').length, sum.automated.length); assert.strictEqual($$('.g-hand li').length, sum.manual.length);
  assert.strictEqual($$('.how li').length, 6);
  step(`at a glance: ${sum.automated.length} automated, ${sum.manual.length} manual; 6-step how-it-works`);
  const capsMod = require('../lib/capabilities');
  assert.strictEqual($$('#sequence .seq-steps li').length, capsMod.SEQUENCE.steps.length);
  assert.strictEqual($$('#sequence .seq-par li').length, capsMod.SEQUENCE.parallel.length);
  assert.strictEqual($$('#recommendations tbody tr').length, capsMod.RECOMMENDATIONS.length);
  const routes = [...new Set($$('#recommendations .route-pill').map((x) => x.textContent))];
  step(`sequence: ${$$('#sequence .seq-steps li').length} steps + ${$$('#sequence .seq-par li').length} parallel tracks; recommendations: ${$$('#recommendations tbody tr').length} rows across ${routes.join(', ')}`);
  // The 15 steps are boxes of one size: each text stays short, and the grid gives every row the same height
  assert.ok(capsMod.SEQUENCE.steps.every((st) => st.text.length <= 90), 'step texts stay short: ' + capsMod.SEQUENCE.steps.filter((st) => st.text.length > 90).map((st) => `${st.title} (${st.text.length})`).join(', '));
  assert.ok(/\.seq-steps \{[^}]*grid-auto-rows: 1fr/.test(fs.readFileSync(path.join(__dirname, '..', 'public', 'styles.css'), 'utf8')), 'the steps grid has equal rows');
  const sentence = (t) => `${stepOf(t).querySelector('p').textContent}`;
  const stepOf = (title) => $$('#sequence .seq-steps li').find((li) => li.querySelector('.st-h b').textContent === title);
  assert.ok(/users invited into teams/.test(sentence('Identity and access')) && /You: /.test(sentence('Identity and access')), 'Identity and access: what the utility does, then what you do');
  assert.ok(/client apps, contracts/.test(sentence('API Manager')) && /You: /.test(sentence('API Manager')), 'API Manager: what the utility does, then what you do');
  const order = $$('#sequence .seq-steps li b').map((b) => b.textContent);
  assert.ok(order.indexOf('Org structure') < order.indexOf('Identity and access') && order.indexOf('Exchange') < order.indexOf('API Manager') && order.indexOf('API Manager') < order.indexOf('Runtimes') && order.indexOf('Runtimes') < order.indexOf('Cutover per wave'));
  const first = $('#matrix details.cap'); first.open = true;
  assert.ok(/What is scanned/.test(first.textContent) && /What you do by hand/.test(first.textContent) && /Watch out for/.test(first.textContent));
  click($('.level[data-level="auto"]'));
  await until(() => $$('#matrix details.cap').length === caps.filter((c) => c.level === 'auto').length, 'level filter');
  click($('.level[data-level="auto"]'));
  type($('#capQ'), 'AS2');
  await until(() => $$('#matrix details.cap').length === 1, 'search narrows');
  step('matrix filter by level and search work: "AS2" → ' + $('#matrix .cap .t').textContent);
  const bodyText = prose();
  assert.ok(!/India/.test(bodyText), 'no region name in the page text (only in the region list)');
  assert.ok($('#steps button[data-step="scan"]').disabled, 'scan locked before connecting');
  assert.ok(/Connect the source org .* first: the scan needs only the source/.test($('#steps button[data-step="scan"]').title), 'and the step says why');

  // ---- How to use: the README sections, straight after Overview in the Workspace group
  const navBtns = $$('#steps button[data-step]').map((b) => b.dataset.step);
  assert.strictEqual(navBtns[0], 'overview'); assert.strictEqual(navBtns[1], 'readme', 'How to use follows Overview');
  assert.strictEqual($('#steps button[data-step="readme"] span').textContent, 'How to use');
  assert.ok(!$('#steps button[data-step="readme"]').disabled, 'How to use is available before connecting');
  click($('#steps button[data-step="readme"]'));
  await until(() => !$('#view-readme').hidden && $$('#view-readme .howto-sec').length, 'how-to sections');
  assert.ok($('#view-overview').hidden && /How to use/.test($('#view-readme h2').textContent));
  const howtoMod = require('../lib/howto');
  assert.deepStrictEqual($$('#view-readme .howto-sec').map((s) => s.querySelector('h3, h4').textContent), howtoMod.sections().map((s) => s.title), 'every README section is on the page, in order');
  assert.strictEqual($$('#view-readme .howto-toc a').length, $$('#view-readme .howto-sec').length, 'a contents link per section');
  assert.ok($$('#view-readme .howto-toc a').every((a) => $(a.getAttribute('href')) && $(a.getAttribute('href')).classList.contains('howto-sec')), 'each contents link points at its section');
  assert.ok($$('#view-readme table').length >= 2 && $$('#view-readme ol').length >= 2 && $$('#view-readme ol ul').length >= 1, 'tables, numbered and nested lists render');
  const howtoText = $('#view-readme').textContent;
  assert.ok(!/full matrix lives/i.test(howtoText) && !/Service credential mode/.test($$('#view-readme .howto-sec h3, #view-readme .howto-sec h4').map((h) => h.textContent).join('|')), 'the dropped line and section are absent');
  assert.ok(!$('#view-readme script') && !$('#view-readme [onclick], #view-readme [onerror]'), 'no script or inline handler in the page');
  assert.ok(!/India/.test(howtoText), 'no region name in the how-to page');
  const step3 = $$('#view-readme .howto-sec li').find((li) => /^Redirect URI:/.test(li.textContent));
  assert.ok(step3, 'the Connected App steps have a Redirect URI step');
  assert.deepStrictEqual([...step3.querySelectorAll('ul code')].map((c) => c.textContent.replace(/^https?:\/\/[^/]+/, '')), ['/oauth/callback/source', '/oauth/callback/target'], 'step 3 lists the exact redirect URI of each side');
  assert.ok(!/<port>/.test(step3.textContent) && step3.closest('#howto-create-the-connected-app-that-acts-on-behalf-of-a-user-in-each-org'), 'in place of the general wording, inside the Connected App section');
  assert.ok(!$('#howtoUris') && !/cloudhub\.io/i.test($('#view-readme').textContent), 'no separate box, and no deployment address comes from the repository');
  assert.ok(!/What is automated and what is manual/.test($('#view-readme').textContent) && !/Why a Connected App at all|Checks on every sign-in/.test($('#view-readme').textContent), 'the Overview already covers what is automated; the long sign-in notes are not on this page');
  step(`how to use: ${$$('#view-readme .howto-sec').length} README sections, ${$$('#view-readme table').length} tables`);
  click($('#steps button[data-step="overview"]'));
  await until(() => !$('#view-overview').hidden && $('#view-readme').hidden, 'back to overview');

  // ---- Hosted mode in the page. This server is a local one, so the page is told it is hosted and the server is stubbed where needed.
  const S = w.eval('S'); const realFetch = w.fetch; const realApi = w.api;
  assert.ok($('#wipeSession').hidden && $('#sessionNote').hidden && $('#sessionBanner').hidden, 'a local copy shows no wipe button and no session banner');
  const sentTo = []; w.fetch = (u, o) => { sentTo.push({ u: String(u), o }); return realFetch(u, o); };
  await w.api('GET', '/api/capabilities'); await w.api('POST', '/api/idmap/reset');
  assert.ok(sentTo.length === 2 && sentTo.every((x) => x.o.headers['X-HM-Request'] === '1'), 'every call carries the header a hosted server needs for writes');
  w.fetch = realFetch;
  S.state.hosted = { idleMinutes: 120, maxHours: 12, maxJarMb: 100, expiresAt: Date.now() + 3600000 };
  w.eval('renderRoute()');
  assert.ok(!$('#wipeSession').hidden && /120 minutes/.test($('#sessionNote').textContent), 'hosted: the wipe button and how long a session lasts');
  assert.ok(!/restarts at least once a day/.test($('#sessionNote').textContent), 'early in the server\'s day, no restart warning');
  S.state.hosted.uptimeHours = 22; w.eval('renderRoute()');
  assert.ok(/up 22 hours and restarts at least once a day/.test($('#sessionNote').textContent), 'late in the day, a note that the server restarts daily');
  S.state.hosted.uptimeHours = 0; w.eval('renderRoute()');
  click($('#steps button[data-step="connect"]')); await until(() => !$('#view-connect').hidden && $('.org-form'), 'connect view');
  assert.ok($$('.auth-mode').length === 2 && $$('.auth-mode').every((e) => e.hidden), 'hosted: no service-credential choice');
  assert.ok($$('details.adv').filter((d) => /Sign-in options/.test(d.textContent)).every((d) => d.hidden), 'hosted: no PKCE or password options');
  assert.ok(!$$('.admin-methods label').some((l) => /Username and password/.test(l.textContent) && !l.hidden), 'hosted: no username and password sign-in');
  let reloaded = 0; const wipes = []; S.reloadPage = () => { reloaded++; };
  w.api = async (m, u) => { wipes.push(`${m} ${u}`); return { ok: true }; };
  click($('#wipeSession')); assert.ok(!$('#wipeDialog').hidden, 'the wipe button asks first');
  assert.ok($('#wipeAlsoRow').hidden, 'and offers to clear browser data only when the browser holds some');
  click($('#wipeCancel')); assert.ok($('#wipeDialog').hidden && wipes.length === 0, 'cancel changes nothing');
  click($('#wipeSession')); click($('#wipeConfirm')); await until(() => reloaded === 1, 'page reloads after the wipe');
  assert.deepStrictEqual(wipes, ['POST /api/session/wipe'], 'the wipe asks the server to end the session');
  S.sessionEnded = null; w.api = realApi;
  let asked = 0;
  w.fetch = async () => { asked++; return { ok: false, status: 401, text: async () => JSON.stringify({ error: 'Your session ended after 120 minutes without activity.', code: 'session-ended', reason: 'idle' }) }; };
  await w.api('GET', '/api/inventory').then(() => assert.fail('should have been refused'), (e) => assert.ok(/120 minutes/.test(e.message)));
  assert.ok(!$('#sessionBanner').hidden && /120 minutes/.test($('#sessionBannerText').textContent), 'an ended session is announced');
  await w.api('GET', '/api/inventory').then(() => assert.fail('should have been refused'), () => {});
  assert.strictEqual(asked, 1, 'and nothing more is asked of a server that has forgotten the session');
  click($('#sessionNew')); assert.strictEqual(reloaded, 2, 'the banner offers a new session');
  w.fetch = realFetch; S.sessionEnded = null; $('#sessionBanner').hidden = true; S.state.hosted = null; w.eval('renderRoute()');
  assert.ok($('#wipeSession').hidden, 'back to a local copy');
  step('hosted page: header on every call, no service/PKCE/password choices, wipe button, ended-session banner');

  // ---- Settings on a local copy: connections and the project file, but nothing of the server's state (it keeps its own ID map on disk)
  const navAll = $$('#steps button[data-step]').map((b) => b.dataset.step);
  assert.deepStrictEqual(navAll.slice(0, 3), ['overview', 'readme', 'settings'], 'Settings is in the Workspace group, after How to use');
  assert.ok(!$('#steps button[data-step="settings"]').disabled, 'Settings is available before connecting');
  click($('#steps button[data-step="settings"]')); await until(() => !$('#view-settings').hidden && $('#view-settings h2'), 'settings view');
  assert.ok(/Saved connections/.test($('#view-settings').textContent) && /Project file/.test($('#view-settings').textContent) && /Clear browser data/.test($('#view-settings').textContent));
  assert.ok(/does not keep saved work/.test($('#view-settings').textContent) && !$('#keepWork'), 'a local copy offers no saved work');
  click($('#steps button[data-step="connect"]')); await until(() => $('.profile-bar') && !$('#savedWork'), 'connect view');
  assert.strictEqual($$('.profile-bar').length, 2, 'each org can save its connection');
  // The page says in what order to connect: source, scan, then the Hyperforce region
  const order3 = $$('#connectOrder li').map((li) => li.textContent);
  assert.ok(order3.length === 3 && /^Connect the source org/.test(order3[0]) && /^Scan it/.test(order3[1]) && /^Then connect the Hyperforce region org/.test(order3[2]), `connect in order: ${order3.join(' | ')}`);
  assert.ok(/offline_access/.test($('#connectOrder').textContent), 'and a sign-in lasts about an hour without offline_access');
  // The control plane comes from a list (lib/regions.js), with Other / custom for anything not in it
  const labels = (side) => [...$(`#${side}-region`).options].map((o) => o.textContent);
  assert.deepStrictEqual(labels('source'), ['Choose a cloud…', 'US cloud', 'EU cloud', 'Other / custom URL']);
  assert.deepStrictEqual(labels('target'), ['Choose a region…', 'Canada', 'United Kingdom', 'Japan', 'India', 'Australia', 'Government Cloud Plus', 'Other / custom URL']);
  assert.ok($('#source-region').value === 'us' && $('#source-baseUrl').readOnly, 'the source is preset to the US cloud, and its address is filled in from the list');
  assert.ok($('#target-region').value === '' && $('#target-baseUrl').readOnly && $('#target-baseUrl').value === '', 'the Hyperforce region is chosen by the person: nothing is guessed');
  const choose = (side, v) => { const el = $(`#${side}-region`); el.value = v; el.dispatchEvent(new w.Event('change', { bubbles: true })); };
  const reload = async () => { S.state = await w.eval("api('GET', '/api/state')"); w.eval('renderConnect()'); };
  choose('target', 'in'); assert.ok($('#target-baseUrl').value === 'https://in1.platform.mulesoft.com' && $('#target-baseUrl').readOnly);
  choose('target', 'gb'); assert.strictEqual($('#target-baseUrl').value, 'https://gb1.platform.mulesoft.com', 'the United Kingdom host is gb1, not uk');
  choose('target', 'other'); assert.ok(!$('#target-baseUrl').readOnly && $('#target-baseUrl').value === '', 'Other / custom lets the person type any control plane URL');
  type($('#target-baseUrl'), 'https://xx1.platform.example.invalid'); await w.eval("saveForm('target')"); await reload();
  assert.ok($('#target-region').value === 'other' && $('#target-baseUrl').value === 'https://xx1.platform.example.invalid' && !$('#target-baseUrl').readOnly, 'a URL that is not in the list comes back as Other / custom');
  choose('target', 'ca'); await w.eval("saveForm('target')"); await reload();
  assert.ok($('#target-region').value === 'ca' && $('#target-baseUrl').readOnly, 'a listed URL comes back as its region');
  choose('target', ''); await w.eval("saveForm('target')"); await reload();
  step('connect: control planes come from a list with Other / custom; the address is filled in from it');

  // "Paste an access token" saves the form first: the server signs in against the URL it has stored, so a URL typed but never saved was an empty one
  // ("Refusing to send credentials over a URL that isn't https: /accounts/api/me")
  {
    const calls = []; const keep = w.api;
    w.api = (m, u, b) => { calls.push(`${m} ${u}`); return m === 'GET' ? keep(m, u, b) : Promise.resolve({}); };
    try {
      choose('target', 'in'); type($('#target-adminBearer'), 'a-pasted-token-value');
      await w.eval("adminAction('target', 'admin-bearer')");
      const iPut = calls.indexOf('PUT /api/config/target'); const iPost = calls.indexOf('POST /api/auth/target/bearer');
      assert.ok(iPut >= 0 && iPost > iPut, `the form is saved, then the token is sent: ${calls.join(' | ')}`);
      assert.strictEqual($('#target-adminBearer') ? $('#target-adminBearer').value : '', '', 'and the token is not left in the box');
    } finally { w.api = keep; }
    choose('target', ''); await w.eval("saveForm('target')"); await reload();
  }
  step('connect: paste a token saves the form first');
  assert.ok(!/__Host|sig/.test($('#view-settings').textContent), 'nothing technical on the page');
  click($('#steps button[data-step="overview"]'));
  step('settings: saved connections and project file; no saved-work controls on a local copy');


  // ---- demo via overview CTA
  click($('#tryDemo'));
  await until(() => $$('.node.ok').length === 2 && !$('#view-connect').hidden, 'demo connected');
  step('demo connects both orgs: ' + $$('.node').map((e) => e.textContent.replace(/\s+/g, ' ').trim()).join(' → '));
  await until(() => $('select#target-ownerId'), 'owner picker');
  assert.strictEqual($('select#target-ownerId').value, 'demo-owner-user');
  assert.ok(/owned by/.test($('.org-form.dst').textContent), 'owner validated message');
  step('owner picker lists target users and shows: ' + $$('.org-form.dst .result.ok').map((x) => x.textContent.trim()).find((t) => /owned by/.test(t)));

  // ---- Sign in with Anypoint (PR-024): the demo signs both sides in, the Connect page shows who and what
  const panel = (side) => $(`.admin-session[data-side="${side}"]`);
  assert.ok(/Sign in with Anypoint/.test(panel('target').textContent) && /Signed in/.test(panel('target').textContent), 'user mode panel is signed in');
  assert.ok($('.org-form.dst input[value="user"]').checked && !$('#target-clientId'), 'user mode is the default; the service credential fields are not shown');
  const me = (side) => $$(`.me-summary[data-me="${side}"] tr`).map((tr) => `${tr.querySelector('th').textContent}: ${tr.querySelector('td').textContent.replace(/\s+/g, ' ').trim()}`).join(' | ');
  assert.ok(/User: Integration Lead \(integration.lead\)/.test(me('target')) && /Organization Administrator: No/.test(me('target')) && /Root organization: Acme Corp \(Hyperforce\)/.test(me('target')), 'target /me summary: ' + me('target'));
  assert.ok(/Granted scopes: full profile/.test(me('target')) && /No refresh token/.test(me('target')) && /Visible: 1 business group, 1 environment/.test(me('target')), me('target'));
  assert.ok(/User: Integration Lead/.test(me('source')) && /Visible: 4 business groups, 9 environments/.test(me('source')), 'source /me summary and what the user can see: ' + me('source'));
  assert.ok($('#tokenDetails-target') && /Scopes requested/.test($('#tokenDetails-target').textContent) && /Fields in the token response/.test($('#tokenDetails-target').textContent), 'token details: names and scopes, no token');
  assert.ok(!/mock-admin-|mock-refresh-/.test(w.document.body.innerHTML), 'no token in the DOM');
  step('target sign-in: ' + me('target').slice(0, 150) + '…');

  // Signing out disconnects the side; signing in again (the sign-in window is stubbed) connects it as the same user
  w.open = (url) => { const u = new URL(url, base); u.searchParams.set('login_hint', 'integration.lead'); fetch(u, { redirect: 'follow' }).catch(() => {}); return {}; };
  click($('.org-form.dst [data-act="admin-signout"]'));
  await until(() => $$('.node.ok').length === 1 && /Not signed in/.test(panel('target').textContent), 'signed out and disconnected');
  assert.ok($('.org-form.dst [data-act="test"]').disabled, 'refresh connection is disabled until signed in');
  assert.ok(panel('target').querySelector('input[value="password"]').closest('label').hidden, 'username and password sign-in is hidden by default');
  click($('.org-form.dst [data-act="admin-signin"]'));
  await until(() => $$('.node.ok').length === 2 && $('.me-summary[data-me="target"]'), 'signed in again and connected', 20000);
  step('sign out disconnects the org; sign in connects it again');

  // The mode switch: a service credential shows its own fields and the optional admin sign-in; back to user mode
  click($('.org-form.dst input[value="service"]'));
  await until(() => $('#target-clientId') && $('.org-form.dst .admin-optional'), 'service credential fields');
  assert.ok(!$('.org-form.dst .me-summary') || $('.org-form.dst .admin-optional').contains($('.org-form.dst .me-summary')), 'the user summary lives under the optional admin sign-in in service mode');
  click($('.org-form.dst input[value="user"]'));
  await until(() => !$('#target-clientId') && $('.org-form.dst .me-summary'), 'back to user mode');
  click($('.org-form.dst [data-act="test"]'));
  await until(() => $$('.node.ok').length === 2, 'reconnected after the mode switch', 20000);

  click($('#permCheck'));
  await until(() => $$('#permGrid tbody tr').length > 5, 'permission grid', 15000);
  assert.strictEqual($$('#permGrid thead th').length, 3, 'capability and one signed-in user column per side');
  assert.ok(/Signed-in user: integration.lead/.test($('#permGrid thead').textContent), 'column names the user');
  assert.ok(/effective permissions/.test($('#permGrid').textContent), 'the grid explains effective permissions');
  assert.ok(/Allowed/.test($('#permGrid tr[data-perm="admin:connectedApps"]').textContent), 'the user may read Connected Apps');
  step(`permission grid: ${$$('#permGrid tbody tr').length} capabilities × 2 signed-in users`);

  click($('#toScan')); await until(() => !$('#view-scan').hidden, 'scan view');
  click($('#doScan'));
  await until(() => $('.coverage'), 'coverage table');
  const cov = $$('.coverage tbody tr').map((r) => [r.children[0].textContent, r.children[2].textContent]);
  step('coverage: ' + cov.filter(([, t]) => /found/.test(t)).map(([n, t]) => `${n} (${t})`).join('; '));
  assert.ok(cov.find(([n]) => n === 'Secrets Manager')[1].includes('found'));
  assert.ok(cov.find(([n]) => n === 'Partner Manager (B2B)')[1].includes('Not scanned'));

  click($('[data-go="select"]')); await until(() => $('#tablewrap table'), 'table');
  // Three panels, each with its own scroller (layout itself is judged in a real browser; jsdom checks the markup and the rules)
  assert.ok($('.select-grid > .rail') && $('.select-grid > .sel-main #tablewrap') && $('.select-grid > #basket'), 'categories, items and basket are the three panels');
  assert.ok($('#tablewrap').getAttribute('tabindex') === '0' && $('#tablewrap').getAttribute('role') === 'region' && $('.rail').getAttribute('tabindex') === '0' && $('#basket').getAttribute('tabindex') === '0', 'each scroller can be reached with the keyboard');
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'styles.css'), 'utf8');
  const rule = (sel) => { const m = new RegExp(`(?:^|\\n)${sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`).exec(css); return m ? m[1] : ''; };
  assert.ok(/overflow:\s*auto/.test(rule('.sel-main .tablewrap')) && /min-width:\s*680px/.test(rule('.sel-main .sel-table')), 'a wide table scrolls instead of being cut off');
  assert.ok(/position:\s*sticky/.test(rule('.sel-main .sel-table thead th')), 'the table header stays while the rows scroll');
  const wide = /@media \(min-width: 1201px\) \{([\s\S]*?)\n\}/.exec(css.slice(css.indexOf('Select: three panels')));
  assert.ok(wide && /\.select-grid \{[^}]*height:\s*calc\(100vh/.test(wide[1]) && /\.select-grid > \.rail, \.select-grid > \.basket \{[^}]*overflow-y:\s*auto/.test(wide[1]) && /\.sel-main \.tablewrap \{[^}]*min-height:\s*0/.test(wide[1]), 'on wide screens the grid has the height of the window and every panel scrolls on its own');
  assert.ok(/\.basket \.actions \{[^}]*position:\s*sticky[^}]*bottom:\s*0/.test(wide[1]), 'the migrate and dry run buttons stay in view while the basket scrolls');
  step('select: three panels with their own scrollers, table scrolls both ways, header and action buttons stay in view');
  click($('.rail [data-cat="apiInstance"]')); await until(() => $$('#tablewrap tbody tr').length === 5, 'api rows');
  type($('#q'), 'ledger'); await until(() => $$('#tablewrap tbody tr').length === 1, 'search 1');
  click($('#tablewrap tbody tr'));
  await until(() => /parents added/.test($('.basket .total').textContent), 'deps added');
  step('picking one API adds parents: ' + $('.basket .total').textContent.replace(/\s+/g, ' ').trim());
  type($('#q'), '');

  click($('#selAuto')); await until(() => $$('.basket .counts li').length >= 5, 'bulk');
  assert.ok(!$('#adminNeeded'), 'in user mode one credential does everything, so the basket has no admin-session note');
  assert.ok($('#optCreds') && $('#optCreds').value === 'preserve' && $('#optFallback') && !$('#optFallback').checked, 'client application credentials: keep the same ones by default, no fallback');
  step('basket: no admin-session note in user mode (one credential)');
  click($('#dry')); await until(() => !$('#view-run').hidden && $('#stage'), 'stage');
  assert.ok($('#stage .dry-flag'), 'dry-run flag on stage');
  await until(() => $$('#stage .pkt').length > 0, 'packets fly during dry run');
  step('dry run: packets animating across the stage (' + $$('#stage .pkt').length + ' in flight)');
  await until(() => $('#runState').textContent === 'finished', 'dry finished');
  await until(() => $('#stage').classList.contains('done'), 'animation drained', 20000);
  step('dry run stage done: ' + $('#stTally').textContent.replace(/\s+/g, ' ') + ' | ' + $('#stNow').textContent);
  assert.ok(/would create/.test($('#stTally').textContent));
  assert.ok(!$('#credPanel .creds'), 'dry run creates no credentials');

  // The real run creates business groups and environments the Connected App isn't scoped for yet (PR-012): it pauses,
  // the panel says what to add, and re-check continues once a person has added the scopes.
  process.env.MOCK_UNSCOPED_NEW_ENVS = '1';
  click($('#runReal'));
  await until(() => $('#pausePanel .pause-panel'), 'scope check pause panel', 20000);
  assert.ok(/paused/.test($('#runState').textContent), 'run state says paused');
  const pausedFor = $$('#pausePanel li').map((li) => li.textContent);
  assert.ok(pausedFor.some((t) => /API Manager/.test(t)), 'panel lists the missing API Manager scope: ' + pausedFor.join(' | '));
  delete process.env.MOCK_UNSCOPED_NEW_ENVS;
  require('../lib/mock').grantScopes();
  click($('#pauseRecheck'));
  await until(() => !$('#pausePanel .pause-panel'), 'pause cleared after re-check', 20000);
  step(`scope check: paused with ${pausedFor.length} missing scope(s), re-check continued the run`);
  await until(() => $('.runhead h2').textContent.startsWith('Migration') && $$('#stage .pkt').length > 0, 'real run animating');
  assert.ok(!$('#stage .dry-flag'));
  step('real migration: packets in flight, ' + $('#stRemain').textContent + ' waiting');
  await until(() => $('#stage').classList.contains('done'), 'migration animation done', 25000);
  const tally = $('#stTally').textContent;
  step('migration done: ' + tally.replace(/\s+/g, ' ') + ' | ' + $('#stNow').textContent);
  assert.ok(/created/.test(tally) && /need attention/.test(tally), 'partials (capacity, missing user/IdP, gateway token) are flagged');
  await until(() => $$('#policyCheck tr[data-policy-check]').length === 5, 'policy check table');
  assert.ok($$('#policyCheck tr[data-policy-check]').every((tr) => /match/.test(tr.textContent)) && /Policy names only/.test($('#policyCheck').textContent), 'the Policy check lists every API instance, names only');
  await until(() => $$('#appReport tr[data-app-report]').length === 3, 'client application report');
  const apps = Object.fromEntries($$('#appReport tr[data-app-report]').map((tr) => [tr.querySelector('.nm').textContent, tr.textContent.replace(/\s+/g, ' ')]));
  assert.ok(/Same client ID and secret/.test(apps['Mobile App']) && /contracts: 1 created, 1 approved, 1 pending/.test(apps['Mobile App']), 'Mobile App: ' + apps['Mobile App']);
  assert.ok(/contracts: 1 created, 1 skipped/.test(apps['Partner Portal']) && /no contracts in this run/.test(apps['Batch Jobs']), 'Partner Portal / Batch Jobs: ' + apps['Partner Portal'] + ' | ' + apps['Batch Jobs']);
  assert.ok(!/app-[0-9a-f]{24}/.test($('#appReport').textContent), 'no client ID in the report');
  assert.ok(/4 pending \(invitation or approval\)/.test(tally) && /6 need attention/.test(tally), 'invitations and contracts awaiting approval are pending, apart from failures: ' + tally);
  assert.strictEqual($('#stDone').textContent, String(require('assert') && $$('#runRows tr').length));
  assert.ok(!/India/.test(prose()), 'no region name in the page text after a run');
  assert.ok($$('.runhead a').some((a) => /Runtime kits \(4\)/.test(a.textContent)), 'runtime kits link');
  await until(() => $$('#credPanel tr').length === 5, 'credentials panel');
  click($('#credPanel [data-reveal]'));
  await until(() => $('#credPanel code.secret'), 'revealed once');
  assert.ok($('#credPanel code.secret').textContent.startsWith('demo-'));
  step(`credentials panel: ${$$('#credPanel tr').length} new credentials; one revealed once, ${$$('#credPanel [data-reveal]').length} still sealed`);

  // navigate away and back: finished stage re-renders without replay and without double counting
  click($('#steps button[data-step="overview"]')); click($('#steps button[data-step="run"]'));
  await until(() => $('#stage.done'), 'stage re-rendered');
  assert.strictEqual($('#stDone').textContent, String($$('#runRows tr').length));
  step('returning to Run shows the finished state with correct totals');

  // ---- redeploy
  click($('[data-go="redeploy"]')); await until(() => !$('#view-redeploy').hidden, 'redeploy view');
  click($('#rdLoad'));
  // 4 CloudHub apps plus 2 Hybrid and 1 Runtime Fabric app, listed with their US cloud status for review
  await until(() => $$('#view-redeploy tr[data-pid]').length === 7, 'seven app rows');
  const rowOf = (n) => $$('#view-redeploy tr[data-pid]').find((r) => $('input.name', r).value === n);
  const shownRows = () => $$('#view-redeploy tr[data-pid]').filter((r) => !r.hidden);
  assert.ok($$('#view-redeploy tr[data-pid]').every((r) => $('.src-status .pill', r)), 'every app shows its source status');
  assert.strictEqual($('.src-status .pill', rowOf('customer-sapi')).textContent, 'STARTED');
  assert.ok(/not redeployed by the tool yet/.test($('.rd-state.blocked', rowOf('payments-eapi')).textContent), 'Hybrid apps are listed but blocked');
  const rq = $('#rdQ'); type(rq, 'customer');
  assert.deepStrictEqual(shownRows().map((r) => $('input.name', r).value).sort(), ['customer-sapi', 'customer-sapi-dev'], 'search filters rows');
  assert.ok($('#rdQ') === rq, 'search box is not re-rendered while typing');
  type(rq, ''); click($('#rdKinds [data-rdkind="hybridApp"]'));
  assert.strictEqual(shownRows().length, 2, 'Hybrid chip shows the two Hybrid apps');
  click($('#rdKinds [data-rdkind="all"]'));
  const st = $('#rdStatus'); st.value = 'running'; st.dispatchEvent(new w.Event('change', { bubbles: true }));
  assert.ok(shownRows().length > 0 && shownRows().every((r) => /RUNNING|STARTED|APPLIED/.test($('.src-status .pill', r).textContent)), 'status filter shows running apps only');
  st.value = 'all'; st.dispatchEvent(new w.Event('change', { bubbles: true }));
  assert.strictEqual(shownRows().length, 7);
  step(`redeploy page: 7 apps with source status; search, runtime chips and status filter work (${$('#rdShown').textContent})`);
  const stateOf = (n) => $('.st', rowOf(n)).textContent.trim();
  step('redeploy plans: ' + ['customer-sapi', 'order-papi', 'notify-sapi', 'customer-sapi-dev'].map((n) => `${n} [${stateOf(n)}]`).join('; '));
  assert.ok(/Mule 3/.test(stateOf('customer-sapi-dev')) && /target/.test(stateOf('customer-sapi')) && /jar/.test(stateOf('order-papi')));
  $('#rdBulkTarget').value = 'ps-hf-prod'; click($('#rdBulkApply'));
  await until(() => !/target/.test(stateOf('customer-sapi')) && !/target/.test(stateOf('notify-sapi')), 'bulk target applied');
  for (const n of ['customer-sapi', 'notify-sapi']) {
    click($('[data-toggle]', rowOf(n)));
    await until(() => $$('#view-redeploy tr[data-detail]').find((d) => d.dataset.detail === rowOf(n).dataset.pid), 'detail ' + n);
    const det = $$('#view-redeploy tr[data-detail]').find((d) => d.dataset.detail === rowOf(n).dataset.pid);
    for (const inp of $$('input[data-secret]', det)) { inp.value = 'ui-secret-' + inp.dataset.secret; inp.dispatchEvent(new w.Event('change', { bubbles: true })); }
    await until(() => stateOf(n) === 'Ready', n + ' ready');
  }
  const fileInput = $('input[data-upload]', rowOf('order-papi'));
  Object.defineProperty(fileInput, 'files', { value: [new File([Buffer.from('PK\u0003\u0004ui-jar')], 'order-papi-2.4.0-mule-application.jar')] });
  fileInput.dispatchEvent(new w.Event('change', { bubbles: true }));
  await until(() => stateOf('order-papi') === 'Ready', 'order-papi ready after upload');
  step('after bulk target, secret entry and jar upload: ' + ['customer-sapi', 'order-papi', 'notify-sapi'].map((n) => `${n} [${stateOf(n)}]`).join('; '));
  assert.ok(/Redeploy 3 apps/.test($('#rdRun').textContent));
  assert.ok(/ids=/.test($('#rdScript').getAttribute('href')));
  click($('#rdDry'));
  await until(() => $('.runhead h2') && $('.runhead h2').textContent.startsWith('Redeploy dry run') && $('#runState').textContent === 'finished', 'redeploy dry run');
  await until(() => $('#stage.done'), 'redeploy dry animation', 20000);
  step('redeploy dry run: ' + $('#stTally').textContent.replace(/\s+/g, ' '));
  click($('#runReal'));
  await until(() => $('.runhead h2').textContent.startsWith('Redeploy') && !$('.runhead h2').textContent.includes('dry') && $('#runState').textContent === 'finished', 'redeploy finished');
  await until(() => $('#stage.done'), 'redeploy animation', 20000);
  const rt = $('#stTally').textContent;
  step('redeploy: ' + rt.replace(/\s+/g, ' ') + ' | ' + $('#stNow').textContent);
  assert.ok(/3 created/.test(rt));
  assert.ok($$('.runhead a').some((a) => /CLI script/.test(a.textContent)), 'CLI script link on redeploy results');
  assert.ok($('#steps button[data-step="redeploy"]').classList.contains('done'));

  // ---- cutover (checklist gates the button)
  click($('[data-go="cutover"]')); await until(() => !$('#view-cutover').hidden && $('#coAll'), 'cutover view');
  assert.strictEqual($$('#view-cutover tr[data-co]').length, 3);
  click($('#coAll')); await until(() => $$('#view-cutover tr.sel').length === 3, 'all selected');
  assert.ok($('#coRun').disabled, 'cutover locked until the checklist is ticked');
  for (const c of $$('#view-cutover [data-check]')) { c.checked = true; c.dispatchEvent(new w.Event('change', { bubbles: true })); }
  await until(() => !$('#coRun').disabled, 'checklist unlocks cutover');
  step('cutover: 4 manual checks gate the button; now enabled for 3 apps');
  // The default is "Verify and switch": the apps' live states are shown, nothing is started for you, and a slow start is never rolled back
  assert.ok($('#coModeVerify').checked && !$('#coModeStart').checked && $('#coStartOpts').hidden, 'verify and switch is the default; its wait and rollback options are hidden');
  assert.deepStrictEqual($$('#view-cutover thead th').map((t) => t.textContent).slice(-4), ['US app', 'Hyperforce app', 'Ready?', 'State']);
  assert.ok($$('#view-cutover tr[data-co]').every((r) => r.querySelectorAll('td')[4].textContent.trim() && /Ready to switch|Waiting for the Hyperforce app|Already switched|Needs attention/.test(r.querySelectorAll('td')[6].textContent)), 'each app shows both live statuses and whether it is ready');
  assert.ok(/Re-check/.test($('#coReload').textContent) && !/rolled back automatically if the target app does not reach Running/i.test($('#view-cutover').textContent), 'a re-check button; no rollback because of a slow start');
  click($('#coModeStart')); await until(() => $('#coModeStart').checked && !$('#coStartOpts').hidden && $('#coWait') && $('#coRun'), 'start mode');
  assert.ok(/Only a reported failure rolls back/.test($('#coStartOpts').textContent) && $('#coWait').value === '15', 'start mode: a wait of 15 minutes, and only a reported failure rolls back');
  assert.ok(!$('#coRun').disabled && $$('#view-cutover tr.sel').length === 3, 'the selection and the checks are kept');
  click($('#coRun'));
  await until(() => $('.runhead h2').textContent.startsWith('Cutover') && $('#runState').textContent === 'finished', 'cutover finished');
  await until(() => $('#stage.done'), 'cutover animation', 20000);
  step('cutover: ' + $('#stTally').textContent.replace(/\s+/g, ' ') + ' | ' + $('#stNow').textContent);
  assert.ok(/3 switched/.test($('#stTally').textContent));
  click($('#steps button[data-step="cutover"]')); await until(() => $$('#view-cutover td:last-child .rd-state.ready').length === 3, 'states updated');
  assert.strictEqual($$('#coManual li').length, capsMod.CUTOVER_MANUAL.length, 'cutover lists what needs a person');
  assert.ok(/Salesforce connections/.test($('#coManual').textContent) && /Trusted organizations/.test($('#coManual').textContent), 'Salesforce and trusted organizations are listed');
  step('cutover view shows: ' + $$('#view-cutover td:last-child .rd-state').map((x) => x.textContent).join(', '));
  assert.ok(!/India/.test(prose()));

  // ---- a lost connection: the run says so, continues by itself when the org answers, and can always be cancelled
  const net = require('../lib/mock');
  const runItems = (S.inv.items.filter((i) => i.type === 'team' && i.support !== 'advisory').slice(0, 3)).map((i) => i.id);
  const begin = async () => {
    const r = await (await fetch(`${base}/api/migrate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: runItems, dryRun: false }) })).json();
    S.runJob = { id: r.jobId, kind: 'migrate', status: 'running', results: [], logs: [], done: 0, total: runItems.length, dryRun: false }; S.runFilter = 'all'; S.pauseShown = null;
    w.eval('animReset(); go("run")');
    const done = w.eval(`poll(${JSON.stringify(r.jobId)}, (j) => { S.runJob = { ...S.runJob, ...j, logs: [...S.runJob.logs, ...j.logs] }; updateRun(false, j.logs); animFeed(S.runJob.results); })`);
    return { id: r.jobId, done };
  };
  net.setNetwork('target', 'down');
  let run = await begin();
  await until(() => $('#pausePanel .pause-panel') && /Connection to .* lost: the run is paused/.test($('#pausePanel').textContent), 'the connection-lost panel');
  assert.ok(/paused: connection lost/.test($('#runState').textContent) && /continues by itself/.test($('#pausePanel').textContent), 'the page says the run is paused and will go on by itself');
  assert.ok($('#pauseRecheck') && $('#pauseContinue') && $('#pauseStop') && $('#runCancel'), 'check now, skip this item, stop the run, and cancel are offered');
  await until(() => /Checked [1-9]/.test($('#netStatus').textContent), 'the counters move', 5000);
  net.setNetwork('target', 'up');
  await run.done; await until(() => $('#runState').textContent === 'finished' && !$('#pausePanel .pause-panel'), 'the run continued by itself and finished');
  assert.ok(!$('#runCancel'), 'no cancel button once it is over');
  step('lost connection: paused with a panel, counters, continued by itself when the org answered');
  net.setNetwork('target', 'down');
  run = await begin();
  await until(() => $('#pausePanel .pause-panel'), 'paused again'); await until(() => $('#runCancel'), 'cancel button');
  click($('#runCancel')); await run.done;
  await until(() => $('#runState').textContent === 'stopped', 'the run is stopped');
  net.setNetwork('target', 'up');
  assert.strictEqual((await (await fetch(`${base}/api/migrate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: runItems, dryRun: true }) })).json()).jobId.length > 0, true, 'and the next run can start');
  step('cancel: the run is stopped from the page and the slot is free');

  // ---- the connection to the server: plain words instead of "Failed to fetch", a red banner that clears itself, reads retried, a poll that waits it out
  {
    const realFetch2 = w.fetch; S.retryMs = 1; S.netProbeMs = 20; S.pollRetryMs = 5;
    let calls = 0; const failing = () => { calls++; return Promise.reject(new TypeError('Failed to fetch')); };
    try {
      w.fetch = failing;
      const read = await w.eval("api('GET', '/api/state')").then(() => null, (e) => e);
      assert.ok(read && read.network === true && /The connection to the server was lost/.test(read.message) && !/Failed to fetch/.test(read.message), `a plain message for a read: ${read && read.message}`);
      assert.strictEqual(calls, 4, 'a read is tried again (four tries in all)');
      assert.ok(!$('#netBanner').hidden && /Check your network or VPN/.test($('#netBannerText').textContent) && $('#netBanner').classList.contains('bad'), 'a red banner says so');
      calls = 0;
      const write = await w.eval("api('POST', '/api/settings', { note: 'a write while the connection is down' })").then(() => null, (e) => e);
      assert.strictEqual(calls, 1, 'a write is not repeated for the person'); assert.ok(/may not have reached the server/.test(write.message), write.message);
      // a poll waits out lost answers instead of giving up on the first one (the run goes on in the server)
      calls = 0; w.fetch = (u, o) => (++calls <= 9 ? Promise.reject(new TypeError('Failed to fetch')) : realFetch2(u, o));
      const last = await w.eval(`poll(${JSON.stringify(S.runJob.id)}, () => {})`);
      assert.ok(last && last.status !== 'running', 'the poll carried on after lost answers and came back with the run');
      assert.ok($('#netBanner').hidden, 'and the banner cleared by itself when an answer arrived');
      // the banner clears by itself when the server answers, even when nothing else is asked
      w.fetch = failing; await w.eval("api('GET', '/api/state')").catch(() => {}); assert.ok(!$('#netBanner').hidden);
      w.fetch = realFetch2; await until(() => $('#netBanner').hidden, 'the banner clears when the server answers again', 5000);
      // an ended session is another thing, with its own words: the idle limit warns first
      S.state.hosted = { idleMinutes: 120 }; S.lastApiAt = Date.now() - 116 * 60000; w.eval('idleCheck()');
      assert.ok(!$('#idleBanner').hidden && /ends in about 4 minutes/.test($('#idleBannerText').textContent), `warned before the idle limit: ${$('#idleBannerText').textContent}`);
      click($('#idleKeep')); await until(() => $('#idleBanner').hidden, 'one click keeps the session');
      S.lastApiAt = Date.now(); w.eval('idleCheck()'); assert.ok($('#idleBanner').hidden, 'no warning while there is activity');
    } finally { w.fetch = realFetch2; S.retryMs = 0; S.netProbeMs = 0; S.pollRetryMs = 0; S.state.hosted = null; clearInterval(S.netTimer); S.netTimer = null; S.netDown = false; $('#netBanner').hidden = true; $('#idleBanner').hidden = true; }
  }
  step('connection: plain words and a red banner instead of "Failed to fetch"; reads retried, writes not; the poll waits; the idle warning');

  fs.rmSync(path.join(__dirname, '..', 'data', 'idmap.json'), { force: true });
  server.close(); console.log('\nUI checks passed ✔'); process.exit(0);
})().catch((e) => { console.error('\nUI TEST FAILED:', e.message); process.exit(1); });
