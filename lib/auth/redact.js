'use strict';
/**
 * Removes credentials from any text that may reach a log line, a result message, an error or the browser.
 * Two layers:
 *  1. shapes: Authorization headers, "Bearer …", JSON or form fields named like a secret, secret query parameters;
 *  2. known values: tokens and secrets this process holds are registered here (memory only) and replaced wherever
 *     they appear, whatever the surrounding text looks like. Registered values are kept for the life of the process, on
 *     purpose: a token or secret can still be quoted by a late error after sign-out or after a run (memory only).
 * Applied in the ApiError constructor (every API error), describeFailure, job logs and the server error handler.
 */
const MASK = '[redacted]';
const KEY = '(?:access_?token|refresh_?token|id_?token|client_?secret|secret|password|passwd|code_verifier|activation_?data|assertion|token)';
const SHAPES = [
  [/(authorization["']?\s*[:=]\s*["']?)(?:bearer|basic)?\s*[^"'\s,;}]+/gi, `$1${MASK}`],
  [/\b(bearer\s+)[A-Za-z0-9._~+/=-]{4,}/gi, `$1${MASK}`],
  [new RegExp(`(["']?${KEY}["']?\\s*:\\s*["'])[^"']*(["'])`, 'gi'), `$1${MASK}$2`],
  [new RegExp(`(\\b${KEY}=)[^&\\s"'#]+`, 'gi'), `$1${MASK}`],
  [/([?&#](?:code|state)=)[^&\s"'#]+/gi, `$1${MASK}`],
];

/**
 * Which values are known. `shared` is process-wide: in local mode it is the only set (registered values are kept for the
 * life of the process, as above); in hosted mode it holds only what the operator registered. In hosted mode every request
 * runs inside its workspace's scope (runIn), so a value a visitor registers belongs to that workspace alone: another
 * session can't test guesses against it, and can't mask a common word in other people's messages (ADR-006 audit).
 * If a value is ever registered with no scope in hosted mode, it falls back to `shared`: masked for everyone, never lost.
 */
const { AsyncLocalStorage } = require('async_hooks');
const als = new AsyncLocalStorage();
const shared = new Map(); // value → when it was registered
let ttlMs = Infinity;
let lastSweep = 0;

function sweep() {
  if (ttlMs === Infinity) return;
  const now = Date.now();
  if (now - lastSweep < 60 * 1000) return;
  lastSweep = now;
  for (const [v, at] of shared) if (now - at > ttlMs) shared.delete(v);
}
/** A workspace's own set of known values (hosted mode). */
const createScope = () => ({ known: new Map() });
/** Run `fn` (and everything it starts) with `scope` as the current one. */
const runIn = (scope, fn) => (scope ? als.run(scope, fn) : fn());
// `scope` undefined → the current one (if any); null → none
const scopeOf = (scope) => (scope === undefined ? als.getStore() : scope);

const MAX_VALUE_LENGTH = 8192; // longer than any token or secret: a bigger value is not one
const MAX_PER_SCOPE = 500;     // a visitor can register values by saving settings; the oldest go first
function register(value, scope) {
  if (typeof value !== 'string' || value.length < 8 || value.length > MAX_VALUE_LENGTH) return;
  const sc = scopeOf(scope);
  const set = sc ? sc.known : shared;
  set.set(value, Date.now());
  if (sc) while (set.size > MAX_PER_SCOPE) set.delete(set.keys().next().value); // a Map keeps insertion order
  sweep();
}
function forget(value, scope) { shared.delete(value); const sc = scopeOf(scope); if (sc) sc.known.delete(value); }
/** Hosted mode only: forget the shared values after `ms` (a number above 0). `local` mode never calls this. */
function setTtl(ms) { ttlMs = ms > 0 ? ms : Infinity; }

/** True when `text` holds a value registered for masking (the shared ones and `scope`'s). Shape rules are left out: this asks only "is a secret I know in here". */
function containsKnown(text, scope) {
  const s = String(text);
  for (const v of shared.keys()) if (s.includes(v)) return true;
  const sc = scopeOf(scope);
  if (sc) for (const v of sc.known.keys()) if (s.includes(v)) return true;
  return false;
}

/** `scope`: the workspace whose values to mask; omitted, the current request's. The shared (operator) values always apply. */
function redact(input, scope) {
  if (input === undefined || input === null) return input;
  let s = typeof input === 'string' ? input : String(input);
  for (const v of shared.keys()) if (s.includes(v)) s = s.split(v).join(MASK);
  const sc = scopeOf(scope);
  if (sc) for (const v of sc.known.keys()) if (s.includes(v)) s = s.split(v).join(MASK);
  for (const [re, rep] of SHAPES) s = s.replace(re, rep);
  return s;
}

/** j***@example.com: the first character, then ***, then the domain. For results and logs (an email is personal data). */
const maskEmails = (s) => (s === undefined || s === null ? s : String(s).replace(/([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g, '$1***@$2'));

module.exports = { redact, containsKnown, register, forget, setTtl, createScope, runIn, maskEmails, MASK };
