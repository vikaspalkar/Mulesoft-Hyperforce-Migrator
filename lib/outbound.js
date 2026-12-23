'use strict';
/**
 * Outbound guard for hosted mode (ADR-006): the control-plane address in a visitor's settings is theirs to type, so the
 * server must not become a way to reach things the visitor can't. Two layers:
 *  1. an allowlist of control-plane domains (a domain also allows its subdomains) for the base URL, the Maven URL and the
 *     authorize URL, checked when the settings are saved and again before every request;
 *  2. every connection this process opens resolves its host through a lookup that refuses private, loopback, link-local,
 *     carrier-grade NAT, multicast and documentation addresses. That also covers the hops of a followed redirect and
 *     defeats DNS rebinding, because the check is on the address actually connected to.
 * With a proxy set (HTTPS_PROXY or HTTP_PROXY), the proxy does the resolving, so only layer 1 applies (and the operator's proxy
 * policy); downloads are then also limited to the allowlist.
 */
const dns = require('dns');
const net = require('net');
const { Agent, buildConnector, setGlobalDispatcher } = require('undici');

const blocked = new net.BlockList();
for (const [addr, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(addr, bits, 'ipv4');
for (const [addr, bits] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['64:ff9b::', 96], ['2001:db8::', 32]]) blocked.addSubnet(addr, bits, 'ipv6');

/** True for an address a hosted server may connect to. (An IPv4-mapped IPv6 address is judged as the IPv4 address.) */
function isPublicAddress(ip) {
  const v = net.isIPv4(ip) ? 'ipv4' : net.isIPv6(ip) ? 'ipv6' : null;
  return !!v && !blocked.check(ip, v);
}

// The message says nothing about what a name resolves to: a visitor would otherwise learn what is inside the network
class BlockedAddressError extends Error {
  constructor() { super('Refusing to connect: that address is not allowed from this server.'); this.code = 'BLOCKED_ADDRESS'; this.status = 0; }
}

/** A dns.lookup replacement for net.connect: resolves, then refuses unless every address is public. */
function guardedLookup(hostname, options, callback) {
  const opts = typeof options === 'function' ? {} : options;
  const cb = typeof options === 'function' ? options : callback;
  dns.lookup(hostname, { ...opts, all: true }, (err, list) => {
    if (err) return cb(err);
    const bad = list.find((a) => !isPublicAddress(a.address));
    if (bad) return cb(new BlockedAddressError());
    return opts.all ? cb(null, list) : cb(null, list[0].address, list[0].family);
  });
}

// Node skips `lookup` when the host is already an IP address (and a URL's decimal, octal, hex and [IPv6] forms are turned into
// one before it gets here), so a literal is judged here, in the connect step itself. Every hop of a followed redirect connects anew.
const innerConnect = buildConnector({ lookup: guardedLookup });
function guardedConnect(opts, callback) {
  const host = String(opts.hostname || opts.host || '').replace(/^\[|\]$/g, '');
  if (net.isIP(host) && !isPublicAddress(host)) return callback(new BlockedAddressError());
  return innerConnect(opts, callback);
}
const proxied = () => !!(process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy);

/**
 * `allowed`: domains (lower case). A host matches a domain when it is that domain or one of its subdomains.
 * `maxDownloadBytes`: the most a download (an Exchange file) may be.
 */
function createGuard({ allowed = [], maxDownloadBytes = 100 * 1024 * 1024 } = {}) {
  const domains = allowed.map((d) => String(d).trim().toLowerCase().replace(/^\*\./, '').replace(/^\./, '')).filter(Boolean);
  const hostOk = (hostname) => { const h = String(hostname || '').toLowerCase().replace(/\.$/, ''); return !!h && domains.some((d) => h === d || h.endsWith(`.${d}`)); };
  return {
    allowed: domains,
    maxDownloadBytes,
    /** An HTTP(S) proxy resolves addresses itself, so the connect-time check can't apply: what a download may fetch is then limited to the allowlist. */
    get proxied() { return proxied(); },
    hostOk,
    isPublicAddress,
    /** Throws a message a person can act on unless `value` is an https URL on an allowed domain. Returns the URL's origin. */
    assertControlPlane(value, what = 'The control plane URL') {
      let u; try { u = new URL(String(value)); } catch { throw Object.assign(new Error(`${what} is not a valid URL.`), { status: 0, code: 'NOT_ALLOWED' }); }
      if (u.protocol !== 'https:') throw Object.assign(new Error(`${what} must start with https://`), { status: 0, code: 'NOT_ALLOWED' });
      if (u.username || u.password) throw Object.assign(new Error(`${what} must not contain a user name or password.`), { status: 0, code: 'NOT_ALLOWED' });
      if (!hostOk(u.hostname)) throw Object.assign(new Error(`${what} (${u.hostname}) is not on this server's list of allowed control planes. Ask the person who runs this server to add its domain (HM_ALLOWED_CONTROL_PLANES).`), { status: 0, code: 'NOT_ALLOWED' });
      return u.origin;
    },
    /** Every connection this process opens goes through the address check (unless an HTTPS proxy does the resolving). */
    install(log = () => {}) {
      if (proxied()) { log('Outbound guard: a proxy is configured, so the proxy resolves addresses: only the control-plane allowlist applies (to downloads too).'); return false; }
      setGlobalDispatcher(new Agent({ connect: guardedConnect }));
      return true;
    },
    agent: () => new Agent({ connect: guardedConnect }),
  };
}

module.exports = { createGuard, isPublicAddress, guardedLookup, guardedConnect, BlockedAddressError };
