'use strict';
/**
 * Network helpers.
 * - Honours HTTPS_PROXY / HTTP_PROXY / NO_PROXY (Node's built-in fetch ignores them by default)
 * - Turns Node's opaque "fetch failed" into the real cause with a hint
 * Corporate TLS inspection: start the app with NODE_EXTRA_CA_CERTS=/path/to/corp-ca.pem
 */
let proxyHost = null;

function setupProxy(log = () => {}) {
  const p = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
  if (!p) return null;
  try {
    const { setGlobalDispatcher, EnvHttpProxyAgent } = require('undici');
    setGlobalDispatcher(new EnvHttpProxyAgent());
    proxyHost = new URL(p).host;
    log(`Using proxy ${proxyHost} from environment`);
  } catch (e) {
    log(`A proxy is set in the environment but could not be enabled: ${e.message}`);
  }
  return proxyHost;
}

const HINTS = {
  ENOTFOUND: 'host name could not be resolved; check the URL, DNS or proxy settings',
  EAI_AGAIN: 'DNS lookup timed out; check DNS or proxy settings',
  ECONNREFUSED: 'connection refused by the host',
  ECONNRESET: 'connection reset; often a proxy or firewall',
  ETIMEDOUT: 'connection timed out; check firewall or proxy',
  UND_ERR_CONNECT_TIMEOUT: 'connect timeout; check firewall or proxy (set HTTPS_PROXY if you need one)',
  UND_ERR_SOCKET: 'socket closed by the remote side or a proxy',
  SELF_SIGNED_CERT_IN_CHAIN: 'a TLS-inspecting proxy certificate is not trusted; set NODE_EXTRA_CA_CERTS',
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: 'corporate CA not trusted; set NODE_EXTRA_CA_CERTS',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'certificate chain not trusted; set NODE_EXTRA_CA_CERTS',
  CERT_HAS_EXPIRED: 'the server certificate has expired',
};

function describeNetError(e) {
  if (e && e.name === 'TimeoutError') return 'no answer in time: the connection may have dropped (a VPN or proxy change, for example)';
  const c = e && e.cause;
  const code = c && (c.code || (c.cause && c.cause.code));
  if (code) return `${code}: ${HINTS[code] || (c.message || 'network error')}`;
  return (c && c.message) || (e && e.message) || 'network error';
}

/**
 * TLS is always verified. NODE_TLS_REJECT_UNAUTHORIZED=0 (the Node equivalent of curl -k) turns verification off for
 * the whole process, so every real control-plane call refuses to run while it is set. There is no option to skip it:
 * trust a corporate CA with NODE_EXTRA_CA_CERTS instead.
 */
function assertTlsVerified() {
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    const e = new Error('TLS certificate verification is turned off in this process (NODE_TLS_REJECT_UNAUTHORIZED=0). The utility refuses to send credentials without it. Unset that variable; to trust a corporate proxy CA, set NODE_EXTRA_CA_CERTS to its certificate file');
    e.status = 0; e.code = 'TLS_UNVERIFIED';
    throw e;
  }
}

/** Credentials only travel over https: refuse any other URL for a real (non-demo) call, whatever the configuration. */
function assertHttps(url) {
  assertTlsVerified();
  if (!/^https:\/\//i.test(String(url || ''))) {
    const e = new Error(`Refusing to send credentials over a URL that isn't https: ${String(url || '(empty)').split('?')[0]}. Use the https control plane URL`);
    e.status = 0; e.code = 'NOT_HTTPS';
    throw e;
  }
}

module.exports = { setupProxy, describeNetError, assertTlsVerified, assertHttps, proxyInUse: () => proxyHost };
