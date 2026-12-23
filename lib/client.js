'use strict';
const mock = require('./mock');
const { ApiError, NeedsAdminError } = require('./errors');
const jobctx = require('./jobctx');
const { wire, readBody, withNetRetries, timeoutMs, retryBase, NET_RETRIES } = require('./wire');
const { assertHttps } = require('./net');
const { labelOf, OPERATIONS } = require('./auth/routing');
const { redact } = require('./auth/redact');
// A response body is redacted BEFORE it is cut: a secret that straddles the cut would otherwise escape exact-value matching
const bodyOf = (text, n) => redact(String(text || '')).slice(0, n);

const sleep = (ms) => jobctx.sleep(ms); // ends early, with a CancelledError, when the current run is cancelled
// The token goes only to the exact origin (scheme, host, port) of the control plane or the Maven host: a prefix test would
// also match https://host.example.invalid.attacker.example/…
const originOf = (u) => { try { const x = new URL(u); return x.protocol === 'https:' || x.protocol === 'http:' ? x.origin : null; } catch { return null; } };
const RETRY = [429, 502, 503, 504];

/**
 * Thin Anypoint Platform client (one instance per org).
 * - Two credentials per org (lib/auth/routing.js decides which one an operation uses):
 *     service  Connected App auth (client_credentials), token cached and refreshed once on 401 (the default)
 *     admin    client.as('admin', op): the side's admin session (lib/auth/session.js). Without a usable session it
 *              throws NeedsAdminError before sending anything. On 401 it refreshes once (OAuth) or marks the session
 *              expired (pasted token, password sign-in).
 * - TLS is always verified (lib/net.js assertTlsVerified)
 * - Every call has a deadline and the current run's cancel signal (lib/wire.js); a call that gets no answer is a network error (`e.network`),
 *   tried again a couple of times and then left to the run, which pauses until the control plane answers (lib/connection.js)
 * - Retries 429/5xx with backoff
 * - Never logs credentials or tokens
 * - Demo mode: every call is answered by lib/mock.js
 */
class AnypointClient {
  // opts.mock: the simulated orgs this client talks to in demo mode (one per workspace); the default instance when absent
  constructor(side, cfg, opts = {}) {
    this.side = side;
    this.cfg = cfg;
    Object.defineProperty(this, 'mock', { value: opts.mock || mock, enumerable: false }); // never part of a dump or a JSON of the client
    Object.defineProperty(this, 'guard', { value: opts.guard || null, enumerable: false }); // hosted mode: which hosts the settings may name (lib/outbound.js)
    this._tok = null;
    this._exp = 0;
    this.calls = 0;
    this.kind = 'service';
    this.adminSession = null; // set by the server: the AdminSession of this side
  }

  // Never dumped by accident (JSON.stringify, console.log, util.inspect): the client holds a cached token and the settings' secrets
  toJSON() { return { side: this.side }; }
  [require('util').inspect.custom]() { return `AnypointClient { ${this.side} }`; }

  // authMode 'user' (the default on the Connect page): the signed-in user is the only credential, for every call.
  // authMode 'service': the client-credentials Connected App, with lib/auth/routing.js sending admin-only operations to
  // the optional admin session.
  get userMode() { return ((this._service || this).cfg || {}).authMode === 'user'; }
  get actsAsUser() { return this.kind === 'admin' || this.userMode; }
  _session() { return (this._service || this).adminSession; }

  /** The client for one credential. `op` names the operation (lib/auth/routing.js), for messages. */
  as(kind, op) {
    const root = this._service || this;
    if (kind === 'service') return root;
    if (kind !== 'admin') throw new Error(`Unknown credential "${kind}"`);
    const s = root.adminSession;
    if (!s) throw new NeedsAdminError({ side: root.side, op, label: op ? labelOf(op) : 'admin-only steps', userMode: root.userMode });
    if (!s.usable()) throw s.needs(op, root.userMode);
    const view = Object.create(root);
    view.kind = 'admin'; view._service = root; view._op = op;
    return view;
  }

