'use strict';
/**
 * Running as a long-lived process on a platform that starts, stops and moves it (a container).
 *
 *  - listen:        bind the dual-stack address (a Fir space gives dynos IPv6 by default), falling back to IPv4 only
 *  - tuneServer:    keep-alive longer than the router's idle timeout for connections to the dyno (90 s), or a connection the router
 *                   still means to reuse has already been closed, and the request fails
 *  - installShutdown: on SIGTERM the process has 30 s: stop taking requests, ask running jobs to stop at their next item, exit
 *  - memoryGuard:   say "busy" before the platform kills the process for using too much memory
 *  - logStats:      one line every few minutes (sessions, running jobs, memory) for the platform's log stream: no names, no secrets
 *
 * Nothing here knows about Anypoint. The session registry (lib/workspace.js) is the only thing it asks questions of.
 */
const os = require('os');

const MB = 1024 * 1024;
const RETRY_IPV4 = ['EAFNOSUPPORT', 'EADDRNOTAVAIL'];

/** Listen on `host`; if this machine has no IPv6 at all, on `fallbackHost` instead (pass none when the operator chose the address). Resolves with the http.Server. */
function listen(app, { port, host, fallbackHost = null }) {
  return new Promise((resolve, reject) => {
    const attempt = (h, last) => {
      const server = app.listen(port, h);
      server.once('listening', () => resolve(server));
      server.once('error', (e) => { if (!last && fallbackHost && RETRY_IPV4.includes(e.code)) attempt(fallbackHost, true); else reject(e); });
    };
    attempt(host, false);
  });
}

/**
 * The router keeps an idle connection to the dyno for 90 seconds and may reuse it; Node closes an idle one after 5 seconds unless told
 * otherwise. headersTimeout must stay above keepAliveTimeout.
 */
function tuneServer(server) {
  server.keepAliveTimeout = 95 * 1000;
  server.headersTimeout = 100 * 1000;
  return server;
}

/**
 * Graceful shutdown. The platform sends SIGTERM and, 30 seconds later, SIGKILL; a second SIGTERM is possible. So: refuse new work, ask
 * every running job to stop at its next item (nothing can be finished in 30 s), give in-flight requests a moment, and exit before the
 * deadline. Safe to call the handler any number of times.
 */
function installShutdown({ server, registry, log = console.log, graceMs = 25 * 1000, settleMs = 1500, exit = process.exit, signals = ['SIGTERM', 'SIGINT'], proc = process }) {
  let draining = false;
  const handler = (signal) => {
    if (draining) return;
    draining = true;
    const stopped = registry.beginDrain();
    const kinds = registry.runningKinds ? registry.runningKinds() : '';
    log(`${signal}: shutting down. ${stopped} running job(s)${kinds ? ` (${kinds})` : ''} asked to stop at their next item; ${registry.size} session(s) will be forgotten.`);
    // The server keeps listening until the end: anything that arrives meanwhile gets the short "restarting" answer (the drain gate in
    // server.js) instead of a refused or reset connection. Only then is it closed.
    const t0 = Date.now();
    const timer = setInterval(() => {
      const waited = Date.now() - t0;
      const jobs = registry.runningNow();
      if ((jobs === 0 && waited >= settleMs) || waited >= graceMs) {
        clearInterval(timer);
        const left = jobs && registry.runningKinds ? ` (${registry.runningKinds()})` : '';
        log(jobs ? `Stopped with ${jobs} job(s)${left} still in a call to the platform; check them in the platform once the app is back.` : 'Stopped.');
        if (server && server.close) { try { server.close(); } catch { /* already closed */ } }
        if (server && server.closeAllConnections) server.closeAllConnections();
        exit(0);
      }
    }, 100);
  };
  for (const s of signals) proc.on(s, () => handler(s));
  return handler;
}

/**
 * Whether this process is close to the memory it may use. The limit is HM_MEMORY_LIMIT_MB if set, else what the container allows
 * (process.constrainedMemory), else the machine's memory. `percent`: the share at which new sessions, scans and uploads are refused.
 */
function memoryGuard({ limitMb = 0, percent = 85 } = {}) {
  const constrained = typeof process.constrainedMemory === 'function' ? Number(process.constrainedMemory()) : 0;
  let limit; let source;
  if (Number(limitMb) > 0) { limit = Number(limitMb) * MB; source = 'HM_MEMORY_LIMIT_MB'; }
  else if (constrained > 0) { limit = Math.min(constrained, os.totalmem()); source = 'the container'; }
  else { limit = os.totalmem(); source = 'the machine'; }
  return {
    limit, percent, source,
    used: () => process.memoryUsage().rss,
    /** `extraBytes`: bodies still being read (not in memory yet) count as if they were. */
    pressure(extraBytes = 0) { return process.memoryUsage().rss + Math.max(0, Number(extraBytes) || 0) >= (percent / 100) * limit; },
  };
}

/** One line every `everyMs` for the log stream. Counts only. */
function logStats({ registry, guard, log = console.log, everyMs = 10 * 60 * 1000 }) {
  const t = setInterval(() => {
    log(`hm stats: sessions=${registry.size} jobsRunning=${registry.runningNow()} rssMb=${Math.round(guard.used() / MB)} limitMb=${Math.round(guard.limit / MB)} uptimeH=${(process.uptime() / 3600).toFixed(1)}`);
  }, everyMs);
  t.unref();
  return t;
}

module.exports = { listen, tuneServer, installShutdown, memoryGuard, logStats, MB };
