'use strict';
/**
 * Which job is this code running for? A job starts inside `runInJob`, and every request made on its behalf (however deep, after any `await`)
 * can ask for its cancel signal and tell it that something is still happening. That lets:
 *  - "Cancel run" (and a wipe, a stall or a lost connection) interrupt a call that is in flight, not only the next item;
 *  - the stall watchdog tell a run that is working from one that is waiting for an answer that will never come.
 * Nothing here knows about Anypoint.
 */
const { AsyncLocalStorage } = require('async_hooks');
const { CancelledError } = require('./errors');

const als = new AsyncLocalStorage();

/** Runs `fn` for `job`: requests made inside it carry the job's cancel signal and keep its heartbeat fresh. */
const runInJob = (job, fn) => als.run({ job }, fn);
const current = () => (als.getStore() || {}).job || null;

/** The cancel signal of the current job, or undefined outside a job. */
function signal() { const j = current(); return j && j.abort ? j.abort.signal : undefined; }

/** Something happened for the current job (a request started or finished). */
function beat() { const j = current(); if (j) j.beat = Date.now(); }

/** Why the current job was cancelled, as the error to throw. */
function cancelledError() {
  const s = signal();
  return s && s.reason instanceof CancelledError ? s.reason : new CancelledError('user');
}

/** A sleep that ends early, with a CancelledError, when the current job is cancelled. */
function sleep(ms) {
  const s = signal();
  return new Promise((resolve, reject) => {
    if (s && s.aborted) return reject(cancelledError());
    const t = setTimeout(() => { if (s) s.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(t); reject(cancelledError()); };
    if (s) s.addEventListener('abort', onAbort, { once: true });
    return undefined;
  });
}

module.exports = { runInJob, current, signal, beat, cancelledError, sleep };