  /**
   * The client an operation is routed to (lib/auth/routing.js). An admin operation with a `fallback` (entitlements,
   * PR-019) uses the service credential when no admin session is signed in; any other admin operation throws
   * NeedsAdminError then.
   */
  forOp(op) {
    const root = this._service || this;
    const route = OPERATIONS[op];
    if (!route) throw new Error(`Unknown operation "${op}": add it to lib/auth/routing.js`);
    if (root.userMode) return root; // one credential: the signed-in user does everything
    if (route.cred === 'admin' && route.fallback === 'service' && !(root.adminSession && root.adminSession.usable())) return root;
    return root.as(route.cred, op);
  }

  /** After a 401 on the admin credential: refresh once, or report the session as expired. */
  async _adminUnauthorized() {
    const s = this._session();
    if (!s) throw new NeedsAdminError({ side: this.side, op: this._op, label: this._op ? labelOf(this._op) : 'admin-only steps', userMode: this.userMode });
    if (await s.onUnauthorized()) return true;
    throw s.needs(this._op, this.userMode);
  }

  // Demo mode: the mock sees the Authorization header, so it can tell the service credential from the admin session
  async _mock(fn) {
    let retried = false;
    for (;;) {
      const auth = { Authorization: `Bearer ${await this.token()}` };
      try { return await fn(auth); } catch (e) {
        if (e.status === 401 && this.actsAsUser && !retried) { retried = true; await this._adminUnauthorized(); continue; }
        throw e;
      }
    }
  }

  get base() { return (this.cfg.baseUrl || '').replace(/\/+$/, ''); }

  // Exchange Maven facade (used for read-only POM downloads). Override in settings if your region differs.
  get mavenBase() {
    if (this.cfg.mavenBaseUrl) return this.cfg.mavenBaseUrl.replace(/\/+$/, '');
    return this.base.replace('https://', 'https://maven.');
  }

  async mockDelay(method) { // demo only: simulated latency so the run animation is watchable
    const base = Number(this.cfg.mockLatency) || 0;
    if (base) await sleep(method === 'GET' ? base : base * 3);
  }

