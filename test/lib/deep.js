'use strict';
// "Is this string anywhere in this live object?" for the never-contains-a-secret assertions.
// JSON.stringify can't answer that for objects that define toJSON (a workspace, a session, a client do, on purpose), and
// it never sees non-enumerable fields, Maps, Sets or symbols. This walks every own property, enumerable or not, and every
// Map key and value, Set member and array item. It reads data properties only (no getter runs), skips functions, and
// does not descend into the objects listed in `skip` (for example the demo module, which exports its fixed demo password).

function deepHas(root, needle, { skip = [], limit = 500000 } = {}) {
  const seen = new WeakSet(skip.filter((x) => x && typeof x === 'object'));
  const stack = [root];
  let steps = 0;
  while (stack.length) {
    const v = stack.pop();
    if (++steps > limit) throw new Error('deepHas: object graph too large to search');
    if (typeof v === 'string') { if (v.includes(needle)) return true; continue; }
    if (Buffer.isBuffer(v)) { if (v.toString('latin1').includes(needle) || v.toString('utf8').includes(needle)) return true; continue; }
    if (!v || typeof v !== 'object' || seen.has(v)) continue;
    seen.add(v);
    if (v instanceof Map) { for (const [k, x] of v) stack.push(k, x); continue; }
    if (v instanceof Set) { for (const x of v) stack.push(x); continue; }
    for (const key of Reflect.ownKeys(v)) {
      if (typeof key === 'string' && key.includes(needle)) return true;
      const d = Object.getOwnPropertyDescriptor(v, key);
      if (d && 'value' in d) stack.push(d.value);
    }
  }
  return false;
}

module.exports = { deepHas };
