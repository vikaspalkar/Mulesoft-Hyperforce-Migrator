'use strict';
const { redact } = require('./auth/redact');

// Every API error passes through redact(): an error message or body never carries a token, secret or password.
class ApiError extends Error {
  constructor(status, message, body) {
    super(redact(message));
    this.name = 'ApiError';
    this.status = status;
    this.body = body === undefined ? body : redact(body);
  }
}

/** A call that never got an answer: no connection, a connection that dropped, or no reply in time. `side` is the org it was for. */
function networkError(message, side) {
  const e = new ApiError(0, message);
  e.network = true; e.side = side || '';
  return e;
}

/** A run was stopped (by the person, a wipe, a restart, a stall or a lost connection) while a call was in flight. Not a failure of the item. */
class CancelledError extends Error {
  constructor(reason = 'user') {
    super('The run was stopped');
    this.name = 'CancelledError';
    this.cancelled = true; this.reason = reason;
  }
}

/**
 * An operation is routed to the admin session (lib/auth/routing.js) and there is none, or it has expired.
 * Thrown by client.as('admin') before any request is sent, so the call is never attempted.
 */
class NeedsAdminError extends Error {
  constructor({ side, op, label, expired = false, userMode = false }) {
    const org = side === 'source' ? 'US cloud' : 'Hyperforce region';
    // userMode: the side signs in with Anypoint and that user is the only credential, so the wording is about the sign-in
    super(userMode
      ? (expired ? `The sign-in for the ${org} org has expired: sign in again on the Connect page` : `Not signed in to the ${org} org: sign in on the Connect page`)
      : expired
        ? `The admin session for the ${org} org has expired (needed for ${label}): sign in again on the Connect page`
        : `Needs an admin session for ${label}: sign in on the Connect page`);
    this.name = 'NeedsAdminError';
    this.code = expired ? 'ADMIN_EXPIRED' : 'NEEDS_ADMIN';
    this.side = side; this.op = op; this.label = label; this.expired = expired; this.userMode = userMode;
  }
}

module.exports = { ApiError, NeedsAdminError, CancelledError, networkError };
