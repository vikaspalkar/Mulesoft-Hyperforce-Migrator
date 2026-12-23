'use strict';
/**
 * What hosted mode needs around the app (ADR-006): its settings from the environment, startup checks, the request guard
 * (host, HTTPS, cross-site writes) and the security headers. Nothing here knows about workspaces or Anypoint.
 *
 * Hosted mode sits behind a TLS-terminating proxy (a load balancer or a router) on a company network.
 * `local` mode keeps its own loopback guard in server.js and is not changed by anything in this file.
 */
const crypto = require('crypto');
const fs = require('fs');

const MB = 1024 * 1024;
const num = (v, d) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };
const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost|::1|\[::1\])$/i;

/** The settings of a hosted server. Throws a plain message when PUBLIC_URL is missing or is not an https address. */
function hostedSettings(env = process.env) {
  let url = null;
  try { url = new URL(env.PUBLIC_URL || ''); } catch { url = null; }
  if (url && url.protocol === 'http:') {
    throw new Error('PUBLIC_URL is an http address. Hosted mode needs https: the session cookie is Secure and the sign-in carries tokens and the Connected App\'s client secret. A platform address that only serves http (for example the default internal domain of an app in a Private Space) is not enough: put a certificate on a custom domain, or terminate TLS in front of it, and use that https address as PUBLIC_URL.');
  }
  if (!url || url.protocol !== 'https:' || (url.pathname !== '/' && url.pathname !== '') || url.search || url.hash) {
    throw new Error('HM_MODE=hosted needs PUBLIC_URL: the https address people use to reach this server, with no path (for example https://migrator.example.invalid). It builds the sign-in redirect URI and decides which requests are accepted.');
  }
  // The key that signs the copies people keep in their browser: long, and not a repeated pattern (generate one with: openssl rand -hex 32)
  if (env.HM_MIRROR_KEY && (String(env.HM_MIRROR_KEY).length < 32 || new Set(String(env.HM_MIRROR_KEY)).size < 12)) throw new Error('HM_MIRROR_KEY must be at least 32 characters and look random (for example the output of: openssl rand -hex 32). It signs the copies of a session that people save in their browser.');
  // Other names the same server is reached by (for example the platform's own name, when a gateway in front rewrites the Host header). Only the
  // Host check accepts them: the Origin check, the sign-in redirect URI and the signing of saved copies stay tied to PUBLIC_URL.
  const aliasHosts = String(env.HM_ALLOWED_HOSTS || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
  for (const h of aliasHosts) {
    if (!/^(?=.{3,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?(:\d{1,5})?$/.test(h)) throw new Error('HM_ALLOWED_HOSTS is a comma-separated list of host names (for example app.example.invalid), with no scheme, path or wildcard. A value that is not one is refused rather than ignored.');
  }
  if (aliasHosts.length > 5) throw new Error('HM_ALLOWED_HOSTS lists more than 5 names. Every name is one more address the server answers to: list only the ones you use.');
  // The address registered as the Connected App's redirect URI, when it is not this server's own (a small forwarder that sends the browser here).
  // The authorize request and the code exchange must use the same one, so the app builds both from this; nothing else changes.
  let oauthRedirectBase = null;
  if (env.HM_OAUTH_REDIRECT_BASE) {
    let r = null;
    try { r = new URL(env.HM_OAUTH_REDIRECT_BASE); } catch { r = null; }
    if (!r || r.protocol !== 'https:' || r.username || r.password || (r.pathname !== '/' && r.pathname !== '') || r.search || r.hash) throw new Error('HM_OAUTH_REDIRECT_BASE must be an https address with no path, user name or query (for example https://forward.example.invalid): it is where the control plane sends the browser after sign-in, before it is forwarded to PUBLIC_URL.');
    oauthRedirectBase = r.origin;
  }
  return {
    publicUrl: url.origin,
    host: url.host.toLowerCase(),
    aliasHosts,
    oauthRedirectBase,
    // A domain here also allows its subdomains. The Hyperforce control-plane domain is not confirmed (OQ-001): the operator extends this list.
    allowedControlPlanes: String(env.HM_ALLOWED_CONTROL_PLANES || 'mulesoft.com').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
    idleMs: num(env.HM_IDLE_MINUTES, 120) * 60 * 1000,
    absoluteMs: num(env.HM_MAX_SESSION_HOURS, 12) * 60 * 60 * 1000,
    maxWorkspaces: num(env.HM_MAX_WORKSPACES, 200),
    newSessionsPerIpPerHour: num(env.HM_NEW_SESSIONS_PER_IP_HOUR, 20),
    maxSessionsPerIp: num(env.HM_MAX_SESSIONS_PER_IP, 30),
    maxRunningJobs: num(env.HM_MAX_RUNNING_JOBS, 6),
    jsonLimit: '2mb',
    // Saved work (lib/mirror.js): off unless the operator sets a signing key that stays the same across restarts
    mirrorKey: env.HM_MIRROR_KEY || null,
    maxRestoreBytes: num(env.HM_RESTORE_MAX_MB, 10) * MB,
    restoreMaxAgeMs: num(env.HM_RESTORE_MAX_AGE_DAYS, 30) * 24 * 60 * 60 * 1000, // a scan older than this is not restored: scan again
    maxJarBytes: num(env.HM_MAX_JAR_MB, 100) * MB,
    maxWorkspaceJarBytes: num(env.HM_MAX_WS_JAR_MB, 200) * MB,
    maxTotalJarBytes: num(env.HM_MAX_TOTAL_JAR_MB, 600) * MB,
    // New sessions, scans and uploads are refused above this share of the memory the process may use (0 for the limit: ask the container)
    memoryLimitMb: num(env.HM_MEMORY_LIMIT_MB, 0),
    memoryPercent: Math.min(99, Math.max(10, num(env.HM_MEMORY_PERCENT, 85))),
  };
}

/**
 * Refuses a configuration that would silently be unsafe, before the server listens.
 *  - an unknown HM_MODE (a typo would otherwise fall back to one shared workspace);
 *  - hosted without a usable PUBLIC_URL;
 *  - local mode bound to an address other than this computer (there is no login), unless HM_ALLOW_REMOTE_LOCAL=1.
 * Returns the hosted settings, or null in local mode.
 */
function checkStartup(env = process.env) {
  const mode = env.HM_MODE || 'local';
  if (!['local', 'hosted'].includes(mode)) throw new Error(`HM_MODE must be "local" or "hosted" (got "${mode}"); a typo would otherwise fall back to one shared workspace`);
  if (mode === 'hosted') return hostedSettings(env);
  if (env.HOST && !LOOPBACK_HOST.test(env.HOST) && env.HM_ALLOW_REMOTE_LOCAL !== '1') {
    throw new Error(`Local mode has no login, so it answers only this computer, but HOST is "${env.HOST}". Use HM_MODE=hosted behind your network's HTTPS proxy, or set HM_ALLOW_REMOTE_LOCAL=1 if you accept that anyone who can reach the address uses the credentials entered here.`);
  }
  return null;
}

/** Test hooks (app.locals.testState, .registry) are never offered by a production server. */
const testHooksOn = (env = process.env) => !!env.HM_TEST && env.NODE_ENV !== 'production';

/* ----------------------------- headers ----------------------------- */
const sha256 = (s) => `'sha256-${crypto.createHash('sha256').update(s, 'utf8').digest('base64')}'`;

/** The inline scripts of a page (no attributes), as CSP hashes. They must match the exact text between the tags. */
function inlineScriptHashes(html) {
  const out = []; const re = /<script>([\s\S]*?)<\/script>/g; let m;
  while ((m = re.exec(html))) out.push(sha256(m[1]));
  return out;
}

/**
 * The page's Content-Security-Policy. Scripts: this origin and the hashes of the page's own inline scripts. Styles allow
 * inline style attributes (the UI builds about thirty) and the fonts host. Nothing may frame the app or change its base URL.
 */
function pageCsp(indexHtml) {
  return [
    "default-src 'self'",
    `script-src 'self' ${inlineScriptHashes(indexHtml).join(' ')}`.trim(),
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    'font-src https://fonts.gstatic.com',
    "img-src 'self' data:",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "object-src 'none'",
  ].join('; ');
}

/** The sign-in callback page is built by the server with inline script and style: it gets its own policy and a one-use nonce. */
function callbackCsp(nonce) {
  return `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'`;
}

/** Headers for every response. CSP and HSTS only when hosted (HTTPS); the rest cost nothing in local mode. */
function securityHeaders({ hosted, csp }) {
  return (req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    if (hosted) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000');
      res.setHeader('Content-Security-Policy', csp);
      res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    }
    next();
  };
}

/* ----------------------------- request guard ----------------------------- */
/**
 * Hosted request guard, first in the chain:
 *  - the Host must be PUBLIC_URL's (blocks DNS rebinding and look-alike names);
 *  - the request must have arrived over HTTPS (the proxy says so; `trust proxy` makes req.secure follow it): a GET is
 *    redirected there, anything else is refused;
 *  - a write (anything but GET, HEAD, OPTIONS) must come from this site: its Origin is PUBLIC_URL's and it carries the
 *    custom header X-HM-Request. A browser can't add that header across origins without a preflight, and the server
 *    answers none, so a page on another site can't make the browser send an accepted write.
 */
/** A header value made safe for one log line: printable host-name characters only, cut short. */
const loggable = (v) => String(v === undefined ? '' : v).slice(0, 80).replace(/[^A-Za-z0-9.:\-[\]]/g, '?');

function hostedGuard(settings, { log = console.warn, now = Date.now } = {}) {
  let lastLog = 0; let skipped = 0;
  return (req, res, next) => {
    const host = String(req.headers.host || '').toLowerCase();
    if (host !== settings.host && !(settings.aliasHosts || []).includes(host)) {
      // Say why, once a minute at most (the values are not secret, but anyone can send one): the usual cause is a gateway in front that rewrites Host
      const t = now();
      if (t - lastLog >= 60 * 1000) {
        log(`Host refused (421): Host="${loggable(req.headers.host)}" X-Forwarded-Host="${loggable(req.headers['x-forwarded-host'])}", this server answers to "${settings.host}"${settings.aliasHosts && settings.aliasHosts.length ? ` and ${settings.aliasHosts.length} alias(es)` : ''}${skipped ? `; ${skipped} more since the last line` : ''}. If this is your own address reached through a gateway, add the Host to HM_ALLOWED_HOSTS.`);
        lastLog = t; skipped = 0;
      } else skipped++;
      return res.status(421).type('text/plain').send('This server only answers requests for its own address.');
    }
    if (!req.secure) {
      if (['GET', 'HEAD'].includes(req.method)) return res.redirect(308, `${settings.publicUrl}${req.originalUrl}`);
      return res.status(400).json({ error: 'HTTPS is required' });
    }
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      if (req.headers.origin !== settings.publicUrl || req.headers['x-hm-request'] !== '1') return res.status(403).json({ error: 'Cross-site request refused' });
    }
    return next();
  };
}

/** index.html as the server sends it, for the CSP hashes. */
const readIndex = (file) => fs.readFileSync(file, 'utf8');

module.exports = { hostedSettings, checkStartup, testHooksOn, pageCsp, callbackCsp, inlineScriptHashes, securityHeaders, hostedGuard, readIndex, LOOPBACK_HOST };
