'use strict';
// PR-034 (hypothesis). Real finding (2026-11-19, a scan with MQ exchanges; screenshot): the MQ exchanges category listed 6 rows, every Name blank, two in each of three
// environments, and selecting one selected its twin. The scan named every Anypoint MQ destination by `queueId`; an exchange in the destinations list has no `queueId`
// (most likely `exchangeId`), so each exchange got a blank name and the id `mq:<env>:undefined`: all the exchanges of an environment shared one id, and the Select
// page tracks selection by id. Fix: an exchange is named by `exchangeId` (falling back to `queueId`), the kind is part of the id (`mqx:` for an exchange, `mq:` for a
// queue, so a queue and an exchange of one name stay two items), the migrator and the ID map use the same name, and a repeated id can never reach the Select page
// (the scan drops it and warns). Unconfirmed: the real field name (OQ-015); the fix reads either.
const { assert, mock, setup, migrate, contract } = require('./helpers');

const seed = (src) => {
  const envId = Object.keys(src.mqDest)[0];
  src.mqDest[envId].push({ exchangeId: 'billing-ex', type: 'exchange', encrypted: false }, { exchangeId: 'orders-q', type: 'exchange', encrypted: false }); // a second exchange, and one with a queue's name
};
const mqItems = (env) => env.inventory.items.filter((i) => i.type === 'mqExchange' || i.type === 'mqQueue');

contract('PR-034', 'An MQ exchange is named by exchangeId, its id carries its kind, and no two items share an id', [
  ['old: an exchange in the destinations list has no queueId, so naming it by queueId gave a blank name and one id for all of them', async () => {
    await setup({ seed });
    const list = mock.handle('source', 'GET', `/mq/admin/api/v1/organizations/${mock.SRC_ROOT}/environments/${Object.keys(mock.state('source').mqDest)[0]}/regions/us-east-1/destinations`, {}, undefined, {});
    const ex = list.filter((d) => d.type === 'exchange');
    assert.ok(ex.length >= 3 && ex.every((d) => d.queueId === undefined && d.exchangeId), 'the exchanges are named by exchangeId and have no queueId');
    assert.strictEqual(new Set(ex.map((d) => `mq:ENV:${d.queueId}`)).size, 1, 'by queueId they all became the same id');
  }],
  ['current: every exchange has its own name and id, and a queue and an exchange of one name are two items', async () => {
    const env = await setup({ seed });
    const items = mqItems(env);
    const ex = items.filter((i) => i.type === 'mqExchange');
    const envId = Object.keys(mock.state('source').mqDest)[0];
    const inEnv = ex.filter((i) => i.id.includes(`:${envId}:`));
    assert.deepStrictEqual(inEnv.map((i) => i.name).sort(), ['billing-ex', 'orders-ex', 'orders-q'], 'three exchanges in that environment, each with its name');
    assert.ok(inEnv.every((i) => /^mqx:/.test(i.id) && i.meta.exchangeId === i.name && i.meta.queueId === undefined), 'an exchange id says it is one');
    assert.ok(items.some((i) => i.type === 'mqQueue' && i.name === 'orders-q' && i.id.startsWith('mq:') && i.id.includes(`:${envId}:`)), 'the queue called orders-q is still there, under its own id');
    assert.strictEqual(new Set(env.inventory.items.map((i) => i.id)).size, env.inventory.items.length, 'no two items share an id');
    assert.strictEqual(env.inventory.warnings.filter((w) => /Two items had the id/.test(w)).length, 0, 'and nothing had to be dropped');
  }],
  ['current: the scan never lets a repeated id through, and says what it was', async () => {
    const env = await setup({ seed: (src) => { seed(src); const envId = Object.keys(src.mqDest)[0]; src.mqDest[envId].push({ exchangeId: 'billing-ex', type: 'exchange' }); } }); // the platform lists one twice
    assert.strictEqual(env.inventory.items.filter((i) => i.name === 'billing-ex' && i.type === 'mqExchange').length >= 1, true);
    assert.strictEqual(new Set(env.inventory.items.map((i) => i.id)).size, env.inventory.items.length, 'ids are unique');
    assert.ok(env.inventory.warnings.some((w) => /Two items had the id mqx:.*billing-ex/.test(w)), 'the repeat is reported as a warning');
  }],
  ['current: the exchanges are migrated by name, next to a queue of the same name, and a re-run finds them', async () => {
    const env = await setup({ seed });
    const envId = Object.keys(mock.state('source').mqDest)[0];
    const ids = mqItems(env).filter((i) => i.id.includes(`:${envId}:`)).map((i) => i.id);
    const res = await migrate(env, ids);
    for (const id of ids) assert.ok(['created', 'exists'].includes(res.byId(id).status), `${id}: ${res.byId(id).status} ${res.byId(id).message}`);
    const target = Object.values(mock.state('target').mqDest).flat();
    assert.deepStrictEqual(target.filter((d) => d.type === 'exchange').map((d) => d.exchangeId).sort(), ['billing-ex', 'orders-ex', 'orders-q'], 'three exchanges, named by exchangeId, in the target');
    assert.ok(target.some((d) => d.queueId === 'orders-q' && d.type !== 'exchange'), 'and the queue of the same name');
    const again = await migrate(env, ids);
    for (const id of ids) assert.strictEqual(again.byId(id).status, 'exists', `${id} on a re-run`);
  }],
]);
