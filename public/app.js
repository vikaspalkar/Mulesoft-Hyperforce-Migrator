'use strict';
/* global hmAfterScan, hmAfterJob, hmProfileBar, hmSavedWorkCard, hmKeepPrompt, renderSettings, hmBoot, hmOpenWipe */
/* Hyperforce Migrator: front end (no build step, no framework) */
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const PAGE = 200;
const REDUCE = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
const SRC_LABEL = 'MuleSoft US/EU cloud';
const DST_LABEL = 'MuleSoft Hyperforce region';

const S = {
  hm: { work: [], ask: false, idmapTotal: 0 }, // what this browser keeps (public/mirror.js)
  state: null, caps: null, inv: null, selected: new Set(), cat: 'all', q: '', loc: '', sup: '', page: 1,
  plan: null, includeDeps: true, stopOnError: false, apiDep: 'keep',
  step: 'overview', scanning: false, runJob: null, runFilter: 'all', busy: false, capFilter: '', capQ: '',
  users: [], plans: [], targets: [], targetsErr: '', rdSel: new Set(), rdOpen: new Set(), rdLoading: false, rdDone: false, rdQ: '', rdKind: 'all', rdStatus: 'all', pauseShown: null,
  adminMethod: {}, adminError: {}, adminPoll: null, permGrid: null, pcKey: null, arKey: null, clientCreds: 'preserve', clientFallback: false,
  access: true, copyEnt: true, coApps: [], coSel: new Set(), coChecks: new Set(), coAuto: true, coKeep: false, coMode: 'verify', coWait: 15, coDone: false, creds: [], revealed: {},
};

// X-HM-Request: a hosted server accepts a write only from this page (a cross-site page can't add the header)
const HM_HEADERS = { 'X-HM-Request': '1' };
/* A request that gets no answer at all ("Failed to fetch" in the browser's words) is not an error from the server: the connection to it was lost (a VPN or proxy
   dropped, the server restarted, a connection a gateway had already closed). Say so in words, retry what is safe to repeat (a read), keep a red banner up until the
   server answers again, and never leave the page in a state that only a wipe can clear. An ended session is a different thing and has its own banner (sessionLost). */
const NET_MESSAGE = 'The connection to the server was lost. Check your network or VPN: this page keeps checking and carries on when the server answers.';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
function netDown() {
  S.netDown = true;
  const b = $('#netBanner'); if (b) { $('#netBannerText').textContent = NET_MESSAGE; b.hidden = false; }
  if (!S.netTimer) S.netTimer = setInterval(netProbe, S.netProbeMs || 3000);
}
function netUp(announce) {
  if (!S.netDown) return;
  S.netDown = false; clearInterval(S.netTimer); S.netTimer = null;
  const b = $('#netBanner'); if (b) b.hidden = true;
  if (announce) toast('Connected to the server again');
}
async function netProbe() { // any answer at all means the server is reachable (the session is judged by the next request)
  try { await fetch('/api/health', { cache: 'no-store' }); netUp(true); } catch { /* still down */ }
}
async function api(method, url, body) {
  if (S.sessionEnded) throw new Error(S.sessionEnded); // the server forgot this session: nothing more to ask it until the page is reloaded
  const tries = method === 'GET' ? 4 : 1; // a read is safe to repeat; a write that got no answer may have been done, so it is not repeated for you
  let res;
  for (let n = 1; ; n++) {
    try { res = await fetch(url, { method, headers: { 'Content-Type': 'application/json', ...HM_HEADERS }, body: body ? JSON.stringify(body) : undefined }); break; } catch {
      if (n < tries) { await wait((S.retryMs || 400) * 2 ** (n - 1)); continue; }
      netDown();
      const err = new Error(method === 'GET' ? NET_MESSAGE : `${NET_MESSAGE} That change may not have reached the server: look before you repeat it.`);
      err.network = true; throw err;
    }
  }
  netUp(true); S.lastApiAt = Date.now();
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  if (!res.ok) {
    if (res.status === 401 && json && (json.code === 'session-ended' || json.code === 'session-required')) sessionLost(json.error);
    const err = new Error((json && json.error) || `Request failed (${res.status})`); err.status = res.status; throw err;
  }
  return json;
}
// The server forgets a session that had no request for its idle limit (hosted mode): warn a few minutes before, and let one click keep it
function idleCheck() {
  const h = S.state && S.state.hosted; const b = $('#idleBanner'); if (!h || !h.idleMinutes || !b) return;
  const left = h.idleMinutes * 60000 - (Date.now() - (S.lastApiAt || Date.now()));
  if (S.sessionEnded || S.netDown || left > 5 * 60000 || left <= 0) { b.hidden = true; return; }
  $('#idleBannerText').textContent = `Your session ends in about ${Math.max(1, Math.ceil(left / 60000))} minute${left > 60000 ? 's' : ''} without activity. Then everything this server holds for you, including your sign-ins and scan, is forgotten.`;
  b.hidden = false;
}
setInterval(idleCheck, 30000);

function sessionLost(message) {
  if (S.sessionEnded) return;
  S.sessionEnded = message || 'Your session ended.';
  const b = $('#sessionBanner');
  if (b) { $('#sessionBannerText').textContent = S.sessionEnded; b.hidden = false; }
}
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast.h); toast.h = setTimeout(() => { t.hidden = true; }, 3400);
}
const plural = (n, one, many) => `${n} ${n === 1 ? one : (many || one + 's')}`;
const singular = (label) => label.replace(/ies$/, 'y').replace(/s$/, '');
const icon = {
  check: '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M6.4 11.2 3.2 8l-1 1 4.2 4.2 8-8-1-1z" fill="currentColor"/></svg>',
  chev: '<svg class="chev" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="m6 3.5 4.5 4.5L6 12.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  warn: '<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"><path d="M8 1.6 15 14H1L8 1.6Zm-.8 4.4v4h1.6V6H7.2Zm0 5.2v1.6h1.6v-1.6H7.2Z" fill="currentColor"/></svg>',
  hand: '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13Zm0 2.2a1.1 1.1 0 1 1 0 2.2 1.1 1.1 0 0 1 0-2.2Zm1.4 8.3H6.6v-1.3h.7V8.4h-.7V7.1h2.1v3.6h.7V12Z" fill="currentColor"/></svg>',
};

/* ================================ chrome ================================ */
const hosted = () => !!(S.state && S.state.hosted);
function renderRoute() {
  const { status } = S.state;
  const node = (side, cls, tag) => {
    const st = status[side];
    const state = st ? (st.ok ? 'ok' : 'bad') : '';
    const label = st && st.ok ? st.orgName : (st ? 'Connection failed' : 'Not connected');
    return `<div class="node ${cls} ${state}"><span class="tag">${tag}</span><span class="dot"></span><span class="org">${esc(label)}</span></div>`;
  };
  $('#route').innerHTML = `${node('source', 'src', SRC_LABEL)}<div class="line"></div>${node('target', 'dst', DST_LABEL)}`;
  $('#route').classList.toggle('busy', S.busy);
  $('#demoToggle').checked = S.state.demo;
  $('#demoBanner').hidden = !S.state.demo;
  // Hosted: a way to end the session now, and how long it lasts
  $('#wipeSession').hidden = !hosted();
  const note = $('#sessionNote'); note.hidden = !hosted();
  if (hosted()) {
    // The platform restarts the server at least once a day (and on every update): late in that day, say so, so a long run is started early
    const up = S.state.hosted.uptimeHours;
    note.textContent = `Ends after ${S.state.hosted.idleMinutes} minutes without activity${up >= 20 ? `. This server has been up ${up} hours and restarts at least once a day: keep your work saved` : ''}`;
  }
}
const srcOk = () => !!(S.state.status.source && S.state.status.source.ok);
const dstOk = () => !!(S.state.status.target && S.state.status.target.ok);

function renderSteps() {
  const enabled = { overview: true, readme: true, settings: true, connect: true, scan: srcOk(), select: !!S.inv, run: !!S.runJob, redeploy: !!S.inv && dstOk(), cutover: !!(S.state.cutoverReady) };
  const done = { connect: srcOk() && dstOk(), scan: !!S.inv, select: !!S.runJob, run: !!(S.runJob && S.runJob.kind === 'migrate' && S.runJob.status === 'done'), redeploy: S.rdDone, cutover: S.coDone };
  $$('#steps button').forEach((b) => {
    const k = b.dataset.step;
    b.disabled = !enabled[k];
    if (k === 'scan') b.title = enabled[k] ? '' : 'Connect the source org (US or EU cloud) first: the scan needs only the source';
    b.classList.toggle('active', S.step === k);
    b.classList.toggle('done', !!done[k] && S.step !== k);
    if (S.step === k) b.setAttribute('aria-current', 'step'); else b.removeAttribute('aria-current');
  });
  ['overview', 'readme', 'settings', 'connect', 'scan', 'select', 'run', 'redeploy', 'cutover'].forEach((k) => { $(`#view-${k}`).hidden = S.step !== k; });
}
function go(step) {
  S.step = step; renderSteps();
  ({ overview: renderOverview, readme: renderReadme, settings: renderSettings, connect: renderConnect, scan: renderScan, select: renderSelect, run: renderRun, redeploy: renderRedeploy, cutover: renderCutover })[step]();
  window.scrollTo({ top: 0, behavior: REDUCE ? 'auto' : 'smooth' });
}
$('#steps').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b && !b.disabled) go(b.dataset.step); });
// The Connect forms are never submitted (every button is handled by script); this replaces an inline onsubmit, which a strict policy blocks
document.addEventListener('submit', (e) => { if (e.target.closest && e.target.closest('.org-form')) e.preventDefault(); });
document.addEventListener('click', (e) => { const g = e.target.closest('[data-go]'); if (g && !g.disabled) go(g.dataset.go); });

async function setDemo(on) {
  await api('POST', '/api/demo', { on });
  S.inv = null; S.selected.clear(); S.runJob = null; S.plan = null; S.plans = []; S.targets = []; S.users = []; S.rdSel.clear(); S.rdDone = false; S.coApps = []; S.coSel.clear(); S.coChecks.clear(); S.coDone = false; S.creds = []; S.revealed = {};
  await refresh();
  if (on) { if (!(srcOk() && dstOk())) { await testSide('source'); await testSide('target'); } await ensureUsers(); renderRoute(); renderSteps(); toast('Demo orgs connected. Next, scan the US org.'); }
}
$('#demoToggle').addEventListener('change', async (e) => {
  try { await setDemo(e.target.checked); go(e.target.checked ? 'connect' : 'overview'); } catch (err) { toast(err.message); }
});

S.reloadPage = () => location.reload();
$('#wipeSession').addEventListener('click', () => hmOpenWipe()); // the confirmation, with its "also remove what this browser saved" choice, is in mirror.js
$('#sessionNew').addEventListener('click', () => S.reloadPage());
$('#netRetry').addEventListener('click', () => netProbe());
$('#idleKeep').addEventListener('click', async () => { try { await api('GET', '/api/state'); $('#idleBanner').hidden = true; toast('Session kept'); } catch (e) { toast(e.message); } });

async function refresh() {
  S.state = await api('GET', '/api/state');
  renderRoute(); renderSteps();
}

/* ================================ overview ================================ */
function heroArt() {
  return `<div class="hero-art" aria-hidden="true">
    <div class="plane src"><span class="p-tag">${SRC_LABEL}</span><div class="p-name">Control plane</div><div class="p-meta">Read only</div><div class="stack">${'<i></i>'.repeat(12)}</div></div>
    <div class="lane"><svg viewBox="0 0 100 100" preserveAspectRatio="none"><path class="arc" d="M0,50 Q50,-2 100,50" vector-effect="non-scaling-stroke"/></svg>
      <div class="hp"><span>Business groups</span></div><div class="hp"><span>API policies</span></div><div class="hp"><span>MQ queues</span></div></div>
    <div class="plane dst"><span class="p-tag">${DST_LABEL}</span><div class="p-name">Control plane</div><div class="p-meta">Receives the migration</div><div class="stack">${'<i class="lit"></i>'.repeat(7)}${'<i></i>'.repeat(5)}</div></div>
  </div>`;
}

