'use strict';
/**
 * One request on the wire, with a deadline.
 *
 * `fetch` has no deadline of its own that suits a long run: a connection that dies silently (a VPN or proxy that drops, a laptop that
 * sleeps) leaves a call waiting for minutes, and every item after it waits the same. So every call gets a time limit, and the current
 * job's cancel signal (lib/jobctx.js), so "Cancel run" interrupts a call that is already in flight.
 *
 * A call that gets no answer is a network error (`e.network`), which a run treats as "the connection is down": it pauses and resumes by
 * itself when the control plane answers again, instead of failing every item or hanging.
 */
const { networkError } = require('./errors');
const { describeNetError } = require('./net');
const jobctx = require('./jobctx');

const num = (v, d) => (Number(v) > 0 ? Number(v) : d);
/** How long one call may take before it counts as lost: `long` for a file going up or coming down. */
const timeoutMs = (kind = 'short') => (kind === 'long' ? num(process.env.HM_UPLOAD_TIMEOUT_MS, 5 * 60 * 1000) : num(process.env.HM_REQUEST_TIMEOUT_MS, 60 * 1000));
const NET_RETRIES = 2; // a call that got no answer is tried again this many times (1 s, 2 s apart) before the run is told the connection is down
const retryBase = () => num(process.env.HM_NET_RETRY_MS, 500);

/** `doFetch(url, init)` with a deadline and the job's cancel signal. Throws a CancelledError, or a network error (`e.network`). */
async function wire(doFetch, url, init, { ms = timeoutMs(), label = 'request', side = '' } = {}) {
  jobctx.beat();
  const parts = [AbortSignal.timeout(ms)];
  const js = jobctx.signal();
  if (js) parts.push(js);
  try {
    return await doFetch(url, { ...init, signal: AbortSignal.any(parts) });
  } catch (e) {
    if (js && js.aborted) throw jobctx.cancelledError();
    throw networkError(`${label}: ${describeNetError(e)}`, side);
  } finally { jobctx.beat(); }
}

/** The response body, under the same deadline and cancel signal as the request (they stay attached to it). */
async function readBody(res, read, { label = 'response', side = '' } = {}) {
  const js = jobctx.signal();
  try { return await read(res); } catch (e) {
    if (js && js.aborted) throw jobctx.cancelledError();
    throw networkError(`${label}: ${describeNetError(e)}`, side);
  } finally { jobctx.beat(); }
}

/** `fn()` again after a pause while it fails with a network error, up to NET_RETRIES times. A cancel ends it at once. */
async function withNetRetries(fn, retries = NET_RETRIES) {
  for (let n = 0; ; n++) {
    try { return await fn(); } catch (e) {
      if (!e || !e.network || n >= retries) throw e;
      await jobctx.sleep(retryBase() * 2 ** (n + 1));
    }
  }
}

module.exports = { wire, readBody, withNetRetries, timeoutMs, NET_RETRIES, retryBase };