  async token() {
    if (this.actsAsUser) {
      const s = this._session();
      if (!s) throw new NeedsAdminError({ side: this.side, op: this._op, label: this._op ? labelOf(this._op) : 'admin-only steps', userMode: this.userMode });
      return s.token(this._op, this.userMode);
    }
    if (this.cfg.mock) return 'mock-token';
    assertHttps(this.base);
    if (this.guard) this.guard.assertControlPlane(this.base);
    if (this._tok && Date.now() < this._exp - 30000) return this._tok;
    const label = `Cannot reach ${this.base}`;
    const text = await withNetRetries(async () => {
      const res = await wire(fetch, `${this.base}/accounts/api/v2/oauth2/token`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ grant_type: 'client_credentials', client_id: this.cfg.clientId, client_secret: this.cfg.clientSecret }),
      }, { ms: timeoutMs(), label, side: this.side });
      const body = await readBody(res, (r) => r.text(), { label, side: this.side });
      if (!res.ok) throw new ApiError(res.status, `Token request failed (${res.status}). Check the control plane URL, client ID and secret.`, bodyOf(body, 300));
      return body;
    });
    const j = JSON.parse(text);
    this._tok = j.access_token;
    this._exp = Date.now() + (j.expires_in || 3600) * 1000;
    return this._tok;
  }

  // Shared send loop for JSON and multipart requests
  async _send(method, url, { headers = {}, body, label }) {
    assertHttps(url);
    if (this.guard) this.guard.assertControlPlane(url);
    const ms = timeoutMs(body instanceof FormData ? 'long' : 'short'); // a file going up gets longer than a JSON call
    let attempt = 0; // 429 and 5xx
    let netTry = 0; // no answer at all
    let refreshed = false;
    for (;;) {
      const h = { Authorization: `Bearer ${await this.token()}`, Accept: 'application/json', ...headers };
      let res;
      try { res = await wire(fetch, url, { method, headers: h, body }, { ms, label, side: this.side }); } catch (e) {
        if (e && e.network && netTry < NET_RETRIES) { netTry++; await sleep(retryBase() * 2 ** netTry); continue; }
        throw e; // the run decides: pause until the connection is back (lib/connection.js)
      }
      if (RETRY.includes(res.status) && attempt < 4) {
        attempt++;
        const ra = Number(res.headers.get('retry-after'));
        await sleep(ra ? ra * 1000 : Math.min(8000, 700 * 2 ** attempt));
        continue;
      }
      if (res.status === 401 && !refreshed) {
        refreshed = true;
        if (this.actsAsUser) { await this._adminUnauthorized(); continue; }
        this._tok = null; continue;
      }
      const text = await readBody(res, (r) => r.text(), { label, side: this.side });
      if (!res.ok) throw new ApiError(res.status, `${label} → ${res.status}`, bodyOf(text, 500));
      if (!text) return null;
      try { return JSON.parse(text); } catch { return text; }
    }
  }

  /**
   * Demo mode: the simulated network (mock.setNetwork) can be up, down (nothing answers at once) or hanging (nothing answers, ever), so the
   * handling of a lost connection is tested through the same deadline, retry and cancel code as a real call.
   */
  async _mockWire(label, { retries = NET_RETRIES } = {}) {
    const state = (this.mock.networkState && this.mock.networkState(this.side)) || 'up';
    if (state === 'up') { jobctx.beat(); return; }
    const fake = (u, init) => (state === 'down'
      ? Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }))
      : new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })));
    await withNetRetries(() => wire(fake, 'mock://', {}, { ms: timeoutMs(), label, side: this.side }), retries);
  }

  /** Does the control plane answer at all? Any answer counts (even 401 or 404); only no answer does not. Used while a run waits for the connection. */
  async ping() {
    try {
      if (this.cfg.mock) { await this._mockWire('reachability check', { retries: 0 }); return true; }
      assertHttps(this.base);
      if (this.guard) this.guard.assertControlPlane(this.base);
      const res = await wire(fetch, `${this.base}/accounts/api/me`, { method: 'GET', headers: { Accept: 'application/json' } }, { ms: 10 * 1000, label: 'reachability check', side: this.side });
      if (res.body && res.body.cancel) await res.body.cancel().catch(() => {});
      return true;
    } catch (e) {
      if (e && e.cancelled) throw e;
      return false;
    }
  }

  qs(query) {
    if (!query) return '';
    const p = new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)]));
    const s = p.toString();
    return s ? `?${s}` : '';
  }

  async request(method, path, opts = {}) {
    (this._service || this).calls++;
    if (this.cfg.mock) { await this.mockDelay(method); await this._mockWire(`${method} ${path}`); return this._mock((auth) => this.mock.handle(this.side, method, path, opts.query || {}, opts.body, { ...(opts.headers || {}), ...auth })); }
    return this._send(method, `${this.base}${path}${this.qs(opts.query)}`, {
      headers: { ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(opts.headers || {}) },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      label: `${method} ${path}`,
    });
  }

  // multipart/form-data (Exchange publishing). `form` is a FormData; fetch sets the boundary.
  async requestForm(method, path, form, opts = {}) {
    (this._service || this).calls++;
    if (this.cfg.mock) { await this.mockDelay('POST'); await this._mockWire(`${method} ${path}`); const fields = await this.mock.formToObject(form); return this._mock((auth) => this.mock.handle(this.side, method, path, opts.query || {}, fields, { ...(opts.headers || {}), ...auth })); }
    return this._send(method, `${this.base}${path}${this.qs(opts.query)}`, { headers: opts.headers || {}, body: form, label: `${method} ${path}` });
  }

  // GET an absolute platform URL (e.g. an Exchange publication status link)
  async requestUrl(url) {
    if (this.cfg.mock) return this.request('GET', url.replace(/^mock:\/\/[^/]+/, ''));
    const path = originOf(url) && originOf(url) === originOf(this.base) && url.startsWith(this.base) ? url.slice(this.base.length) : null; // the same origin, not just the same beginning
    if (!path) throw new ApiError(0, `Refusing to call a URL outside the control plane: ${url.split('?')[0]}`);
    return this.request('GET', path);
  }

  async paginate(path, { query = {}, headers, pick, pageSize = 100, max = 5000 } = {}) {
    const defaultPick = (r) => (Array.isArray(r) ? r : (r && (r.data || r.items || r.content || r.assets)) || []);
    const take = pick || defaultPick;
    const all = [];
    let offset = 0;
    let prevFirst = null;
    for (;;) {
      const r = await this.request('GET', path, { query: { ...query, limit: pageSize, offset }, headers });
      const page = take(r);
      const first = page.length ? JSON.stringify(page[0]) : null;
      if (offset > 0 && first && first === prevFirst) break; // endpoint ignores offset
      all.push(...page);
      prevFirst = first;
      if (page.length !== pageSize || all.length >= max) break;
      offset += pageSize;
    }
    return all;
  }

  // Download a file. Exchange `downloadURL`s are authenticated; signed storage redirects are followed by fetch.
  async download(url) {
    (this._service || this).calls++;
    if (this.cfg.mock) { await this.mockDelay('GET'); await this._mockWire('Download'); return this.mock.download(url); }
    assertHttps(url);
    const headers = {};
    const o = originOf(url);
    const ownHost = !!o && (o === originOf(this.base) || o === originOf(this.mavenBase));
    // Hosted: the token only goes to an allowed control plane, and behind a proxy (which resolves addresses itself) a download may only come from one
    if (this.guard && (ownHost || this.guard.proxied)) this.guard.assertControlPlane(url, 'The download address');
    if (ownHost) headers.Authorization = `Bearer ${await this.token()}`;
    const label = `Download of ${url.split('?')[0]} failed`;
    const ms = timeoutMs('long');
    return withNetRetries(async () => {
      const res = await wire(fetch, url, { headers, redirect: 'follow' }, { ms, label, side: this.side });
      if (!res.ok) throw new ApiError(res.status, `Download failed (${res.status}) for ${url.split('?')[0]}`);
      const limit = this.guard ? this.guard.maxDownloadBytes : 0; // hosted: a file is held in memory, so it has a size limit
      if (!limit) return readBody(res, async (r) => Buffer.from(await r.arrayBuffer()), { label, side: this.side });
      if (Number(res.headers.get('content-length')) > limit) throw new ApiError(0, `Download of ${url.split('?')[0]} is larger than this server allows (${Math.round(limit / 1048576)} MB)`);
      return readBody(res, async (r) => {
        const chunks = []; let size = 0;
        for await (const chunk of r.body) {
          size += chunk.length;
          if (size > limit) throw new ApiError(0, `Download of ${url.split('?')[0]} is larger than this server allows (${Math.round(limit / 1048576)} MB)`);
          chunks.push(chunk);
        }
        return Buffer.concat(chunks);
      }, { label, side: this.side });
    });
  }

  // Read-only GET from the Exchange Maven facade (used for POMs). The org segment is the owning group.
  async mavenGet(groupId, assetId, version, filename) {
    this.calls++;
    if (this.cfg.mock) { await this.mockDelay('GET'); await this._mockWire(`Exchange Maven GET ${filename}`); return this.mock.maven(this.side, 'GET', groupId, assetId, version, filename); }
    const url = `${this.mavenBase}/api/v3/organizations/${groupId}/maven/${groupId}/${assetId}/${version}/${filename}`;
    assertHttps(url);
    if (this.guard) this.guard.assertControlPlane(url, 'The Maven URL');
    const label = `Exchange Maven GET ${filename}`;
    return withNetRetries(async () => {
      const res = await wire(fetch, url, { headers: { Authorization: `Bearer ${await this.token()}` } }, { label, side: this.side });
      if (!res.ok) throw new ApiError(res.status, `${label} → ${res.status}`, bodyOf(await readBody(res, (r) => r.text(), { label, side: this.side }), 300));
      return readBody(res, async (r) => Buffer.from(await r.arrayBuffer()), { label, side: this.side });
    });
  }
}

module.exports = { AnypointClient, ApiError };
