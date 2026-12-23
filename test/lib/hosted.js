'use strict';
// Test helper for hosted mode (ADR-006): a "browser" with a cookie jar that talks to the real server the way a person
// behind the network's HTTPS proxy would. Node's fetch can't set the Host header, so this uses http.request.
//   - Host is PUBLIC_URL's host, X-Forwarded-Proto says the proxy used https;
//   - writes carry the Origin and the X-HM-Request header the page's api() sends;
//   - every browser has its own address (X-Forwarded-For), so the per-address session limit isn't hit by accident.
const http = require('http');

const PUBLIC_HOST = 'hm.example.invalid';
let nextIp = 1;

function hostedBrowser(port, { ip = `10.9.${Math.floor(nextIp / 250)}.${(nextIp++ % 250) + 1}`, host = PUBLIC_HOST } = {}) {
  const jar = {};
  const b = {
    jar, ip,
    /** One request. `opts`: headers to add or override (a value of null removes the header), noOrigin, noHeader. */
    raw(method, url, body, opts = {}) {
      return new Promise((resolve, reject) => {
        const headers = { Host: host, 'X-Forwarded-Proto': 'https', 'X-Forwarded-For': ip, 'Content-Type': 'application/json' };
        const cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
        if (cookie) headers.Cookie = cookie;
        if (!['GET', 'HEAD'].includes(method)) { if (!opts.noOrigin) headers.Origin = `https://${PUBLIC_HOST}`; if (!opts.noHeader) headers['X-HM-Request'] = '1'; }
        for (const [k, v] of Object.entries(opts.headers || {})) { if (v === null) delete headers[k]; else headers[k] = v; }
        const payload = body === undefined || body === null ? null : (Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)));
        const own = opts.headers || {}; // a test may declare another size (or none), to see what the server does before it reads the body
        if (payload && !('Content-Length' in own) && !('Transfer-Encoding' in own)) headers['Content-Length'] = payload.length;
        let answered = false;
        // agent: false, a new connection each time: a server that refuses an upload early closes the connection, and a pooled one would then be reused dead
        const req = http.request({ host: '127.0.0.1', port, path: url, method, headers, agent: false }, (res) => {
          answered = true;
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          // 'close' as well as 'end': a server that refuses before reading the body answers, then closes the connection
          let done = false;
          const finish = () => {
            if (done) return; done = true;
            const setCookie = res.headers['set-cookie'] || [];
            for (const sc of setCookie) { const [kv] = sc.split(';'); const i = kv.indexOf('='); const k = kv.slice(0, i); const v = kv.slice(i + 1); if (/Max-Age=0/i.test(sc) || !v) delete jar[k]; else jar[k] = v; }
            const text = Buffer.concat(chunks).toString('utf8');
            let json; try { json = JSON.parse(text); } catch { json = text; }
            resolve({ status: res.statusCode, headers: res.headers, text, json, setCookie });
          };
          res.on('end', finish); res.on('close', finish);
        });
        // A server that refuses a large body early answers and hangs up while the client is still writing: the answer can arrive just
        // after the write error, so an error only counts when no answer follows
        req.on('error', (e) => { if (!answered) setTimeout(() => { if (!answered) reject(e); }, 200); });
        if (payload) req.write(payload);
        req.end();
      });
    },
    call: (method, url, body, opts) => b.raw(method, url, body, opts),
    /** What the page does first: GET /api/state, which creates the session. */
    async boot() { const r = await b.raw('GET', '/api/state'); if (r.status !== 200) throw new Error(`boot failed: ${r.status} ${r.text.slice(0, 200)}`); return r; },
    get sid() { return jar['__Host-hm_sid']; },
  };
  return b;
}

/** Wait for a job to leave "running". */
async function waitJob(b, id, tries = 600) {
  for (let i = 0; i < tries; i++) { const { json } = await b.call('GET', `/api/jobs/${id}`); if (json.status !== 'running') return json; await new Promise((r) => setTimeout(r, 50)); }
  throw new Error('job timeout');
}

module.exports = { hostedBrowser, waitJob, PUBLIC_HOST };
