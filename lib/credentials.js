'use strict';
/**
 * New credentials created during a migration (Connected App secrets, registration tokens, activation data).
 * Held in server memory only. Each value can be revealed exactly once, then it is wiped.
 * Never written to disk, logs, reports, kits or scripts.
 */
const crypto = require('crypto');

function createStore() {
  const items = new Map();
  return {
    add({ label, kind, ref, value }) {
      const id = crypto.randomUUID();
      items.set(id, { id, label, kind, ref, value, createdAt: Date.now(), revealedAt: null });
      return id;
    },
    list() { return [...items.values()].map(({ value, ...rest }) => ({ ...rest, available: value != null })); },
    reveal(id) {
      const c = items.get(id);
      if (!c || c.value == null) return null;
      const v = c.value; c.value = null; c.revealedAt = Date.now();
      return v;
    },
    clear() { items.clear(); },
    get size() { return items.size; },
  };
}

module.exports = { createStore };
