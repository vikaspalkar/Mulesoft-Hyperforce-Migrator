'use strict';
/**
 * The admin session of one side (source or target): a user signed in on the Connect page.
 * Memory only. Tokens are never logged, persisted or returned to the browser; public() is what the UI sees.
 *
 * modes   oauth     authorization code; refreshed 60 s before expiry and once on 401 (needs offline_access)
 *         bearer    a pasted token; on 401 the session is marked expired and admin-only work pauses
 *         password  username and password (off by default); like bearer, no refresh
 * status  none | active | expired
 */
// Tokens stay registered with the redactor for the life of the process: a refresh token is valid for 90 days even
// after sign-out, and an old access token may still be quoted in an in-flight error.
const { register } = require('./redact');
const { NeedsAdminError } = require('../errors');
const { labelOf } = require('./routing');

const EARLY_MS = 60 * 1000;

class AdminSession {
  constructor(side) { this.side = side; this._reset(); }

  _reset() {
    this.mode = null; this.status = 'none'; this.user = null; this.warnings = [];
    this.signedInAt = null; this.expiresAt = null; this.refreshedAt = null; this.lastError = null; this.scopes = []; this.tokenInfo = null;
    this._access = null; this._refresh = null; this._refreshing = null; this.refreshFn = null;
    this._gen = (this._gen || 0) + 1; // a refresh that finishes after a sign-out or a new sign-in must be discarded
  }

  /** Start a session. `refreshFn(refreshToken)` returns new tokens (oauth only). */
  begin({ mode, accessToken, refreshToken, expiresIn, user, warnings = [], refreshFn = null, scope = null, info = null }) {
    this.clear();
    this.mode = mode; this.user = user; this.warnings = warnings; this.refreshFn = refreshFn;
    this.tokenInfo = info; // names and claims about the token, never the token
    this.scopes = typeof scope === 'string' ? scope.split(/\s+/).filter(Boolean) : []; // the scopes the platform granted (names, not secrets)
    this._setTokens({ accessToken, refreshToken, expiresIn });
    this.status = 'active'; this.signedInAt = Date.now();
  }

  /** Sign out: forget every token. */
  clear() { this._reset(); }

  usable() { return this.status === 'active' && !!this._access; }

  _setTokens({ accessToken, refreshToken, expiresIn }) {
    this._access = accessToken; register(accessToken);
    if (refreshToken) { this._refresh = refreshToken; register(refreshToken); }
    this.expiresAt = expiresIn ? Date.now() + expiresIn * 1000 : null;
  }

  needs(op, userMode = false) {
    return new NeedsAdminError({ side: this.side, op, label: op ? labelOf(op) : 'admin-only steps', expired: this.status === 'expired', userMode });
  }

  /** The access token, refreshed first when it is about to expire. Throws NeedsAdminError when there is none. */
  async token(op, userMode = false) {
    if (!this.usable()) throw this.needs(op, userMode);
    if (this.expiresAt && Date.now() > this.expiresAt - EARLY_MS) {
      const ok = await this._tryRefresh();
      if (!ok && Date.now() >= this.expiresAt) { this.expire('The admin access token expired and could not be refreshed'); throw this.needs(op, userMode); }
    }
    return this._access;
  }

  /** After a 401: refresh once (oauth). Returns true when the call can be retried; otherwise the session is expired. */
  async onUnauthorized() {
    if (await this._tryRefresh()) return true;
    this.expire(this.mode === 'oauth' ? 'The platform refused the admin token and it could not be refreshed' : 'The platform refused the admin token (401). Pasted tokens and password sign-ins are short-lived');
    return false;
  }

  async _tryRefresh() {
    if (!this._refresh || !this.refreshFn) return false;
    if (!this._refreshing) {
      const gen = this._gen;
      this._refreshing = (async () => {
        try {
          const fresh = await this.refreshFn(this._refresh);
          if (gen !== this._gen) return false; // signed out, or signed in as someone else, meanwhile
          this._setTokens(fresh); this.refreshedAt = Date.now(); return true;
        } catch (e) {
          this.lastError = `Refresh failed: ${e.message}`;
          if (e && e.network) throw e; // no answer is not a refusal: the sign-in is still good, and the run waits for the connection (lib/connection.js)
          return false;
        } finally { this._refreshing = null; }
      })();
    }
    return this._refreshing;
  }

  expire(reason) {
    this._access = null; this._refresh = null;
    this.status = 'expired'; this.lastError = reason;
  }

  // Never dumped by accident (JSON.stringify, console.log, util.inspect): the fields above hold the tokens
  toJSON() { return { side: this.side, status: this.status }; }
  [require('util').inspect.custom]() { return `AdminSession { ${this.side}: ${this.status} }`; }

  /** What the browser may see: never a token. */
  public() {
    return {
      mode: this.mode, status: this.status, refreshes: !!this._refresh, signedInAt: this.signedInAt, expiresAt: this.expiresAt,
      refreshedAt: this.refreshedAt, lastError: this.lastError, warnings: this.warnings, scopes: this.scopes, tokenInfo: this.tokenInfo,
      user: this.user && { username: this.user.username, name: this.user.name, orgId: this.user.orgId, orgName: this.user.orgName, isOrgAdmin: this.user.isOrgAdmin, roleNames: this.user.roleNames || [] },
    };
  }
}

module.exports = { AdminSession };