function capRow(c, levels) {
  const list = (arr, empty) => (arr.length ? `<ul>${arr.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : `<p class="none">${empty}</p>`);
  const sub = c.migrated.length ? `Migrates: ${c.migrated.map((m) => m.split(' (')[0]).join(', ')}` : (c.scanned.length ? 'Scanned and listed; you move it by hand' : 'Manual checklist');
  return `<details class="cap" data-level="${c.level}">
    <summary><div><div class="t">${esc(c.name)}</div><div class="s">${esc(sub)}</div></div><span class="pill lv-${c.level}">${esc(levels[c.level].label)}</span>${icon.chev}</summary>
    <div class="cap-body">
      <div class="cap-col c-scan"><h5><i></i>What is scanned</h5>${list(c.scanned, 'Not scanned in this version')}</div>
      <div class="cap-col c-move"><h5><i></i>What is migrated</h5>${list(c.migrated, 'Nothing is copied automatically')}</div>
      <div class="cap-col c-hand"><h5><i></i>What you do by hand</h5>${list(c.manual, 'Nothing extra')}</div>
      <div class="cap-col c-watch"><h5><i></i>Watch out for</h5>${list(c.watch, 'No known issues')}</div>
    </div></details>`;
}

function renderMatrix() {
  const C = S.caps; if (!C || !$('#matrix')) return;
  const q = S.capQ.trim().toLowerCase();
  const rows = C.capabilities.filter((c) => (!S.capFilter || c.level === S.capFilter)
    && (!q || [c.name, ...c.scanned, ...c.migrated, ...c.manual, ...c.watch].join(' ').toLowerCase().includes(q)));
  $('#matrix').innerHTML = rows.length ? C.areas.map((a) => {
    const inArea = rows.filter((c) => c.area === a);
    return inArea.length ? `<div class="area"><h4>${esc(a)}</h4>${inArea.map((c) => capRow(c, C.levels)).join('')}</div>` : '';
  }).join('') : '<div class="empty">No capability matches that search.</div>';
  $$('.level').forEach((b) => { const on = b.dataset.level === S.capFilter; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); });
}

const WHO = { tool: ['Utility', 'who-tool'], you: ['You', 'who-you'], both: ['Utility + you', 'who-both'] };
function sequenceSection(C) {
  const q = C.sequence;
  return `<section class="section" id="sequence">
    <div class="section-head"><div><h2>Recommended migration sequence</h2><p class="lead">Migrate what other things depend on first. Start the long lead-time work in week one, alongside step 1.</p></div></div>
    <div class="seq">
      <aside class="seq-par"><h3>Start in week one, in parallel</h3><ul>${q.parallel.map((x) => `<li><b>${esc(x.title)}.</b> ${esc(x.text)}</li>`).join('')}</ul></aside>
      <ol class="seq-steps">${q.steps.map((x, i) => `<li><span class="sn">${i + 1}</span><div><div class="st-h"><b>${esc(x.title)}</b><span class="who ${WHO[x.who][1]}">${WHO[x.who][0]}</span>${x.where ? `<span class="where">${esc(x.where)}</span>` : ''}</div><p>${esc(x.text)}</p></div></li>`).join('')}</ol>
    </div>
    <div class="seq-rules">${q.rules.map((r) => `<span>${icon.check}${esc(r)}</span>`).join('')}</div>
  </section>`;
}
function recommendationsSection(C) {
  const cls = { 'Infrastructure as code': 'r-iac', 'CI/CD': 'r-cicd', Integrations: 'r-int' };
  return `<section class="section" id="recommendations">
    <div class="section-head"><div><h2>Recommendations: automate the rest around the utility</h2><p class="lead">These sit outside the utility, in your own infrastructure code, pipelines and integrations. Each one removes a manual step from the list above.</p></div></div>
    <div class="tablewrap scroll-x"><table class="rec-table"><thead><tr><th>Approach</th><th>Area</th><th>Recommendation</th><th>Removes</th></tr></thead><tbody>
      ${C.recommendations.map((r) => `<tr><td><span class="route-pill ${cls[r.route]}">${esc(r.route)}</span></td><td class="nm">${esc(r.area)}</td><td>${esc(r.rec)}</td><td class="det">${esc(r.removes)}</td></tr>`).join('')}
    </tbody></table></div>
  </section>`;
}


/* ---- How to use: sections of README.md, rendered on the server (lib/howto.js, escaped there) ---- */
async function renderReadme() {
  const v = $('#view-readme');
  if (!S.howto) {
    v.innerHTML = '<div class="empty">Loading…</div>';
    try { S.howto = (await api('GET', '/api/howto')).sections; } catch (e) { v.innerHTML = `<div class="empty">${esc(e.message)}</div>`; return; }
  }
  const secs = S.howto;
  v.innerHTML = `
    <div class="section-head howto-head"><div><h2>How to use</h2>
      <p class="lead">How the utility works, how to sign in to each org, and how Redeploy maps your apps. What is automated and what stays manual is on the Overview.</p></div></div>
    <nav class="howto-toc" aria-label="On this page">${secs.map((s) => `<a href="#${esc(s.id)}" class="${s.level === 3 ? 'sub' : ''}">${esc(s.title)}</a>`).join('')}</nav>
    <div class="howto">${secs.map((s) => `<section class="howto-sec lv${s.level}" id="${esc(s.id)}"><h${s.level === 3 ? 4 : 3}>${esc(s.title)}</h${s.level === 3 ? 4 : 3}>${s.html}</section>`).join('')}</div>`;
}

function renderOverview() {
  const C = S.caps;
  if (!C) { $('#view-overview').innerHTML = '<div class="empty">Loading…</div>'; return; }
  const counts = { auto: 0, partial: 0, report: 0, checklist: 0 };
  C.capabilities.forEach((c) => { counts[c.level]++; });
  const ok = (t) => `<span>${icon.check}${t}</span>`;
  $('#view-overview').innerHTML = `
    <section class="hero">
      <div>
        <h1>Move your Anypoint control plane to a Hyperforce region.</h1>
        <p class="lead">Scan your US cloud organization, choose exactly what to move, preview every change with a dry run, then migrate. The utility rebuilds the configuration your apps depend on and gives you a clear list of everything that has to move by hand.</p>
        <div class="row"><button class="btn primary lg" data-go="connect">Connect your orgs</button><button class="btn lg" id="tryDemo">Try it with demo orgs</button></div>
      </div>
      ${heroArt()}
    </section>

    <section class="section">
      <div class="section-head"><div><h2>How it works</h2><p class="lead">Four steps. Nothing is written to the Hyperforce region until you choose to migrate.</p></div></div>
      <ol class="how">
        <li><div class="n">1</div><h3>Connect</h3><p>A Connected App for the US cloud org and one for the Hyperforce region org.</p></li>
        <li><div class="n">2</div><h3>Scan</h3><p>Reads access, Exchange, APIs, MQ, secrets, gateways and runtimes. The US org is never changed.</p></li>
        <li><div class="n">3</div><h3>Select</h3><p>Single items, whole categories or everything. Required parents are added for you.</p></li>
        <li><div class="n">4</div><h3>Run</h3><p>Dry run, then migrate. New secrets wait under Credentials; runtime kits are ready to download.</p></li>
        <li><div class="n">5</div><h3>Redeploy apps</h3><p>CloudHub 1.0 and 2.0 Mule 4 apps to CloudHub 2.0, deployed stopped, or as a CLI script.</p></li>
        <li><div class="n">6</div><h3>Cutover</h3><p>Per app: stop the US app, start the target app, check it runs, roll back if it doesn't.</p></li>
      </ol>
      <div class="principles">${ok('Read-only on the US org')}${ok('Dry run before every change')}${ok('Safe to run again: existing items are skipped')}${ok('Credentials stay in server memory only')}</div>
    </section>

    ${sequenceSection(C)}

    <section class="section ov-reference">
      <div class="section-head"><div><h2>Reference</h2><p class="lead">Deeper detail on scope, limits and recommended approaches. Expand only what you need.</p></div></div>
      <div class="ov-cards">
        <details class="ov-card" data-ov="glance">
          <summary>
            <span class="ov-ic ov-ic-auto">${icon.check}</span>
            <span class="ov-t"><b>Automated and manual, at a glance</b><em>${C.summary.automated.length} automated · ${C.summary.manual.length} manual</em></span>
            ${icon.chev}
          </summary>
          <div class="ov-body">
            <div class="glance">
              <div class="g-col g-auto"><h3><span class="g-ic">${icon.check}</span>The utility does</h3><ul>${C.summary.automated.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>
              <div class="g-col g-hand"><h3><span class="g-ic">${icon.hand}</span>You do</h3><ul>${C.summary.manual.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>
            </div>
          </div>
        </details>

        <details class="ov-card" data-ov="recommendations" id="recommendations">
          <summary>
            <span class="ov-ic ov-ic-rec">${icon.hand}</span>
            <span class="ov-t"><b>Recommendations around the utility</b><em>${C.recommendations.length} ways to remove manual steps</em></span>
            ${icon.chev}
          </summary>
          <div class="ov-body">
            <p class="lead" style="margin-top:0">These sit outside the utility, in your own infrastructure code, pipelines and integrations. Each one removes a manual step.</p>
            <div class="tablewrap scroll-x"><table class="rec-table"><thead><tr><th>Approach</th><th>Area</th><th>Recommendation</th><th>Removes</th></tr></thead><tbody>
              ${C.recommendations.map((r) => { const cls = { 'Infrastructure as code': 'r-iac', 'CI/CD': 'r-cicd', Integrations: 'r-int' }; return `<tr><td><span class="route-pill ${cls[r.route]}">${esc(r.route)}</span></td><td class="nm">${esc(r.area)}</td><td>${esc(r.rec)}</td><td class="det">${esc(r.removes)}</td></tr>`; }).join('')}
            </tbody></table></div>
          </div>
        </details>

        <details class="ov-card" data-ov="capabilities" id="capabilities">
          <summary>
            <span class="ov-ic ov-ic-cap">${icon.chev}</span>
            <span class="ov-t"><b>Capability by capability</b><em>${C.capabilities.length} capabilities · ${counts.auto} automated · ${counts.partial} partial · ${counts.report} report · ${counts.checklist} checklist</em></span>
            ${icon.chev}
          </summary>
          <div class="ov-body">
            <div class="levels">${Object.entries(C.levels).map(([k, v]) => `<button class="level" data-level="${k}" aria-pressed="${S.capFilter === k}"><span class="pill lv-${k}">${esc(v.label)}</span><div class="big">${counts[k]}<small>${counts[k] === 1 ? 'capability' : 'capabilities'}</small></div><p>${esc(v.blurb)}</p></button>`).join('')}</div>
            <div class="matrix-tools"><input type="search" id="capQ" placeholder="Search capabilities, for example certificates, wallet, AS2" value="${esc(S.capQ)}" aria-label="Search capabilities">
              <button class="btn" id="capAll" ${S.capFilter ? '' : 'hidden'}>Show all levels</button>
              <button class="btn" id="capExpand">Expand all</button></div>
            <div id="matrix"></div>
          </div>
        </details>

        <details class="ov-card" data-ov="limits">
          <summary>
            <span class="ov-ic ov-ic-warn">${icon.warn}</span>
            <span class="ov-t"><b>Limitations and issues to plan for</b><em>${C.limitations.length} items that apply to every migration</em></span>
            ${icon.chev}
          </summary>
          <div class="ov-body">
            <div class="limits">${C.limitations.map((l) => `<div class="limit"><div class="ic">${icon.warn}</div><div><h3>${esc(l.title)}</h3><p>${esc(l.text)}</p></div></div>`).join('')}</div>
          </div>
        </details>
      </div>
    </section>

    <section class="cta">
      <div><h3>Ready when you are</h3><p class="muted" style="margin-top:4px">Start with demo orgs to see the whole flow, or connect your real orgs.</p></div>
      <div class="row"><button class="btn lg" id="tryDemo2">Try with demo orgs</button><button class="btn primary lg" data-go="connect">Connect your orgs</button></div>
    </section>`;
  renderMatrix();
  sizeHero();
}
function sizeHero() {
  const lane = $('.hero-art .lane'); if (!lane) return;
  $$('.hero-art .hp').forEach((h) => h.style.setProperty('--dx', `${lane.clientWidth}px`));
}
window.addEventListener('resize', () => { sizeHero(); });

$('#view-overview').addEventListener('click', async (e) => {
  const lv = e.target.closest('.level');
  if (lv) { S.capFilter = S.capFilter === lv.dataset.level ? '' : lv.dataset.level; $('#capAll').hidden = !S.capFilter; return renderMatrix(); }
  if (e.target.id === 'capAll') { S.capFilter = ''; e.target.hidden = true; return renderMatrix(); }
  if (e.target.id === 'capExpand') {
    const open = !$$('#matrix details').every((d) => d.open);
    $$('#matrix details').forEach((d) => { d.open = open; });
    e.target.textContent = open ? 'Collapse all' : 'Expand all';
  }
  if (e.target.id === 'tryDemo' || e.target.id === 'tryDemo2') {
    try { $('#demoToggle').checked = true; await setDemo(true); go('connect'); } catch (err) { toast(err.message); }
  }
});
$('#view-overview').addEventListener('input', (e) => { if (e.target.id === 'capQ') { S.capQ = e.target.value; renderMatrix(); } });

/* ================================ connect ================================ */
function field(side, id, label, { type = 'text', mono = false, hint = '', placeholder = '', value = '', readonly = false } = {}) {
  return `<div class="field"><label for="${side}-${id}">${label}</label>
    <input id="${side}-${id}" type="${type}" class="${mono ? 'mono' : ''}" autocomplete="off" spellcheck="false" placeholder="${esc(placeholder)}" value="${esc(value)}" ${readonly ? 'readonly' : ''}>
    ${hint ? `<div class="hint">${hint}</div>` : ''}</div>`;
}
function ownerField(c) {
  if (!S.users.length) return field('target', 'ownerId', 'Business group owner (user ID)', { mono: true, value: c.ownerId, hint: 'Needed to create business groups. Connect once to choose from this org’s users.' });
  return `<div class="field"><label for="target-ownerId">Business group owner</label>
    <select id="target-ownerId"><option value="">Choose a user…</option>${S.users.map((u) => `<option value="${esc(u.id)}" ${u.id === c.ownerId ? 'selected' : ''}>${esc(u.name)} (${esc(u.username)})</option>`).join('')}</select>
    <div class="hint">New business groups are created with this owner. It must be a user in the Hyperforce region org.</div></div>`;
}
function resultBlock(st) {
  if (!st) return '';
  return st.ok
    ? `<div class="result ok">${icon.check}<span>Connected to <b>${esc(st.orgName)}</b>. ${plural(st.businessGroups, 'business group')}${st.environments != null ? ` and ${plural(st.environments, 'environment')}` : ''} visible.</span></div>`
    : `<div class="result bad">${icon.warn}<span>${esc(st.error)}</span></div>`;
}
function ownerBlock(st) {
  if (!st || !st.ok || !st.owner) return '';
  return st.owner.ok ? `<div class="result ok">${icon.check}<span>Business groups will be owned by <b>${esc(st.owner.name)}</b>.</span></div>` : `<div class="result bad">${icon.warn}<span>${esc(st.owner.message)}</span></div>`;
}
function permissionsBlock(st) {
  if (!st || !st.ok || !st.permissions || !st.permissions.length) return '';
  const grouped = {};
  for (const d of st.permissions) { const k = d.capabilityName || d.capability; (grouped[k] = grouped[k] || []).push(d.where); }
  const items = Object.entries(grouped).map(([cap, locs]) => `<li><b>${esc(cap)}</b>: denied in ${locs.map((l) => esc(l || 'the org')).join(', ')}</li>`).join('');
  // Informational only: the run itself checks permissions after business groups and environments exist, and pauses
  // for the ones its items need (new business groups and environments can't be checked before they are created)
  return `<div class="result note" style="margin-top:8px">${icon.warn}<div><span>For your information: in the business groups and environments that already exist in the target, the Connected App can't read the following. You don't need to fix this now. The migration checks permissions again once business groups and environments exist, and pauses for any its items need.</span><ul style="margin:6px 0 0">${items}</ul></div></div>`;
}
/* ---- sign-in: a person, as the credential for the whole org (user mode) or for admin-only steps (service mode) ---- */
const userMode = (side) => S.state.config[side].authMode !== 'service';
// What /accounts/api/me and the token say about the signed-in user (never the token): user, root org, roles, scopes
function meBlock(side) {
  const st = S.state.status[side]; const a = (S.state.admin || {})[side];
  if (!a || a.status !== 'active' || !a.user) return '';
  const u = a.user;
  const admin = u.isOrgAdmin === true ? 'Yes' : u.isOrgAdmin === false ? 'No' : 'Not confirmed';
  const row = (k, v) => `<tr><th>${k}</th><td>${v}</td></tr>`;
  return `<table class="me-summary" data-me="${side}"><tbody>
    ${row('User', `${esc(u.name || u.username || 'Not identified (see the warning)')}${u.username ? ` <span class="muted">(${esc(u.username)})</span>` : ''}`)}
    ${row('Root organization', `${esc(u.orgName || '—')} <span class="mono muted">${esc(u.orgId || '')}</span>`)}
    ${row('Organization Administrator', admin)}
    ${u.roleNames && u.roleNames.length ? row('Roles', u.roleNames.map(esc).join(', ')) : ''}
    ${a.scopes && a.scopes.length ? row('Granted scopes', `<span class="mono">${a.scopes.map(esc).join(' ')}</span>`) : ''}
    ${st && st.ok ? row('Visible', `${plural(st.businessGroups, 'business group')}, ${plural(st.environments || 0, 'environment')}`) : ''}
    ${row('Session', `${a.refreshes ? 'Refreshes automatically' : 'No refresh token: signs out when the token expires'}`)}
    </tbody></table>`;
}
// What the control plane's token response says about the token (field names, scopes, claims). Never the token itself.
function tokenDetails(side) {
  const a = (S.state.admin || {})[side]; const c = S.state.config[side];
  const t = a && a.tokenInfo; if (!t) return '';
  const line = (k, v) => `<tr><th>${k}</th><td>${v}</td></tr>`;
  return `<details class="adv" id="tokenDetails-${side}"><summary>Token details (the token is never shown)</summary><table class="me-summary"><tbody>
    ${line('Scopes requested', `<span class="mono">${esc(c.adminScopes || '')}</span>`)}
    ${line('Scopes reported by the control plane', a.scopes && a.scopes.length ? `<span class="mono">${a.scopes.map(esc).join(' ')}</span>` : 'none reported')}
    ${line('Token', `${esc(t.format)}${t.tokenType ? `, type ${esc(t.tokenType)}` : ''}${t.expiresIn ? `, lifetime ${esc(Math.round(t.expiresIn / 60))} min` : ''}`)}
    ${line('Fields in the token response', `<span class="mono">${(t.fields || []).map(esc).join(', ')}</span>`)}
    ${t.claims ? line('Claims in the token', Object.entries(t.claims).map(([k, v]) => `<span class="mono">${esc(k)}=${esc(v)}</span>`).join('<br>')) : ''}
    </tbody></table></details>`;
}
const ADMIN_MODE = { oauth: 'Signed in with the Connected App; the token refreshes automatically', bearer: 'Pasted access token; it is short-lived, so sign in again when it expires', password: 'Signed in with username and password; sign in again when the session ends' };
const ADMIN_PILL = { active: ['Signed in', 'lv-auto'], expired: ['Expired', 'lv-partial'], none: ['Not signed in', 'lv-checklist'] };
function adminBlock(side) {
  const c = S.state.config[side];
  const primary = userMode(side);
  const a = (S.state.admin || {})[side] || { status: 'none' };
  const [pill, cls] = ADMIN_PILL[a.status] || ADMIN_PILL.none;
  const method = S.adminMethod[side] || 'oauth';
  const err = S.adminError[side] ? `<div class="result bad">${icon.warn}<span>${esc(S.adminError[side])}</span></div>` : '';
  const head = primary
    ? `<h4 class="admin-title">Sign in with Anypoint <span class="pill ${cls}">${pill}</span></h4>
       <p class="hint">Everything in this org, the scan and the migration, runs as the person who signs in, with the permissions that person has. Use one named migration admin account (an organization administrator).</p>`
    : `<h4 class="admin-title">Admin sign-in (optional) <span class="pill ${cls}">${pill}</span></h4>
       <p class="hint">A person signed in as an organization administrator, for what a Connected App can't do: creating Connected Apps, team roles and members, invitations, role groups, client applications and contracts, business group entitlements. Everything else uses the service credential.</p>`;
  if (a.status === 'active') {
    const u = a.user || {};
    return `<div class="admin-session" data-side="${side}">${head}
      <div class="result ok">${icon.check}<span>Signed in as <b>${esc(u.name || u.username || 'a user who could not be identified')}</b>${u.username ? ` (${esc(u.username)})` : ''} in ${esc(u.orgName || u.orgId || 'this organization')}. ${esc(ADMIN_MODE[a.mode] || '')}.</span></div>
      ${primary ? meBlock(side) : ''}${tokenDetails(side)}
      ${(a.warnings || []).map((w) => `<div class="result note">${icon.warn}<span>${esc(w)}</span></div>`).join('')}${err}
      <div class="row" style="margin-top:10px"><button class="btn" data-act="admin-signout">Sign out</button></div></div>`;
  }
  const radio = (v, label, hidden) => `<label class="opt-inline" ${hidden ? 'hidden' : ''}><input type="radio" name="${side}-adminMethod" value="${v}" ${method === v ? 'checked' : ''}> ${label}</label>`;
  const show = (v) => (method === v ? '' : 'hidden');
  const redirect = (S.state.redirectUris || {})[side] || '';
  const label = primary ? 'Sign in with Anypoint' : 'Sign in as admin';
  return `<div class="admin-session" data-side="${side}">${head}
    ${a.status === 'expired' ? `<div class="result bad">${icon.warn}<span>The sign-in expired${a.lastError ? `: ${esc(a.lastError)}` : ''}. Sign in again${primary ? '' : ': admin-only steps are paused or skipped until you do'}.</span></div>` : ''}${err}
    <div class="admin-methods" role="radiogroup" aria-label="How to sign in">${radio('oauth', primary ? 'Sign in with Anypoint (recommended)' : 'Sign in as admin')}${radio('bearer', 'Paste an access token')}${radio('password', 'Username and password', !c.allowPasswordLogin || hosted())}</div>
    <div class="admin-panel" data-method="oauth" ${show('oauth')}>
      ${c.mock ? '<p class="hint">Demo mode signs you in as the demo org administrator.</p>' : `
      ${field(side, 'adminClientId', 'Connected App client ID (acts on behalf of a user)', { mono: true, value: c.adminClientId, hint: 'With the Authorization Code and Refresh Token grants.' })}
      ${field(side, 'adminClientSecret', 'Connected App client secret', { type: 'password', mono: true, placeholder: c.hasAdminSecret ? 'Saved in server memory. Leave blank to keep it' : '', hint: 'Held in server memory only. With PKCE you can leave it empty to try without one; the control plane may refuse.' })}
      ${field(side, 'adminScopes', 'Scopes', { mono: true, value: c.adminScopes, hint: 'Space-separated. The default, full profile, is what worked against a real org: full is the user\'s permissions and profile lets the utility see who signed in. Add offline_access if your Connected App has it, so a long run can refresh its token instead of asking you to sign in again.' })}`}
      <div class="hint">Redirect URI to register on this Connected App: <code class="mono">${esc(redirect)}</code></div>
      <div class="row" style="margin-top:10px"><button class="btn ${primary ? (side === 'source' ? 'primary' : 'go') : ''}" data-act="admin-signin">${label}</button></div>
    </div>
    <div class="admin-panel" data-method="bearer" ${show('bearer')}>
      ${field(side, 'adminBearer', 'Access token of an admin user', { type: 'password', mono: true, hint: c.mock ? 'Demo mode: any value that starts with demo-bearer- works.' : 'Short-lived. When it expires, the run pauses until you sign in again. It is held in server memory only.' })}
      <div class="row" style="margin-top:10px"><button class="btn" data-act="admin-bearer">Use this token</button></div>
    </div>
    <div class="admin-panel" data-method="password" ${show('password')}>
      <div class="result note">${icon.warn}<span>Only for a dedicated, MFA-exempt migration account. Accounts with multi-factor authentication can't sign in this way. The password is used once to get a token, then discarded.</span></div>
      ${field(side, 'adminUser', 'Username', { mono: true })}
      ${field(side, 'adminPassword', 'Password', { type: 'password', mono: true })}
      <div class="row" style="margin-top:10px"><button class="btn" data-act="admin-password">Sign in</button></div>
    </div>
    <details class="adv" ${hosted() ? 'hidden' : ''}><summary>Sign-in options</summary>
      <label class="opt"><input type="checkbox" id="${side}-usePkce" ${c.usePkce !== false ? 'checked' : ''}><span>Send PKCE (S256) with the sign-in<div class="hint">Turn off only if the control plane rejects the sign-in because of it.</div></span></label>
      <label class="opt"><input type="checkbox" id="${side}-allowPasswordLogin" ${c.allowPasswordLogin ? 'checked' : ''}><span>Allow username and password sign-in<div class="hint">Off by default. For an MFA-exempt migration account only; never a personal account.</div></span></label>
    </details>
  </div>`;
}
function permCell(cell, col) {
  if (col.reason) return `<span class="muted">${esc(col.reason)}</span>`;
  if (!cell || cell.state === 'n/a') return '<span class="muted">Not checked</span>';
  const n = cell.total > 1 ? ` (${cell.ok} of ${cell.total})` : '';
  if (cell.state === 'ok') return `<span class="pill lv-auto">Allowed${n}</span>`;
  if (cell.state === 'unavailable') return '<span class="pill lv-checklist">Not available</span>';
  if (cell.state === 'error') return `<span class="pill lv-partial">Error</span><div class="hint">${esc(cell.errors[0] || '')}</div>`;
  const where = cell.denied.slice(0, 3).map(esc).join(', ') + (cell.denied.length > 3 ? ` and ${cell.denied.length - 3} more` : '');
  return `<span class="pill lv-denied">${cell.state === 'denied' ? 'Denied' : `Partly allowed${n}`}</span><div class="hint">Denied in ${where}</div>`;
}
function permGrid() {
  const g = S.permGrid;
  if (!g) return '<p class="muted">Optional. Reads each capability with the credential each side uses, in each business group and environment, and shows what it may do. Every check is a read (GET); nothing is changed.</p>';
  const credName = (c) => (c.cred === 'user' ? `Signed-in user${c.user ? `: ${esc(c.user)}` : ''}` : c.cred === 'service' ? 'Connected App' : `Admin sign-in${c.user ? `: ${esc(c.user)}` : ''}`);
  const colName = (c) => `${c.side === 'source' ? 'US cloud' : 'Hyperforce region'}<br><small>${credName(c)}</small>`;
  const routed = !g.allUser; // with every side signed in as a user there is no routing to show
  return `<div class="tablewrap"><table class="perm-grid"><thead><tr><th>Capability</th>${routed ? '<th>The run uses</th>' : ''}${g.columns.map((c) => `<th>${colName(c)}</th>`).join('')}</tr></thead>
    <tbody>${g.rows.map((r) => `<tr data-perm="${esc(r.key)}"><td>${esc(r.label)}${r.perEnv ? ' <small class="muted">per environment</small>' : ''}</td>${routed ? `<td>${r.routedTo === 'admin' ? 'Admin sign-in' : 'Connected App'}</td>` : ''}${g.columns.map((c) => `<td>${permCell(g.cells[`${r.key}|${c.key}`], c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>
    <p class="hint">Checked ${new Date(g.at).toLocaleTimeString()}. ${g.columns.some((c) => c.cred === 'user') ? 'For a signed-in user these are effective permissions: what the Connected App\'s scopes and the user\'s roles allow together. ' : ''}Business groups and environments a run creates are checked again during the run.</p>`;
}
// The control plane of a side: a list of the known clouds and regions (lib/regions.js, served with the capabilities), and Other / custom for anything else.
// The URL input below it stays the one value everything reads; the list only fills it in.
const sameUrl = (a, b) => String(a || '').trim().replace(/\/+$/, '').toLowerCase() === String(b || '').trim().replace(/\/+$/, '').toLowerCase();
// The URL is filled in from the list, so it is read-only until Other is chosen (a list that did not load leaves it open)
const urlLocked = (side, current) => { const list = (S.caps && S.caps.regions && S.caps.regions[side]) || []; return !!list.length && (!current || list.some((r) => sameUrl(r.url, current))); };
function regionPicker(side, current) {
  const list = (S.caps && S.caps.regions && S.caps.regions[side]) || [];
  if (!list.length) return '';
  const hit = list.find((r) => current && sameUrl(r.url, current));
  const chosen = hit ? hit.id : current ? 'other' : '';
  return `<div class="field"><label for="${side}-region">${side === 'source' ? 'Cloud' : 'Hyperforce region'}</label>
    <select id="${side}-region" class="region-select"><option value="" ${chosen === '' ? 'selected' : ''}>Choose${side === 'source' ? ' a cloud' : ' a region'}…</option>${list.map((r) => `<option value="${esc(r.id)}" ${chosen === r.id ? 'selected' : ''}>${esc(r.label)}</option>`).join('')}<option value="other" ${chosen === 'other' ? 'selected' : ''}>Other / custom URL</option></select></div>`;
}
function orgForm(side) {
  const c = S.state.config[side];
  const isSrc = side === 'source';
  const um = userMode(side);
  const st = S.state.status[side];
  const a = (S.state.admin || {})[side] || { status: 'none' };
  const mode = `<div class="auth-mode" role="radiogroup" aria-label="How this org authenticates" ${hosted() ? 'hidden' : ''}>
      <label class="opt-inline"><input type="radio" name="${side}-authMode" value="user" ${um ? 'checked' : ''}> Sign in with Anypoint (recommended)</label>
      <label class="opt-inline"><input type="radio" name="${side}-authMode" value="service" ${um ? '' : 'checked'}> Advanced: service credential (headless / CI)</label></div>`;
  const urlHint = isSrc ? 'Filled in from the list above. Choose Other to type another control plane URL.' : 'Filled in from the list above. Choose Other to type a URL that is not in the list (your MuleSoft account team can confirm it).';
  return `<form class="org-form ${isSrc ? 'src' : 'dst'}" data-side="${side}">
    <h3>${isSrc ? 'US cloud control plane' : 'Hyperforce region control plane'}</h3>
    <p class="sub">${isSrc ? 'Source. Only read, never changed.' : 'Target. Written only when you run a migration.'}</p>
    ${hmProfileBar(side)}
    ${mode}
    <fieldset ${c.mock ? 'disabled' : ''} style="border:0;padding:0;margin:0">
    ${regionPicker(side, c.baseUrl)}
    ${field(side, 'baseUrl', 'Control plane URL', { type: 'url', mono: true, value: c.baseUrl, placeholder: 'https://…', hint: urlHint, readonly: urlLocked(side, c.baseUrl) })}
    ${field(side, 'orgId', um ? 'Root organization ID (optional)' : 'Root organization ID', { mono: true, value: c.orgId, hint: um ? 'Left empty, it is taken from the signed-in user. If you enter it, the user must belong to it.' : 'Access Management, Organization, ID' })}
    ${um ? '' : `${field(side, 'clientId', 'Connected App client ID', { mono: true, value: c.clientId })}
    ${field(side, 'clientSecret', 'Connected App client secret', { type: 'password', mono: true, placeholder: c.hasSecret ? 'Saved in server memory. Leave blank to keep it' : '', hint: 'Held in server memory only. Never written to disk or sent back to the browser.' })}`}
    </fieldset>
    ${um ? adminBlock(side) : ''}
    <fieldset ${c.mock ? 'disabled' : ''} style="border:0;padding:0;margin:0">
    ${field(side, 'mqRegion', 'Anypoint MQ region', { mono: true, value: c.mqRegion, placeholder: isSrc ? 'us-east-1' : 'MQ region ID in the target', hint: isSrc ? 'Leave blank to skip Anypoint MQ.' : 'Needed to create queues and exchanges.' })}
    ${isSrc ? '' : ownerField(c)}
    <details class="adv"><summary>Advanced settings</summary>
      ${field(side, 'mavenBaseUrl', 'Exchange Maven URL', { type: 'url', mono: true, value: c.mavenBaseUrl, placeholder: 'Default: https://maven.<control plane host>', hint: 'Set this only if the Exchange Maven host differs from the default.' })}
    </details>
    </fieldset>
    <div class="row" style="margin-top:20px"><button class="btn ${isSrc ? 'primary' : 'go'}" data-act="test" ${um && a.status !== 'active' ? 'disabled' : ''}>${c.mock ? 'Reconnect demo org' : um ? 'Refresh connection' : 'Save and test connection'}</button></div>
    <div>${resultBlock(st)}${isSrc ? '' : ownerBlock(st)}${isSrc ? '' : permissionsBlock(st)}</div>
    ${um ? '' : `<details class="adv admin-optional" ${a.status !== 'none' || S.adminError[side] ? 'open' : ''}><summary>Admin sign-in (optional)</summary>${adminBlock(side)}</details>`}
  </form>`;
}
function renderConnect() {
  $('#view-connect').innerHTML = `
    <h2>Connect your two organizations</h2>
    <p class="lead">Sign in with Anypoint on each side, as one named migration admin. The scan and the migration then run as that person, with the permissions they have. For headless or CI runs, switch a side to a service credential (a client-credentials Connected App). You can scan as soon as the US cloud org is connected.</p>
    <div class="result note connect-order" id="connectOrder">${icon.warn}<div><b>Connect in this order</b>
      <ol><li><b>Connect the source org</b> (the US or EU cloud) on the left.</li><li><b>Scan it</b> (Continue to scan below, or Scan in the sidebar). The scan only reads, and needs only the source.</li><li><b>Then connect the Hyperforce region org</b> on the right: it is needed only when you run a migration.</li></ol>
      <span class="muted">A sign-in lasts about an hour unless the Connected App has <code>offline_access</code>: if the scan says the sign-in expired, sign in to the source again.</span></div></div>
    <div class="orgs">${orgForm('source')}${orgForm('target')}</div>
    ${hmSavedWorkCard()}
    <div class="perm-check"><div class="row" style="justify-content:space-between;align-items:center"><h3 style="margin:0">Check permissions</h3>
      <button class="btn" id="permCheck" ${srcOk() || dstOk() ? '' : 'disabled'}>Check permissions</button></div>
      <div id="permGrid">${permGrid()}</div></div>
    <div class="row" style="margin-top:24px"><button class="btn dark lg" id="toScan" ${srcOk() ? '' : 'disabled'}>Continue to scan</button>
      <span class="muted">${srcOk() && dstOk() ? 'Both orgs are connected.' : 'The Hyperforce region org is needed only when you run a migration.'}</span></div>
    <div class="note"><b>What each org needs</b>
      <ul><li>Sign in with Anypoint, each side: a Connected App that acts on behalf of a user (Authorization Code and Refresh Token grants, the redirect URI shown in its panel, scopes including offline_access), and one named organization administrator to sign in with.</li>
        <li>Service credential (headless / CI): source read access to Access Management, Exchange, API Manager, Anypoint MQ, Secrets Manager and Runtime Manager; target create business groups and environments, Exchange Contributor, API Manager environment administrator, Anypoint MQ administrator. Admin-only steps are skipped unless you also sign in an admin.</li>
        <li>Use dedicated Connected Apps for this utility and delete them when the migration is complete.</li></ul></div>`;
}
async function saveForm(side) {
  const form = $(`form[data-side="${side}"]`);
  if (!form || S.state.config[side].mock) return;
  const v = (id) => { const el = $(`#${side}-${id}`, form); return el ? el.value : undefined; };
  await api('PUT', `/api/config/${side}`, { baseUrl: v('baseUrl'), orgId: v('orgId'), clientId: v('clientId'), clientSecret: v('clientSecret'), mqRegion: v('mqRegion'), mavenBaseUrl: v('mavenBaseUrl'), ownerId: v('ownerId'), adminClientId: v('adminClientId'), adminClientSecret: v('adminClientSecret'), adminScopes: v('adminScopes') });
}
// The owner picker needs the target's users, once the target is connected (by sign-in, demo or the test button)
async function ensureUsers() {
  if (dstOk() && !S.users.length) { try { S.users = await api('GET', '/api/target/users'); } catch { S.users = []; } }
}
async function reloadConnect() {
  S.state = await api('GET', '/api/state');
  await ensureUsers();
  renderRoute(); renderSteps();
  if (S.step === 'connect') renderConnect();
}
// Wait for the sign-in window to finish (the callback page also posts a message to this window)
function waitForAdmin(side) {
  const before = S.state.admin && S.state.admin[side] ? S.state.admin[side].signedInAt : null;
  clearInterval(S.adminPoll);
  let n = 0;
  S.adminPoll = setInterval(async () => {
    n++;
    let st; try { st = await api('GET', '/api/state'); } catch { return; }
    if (st.admin[side].signedInAt !== before || n > 240) {
      clearInterval(S.adminPoll); S.adminPoll = null;
      S.state = st; S.permGrid = null;
      await ensureUsers(); renderRoute(); renderSteps();
      if (S.step === 'connect') renderConnect();
      if (st.admin[side].status === 'active') toast(`Admin session signed in as ${st.admin[side].user.username}`);
    }
  }, 1200);
}
window.addEventListener('message', (e) => { if (e.origin === window.location.origin && e.data && e.data.type === 'hm-admin-session' && S.adminPoll) reloadConnect().catch(() => {}); });
async function adminAction(side, act, btn) {
  S.adminError[side] = '';
  const val = (id) => { const el = $(`#${side}-${id}`); return el ? el.value : ''; };
  const clear = (id) => { const el = $(`#${side}-${id}`); if (el) el.value = ''; };
  if (btn) btn.disabled = true;
  try {
    if (act === 'admin-signin') {
      await saveForm(side);
      const { authorizeUrl } = await api('POST', `/api/auth/${side}/start`);
      const win = window.open(authorizeUrl, `hm-signin-${side}`, 'width=560,height=720');
      if (!win) throw new Error('Your browser blocked the sign-in window. Allow pop-ups for this page, then choose Sign in as admin again.');
      toast('Finish signing in in the new window');
      waitForAdmin(side);
      if (btn) btn.disabled = false;
      return;
    }
    // The paste and password buttons save the form first, like "Sign in with Anypoint": the server signs in against the control plane URL it has stored,
    // and a URL that was typed but never saved left it empty ("Refusing to send credentials over a URL that isn't https: /accounts/api/me")
    if (act === 'admin-bearer') { const token = val('adminBearer'); clear('adminBearer'); await saveForm(side); await api('POST', `/api/auth/${side}/bearer`, { token }); }
    if (act === 'admin-password') { const username = val('adminUser'); const password = val('adminPassword'); clear('adminPassword'); await saveForm(side); await api('POST', `/api/auth/${side}/password`, { username, password }); }
    if (act === 'admin-signout') await api('DELETE', `/api/auth/${side}`);
    S.permGrid = null;
  } catch (err) { S.adminError[side] = err.message; }
  await reloadConnect();
}
async function checkPermissions(btn) {
  btn.disabled = true; btn.textContent = 'Checking…';
  try { S.permGrid = await api('POST', '/api/permissions/check'); } catch (err) { toast(err.message); }
  $('#permGrid').innerHTML = permGrid();
  btn.disabled = false; btn.textContent = 'Check permissions';
}
async function testSide(side) {
  await saveForm('source'); await saveForm('target'); // persist both so a re-render never drops typed values
  S.busy = true; renderRoute();
  try { await api('POST', `/api/test/${side}`); } finally { S.busy = false; }
  S.state = await api('GET', '/api/state');
  if (side === 'target' && dstOk() && !S.users.length) { try { S.users = await api('GET', '/api/target/users'); } catch { S.users = []; } }
  renderRoute(); renderSteps();
  if (S.step === 'connect') renderConnect();
}
$('#view-connect').addEventListener('change', async (e) => {
  // Switching the sign-in method only shows another panel (no re-render, so typed values stay)
  const am = /^(source|target)-authMode$/.exec(e.target.name || '');
  if (am) {
    try { await saveForm(am[1]); await api('PUT', `/api/config/${am[1]}`, { authMode: e.target.value }); await reloadConnect(); } catch (err) { toast(err.message); }
    return;
  }
  const rg = /^(source|target)-region$/.exec(e.target.id || '');
  if (rg) { // fill in the URL from the list (read-only), or let the person type one (Other)
    const input = $(`#${rg[1]}-baseUrl`); const pick = ((S.caps.regions || {})[rg[1]] || []).find((r) => r.id === e.target.value);
    if (!input) return;
    if (pick) { input.value = pick.url; input.readOnly = true; } else if (e.target.value === 'other') { input.readOnly = false; input.value = ''; input.focus(); } else { input.value = ''; input.readOnly = true; }
    return;
  }
  const m = /^(source|target)-adminMethod$/.exec(e.target.name || '');
  if (m) {
    S.adminMethod[m[1]] = e.target.value;
    $$(`.admin-session[data-side="${m[1]}"] .admin-panel`).forEach((p) => { p.hidden = p.dataset.method !== e.target.value; });
    return;
  }
  const o = /^(source|target)-(usePkce|allowPasswordLogin)$/.exec(e.target.id || '');
  if (o) {
    try { await api('PUT', `/api/config/${o[1]}`, { [o[2]]: e.target.checked }); S.state = await api('GET', '/api/state'); } catch (err) { toast(err.message); }
    if (o[2] === 'allowPasswordLogin') {
      const r = $(`input[name="${o[1]}-adminMethod"][value="password"]`);
      if (r) r.closest('label').hidden = !e.target.checked;
      if (!e.target.checked && S.adminMethod[o[1]] === 'password') { S.adminMethod[o[1]] = 'oauth'; renderConnect(); }
    }
    return;
  }
  if (e.target.id !== 'target-ownerId' || e.target.tagName !== 'SELECT') return;
  try { await testSide('target'); } catch (err) { toast(err.message); }
});
$('#view-connect').addEventListener('click', async (e) => {
  const t = e.target.closest('button'); if (!t) return;
  if (t.id === 'permCheck') return checkPermissions(t);
  if (/^admin-/.test(t.dataset.act || '')) return adminAction(t.closest('form').dataset.side, t.dataset.act, t);
  if (t.dataset.act === 'test') {
    t.disabled = true; t.textContent = 'Connecting…';
    try { await testSide(t.closest('form').dataset.side); } catch (err) { toast(err.message); renderConnect(); }
  }
  if (t.id === 'toScan') go('scan');
});

/* ================================ scan ================================ */
function coverageRow(c, cov) {
  let txt; let cls;
  const k = cov[c.id];
  if (c.id === 'idp') { txt = 'See document action APIs among Exchange assets'; cls = 'cov-none'; }
  else if (!c.scanned.length || (!k && c.level === 'checklist')) { txt = 'Not scanned in this version'; cls = 'cov-none'; }
  else if (!k) { txt = 'Not read'; cls = 'cov-none'; }
  else if (k.items) { txt = `${k.items} found${k.errors ? `, ${k.errors} read error${k.errors === 1 ? '' : 's'}` : ''}`; cls = 'cov-ok'; }
  else if (k.errors) { txt = 'Read errors, see warnings below'; cls = 'cov-na'; }
  else if (!k.reads && k.unavailable) { txt = 'Not available: feature off, no permission, or a different endpoint in this region'; cls = 'cov-na'; }
  else { txt = 'Read, nothing found'; cls = 'cov-none'; }
  return `<tr><td class="nm">${esc(c.name)}</td><td><span class="pill lv-${c.level}">${esc(S.caps.levels[c.level].label)}</span></td><td class="${cls}">${esc(txt)}</td></tr>`;
}
function renderScan() {
  const inv = S.inv;
  $('#view-scan').innerHTML = `
    <div class="scan-head"><div><h2>Scan the US cloud org</h2>
      <p class="lead">The scan only reads. Afterwards you'll see what was found for each capability, and what couldn't be read.</p></div>
      <div class="row"><button class="btn ${inv ? '' : 'primary lg'}" id="doScan" ${S.scanning ? 'disabled' : ''}>${inv ? 'Scan again' : 'Start scan'}</button>
        ${inv ? '<button class="btn dark lg" data-go="select">Choose what to migrate</button>' : ''}</div></div>
    ${inv ? hmKeepPrompt() : ''}
    <div id="scanProg" ${S.scanning ? '' : 'hidden'}><div class="progress"><i id="scanBar"></i></div><div class="muted" id="scanLbl">Starting…</div><div class="log" id="scanLog"></div></div>
    ${inv ? `<div class="coverage"><table><thead><tr><th>Capability</th><th>Utility support</th><th>Scan result</th></tr></thead><tbody>
      ${S.caps.capabilities.map((c) => coverageRow(c, inv.coverage || {})).join('')}</tbody></table></div>
      <p class="muted" style="margin-top:10px">${plural(inv.items.length, 'item')} found in total, scanned ${new Date(inv.takenAt).toLocaleString()}.</p>` : ''}
    ${inv && inv.adminSkipped && inv.adminSkipped.length ? `<div class="result note" id="adminSkipped" style="margin-top:12px">${icon.warn}<span>Not read because they need the US cloud admin session: ${inv.adminSkipped.map(esc).join(', ')}. Sign in on the Connect page and scan again to include them.</span></div>` : ''}
    ${inv && inv.warnings.length ? `<div class="warnlist"><b>${plural(inv.warnings.length, 'area')} could not be read.</b> This is usually a missing scope or a feature that isn't enabled. Everything else was scanned.<ul>${inv.warnings.slice(0, 8).map((w) => `<li>${esc(w)}</li>`).join('')}</ul></div>` : ''}`;
}
async function poll(jobId, onTick) {
  let since = 0;
  let misses = 0;
  for (;;) {
    let j;
    try { j = await api('GET', `/api/jobs/${jobId}?since=${since}`); misses = 0; } catch (e) {
      // The run goes on in the server whether or not this page can see it: wait for the connection (the red banner says so) instead of giving up on the first miss
      if (!e.network || S.sessionEnded || ++misses > 150) throw e;
      await wait(S.pollRetryMs || 2000); continue;
    }
    since = j.nextLog;
    onTick(j);
    hmAfterJob(j);
    if (j.status !== 'running') return j;
    await new Promise((r) => setTimeout(r, 500));
  }
}
const logLine = (l) => `<div class="${l.level}">${new Date(l.t).toLocaleTimeString()}  ${esc(l.msg)}</div>`;
$('#view-scan').addEventListener('click', async (e) => {
  if (e.target.id !== 'doScan') return;
  try {
    S.busy = true; S.scanning = true; renderRoute(); renderScan();
    const { jobId } = await api('POST', '/api/inventory');
    const j = await poll(jobId, (j) => {
      if (!$('#scanBar')) return;
      $('#scanBar').style.width = j.total ? `${Math.round((j.done / j.total) * 100)}%` : '4%';
      $('#scanLbl').textContent = j.total ? `${j.done} of ${j.total} areas read` : 'Reading the business group hierarchy…';
      const logEl = $('#scanLog'); logEl.insertAdjacentHTML('beforeend', j.logs.map(logLine).join('')); logEl.scrollTop = logEl.scrollHeight;
    });
    if (j.status === 'failed') throw new Error(j.error || 'The scan failed');
    S.inv = await api('GET', '/api/inventory'); S.selected.clear(); S.plan = null; S.page = 1;
    toast(`Scan complete: ${plural(S.inv.items.length, 'item')} found`);
    await hmAfterScan();
  } catch (err) { toast(err.message); }
  S.busy = false; S.scanning = false; renderRoute(); renderSteps(); renderScan();
});

/* ================================ select ================================ */
const rootLoc = (it) => (it.location || '').split(' › ')[0];
const supLabel = { auto: 'Automated', experimental: 'Experimental', advisory: 'Report only' };
function filtered() {
  const q = S.q.trim().toLowerCase();
  return S.inv.items.filter((i) => (S.cat === 'all' || i.type === S.cat)
    && (!S.loc || rootLoc(i) === S.loc) && (!S.sup || i.support === S.sup)
    && (!q || `${i.name} ${i.summary} ${i.location}`.toLowerCase().includes(q)));
}
function renderSelect() {
  if (!S.inv) return;
  const types = S.state.types;
  const byType = {};
  S.inv.items.forEach((i) => { (byType[i.type] = byType[i.type] || { n: 0, s: 0 }).n++; if (S.selected.has(i.id)) byType[i.type].s++; });
  const order = Object.keys(byType).sort((a, b) => types[a].rank - types[b].rank);
  const locs = [...new Set(S.inv.items.map(rootLoc))].filter(Boolean).sort();
  const railBtn = (k, label, n, s) => `<button data-cat="${k}" class="${S.cat === k ? 'active' : ''}"><span>${esc(label)}</span><span class="n">${s ? `<b>${s}</b> / ` : ''}${n}</span></button>`;
  $('#view-select').innerHTML = `
    <div class="select-grid">
      <nav class="rail" aria-label="Categories" tabindex="0">
        ${railBtn('all', 'Everything', S.inv.items.length, S.selected.size)}
        <div class="group">Can be migrated</div>
        ${order.filter((k) => types[k].support !== 'advisory').map((k) => railBtn(k, types[k].label, byType[k].n, byType[k].s)).join('')}
        <div class="group">Listed for manual move</div>
        ${order.filter((k) => types[k].support === 'advisory').map((k) => railBtn(k, types[k].label, byType[k].n, byType[k].s)).join('')}
      </nav>
      <div class="sel-main">
        <div class="toolbar">
          <input type="search" id="q" placeholder="Search by name, detail or location" value="${esc(S.q)}" aria-label="Search items">
          <select id="loc" aria-label="Business group"><option value="">All business groups</option>${locs.map((l) => `<option ${S.loc === l ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>
          <select id="sup" aria-label="Migration support"><option value="">Any support level</option>${Object.entries(supLabel).map(([k, v]) => `<option value="${k}" ${S.sup === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
        </div>
        <div class="tablewrap" id="tablewrap" tabindex="0" role="region" aria-label="Items to migrate"></div>
      </div>
      <aside class="basket" id="basket" aria-label="Migration basket" tabindex="0"></aside>
    </div>`;
  renderTable(); renderBasket();
}
const APP_TYPES = new Set(['ch1App', 'ch2App', 'hybridApp', 'rtfApp']);
function renderTable() {
  const rows = filtered();
  const shown = rows.slice(0, S.page * PAGE);
  const allSel = rows.length && rows.every((r) => S.selected.has(r.id));
  const someSel = rows.some((r) => S.selected.has(r.id));
  const types = S.state.types;
  const showStatus = S.cat !== 'all' && APP_TYPES.has(S.cat) || (S.cat === 'all' && rows.some((r) => APP_TYPES.has(r.type) && r.meta && r.meta.status));
  $('#tablewrap').innerHTML = rows.length ? `<table class="sel-table"><thead><tr>
      <th class="chk"><input type="checkbox" id="all" aria-label="Select all ${rows.length} rows in view" ${allSel ? 'checked' : ''}></th>
      <th>Name</th>${showStatus ? '<th>Status</th>' : ''}<th>Details</th><th>Location</th><th>Migration</th></tr></thead><tbody>
      ${shown.map((r) => { const st = (r.meta && r.meta.status) || ''; const running = /RUNNING|STARTED/i.test(st); return `<tr data-id="${esc(r.id)}" class="${S.selected.has(r.id) ? 'sel' : ''}" ${r.note ? `title="${esc(r.note)}"` : ''}>
        <td class="chk"><input type="checkbox" tabindex="-1" aria-label="Select ${esc(r.name)}" ${S.selected.has(r.id) ? 'checked' : ''}></td>
        <td><div class="nm">${esc(r.name)}</div>${S.cat === 'all' ? `<div class="loc">${esc(singular(types[r.type].label))}</div>` : ''}</td>
        ${showStatus ? `<td><span class="${st ? (running ? 'rd-state ready' : 'rd-state need') : ''}">${esc(st || '—')}</span></td>` : ''}
        <td class="det">${esc(r.summary)}</td><td class="loc">${esc(r.location)}</td>
        <td><span class="badge b-${r.support}">${supLabel[r.support]}</span></td></tr>`; }).join('')}
      </tbody></table>${rows.length > shown.length ? `<div class="more"><button class="btn small" id="more">Show ${Math.min(PAGE, rows.length - shown.length)} more (${rows.length - shown.length} hidden)</button></div>` : ''}`
    : '<div class="empty">Nothing matches these filters. Clear the search or pick another category.</div>';
  const all = $('#all'); if (all) all.indeterminate = !allSel && someSel;
}
let planTimer;
function schedulePlan() {
  clearTimeout(planTimer);
  if (!S.selected.size) { S.plan = null; renderBasket(); return; }
  planTimer = setTimeout(async () => {
    try { S.plan = await api('POST', '/api/plan', { ids: [...S.selected], includeDeps: S.includeDeps, access: accessOpts() }); renderBasket(); } catch (e) { toast(e.message); }
  }, 180);
}
const accessOpts = () => ({ roles: S.access, members: S.access, mappings: S.access });
// PR-020: how many selected items need the admin session, and what happens without one
function adminNote(a) {
  if (!a || !a.total) return '';
  const ops = Object.keys(a.ops).join(', ');
  const missingSides = ['source', 'target'].filter((x) => a.missing[x]).map((x) => (x === 'source' ? 'US cloud' : 'Hyperforce region'));
  if (!missingSides.length) return `<p class="info" id="adminNeeded">${plural(a.total, 'selected item')} use the admin session (${esc(ops)}). It is signed in.</p>`;
  const what = a.whole ? `${plural(a.whole, 'item')} will be skipped${a.total > a.whole ? ` and ${plural(a.total - a.whole, 'item')} partly done` : ''}` : 'those parts will be skipped';
  return `<div class="warn" id="adminNeeded"><b>${plural(a.total, 'selected item')} need the admin session</b> (${esc(ops)}). No admin session is signed in for the ${missingSides.join(' and ')} org, so ${what}. <button class="btn link" data-go="connect">Sign in on Connect</button></div>`;
}
function renderBasket() {
  const el = $('#basket'); if (!el) return;
  const n = S.selected.size; const p = S.plan; const types = S.state.types;
  const execCount = p ? p.total - p.advisoryCount : 0;
  el.innerHTML = `<div class="bhead">
      <div class="route-mini"><b style="background:var(--src)">${SRC_LABEL}</b><i></i><b style="background:var(--dst)">${DST_LABEL}</b></div>
      <div class="total">${n}<small>selected${p && p.added.length ? `, ${p.added.length} parents added` : ''}</small></div></div>
    <div class="inner">
    ${p && p.total ? `<ul class="counts">${Object.entries(p.counts).sort((a, b) => types[a[0]].rank - types[b[0]].rank).map(([k, c]) => `<li><span>${esc(types[k].label)}</span><b>${c}</b></li>`).join('')}</ul>` : '<p class="info" style="margin-top:0">Tick items in the table, or use a shortcut below.</p>'}
    <div class="quick"><button class="btn link" id="selAuto">Select everything that can be migrated</button><button class="btn link" id="selNone" ${n ? '' : 'disabled'}>Clear</button></div>
    <label class="opt"><input type="checkbox" id="optDeps" ${S.includeDeps ? 'checked' : ''}><span>Add required parents automatically<div class="hint">For example, the business group and Exchange asset an API instance needs.</div></span></label>
    <label class="opt"><input type="checkbox" id="optAccess" ${S.access ? 'checked' : ''}><span>Copy team roles, members and group mappings<div class="hint">Roles are matched by name; members by username, then email.</div></span></label>
    <label class="opt"><input type="checkbox" id="optEnt" ${S.copyEnt ? 'checked' : ''}><span>Try to copy entitlements to new business groups<div class="hint">Only an admin of the parent can set them, so they're usually listed as an org-admin step.</div></span></label>
    <label class="opt"><input type="checkbox" id="optStop" ${S.stopOnError ? 'checked' : ''}><span>Stop at the first failure</span></label>
    ${p && p.counts && p.counts.clientApp ? `<div id="clientAppOpts"><label class="sel" for="optCreds">Client application credentials in the target</label>
      <select id="optCreds"><option value="preserve" ${S.clientCreds === 'preserve' ? 'selected' : ''}>Keep the same client ID and secret</option><option value="new" ${S.clientCreds === 'new' ? 'selected' : ''}>Issue new credentials</option></select>
      <label class="opt"><input type="checkbox" id="optFallback" ${S.clientFallback ? 'checked' : ''}><span>If the same credentials are refused, create it with new ones<div class="hint">Client IDs must be unique across accounts, so keeping them can be refused while the source application still exists. New secrets are held in memory to reveal once.</div></span></label></div>` : ''}
    <label class="sel" for="optApi">API instance deployment type in the target</label>
    <select id="optApi"><option value="keep" ${S.apiDep === 'keep' ? 'selected' : ''}>Keep source (CloudHub becomes CloudHub 2.0)</option><option value="CH2" ${S.apiDep === 'CH2' ? 'selected' : ''}>CloudHub 2.0</option><option value="HY" ${S.apiDep === 'HY' ? 'selected' : ''}>Hybrid or standalone</option><option value="RTF" ${S.apiDep === 'RTF' ? 'selected' : ''}>Runtime Fabric</option></select>
    ${p && p.warnings.length ? `<div class="warn"><b>${plural(p.warnings.length, 'missing parent')}</b><ul>${p.warnings.slice(0, 4).map((w) => `<li>${esc(w.message)}</li>`).join('')}</ul>${p.warnings.length > 4 ? `and ${p.warnings.length - 4} more` : ''}</div>` : ''}
    ${p && p.added.length ? `<details class="info"><summary>${plural(p.added.length, 'parent')} added</summary><div class="loc">${p.added.slice(0, 30).map((a) => esc(a.name)).join(', ')}${p.added.length > 30 ? '…' : ''}</div></details>` : ''}
    ${p ? adminNote(p.admin) : ''}
    ${p && p.advisoryCount ? `<p class="info">${plural(p.advisoryCount, 'report-only item')} will appear in the report with next steps. They are not copied.</p>` : ''}
    ${p && newBgCount(p) && !ownerChosen() ? `<div class="warn" id="ownerMissing"><b>No business group owner chosen.</b> ${plural(newBgCount(p), 'business group')} in this selection can't be created without one, and everything inside them will be skipped. <button class="btn link" data-go="connect">Choose an owner on Connect</button></div>` : ''}
    <div class="actions">
      <button class="btn" id="dry" ${n ? '' : 'disabled'}>Run a dry run</button>
      <button class="btn go lg" id="exec" ${n && dstOk() && execCount ? '' : 'disabled'}>Migrate to ${DST_LABEL}</button>
      <p class="info">${dstOk() ? 'A dry run reads both orgs and shows what would be created. It writes nothing.' : 'Connect the Hyperforce region org to enable migration.'}</p>
    </div></div>`;
}
function refreshRail() {
  const byType = {}; S.inv.items.forEach((i) => { if (S.selected.has(i.id)) byType[i.type] = (byType[i.type] || 0) + 1; });
  $$('.rail [data-cat]').forEach((b) => {
    const k = b.dataset.cat; const total = k === 'all' ? S.inv.items.length : S.inv.items.filter((i) => i.type === k).length;
    const s = k === 'all' ? S.selected.size : byType[k] || 0;
    $('.n', b).innerHTML = `${s ? `<b>${s}</b> / ` : ''}${total}`;
  });
}
$('#view-select').addEventListener('click', (e) => {
  const cat = e.target.closest('[data-cat]');
  if (cat) { S.cat = cat.dataset.cat; S.page = 1; return renderSelect(); }
  if (e.target.id === 'more') { S.page++; return renderTable(); }
  if (e.target.id === 'all') {
    const on = e.target.checked; filtered().forEach((r) => (on ? S.selected.add(r.id) : S.selected.delete(r.id)));
    renderTable(); refreshRail(); return schedulePlan();
  }
  const row = e.target.closest('tbody tr');
  if (row && row.dataset.id) {
    const id = row.dataset.id; S.selected.has(id) ? S.selected.delete(id) : S.selected.add(id);
    renderTable(); refreshRail(); return schedulePlan();
  }
  if (e.target.id === 'selAuto') { S.inv.items.filter((i) => i.support !== 'advisory').forEach((i) => S.selected.add(i.id)); renderSelect(); return schedulePlan(); }
  if (e.target.id === 'selNone') { S.selected.clear(); renderSelect(); return schedulePlan(); }
  if (e.target.id === 'dry') return startRun(true);
  if (e.target.id === 'exec') return startRun(false);
});
$('#view-select').addEventListener('input', (e) => { if (e.target.id === 'q') { S.q = e.target.value; S.page = 1; renderTable(); } });
$('#view-select').addEventListener('change', (e) => {
  const id = e.target.id;
  if (id === 'loc') { S.loc = e.target.value; S.page = 1; renderTable(); }
  if (id === 'sup') { S.sup = e.target.value; S.page = 1; renderTable(); }
  if (id === 'optDeps') { S.includeDeps = e.target.checked; schedulePlan(); }
  if (id === 'optStop') S.stopOnError = e.target.checked;
  if (id === 'optAccess') S.access = e.target.checked;
  if (id === 'optEnt') S.copyEnt = e.target.checked;
  if (id === 'optApi') S.apiDep = e.target.value;
  if (id === 'optCreds') S.clientCreds = e.target.value;
  if (id === 'optFallback') S.clientFallback = e.target.checked;
});

/* ================================ redeploy ================================ */
const KIND_LABEL = { ch1App: 'CloudHub 1.0', ch2App: 'CloudHub 2.0', hybridApp: 'Hybrid', rtfApp: 'Runtime Fabric' };
// Status of the app in the US cloud org, grouped for filtering and colour
const rdStatusGroup = (s) => (/^(RUNNING|STARTED|APPLIED|DEPLOYED)$/i.test(s || '') ? 'running' : /^(STOPPED|UNDEPLOYED|NOT_RUNNING|STOPPING|UNDEPLOYING)$/i.test(s || '') ? 'stopped' : s ? 'other' : 'unknown');
const RD_STATUS = { running: ['Running', 'lv-auto'], stopped: ['Stopped', 'lv-checklist'], other: ['Other', 'lv-partial'], unknown: ['Unknown', 'lv-report'] };
function rdVisible(p) {
  if (S.rdKind !== 'all' && p.kind !== S.rdKind) return false;
  if (S.rdStatus !== 'all' && rdStatusGroup(p.sourceStatus) !== S.rdStatus) return false;
  const q = S.rdQ.trim().toLowerCase();
  return !q || `${p.name} ${p.sourceName} ${p.location}`.toLowerCase().includes(q);
}
// Filter without re-rendering, so the search box keeps focus while typing
function rdApplyFilter() {
  for (const tr of $$('#view-redeploy tr[data-pid]')) {
    const p = rdPlan(tr.dataset.pid); const hide = !(p && rdVisible(p));
    tr.hidden = hide;
    const det = $$('#view-redeploy tr[data-detail]').find((d) => d.dataset.detail === tr.dataset.pid); if (det) det.hidden = hide;
  }
  const shown = S.plans.filter(rdVisible).length; const el = $('#rdShown');
  if (el) el.textContent = shown === S.plans.length ? `${S.plans.length} apps` : `Showing ${shown} of ${S.plans.length} apps`;
}
const SIZE_OPTS = [0.1, 0.2, 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4];
function planNeeds(p) {
  if (p.blocked) return [];
  const n = [];
  if (!p.targetId) n.push('target');
  if (!p.runtimeVersion) n.push('runtime');
  if (p.artifact.source === 'missing') n.push('jar');
  const sec = p.secureNames.length - p.secureSet.length;
  if (sec > 0) n.push(`${sec} secure value${sec === 1 ? '' : 's'}`);
  return n;
}
function readyCell(p) {
  if (p.blocked) return `<span class="rd-state blocked">${esc(p.blocked)}</span>`;
  const n = planNeeds(p);
  return n.length ? `<span class="rd-state need">Needs ${esc(n.join(', '))}</span>` : '<span class="rd-state ready">Ready</span>';
}
function artifactCell(p) {
  const a = p.artifact;
  if (a.source === 'exchange') return `<span class="pill lv-auto">US Exchange</span><div class="loc mono">${esc(a.assetId)} ${esc(a.version)}</div>`;
  if (a.source === 'upload') return `<span class="pill lv-report">Uploaded</span><div class="loc">${esc(a.uploadName || '')}${a.uploadSize ? ` · ${(a.uploadSize / 1048576).toFixed(1)} MB` : ''}</div>`;
  return `<label class="btn small upload">Upload jar<input type="file" accept=".jar" data-upload="${esc(p.id)}" hidden></label>${a.fileName ? `<div class="loc">${esc(a.fileName)}</div>` : ''}`;
}
const targetOpts = (sel) => `<option value="">Choose…</option>${S.targets.map((t) => `<option value="${esc(t.id)}" ${t.id === sel ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}`;
function propsLabel(p) {
  const miss = p.secureNames.length - p.secureSet.length;
  return `${Object.keys(p.properties).length} plain · ${p.secureNames.length} secure${miss ? ` <b class="miss">(${miss} to enter)</b>` : ''}`;
}
function detailRow(p) {
  const props = Object.entries(p.properties);
  return `<tr class="rd-detail" data-detail="${esc(p.id)}" ${rdVisible(p) ? "" : "hidden"}><td></td><td colspan="6"><div class="rd-grid">
    <div><h5>Properties</h5>
      <div class="kv">${props.map(([k, v]) => `<div class="kv-row"><input class="mono" data-pk value="${esc(k)}" aria-label="Property name"><input class="mono" data-pv value="${esc(v)}" aria-label="Value of ${esc(k)}"><button class="btn link small" data-prm>Remove</button></div>`).join('')}</div>
      <button class="btn small" data-padd>Add property</button>
      ${p.rewrites.length ? `<p class="muted" style="margin-top:8px">Rewritten from the ID map: ${p.rewrites.map((r) => `${esc(r.key)} ${esc(r.from)} → ${esc(r.to)}`).join(', ')}</p>` : ''}</div>
    <div><h5>Secure properties</h5>${p.secureNames.length ? p.secureNames.map((n) => `<div class="field" style="margin-top:8px"><label>${esc(n)}</label><input type="password" class="mono" data-secret="${esc(n)}" autocomplete="off" placeholder="${p.secureSet.includes(n) ? 'Saved in server memory. Type to replace' : 'Enter the value for the target'}"></div>`).join('') : '<p class="muted">None.</p>'}
      <p class="muted" style="margin-top:8px">Values stay in server memory only. They are never shown again or written to the script.</p></div>
    <div><h5>Artifact</h5><p class="muted">Exchange coordinates in the US cloud org. Change them if the jar is published under another name.</p>
      <div class="gav"><input class="mono" data-gav="groupId" value="${esc(p.artifact.groupId || p.bgId)}" aria-label="Group ID"><input class="mono" data-gav="assetId" value="${esc(p.artifact.assetId || '')}" aria-label="Asset ID"><input class="mono" data-gav="version" value="${esc(p.artifact.version || '')}" aria-label="Version"></div>
      <button class="btn small" data-gavsave>Use these coordinates</button>
      <label class="opt" style="margin-top:12px"><input type="checkbox" data-f="objectStoreV2" ${p.objectStoreV2 ? 'checked' : ''}> Object Store v2</label>
      ${p.warnings.length ? `<div class="warn" style="margin-top:12px"><ul>${p.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></div>` : ''}</div>
  </div></td></tr>`;
}
function rdRow(p) {
  const open = S.rdOpen.has(p.id);
  const dis = p.blocked ? 'disabled' : '';
  const [stLabel, stCls] = RD_STATUS[rdStatusGroup(p.sourceStatus)];
  const hide = rdVisible(p) ? '' : 'hidden';
  return `<tr data-pid="${esc(p.id)}" data-kind="${esc(p.kind)}" class="${S.rdSel.has(p.id) ? 'sel' : ''} ${p.blocked ? 'blocked' : ''}" ${hide}>
    <td class="chk"><input type="checkbox" data-rdsel ${S.rdSel.has(p.id) ? 'checked' : ''} ${dis} aria-label="Select ${esc(p.name)}"></td>
    <td><input class="name" data-f="name" value="${esc(p.name)}" ${dis} aria-label="App name in the target"><div class="loc">${KIND_LABEL[p.kind] || esc(p.kind)} · ${esc(p.location)}</div>
      <div class="src-status"><span class="pill ${stCls}" title="Status in the US cloud org (${esc(stLabel)})">${esc(p.sourceStatus || 'Status unknown')}</span></div></td>
    <td class="art">${artifactCell(p)}</td>
    <td><div class="deploy-cfg">
      <div class="full"><label>Target</label><select data-f="targetId" ${dis} aria-label="Deployment target">${targetOpts(p.targetId)}</select></div>
      <div><label>Runtime</label><input class="mono small-in" data-f="runtimeVersion" value="${esc(p.runtimeVersion)}" ${dis} aria-label="Runtime version"></div>
      <div><label>Java</label><select data-f="javaVersion" ${dis} aria-label="Java version">${['8', '17'].map((v) => `<option value="${v}" ${v === (p.javaVersion || '17') ? 'selected' : ''}>${v}</option>`).join('')}</select>${p.javaVersion === '8' ? ' <span class="rd-state need" title="Upgrade to Java 17 before production" style="font-size:.7rem;margin-top:2px">Java 8</span>' : ''}</div>
      <div><label>Replicas</label><input type="number" min="1" max="16" class="small-in" data-f="replicas" value="${p.replicas}" ${dis} aria-label="Replicas"></div>
      <div><label>Size</label><select data-f="replicaSize" ${dis} aria-label="Replica size">${SIZE_OPTS.map((x) => `<option value="${x}" ${x === p.replicaSize ? 'selected' : ''}>${x} vCore</option>`).join('')}</select></div>
    </div></td>
    <td class="ctr"><input type="checkbox" data-f="start" ${p.start ? 'checked' : ''} ${dis} aria-label="Start after deploy"></td>
    <td><button class="btn link small" data-toggle aria-expanded="${open}">${propsLabel(p)}</button></td>
    <td class="st">${readyCell(p)}</td></tr>${open ? detailRow(p) : ''}`;
}
function renderRedeploy() {
  const v = $('#view-redeploy');
  const plans = S.plans;
  const usable = plans.filter((p) => !p.blocked);
  const sel = plans.filter((p) => S.rdSel.has(p.id));
  const ready = sel.filter((p) => !planNeeds(p).length);
  const kinds = ['ch1App', 'ch2App', 'hybridApp', 'rtfApp'].filter((k) => plans.some((p) => p.kind === k));
  const stCount = (g) => plans.filter((p) => rdStatusGroup(p.sourceStatus) === g).length;
  v.innerHTML = `
    <div class="scan-head"><div><h2>Redeploy apps</h2>
      <p class="lead">Moves Mule 4 apps from CloudHub 1.0 or CloudHub 2.0 to CloudHub 2.0 in the Hyperforce region. Each jar is republished to the target Exchange, then deployed with the settings below. Hybrid and Runtime Fabric apps are listed with their status for review; deploy those through Runtime Manager after registering their runtimes. Run the control-plane migration first, so business groups, environments and API instances already exist.</p></div>
      <div class="row"><button class="btn ${plans.length ? '' : 'primary lg'}" id="rdLoad" ${S.rdLoading ? 'disabled' : ''}>${S.rdLoading ? 'Reading apps…' : plans.length ? 'Reload from US cloud' : 'Load apps'}</button></div></div>
    ${S.targetsErr ? `<div class="warnlist">${esc(S.targetsErr)}</div>` : ''}
    ${plans.length ? `
    <div class="toolbar rd-filter">
      <input id="rdQ" type="search" placeholder="Search apps by name or location" value="${esc(S.rdQ)}" aria-label="Search apps">
      <div class="status-chips" id="rdKinds" role="group" aria-label="Filter by runtime">${['all', ...kinds].map((k) => `<button data-rdkind="${k}" class="${S.rdKind === k ? 'active' : ''}">${k === 'all' ? 'All' : KIND_LABEL[k]} ${k === 'all' ? plans.length : plans.filter((p) => p.kind === k).length}</button>`).join('')}</div>
      <label>Status in US cloud <select id="rdStatus">${['all', 'running', 'stopped', 'other', 'unknown'].filter((g) => g === 'all' || stCount(g)).map((g) => `<option value="${g}" ${S.rdStatus === g ? 'selected' : ''}>${g === 'all' ? 'All' : RD_STATUS[g][0]} (${g === 'all' ? plans.length : stCount(g)})</option>`).join('')}</select></label>
      <span class="muted" id="rdShown"></span>
    </div>
    <div class="bulk">
      <span><b>${sel.length}</b> of ${usable.length} selected</span>
      <label>Target for selected <select id="rdBulkTarget">${targetOpts('')}</select></label>
      <label>Runtime <input id="rdBulkRuntime" class="mono small-in" placeholder="e.g. 4.6.0"></label>
      <label>Java <select id="rdBulkJava"><option value="">—</option><option value="8">8</option><option value="17">17</option></select></label>
      <button class="btn small" id="rdBulkApply" ${sel.length ? '' : 'disabled'}>Apply to selected</button>
      <button class="btn link small" id="rdSelAll">${sel.length === usable.length ? 'Clear selection' : 'Select all'}</button>
    </div>
    ${plans.some((p) => p.javaVersion === '8') ? '<div class="warn" style="margin:12px 0"><ul><li>Apps marked <b>Java 8</b> ran on a pre-4.6 Mule runtime. They will deploy with Java 8, but you should upgrade them to Java 17 before going to production on Hyperforce.</li></ul></div>' : ''}
    <div class="tablewrap"><table class="rd-table"><thead><tr><th class="chk"><input type="checkbox" id="rdAll" aria-label="Select all apps" ${sel.length === usable.length && usable.length ? 'checked' : ''}></th><th>App</th><th>Artifact</th><th>Deployment settings</th><th class="ctr">Start</th><th>Properties</th><th>Status</th></tr></thead>
      <tbody>${plans.map(rdRow).join('')}</tbody></table></div>
    <div class="rd-actions">
      <p class="muted">${ready.length} of ${sel.length} selected app${sel.length === 1 ? ' is' : 's are'} ready. Apps are deployed <b>stopped</b> unless you tick Start, so nothing processes messages before cutover.</p>
      <div class="row">
        <a class="btn" id="rdScript" href="/api/redeploy/script?ids=${encodeURIComponent(sel.map((p) => p.id).join(','))}" ${sel.length ? '' : 'aria-disabled="true"'}>Export CLI script</a>
        <button class="btn" id="rdDry" ${sel.length ? '' : 'disabled'}>Run a dry run</button>
        <button class="btn go lg" id="rdRun" ${ready.length ? '' : 'disabled'}>Redeploy ${ready.length || ''} app${ready.length === 1 ? '' : 's'}</button>
      </div></div>` : `<div class="empty">${S.inv && !S.inv.items.some((i) => ['ch1App', 'ch2App', 'hybridApp', 'rtfApp'].includes(i.type)) ? 'The scan found no apps.' : 'Load the apps found by the scan to review their status and plan their redeploy.'}</div>`}`;
  rdApplyFilter();
}
function rdPlan(id) { return S.plans.find((p) => p.id === id); }
function rdRefreshRow(id) {
  const p = rdPlan(id); const tr = $$('#view-redeploy tr[data-pid]').find((r) => r.dataset.pid === id); if (!p || !tr) return;
  $('.st', tr).innerHTML = readyCell(p);
  $('[data-toggle]', tr).innerHTML = propsLabel(p);
  $('.art', tr).innerHTML = artifactCell(p);
  rdRefreshFooter();
}
function rdRefreshFooter() {
  const sel = S.plans.filter((p) => S.rdSel.has(p.id)); const ready = sel.filter((p) => !planNeeds(p).length);
  const b = $('#rdRun'); if (!b) return;
  b.disabled = !ready.length; b.textContent = `Redeploy ${ready.length || ''} app${ready.length === 1 ? '' : 's'}`;
  $('#rdDry').disabled = !sel.length; $('#rdBulkApply').disabled = !sel.length;
  $('#rdScript').href = `/api/redeploy/script?ids=${encodeURIComponent(sel.map((p) => p.id).join(','))}`;
  $('.rd-actions .muted').innerHTML = `${ready.length} of ${sel.length} selected app${sel.length === 1 ? ' is' : 's are'} ready. Apps are deployed <b>stopped</b> unless you tick Start, so nothing processes messages before cutover.`;
  $('.bulk span').innerHTML = `<b>${sel.length}</b> of ${S.plans.filter((p) => !p.blocked).length} selected`;
}
async function rdSave(id, patch) {
  try {
    const p = await api('PUT', `/api/redeploy/plans/${encodeURIComponent(id)}`, patch);
    S.plans = S.plans.map((x) => (x.id === id ? p : x)); rdRefreshRow(id); return p;
  } catch (e) { toast(e.message); return null; }
}
function rdPropsFrom(row) {
  const o = {}; $$('.kv-row', row).forEach((r) => { const k = $('[data-pk]', r).value.trim(); if (k) o[k] = $('[data-pv]', r).value; }); return o;
}
async function rdLoad() {
  S.rdLoading = true; renderRedeploy();
  try {
    const [r, t] = await Promise.all([api('POST', '/api/redeploy/prepare'), api('GET', '/api/target/targets')]);
    S.plans = r.plans.sort((a, b) => a.location.localeCompare(b.location) || a.name.localeCompare(b.name));
    S.targets = Array.isArray(t) ? t : (t.targets || []); S.targetsErr = Array.isArray(t) ? '' : (t.error || '');
    if (!S.rdSel.size) S.plans.filter((p) => !p.blocked).forEach((p) => S.rdSel.add(p.id));
    if (r.errors.length) toast(`${plural(r.errors.length, 'app')} could not be read: ${r.errors[0]}`);
  } catch (e) { toast(e.message); }
  S.rdLoading = false; renderRedeploy();
}
async function startRedeploy(dryRun) {
  const ids = S.plans.filter((p) => S.rdSel.has(p.id) && (dryRun || !planNeeds(p).length)).map((p) => p.id);
  if (!ids.length) return toast('Select at least one app');
  if (!dryRun && !window.confirm(`Redeploy ${plural(ids.length, 'app')} to CloudHub 2.0 in the Hyperforce region?\n\nApps that already exist in the target are left unchanged.`)) return;
  try {
    const { jobId } = await api('POST', '/api/redeploy/run', { ids, dryRun });
    S.runJob = { id: jobId, kind: 'redeploy', status: 'running', results: [], logs: [], done: 0, total: ids.length, dryRun }; S.runFilter = 'all';
    animReset(); S.busy = true; renderRoute(); go('run');
    const j = await poll(jobId, (j) => { S.runJob = { ...S.runJob, ...j, logs: [...S.runJob.logs, ...j.logs] }; updateRun(false, j.logs); animFeed(S.runJob.results); });
    S.busy = false; S.runJob = { ...S.runJob, status: j.status }; if (!dryRun && j.status === 'done') S.rdDone = true;
    S.state = await api('GET', '/api/state');
    renderRoute(); renderSteps(); updateRun(false, []); animMaybeDone();
    toast(j.status === 'cancelled' ? 'Run stopped' : dryRun ? 'Redeploy dry run finished' : 'Redeploy finished');
  } catch (err) { S.busy = false; renderRoute(); toast(err.message); }
}
$('#view-redeploy').addEventListener('click', async (e) => {
  const t = e.target;
  if (t.id === 'rdLoad') return rdLoad();
  if (t.id === 'rdDry') return startRedeploy(true);
  if (t.id === 'rdRun') return startRedeploy(false);
  if (t.id === 'rdScript' && !S.rdSel.size) { e.preventDefault(); return toast('Select at least one app'); }
  const kb = t.closest('[data-rdkind]');
  if (kb) { S.rdKind = kb.dataset.rdkind; $$('#rdKinds button').forEach((b) => b.classList.toggle('active', b === kb)); return rdApplyFilter(); }
  if (t.id === 'rdSelAll' || t.id === 'rdAll') { // applies to the apps currently shown by the search and filters
    const usable = S.plans.filter((p) => !p.blocked && rdVisible(p));
    if (usable.length && usable.every((p) => S.rdSel.has(p.id))) usable.forEach((p) => S.rdSel.delete(p.id)); else usable.forEach((p) => S.rdSel.add(p.id));
    return renderRedeploy();
  }
  if (t.id === 'rdBulkApply') {
    const target = $('#rdBulkTarget').value; const rt = $('#rdBulkRuntime').value.trim(); const jv = $('#rdBulkJava').value;
    if (!target && !rt && !jv) return toast('Choose a target, runtime version or Java version first');
    const patch = {}; if (target) patch.targetId = target; if (rt) patch.runtimeVersion = rt; if (jv) patch.javaVersion = jv;
    await Promise.all([...S.rdSel].map((id) => rdSave(id, patch))); renderRedeploy(); return toast(`Applied to ${plural(S.rdSel.size, 'app')}`);
  }
  const row = t.closest('tr[data-pid]') || (t.closest('tr[data-detail]') && $$('#view-redeploy tr[data-pid]').find((r) => r.dataset.pid === t.closest('tr[data-detail]').dataset.detail));
  if (!row) return;
  const id = row.dataset.pid;
  if (t.hasAttribute('data-toggle')) { S.rdOpen.has(id) ? S.rdOpen.delete(id) : S.rdOpen.add(id); return renderRedeploy(); }
  const detail = t.closest('tr[data-detail]');
  if (t.hasAttribute('data-padd')) { $('.kv', detail).insertAdjacentHTML('beforeend', '<div class="kv-row"><input class="mono" data-pk placeholder="name" aria-label="Property name"><input class="mono" data-pv placeholder="value" aria-label="Property value"><button class="btn link small" data-prm>Remove</button></div>'); return; }
  if (t.hasAttribute('data-prm')) { t.closest('.kv-row').remove(); return rdSave(id, { properties: rdPropsFrom(detail) }); }
  if (t.hasAttribute('data-gavsave')) {
    const g = {}; $$('[data-gav]', detail).forEach((i) => { g[i.dataset.gav] = i.value.trim(); });
    await rdSave(id, { artifact: { source: 'exchange', ...g } }); return toast('Artifact coordinates saved');
  }
});
$('#view-redeploy').addEventListener('input', (e) => {
  if (e.target.id === 'rdQ') { S.rdQ = e.target.value; rdApplyFilter(); }
});
$('#view-redeploy').addEventListener('change', async (e) => {
  const t = e.target;
  if (t.id === 'rdStatus') { S.rdStatus = t.value; return rdApplyFilter(); }
  if (t.id === 'rdQ' || t.id === 'rdBulkTarget' || t.id === 'rdBulkRuntime' || t.id === 'rdBulkJava') return;
  const host = t.closest('tr[data-pid]') || t.closest('tr[data-detail]'); if (!host) return;
  const id = host.dataset.pid || host.dataset.detail;
  if (t.hasAttribute('data-rdsel')) { t.checked ? S.rdSel.add(id) : S.rdSel.delete(id); host.classList.toggle('sel', t.checked); return rdRefreshFooter(); }
  if (t.dataset.upload) {
    const f = t.files[0]; if (!f) return;
    try {
      let res;
      try { res = await fetch(`/api/redeploy/plans/${encodeURIComponent(id)}/artifact?name=${encodeURIComponent(f.name)}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', ...HM_HEADERS }, body: f }); } catch { netDown(); throw new Error(`${NET_MESSAGE} The upload did not finish: choose the file again.`); }
      netUp(true); S.lastApiAt = Date.now();
      const j = await res.json(); if (!res.ok) throw new Error(j.error || 'Upload failed');
      S.plans = S.plans.map((x) => (x.id === id ? j : x)); rdRefreshRow(id); toast(`Uploaded ${f.name}`);
    } catch (err) { toast(err.message); }
    return;
  }
  if (t.dataset.secret) { const v = t.value; if (!v) return; t.value = ''; const p = await rdSave(id, { secrets: { [t.dataset.secret]: v } }); if (p) t.placeholder = 'Saved in server memory. Type to replace'; return; }
  if (t.hasAttribute('data-pk') || t.hasAttribute('data-pv')) return rdSave(id, { properties: rdPropsFrom(host) });
  const f = t.dataset.f; if (!f) return;
  const val = t.type === 'checkbox' ? t.checked : f === 'replicaSize' ? Number(t.value) : f === 'replicas' ? Number(t.value) : t.value;
  const p = await rdSave(id, { [f]: val });
  if (p && f === 'name' && p.name !== t.value) t.value = p.name; // server normalises names to CloudHub rules
});

/* ================================ credentials ================================ */
async function loadCreds() {
  try { S.creds = await api('GET', '/api/credentials'); } catch { S.creds = []; }
  renderCreds();
}
function renderCreds() {
  const el = $('#credPanel'); if (!el) return;
  if (!S.creds.length) { el.innerHTML = ''; return; }
  el.innerHTML = `<div class="creds"><div class="creds-h"><h3>Credentials created in the target</h3><p class="muted">Held in server memory only. Each value can be revealed once, then it is wiped. Store it in your vault straight away.</p></div>
    <table><tbody>${S.creds.map((c) => `<tr><td><div class="nm">${esc(c.label)}</div><div class="loc">${esc(c.kind)}</div></td>
      <td class="cred-v">${S.revealed[c.id] ? `<code class="secret">${esc(S.revealed[c.id])}</code> <button class="btn small" data-copy="${esc(c.id)}">Copy</button>` : c.available ? `<button class="btn small" data-reveal="${esc(c.id)}">Reveal once</button>` : '<span class="muted">Revealed</span>'}</td></tr>`).join('')}</tbody></table></div>`;
}
async function revealCred(id) {
  if (!window.confirm('Reveal this value now? It can be shown only once. Copy it into your vault before leaving this page.')) return;
  try { const r = await api('POST', `/api/credentials/${encodeURIComponent(id)}/reveal`); S.revealed[id] = r.value; } catch (e) { toast(e.message); }
  await loadCreds();
}

/* ================================ cutover ================================ */
const CO_CHECKS = [
  ['allow', 'Downstream allowlists include the target egress IPs'],
  ['dns', 'DNS or API consumers are ready to switch to the target endpoints'],
  ['mq', 'Source Anypoint MQ queues are drained, or a bridge is ready'],
  ['ok', 'The business owner approved this wave'],
];
// How ready an app is for the cutover, from the live state of both apps (lib/cutover.js classify)
const CO_READY = { ready: ['Ready to switch', 'ready'], switched: ['Already switched', 'ready'], waiting: ['Waiting for the Hyperforce app', 'need'], attention: ['Needs attention', 'blocked'] };
const CO_STATE = { pending: ['Not cut over', 'need'], switched: ['Cut over', 'ready'], 'rolled-back': ['Rolled back', 'blocked'], attention: ['Needs attention', 'need'], starting: ['Still starting', 'need'] };
async function coLoad() { try { S.coApps = await api('GET', '/api/cutover/apps'); } catch (e) { toast(e.message); S.coApps = []; } }
async function renderCutover() {
  const v = $('#view-cutover');
  if (!S.coApps.length) await coLoad();
  const sel = S.coApps.filter((a) => S.coSel.has(a.id));
  const allChecked = CO_CHECKS.every(([k]) => S.coChecks.has(k));
  v.innerHTML = `
    <div class="scan-head"><div><h2>Cutover</h2>
      <p class="lead">The cutover reads the live state of the US app and the Hyperforce app, one app at a time. <b>Verify and switch</b> (recommended): you start the Hyperforce apps yourself, by hand or from CI/CD, and the cutover stops the US app only for apps whose Hyperforce app is Running. Nothing is started for you, and nothing is rolled back because a start took long. Cut over one wave at a time.</p></div>
      <div class="row"><button class="btn" id="coReload" title="Read the state of every app again">Re-check</button></div></div>
    <div class="co-grid">
      <div class="co-card"><h3>Before you cut over</h3><p class="muted">These are done outside the utility. Tick each one to enable the cutover.</p>
        ${CO_CHECKS.map(([k, t]) => `<label class="opt"><input type="checkbox" data-check="${k}" ${S.coChecks.has(k) ? 'checked' : ''}><span>${esc(t)}</span></label>`).join('')}</div>
      <div class="co-card"><h3>How to cut over</h3>
        <label class="opt"><input type="radio" name="coMode" id="coModeVerify" value="verify" ${S.coMode === 'verify' ? 'checked' : ''}><span><b>Verify and switch</b> (recommended)<div class="hint">You start the Hyperforce apps, by hand or from CI/CD. For every selected app whose Hyperforce app is Running, the US app is stopped. The others are left alone and listed as waiting: run it again later.</div></span></label>
        <label class="opt"><input type="radio" name="coMode" id="coModeStart" value="start" ${S.coMode === 'start' ? 'checked' : ''}><span><b>Start the Hyperforce apps for me</b><div class="hint">Stops the US app, starts the Hyperforce app and waits for it. If it is slow, nothing is rolled back: it is reported as still starting.</div></span></label>
        <div id="coStartOpts" ${S.coMode === 'start' ? '' : 'hidden'}>
          <label class="opt"><span>Wait up to <input type="number" id="coWait" min="1" max="120" value="${Number(S.coWait) || 15}" style="width:5em"> minutes for each app to be Running</span></label>
          <label class="opt"><input type="checkbox" id="coAuto" ${S.coAuto ? 'checked' : ''}><span>Roll back if the platform reports the Hyperforce app Failed<div class="hint">Only a reported failure rolls back. A start that is merely slow never does.</div></span></label>
        </div>
        <label class="opt"><input type="checkbox" id="coKeep" ${S.coKeep ? 'checked' : ''}><span>Keep the US app running (parallel run)<div class="hint">Only for apps that are safe to run twice, such as request/response APIs without schedulers.</div></span></label></div>
    </div>
    ${S.caps && S.caps.cutoverManual ? `<div class="co-card" id="coManual" style="margin-top:18px"><h3>Also needs a person</h3><p class="muted">No API covers these, so the utility can't do or check them. They don't block the cutover.</p><ul class="co-manual">${S.caps.cutoverManual.map((m) => `<li><b>${esc(m.title)}</b> <span class="muted">(${esc(m.who)})</span><div class="hint">${esc(m.text)}</div></li>`).join('')}</ul></div>` : ''}
    ${S.coApps.length ? `<div class="tablewrap" style="margin-top:18px"><table class="sel-table"><thead><tr><th class="chk"><input type="checkbox" id="coAll" aria-label="Select all apps" ${sel.length === S.coApps.length ? 'checked' : ''}></th><th>App</th><th>From</th><th>Target deployment</th><th>US app</th><th>Hyperforce app</th><th>Ready?</th><th>State</th></tr></thead><tbody>
      ${S.coApps.map((a) => { const ts = a.targetStatus || ''; const notRunning = ts && !/^(RUNNING|STARTED)$/i.test(ts); return `<tr data-co="${esc(a.id)}" class="${S.coSel.has(a.id) ? 'sel' : ''}"><td class="chk"><input type="checkbox" tabindex="-1" aria-label="Select ${esc(a.name)}" ${S.coSel.has(a.id) ? 'checked' : ''}></td>
        <td class="nm">${esc(a.name)}</td><td class="loc">${a.kind === 'ch1App' ? 'CloudHub 1.0' : 'CloudHub 2.0'} · ${esc(a.location)}</td>
        <td class="mono loc">${esc(a.deploymentId)}</td><td>${esc(a.sourceStatus || '—')}</td><td><span class="rd-state ${notRunning ? 'need' : ts ? 'ready' : ''}">${esc(ts || '—')}</span></td><td>${a.readiness ? `<span class="rd-state ${CO_READY[a.readiness][1]}" title="${esc(a.hint || '')}">${CO_READY[a.readiness][0]}</span>` : '<span class="muted">—</span>'}</td><td><span class="rd-state ${(CO_STATE[a.cutover] || CO_STATE.pending)[1]}">${(CO_STATE[a.cutover] || CO_STATE.pending)[0]}</span></td></tr>`; }).join('')}
      </tbody></table></div>
    <div class="rd-actions">
      <p class="muted">${sel.length} selected.${allChecked ? '' : ' Tick all four checks to enable the cutover.'}${S.coMode === 'verify' ? ' Apps that are not ready are listed as waiting and left alone.' : ''}</p>
      <div class="row"><button class="btn" id="coDry" ${sel.length ? '' : 'disabled'}>Run a dry run</button>
        <button class="btn" id="coRestart" ${sel.length ? '' : 'disabled'}>Restart selected</button>
        <button class="btn" id="coBack" ${sel.length ? '' : 'disabled'}>Roll back selected</button>
        <button class="btn go lg" id="coRun" ${sel.length && allChecked ? '' : 'disabled'}>Cut over ${sel.length || ''} app${sel.length === 1 ? '' : 's'}</button></div></div>`
    : '<div class="empty">No redeployed apps yet. Redeploy apps first; they appear here once they exist in the target.</div>'}`;
}
async function startCutover(action, dryRun) {
  const ids = S.coApps.filter((a) => S.coSel.has(a.id)).map((a) => a.id);
  if (!ids.length) return toast('Select at least one app');
  if (!dryRun && !window.confirm(action === 'cutover' && S.coMode === 'verify' ? `Switch ${plural(ids.length, 'app')}? For each app whose Hyperforce app is Running, the US app is stopped${S.coKeep ? ' (unless you chose parallel run)' : ''}. Apps that are not Running yet are left alone.` : action === 'rollback' ? `Roll back ${plural(ids.length, 'app')}? The target apps are stopped and the US apps started again.` : action === 'restart' ? `Restart ${plural(ids.length, 'app')} in the Hyperforce region? The US apps are not affected.` : `Cut over ${plural(ids.length, 'app')} now? The US apps are stopped${S.coKeep ? ' (unless you chose parallel run)' : ''} and the target apps started.`)) return;
  try {
    const { jobId } = await api('POST', '/api/cutover/run', { ids, action, dryRun, autoRollback: S.coAuto, keepSource: S.coKeep, mode: S.coMode, waitMinutes: Number(S.coWait) || 15 });
    S.runJob = { id: jobId, kind: 'cutover', action, mode: action === 'cutover' ? S.coMode : null, status: 'running', results: [], logs: [], done: 0, total: ids.length, dryRun }; S.runFilter = 'all';
    animReset(); S.busy = true; renderRoute(); go('run');
    const j = await poll(jobId, (j) => { S.runJob = { ...S.runJob, ...j, logs: [...S.runJob.logs, ...j.logs] }; updateRun(false, j.logs); animFeed(S.runJob.results); });
    S.busy = false; S.runJob = { ...S.runJob, status: j.status }; if (!dryRun && action === 'cutover' && j.status === 'done') S.coDone = true;
    await coLoad(); S.state = await api('GET', '/api/state');
    renderRoute(); renderSteps(); updateRun(false, []); animMaybeDone();
    toast(j.status === 'cancelled' ? 'Run stopped' : `${runTitle(S.runJob)} finished`);
  } catch (err) { S.busy = false; renderRoute(); toast(err.message); }
}
$('#view-cutover').addEventListener('click', async (e) => {
  const t = e.target;
  if (t.id === 'coReload') { await coLoad(); return renderCutover(); }
  if (t.id === 'coDry') return startCutover('cutover', true);
  if (t.id === 'coRun') return startCutover('cutover', false);
  if (t.id === 'coRestart') return startCutover('restart', false);
  if (t.id === 'coBack') return startCutover('rollback', false);
  if (t.id === 'coAll') { if (t.checked) S.coApps.forEach((a) => S.coSel.add(a.id)); else S.coSel.clear(); return renderCutover(); }
  const row = t.closest('tr[data-co]');
  if (row) { const id = row.dataset.co; S.coSel.has(id) ? S.coSel.delete(id) : S.coSel.add(id); return renderCutover(); }
});
$('#view-cutover').addEventListener('change', (e) => {
  const t = e.target;
  if (t.dataset.check) {
    t.checked ? S.coChecks.add(t.dataset.check) : S.coChecks.delete(t.dataset.check);
    const all = CO_CHECKS.every(([k]) => S.coChecks.has(k)); const n = S.coApps.filter((a) => S.coSel.has(a.id)).length;
    const b = $('#coRun'); if (b) b.disabled = !(n && all);
    const hint = $('#view-cutover .rd-actions .muted'); if (hint) hint.textContent = `${n} selected.${all ? '' : ' Tick all four checks to enable the cutover.'}`;
    return;
  }
  if (t.name === 'coMode') { S.coMode = t.value; return renderCutover(); }
  if (t.id === 'coWait') S.coWait = Math.min(120, Math.max(1, Number(t.value) || 15));
  if (t.id === 'coAuto') S.coAuto = t.checked;
  if (t.id === 'coKeep') S.coKeep = t.checked;
});

/* ================================ run + animation ================================ */
const VERB = { created: 'Created', mapped: 'Mapped', exists: 'Already in target', 'would-create': 'Would create', partial: 'Partly done', failed: 'Failed', skipped: 'Skipped', advisory: 'Listed for manual move', pending: 'Pending', switched: 'Cut over', 'rolled-back': 'Rolled back' };
const BUCKET = { created: 'created', mapped: 'created', 'would-create': 'created', exists: 'exists', partial: 'failed', failed: 'failed', skipped: 'failed', advisory: 'advisory', pending: 'pending', switched: 'created', 'rolled-back': 'exists' };
const A = { gen: 0, queue: [], seen: 0, inflight: 0, timer: null, launched: 0, landed: { created: 0, exists: 0, failed: 0, advisory: 0, pending: 0 } };

function animReset() {
  clearTimeout(A.timer);
  Object.assign(A, { gen: A.gen + 1, queue: [], seen: 0, inflight: 0, timer: null, launched: 0, landed: { created: 0, exists: 0, failed: 0, advisory: 0, pending: 0 } });
}
function animFeed(results) {
  for (let i = A.seen; i < results.length; i++) A.queue.push(results[i]);
  A.seen = results.length;
  if (!A.timer) animTick();
}
function animTick() {
  if (!A.queue.length) { A.timer = null; animMaybeDone(); return; }
  launch(A.queue.shift());
  const backlog = A.queue.length;
  A.timer = setTimeout(animTick, REDUCE ? 0 : backlog > 30 ? 70 : backlog > 10 ? 150 : 280);
}
function launch(r) {
  A.launched++;
  const types = S.state.types;
  const now = $('#stNow');
  if (now) now.innerHTML = `${esc(VERB[r.status] || r.status)} <b>${esc(singular(types[r.type].label).toLowerCase())} ${esc(r.name)}</b>`;
  const remain = $('#stRemain'); if (remain) remain.textContent = Math.max(0, (S.runJob.total || 0) - A.launched);
  const lane = $('#stage .lane');
  if (REDUCE || !lane) { land(r); return; }
  const dur = A.queue.length > 30 ? 750 : 1150;
  const el = document.createElement('div');
  el.className = `pkt ${S.runJob.dryRun ? 'dry' : ''} ${BUCKET[r.status] || ''}`;
  el.style.setProperty('--dx', `${lane.clientWidth}px`);
  el.style.setProperty('--dur', `${dur}ms`);
  el.innerHTML = `<span>${esc(singular(types[r.type].label))} · ${esc(r.name)}</span>`;
  lane.appendChild(el);
  A.inflight++;
  const gen = A.gen; // packets from a previous render must not land twice
  setTimeout(() => { el.remove(); if (gen !== A.gen) return; A.inflight--; land(r); animMaybeDone(); }, dur);
}
function land(r) {
  const b = BUCKET[r.status] || 'created';
  A.landed[b]++;
  paintTally();
  const dst = $('#stage .plane.dst');
  if (dst && !REDUCE) { dst.classList.remove('hit', 'hit-bad'); void dst.offsetWidth; dst.classList.add(b === 'failed' ? 'hit-bad' : 'hit'); }
}
function paintTally() {
  const t = $('#stTally'); if (!t) return;
  const dry = S.runJob.dryRun;
  const L = A.landed;
  const co = S.runJob.kind === 'cutover';
  const parts = [['created', co ? (dry ? 'would switch' : 'switched') : (dry ? 'would create' : 'created'), L.created], ['exists', co ? 'rolled back' : 'already there', L.exists], ['advisory', 'report only', L.advisory], ['pending', 'pending (invitation or approval)', L.pending], ['failed', 'need attention', L.failed]];
  t.innerHTML = parts.filter(([, , n]) => n).map(([k, l, n]) => `<span class="t-${k}">${n} ${l}</span>`).join('') || '<span>waiting</span>';
  const total = Math.max(1, S.runJob.total || 1);
  const done = L.created + L.exists + L.advisory + L.pending + L.failed;
  const d = $('#stDone'); if (d) d.textContent = done;
  const lit = Math.round((done / total) * 18);
  $$('#stage .plane.dst .stack i').forEach((c, i) => c.classList.toggle('lit', i < lit));
}
function animMaybeDone() {
  const j = S.runJob; const stage = $('#stage');
  if (!stage || !j || j.status === 'running' || A.queue.length || A.inflight) return;
  stage.classList.add('done');
  const now = $('#stNow');
  const failed = A.landed.failed;
  if (now) now.innerHTML = j.status === 'failed' ? '<b>The run stopped.</b> See the activity log.' : `<b>${runTitle(j)} complete.</b> ${failed ? `${plural(failed, 'item needs', 'items need')} attention.` : 'No failures.'}`;
}
function animInstant(results) { // render a finished run without replaying it
  animReset(); A.seen = results.length; A.launched = results.length;
  results.forEach((r) => { A.landed[BUCKET[r.status] || 'created']++; });
  paintTally(); const remain = $('#stRemain'); if (remain) remain.textContent = 0;
  animMaybeDone();
}

// Business groups (other than the root, which is mapped) that the selection and its added parents would create
function newBgCount(p) {
  const byId = new Map(((S.inv && S.inv.items) || []).map((i) => [i.id, i]));
  return [...S.selected, ...(((p && p.added) || []).map((a) => a.id))].filter((id) => { const it = byId.get(id); return it && it.type === 'businessGroup' && !(it.meta && it.meta.isRoot); }).length;
}
const ownerChosen = () => !!(S.state && S.state.config.target && S.state.config.target.ownerId);
async function startRun(dryRun) {
  const p = S.plan || await api('POST', '/api/plan', { ids: [...S.selected], includeDeps: S.includeDeps, access: accessOpts() });
  const writes = p.total - p.advisoryCount;
  // Business groups can't be created without an owner, and everything inside them would be skipped
  const newBgs = newBgCount(p);
  if (newBgs && !ownerChosen()) {
    const msg = `No business group owner is chosen on the Connect page, so ${plural(newBgs, 'business group')} can't be created, and everything inside them will be skipped.`;
    if (dryRun) toast(msg);
    else if (!window.confirm(`${msg}\n\nCancel to choose an owner first, or OK to continue anyway.`)) return go('connect');
  }
  if (!dryRun && !window.confirm(`Create up to ${plural(writes, 'item')} in the Hyperforce region org?\n\nExisting items are left untouched and the run can be repeated safely. Run a dry run first if you haven't.`)) return;
  try {
    const { jobId } = await api('POST', '/api/migrate', { ids: [...S.selected], includeDeps: S.includeDeps, dryRun, stopOnError: S.stopOnError, apiDeploymentType: S.apiDep, copyEntitlements: S.copyEnt, clientAppCredentials: S.clientCreds, fallbackNewCredentials: S.clientFallback, access: accessOpts() });
    S.runJob = { id: jobId, kind: 'migrate', status: 'running', results: [], logs: [], done: 0, total: p.total, dryRun }; S.runFilter = 'all';
    animReset(); S.busy = true; renderRoute(); go('run');
    const j = await poll(jobId, (j) => {
      S.runJob = { ...S.runJob, ...j, logs: [...S.runJob.logs, ...j.logs] };
      updateRun(false, j.logs); animFeed(S.runJob.results);
    });
    S.busy = false; S.runJob = { ...S.runJob, status: j.status }; S.state = await api('GET', '/api/state');
    renderRoute(); renderSteps(); updateRun(false, []); animMaybeDone(); loadCreds();
    toast(j.status === 'cancelled' ? 'Run stopped' : dryRun ? 'Dry run finished' : 'Migration finished');
  } catch (err) { S.busy = false; renderRoute(); toast(err.message); }
}

const statusOrder = ['failed', 'partial', 'skipped', 'pending', 'created', 'switched', 'rolled-back', 'mapped', 'exists', 'would-create', 'advisory'];
const runTitle = (j) => {
  if (j.kind === 'cutover') { const a = j.action === 'rollback' ? 'Rollback' : j.action === 'restart' ? 'Restart' : 'Cutover'; return j.dryRun ? `${a} dry run` : a; }
  return j.kind === 'redeploy' ? (j.dryRun ? 'Redeploy dry run' : 'Redeploy') : (j.dryRun ? 'Dry run' : 'Migration');
};
function renderRun() {
  const j = S.runJob; if (!j) return;
  const src = S.state.status.source; const dst = S.state.status.target;
  $('#view-run').innerHTML = `
    <div class="runhead"><div><h2>${runTitle(j)}<span class="state" id="runState"></span></h2>
      <p class="lead" id="runLead"></p></div><div class="run-actions" id="runActions"></div></div>
    <div class="stage" id="stage" role="img" aria-label="${runTitle(j)} progress from ${SRC_LABEL} to ${DST_LABEL}">
      ${j.dryRun ? '<div class="dry-flag">Dry run: nothing is written</div>' : ''}
      <div class="plane src"><span class="p-tag">${SRC_LABEL}</span><div class="p-name">${esc(src && src.orgName)}</div>
        <div class="p-count"><span id="stRemain">${j.total || 0}</span><small>waiting</small></div><div class="stack">${'<i></i>'.repeat(18)}</div></div>
      <div class="lane"><svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><path class="arc" d="M0,58 Q50,-30 100,58" vector-effect="non-scaling-stroke"/></svg><div class="now" id="stNow">Preparing…</div></div>
      <div class="plane dst"><span class="p-tag">${DST_LABEL}</span><div class="p-name">${esc(dst && dst.orgName)}</div>
        <div class="p-count"><span id="stDone">0</span><small>of ${j.total || 0} done</small></div><div class="stack">${'<i></i>'.repeat(18)}</div><div class="tally" id="stTally"></div></div>
    </div>
    <div id="pausePanel"></div>
    <div class="status-chips" id="chips"></div>
    <div class="tablewrap"><table><thead><tr><th>Status</th><th>Type</th><th>Name</th><th>Result</th></tr></thead><tbody id="runRows"></tbody></table></div>
    <div id="policyCheck"></div>
    <div id="appReport"></div>
    <div id="credPanel"></div>
    <details style="margin-top:16px"><summary class="muted" style="cursor:pointer">Activity log</summary><div class="log" id="runLog"></div></details>`;
  S.pcKey = null; S.arKey = null; // the report tables were just cleared with the view
  updateRun(true);
  loadCreds();
  if (j.status !== 'running') animInstant(j.results || []); else { animReset(); animFeed(j.results || []); }
}
// PR-026: after a real run, the policies of every API instance it touched, source against target (names and counts only)
function policyCheckBlock(rows) {
  if (!rows || !rows.length) return '';
  const off = rows.filter((r) => r.result !== 'match');
  const names = (l) => ((l && l.length) ? l.map(esc).join(', ') : '—');
  return `<div class="policy-check"><h3>Policy check</h3>
    <p class="muted">${plural(rows.length, 'API instance')} compared, source against target. ${off.length ? `${off.length} differ.` : 'The policies match.'} Policy names only; no configuration values are shown.</p>
    <div class="tablewrap"><table><thead><tr><th>API instance</th><th>Source</th><th>Target</th><th>Missing in target</th><th>Only in target</th><th>Result</th></tr></thead><tbody>
    ${rows.map((r) => `<tr data-policy-check="${esc(r.id)}"><td><div class="nm">${esc(r.name)}</div><div class="loc">${esc(r.location)}</div></td>
      <td>${r.sourceCount ?? '—'}</td><td>${r.targetCount ?? '—'}</td><td>${names(r.missing)}</td><td>${names(r.extra)}</td>
      <td><span class="badge b-${r.result === 'match' ? 'created' : 'partial'}">${esc(r.result)}</span>${r.error ? `<div class="loc">${esc(r.error)}</div>` : ''}${r.disabledDiffers && r.disabledDiffers.length ? `<div class="loc">Disabled differently: ${names(r.disabledDiffers)}</div>` : ''}${r.reenter && r.reenter.length ? `<div class="loc">Re-enter values: ${names(r.reenter)}</div>` : ''}</td></tr>`).join('')}</tbody></table></div></div>`;
}
// PR-027 / PR-028: per client application, how its credentials were handled and what became of its contracts
function appReportBlock(rows) {
  if (!rows || !rows.length) return '';
  const word = { preserved: 'Same client ID and secret', new: 'New credentials (reveal once under Credentials)', existing: 'Already in the target' };
  return `<div class="policy-check"><h3>Client applications</h3>
    <p class="muted">How each application's credentials were handled and what became of its contracts. Counts and words only: no client ID or secret is shown.</p>
    <div class="tablewrap"><table><thead><tr><th>Application</th><th>Credentials</th><th>Contracts</th></tr></thead><tbody>
    ${rows.map((r) => `<tr data-app-report="${esc(r.id)}"><td class="nm">${esc(r.name)}</td><td>${esc(word[r.credentials] || r.credentials)}</td><td>${esc(r.summary)}</td></tr>`).join('')}</tbody></table></div></div>`;
}
function updateRun(full, newLogs) {
  const j = S.runJob; if (!j || !$('#runRows')) return;
  const arKey = JSON.stringify(j.appReport || null);
  if (S.arKey !== arKey && $('#appReport')) { S.arKey = arKey; $('#appReport').innerHTML = appReportBlock(j.appReport); }
  const pcKey = JSON.stringify(j.policyCheck || null);
  if (S.pcKey !== pcKey && $('#policyCheck')) { S.pcKey = pcKey; $('#policyCheck').innerHTML = policyCheckBlock(j.policyCheck); }
  const types = S.state.types;
  const results = j.results || [];
  const counts = results.reduce((a, r) => ((a[r.status] = (a[r.status] || 0) + 1), a), {});
  $('#runState').textContent = j.pause ? (j.pause.reason === 'network' ? 'paused: connection lost' : 'paused: action needed') : j.status === 'running' ? 'in progress' : j.status === 'done' ? 'finished' : j.status === 'cancelled' ? 'stopped' : 'failed';
  renderPause(j);
  $('#runLead').textContent = j.kind === 'cutover' ? (j.dryRun ? 'Nothing was changed. Review the plan, then run it.' : 'Switch DNS or consumers for every app marked Cut over. An app marked pending was not switched because its Hyperforce app was not Running yet: start it, or wait, then run the cutover again.')
    : j.kind === 'redeploy'
    ? (j.dryRun ? 'Nothing was deployed. Review each app, then redeploy.' : 'Apps deployed stopped stay stopped until you start them at cutover.')
    : (j.dryRun ? 'Nothing was written. Review what would happen, then run the migration.' : 'Created items are recorded in the ID map, so later runs and your apps can find the new IDs.');
  const issues = results.filter((r) => r.status === 'failed' || r.status === 'skipped').length;
  // A run that is going can always be stopped, also one that seems stuck: the call in flight is interrupted and the next run can start. Drawn once,
  // so the button is not replaced under the pointer on every poll.
  const actions = $('#runActions');
  if (j.status === 'running') {
    if (actions.dataset.mode !== 'running') { actions.dataset.mode = 'running'; actions.innerHTML = '<button class="btn" id="runCancel">Cancel run</button>'; }
  } else actions.dataset.mode = '';
  if (j.status !== 'running') actions.innerHTML = `
    ${j.dryRun && !issues && (j.kind !== 'cutover' || CO_CHECKS.every(([k]) => S.coChecks.has(k))) ? `<button class="btn go" id="runReal">${j.kind === 'redeploy' ? 'Redeploy now' : j.kind === 'cutover' ? (j.action === 'rollback' ? 'Roll back now' : 'Cut over now') : 'Migrate now'}</button>` : ''}
    ${issues ? `<button class="btn" id="retry">${j.kind === 'redeploy' ? 'Fix failed apps' : j.kind === 'cutover' ? 'Select failed apps' : 'Select failed items'}</button>` : ''}
    ${j.kind === 'migrate' && !j.dryRun && dstOk() ? '<button class="btn dark" data-go="redeploy">Next: redeploy apps</button>' : ''}
    ${j.kind === 'redeploy' && !j.dryRun && S.state.cutoverReady ? '<button class="btn dark" data-go="cutover">Next: cutover</button>' : ''}
    ${S.state.kits ? `<a class="btn" href="/api/kits">Runtime kits (${S.state.kits})</a>` : ''}
    <a class="btn" href="/api/export/report">Report (CSV)</a><a class="btn" href="/api/export/idmap">ID map</a>${j.kind === 'redeploy' ? `<a class="btn" href="/api/redeploy/script?ids=${encodeURIComponent(j.results.map((r) => r.id).join(','))}">CLI script</a>` : '<a class="btn" href="/api/export/inventory">Inventory</a>'}`;
  const filters = ['all', ...statusOrder.filter((s) => counts[s])];
  $('#chips').innerHTML = filters.map((s) => `<button data-f="${s}" class="${S.runFilter === s ? 'active' : ''}">${s === 'all' ? 'All' : esc(VERB[s] || s)} ${s === 'all' ? results.length : counts[s]}</button>`).join('');
  const rows = results.filter((r) => S.runFilter === 'all' || r.status === S.runFilter);
  $('#runRows').innerHTML = rows.slice(0, 1000).map((r) => `<tr><td><span class="badge b-${r.status === 'advisory' ? 'advisory-r' : r.status}">${esc(VERB[r.status] || r.status)}</span></td>
    <td class="loc">${esc(singular(types[r.type].label))}</td>
    <td><div class="nm">${esc(r.name)}</div><div class="loc">${esc(r.location)}</div></td>
    <td><div class="msg">${esc(r.message)}</div>${r.newId && !r.newId.startsWith('DRYRUN') ? `<div class="mono loc">new id ${esc(r.newId)}</div>` : ''}</td></tr>`).join('') || '<tr><td colspan="4" class="empty">Waiting for the first result…</td></tr>';
  const log = $('#runLog');
  if (full) log.innerHTML = (j.logs || []).map(logLine).join('');
  else if (newLogs && newLogs.length) { log.insertAdjacentHTML('beforeend', newLogs.map(logLine).join('')); log.scrollTop = log.scrollHeight; }
}
const clock = (t) => (t ? new Date(t).toLocaleTimeString() : '—');
function netStatusLine(p) {
  const el = $('#netStatus'); if (!el) return;
  el.textContent = `Paused since ${clock(p.since)}. Checked ${p.attempts || 0} time${p.attempts === 1 ? '' : 's'}${p.lastProbe ? `, last at ${clock(p.lastProbe)}` : ''}; next check about ${clock(p.nextProbeAt)}. It stops by itself at ${clock(p.limitAt)}.`;
}
// PR-012: the run pauses after creating business groups and environments when the Connected App lacks scopes there
function renderPause(j) {
  const el = $('#pausePanel'); if (!el) return;
  const key = j.pause ? j.pause.since : null;
  if (j.pause && j.pause.reason === 'network') netStatusLine(j.pause); // the counters move while the panel stays put
  if (key === S.pauseShown) return; // re-render only when the pause changes, so the buttons stay put while polling
  S.pauseShown = key;
  if (!j.pause) { el.innerHTML = ''; return; }
  const p = j.pause;
  if (p.reason === 'network') {
    const org = p.side === 'source' ? SRC_LABEL : p.side === 'target' ? DST_LABEL : 'an org';
    el.innerHTML = `<div class="pause-panel" role="alert">
      <h3>Connection to ${esc(org)} lost: the run is paused</h3>
      <p>${esc(p.message || 'No answer from the control plane')}. The run checks the org every few seconds and <b>continues by itself</b>, with the same item, as soon as it answers. If that takes too long it stops by itself; what was done is kept, and a new run reports it as existing.</p>
      <p class="muted" id="netStatus"></p>
      <div class="row"><button class="btn go" id="pauseRecheck">Check now</button>
        <button class="btn" id="pauseContinue">Skip this item</button><button class="btn link" id="pauseStop">Stop the run</button></div></div>`;
    netStatusLine(p);
    toast('Run paused: the connection was lost');
    return;
  }
  const who = p.user ? esc(p.user) : 'the signed-in user';
  if (p.reason === 'adminSession') { // PR-021: the admin session expired in the middle of the run
    el.innerHTML = `<div class="pause-panel" role="alert">
      <h3>${icon.warn} Paused: ${p.mode === 'user' ? 'the sign-in expired' : 'the admin session expired'}</h3>
      <p>${esc(p.message)}</p>
      <p>Open the Connect page (the run waits), sign in again for the ${p.side === 'source' ? 'US cloud' : 'Hyperforce region'} org, then come back here. The item that needed it is retried.</p>
      <div class="row"><button class="btn go" id="pauseRecheck">I've signed in again: re-check and continue</button>
        <button class="btn" data-go="connect">Go to Connect</button>
        <button class="btn" id="pauseContinue">Continue without the admin session</button><button class="btn link" id="pauseStop">Stop the run</button></div></div>`;
    toast('Run paused: the admin session expired');
    return;
  }
  if (p.mode === 'user') { // PR-024: a signed-in user reaches new business groups and environments through roles
    el.innerHTML = `<div class="pause-panel" role="alert">
    <h3>${icon.warn} Paused: ${who} has no permissions in the new business groups and environments</h3>
    <p>The run created ${esc(p.created.join(', '))}. A user reaches business groups and environments through their roles, so new ones aren't covered yet unless the user is an organization administrator. Everything after this point would fail with "Permission denied" there.</p>
    <p>In the Hyperforce region org, ask an organization administrator to give ${who} roles for these (or sign in as an organization administrator):</p>
    <ul>${p.denied.map((d) => `<li><b>${esc(d.capabilityName)}</b> in ${esc(d.where || 'the organization')}</li>`).join('')}</ul>
    <div class="row"><button class="btn go" id="pauseRecheck">I've added them: re-check and continue</button>
      <button class="btn" id="pauseContinue">Continue anyway</button><button class="btn link" id="pauseStop">Stop the run</button></div></div>`;
    toast('Run paused: the signed-in user needs roles in the new environments');
    return;
  }
  el.innerHTML = `<div class="pause-panel" role="alert">
    <h3>${icon.warn} Paused: the Connected App needs permissions in the new business groups and environments</h3>
    <p>The run created ${esc(p.created.join(', '))}. A Connected App's scopes are granted per business group and environment, so new ones aren't covered yet. Everything after this point would fail with "Permission denied" there.</p>
    <p>In the Hyperforce region org, open <b>Access Management › Connected Apps</b>${p.clientId ? `, edit the app with client ID <code class="mono">${esc(p.clientId)}</code>` : ''}, and add these scopes:</p>
    <ul>${p.denied.map((d) => `<li><b>${esc(d.capabilityName)}</b> in ${esc(d.where || 'the organization')}</li>`).join('')}</ul>
    <div class="row"><button class="btn go" id="pauseRecheck">I've added them: re-check and continue</button>
      <button class="btn" id="pauseContinue">Continue anyway</button><button class="btn link" id="pauseStop">Stop the run</button></div></div>`;
  toast('Run paused: the Connected App needs scopes in the new environments');
}
async function pauseDecide(action, btn) {
  $$('#pausePanel button').forEach((b) => { b.disabled = true; });
  if (btn) btn.textContent = action === 'recheck' ? 'Re-checking…' : 'Sending…';
  try { await api('POST', `/api/jobs/${S.runJob.id}/continue`, { action }); S.pauseShown = '__sent__'; } catch (err) { toast(err.message); $$('#pausePanel button').forEach((b) => { b.disabled = false; }); }
}
$('#view-run').addEventListener('click', (e) => {
  if (e.target.id === 'runCancel') {
    if (!window.confirm('Cancel this run now? The call in progress is interrupted. What was already done is kept, and a new run reports it as existing.')) return undefined;
    e.target.disabled = true; e.target.textContent = 'Cancelling…';
    return api('POST', `/api/jobs/${S.runJob.id}/cancel`).catch((err) => { toast(err.message); e.target.disabled = false; e.target.textContent = 'Cancel run'; });
  }
  if (e.target.id === 'pauseRecheck') return pauseDecide('recheck', e.target);
  if (e.target.id === 'pauseContinue') return pauseDecide('continue', e.target);
  if (e.target.id === 'pauseStop') return pauseDecide('stop', e.target);
  const f = e.target.closest('[data-f]'); if (f) { S.runFilter = f.dataset.f; return updateRun(false, []); }
  if (e.target.id === 'runReal') return S.runJob.kind === 'cutover' ? startCutover(S.runJob.action || 'cutover', false) : S.runJob.kind === 'redeploy' ? startRedeploy(false) : startRun(false);
  const rv = e.target.closest('[data-reveal]'); if (rv) return revealCred(rv.dataset.reveal);
  const cp = e.target.closest('[data-copy]'); if (cp) { navigator.clipboard && navigator.clipboard.writeText(S.revealed[cp.dataset.copy] || ''); return toast('Copied'); }
  if (e.target.id === 'retry' && S.runJob.kind === 'cutover') { S.coSel = new Set(S.runJob.results.filter((r) => r.status === 'failed').map((r) => r.id)); return go('cutover'); }
  if (e.target.id === 'retry' && S.runJob.kind === 'redeploy') {
    S.rdSel = new Set(S.runJob.results.filter((r) => r.status === 'failed').map((r) => r.id));
    S.rdOpen = new Set(S.rdSel); return go('redeploy');
  }
  if (e.target.id === 'retry') {
    S.selected = new Set(S.runJob.results.filter((r) => r.status === 'failed' || r.status === 'skipped').map((r) => r.id));
    S.cat = 'all'; S.q = ''; S.loc = ''; S.sup = ''; go('select'); schedulePlan();
  }
});

/* ================================ boot ================================ */
(async () => {
  try {
    const [caps] = await Promise.all([api('GET', '/api/capabilities'), refresh()]);
    S.caps = caps;
    if (S.state.inventory) S.inv = await api('GET', '/api/inventory');
    await hmBoot();
    go('overview');
  } catch (e) { $('#view-overview').innerHTML = `<div class="result bad">${icon.warn}<span>Could not reach the server: ${esc(e.message)}</span></div>`; }
})();
