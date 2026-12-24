// Tests src/bottles.ts against a throwaway local D1 and KV: node scripts/check_bottles_store.mjs
// Nothing remote is touched, and nothing is kept on disk.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { build } from 'esbuild';
import { getPlatformProxy } from 'wrangler';

const { outputFiles } = await build({ entryPoints: ['src/bottles.ts'], bundle: true, format: 'esm', write: false });
const b = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`);
const { env, dispose } = await getPlatformProxy({ configPath: 'wrangler.mcp.jsonc', persist: false });
const sql = fs.readFileSync('migrations/0001_user_bottles.sql', 'utf8').replace(/--.*$/gm, '');
for (const s of sql.split(';')) if (s.trim() !== '') await env.DB.prepare(s).run();

const sorted = (rows) => [...rows].sort((x, y) => (x.sku < y.sku ? -1 : 1));
const written = async (user, changes) => {
  const results = await env.DB.batch(b.changeStatements(env, user, changes, 5));
  return results.reduce((n, r) => n + r.meta.changes, 0);
};

try {
  // Import: all three lists, a zero score, and lists that were never written.
  await env.AUTH_KV.put('acct/u1/favourites', '["a","b","u:x"]');
  await env.AUTH_KV.put('acct/u1/sampled', '["b","c"]');
  await env.AUTH_KV.put('acct/u1/score', '{"a":0,"d":87.5}');
  const want = [
    { sku: 'a', favourite: true, sampled: false, score: 0 },
    { sku: 'b', favourite: true, sampled: true, score: null },
    { sku: 'c', favourite: false, sampled: true, score: null },
    { sku: 'd', favourite: false, sampled: false, score: 87.5 },
    { sku: 'u:x', favourite: true, sampled: false, score: null },
  ];
  // Several first requests at once import once.
  for (const got of await Promise.all([1, 2, 3, 4].map(() => b.readBottles(env, 'u1')))) assert.deepEqual(sorted(got), want);
  assert.deepEqual(await b.readBottles(env, 'nobody'), []);
  assert.deepEqual(b.asLists(sorted(await b.readBottles(env, 'u1'))), { favourites: ['a', 'b', 'u:x'], sampled: ['b', 'c'], score: { a: 0, d: 87.5 } });

  // An edit before the first read still keeps the old lists; KV is not read again afterwards.
  await env.AUTH_KV.put('acct/u2/favourites', '["a","b"]');
  await b.applyChanges(env, 'u2', [{ sku: 'a', favourite: false }, { sku: 'z', favourite: true }]);
  await env.AUTH_KV.put('acct/u2/favourites', '["a","b","later"]');
  assert.deepEqual(sorted(await b.readBottles(env, 'u2')).map((x) => x.sku), ['b', 'z']);

  // Fields change on their own, and a row with nothing left goes away.
  assert.equal(await written('u1', [{ sku: 'a', favourite: false }]), 1);
  assert.equal((await b.readBottles(env, 'u1')).find((x) => x.sku === 'a').score, 0);
  assert.equal(await written('u1', [{ sku: 'a', score: null }]), 1);
  assert.equal((await b.readBottles(env, 'u1')).some((x) => x.sku === 'a'), false);

  // Nothing to change = nothing written.
  assert.equal(await written('u1', [{ sku: 'b', favourite: true }, { sku: 'd', score: 87.5 }, { sku: 'new', favourite: false }, { sku: 'new2', score: null }]), 0);

  // Many edits at once, each on its own bottle, all survive. This is what KV loses.
  await Promise.all(Array.from({ length: 40 }, (_, i) => b.applyChanges(env, 'u3', [{ sku: `s${i}`, favourite: true }])));
  assert.equal((await b.readBottles(env, 'u3')).length, 40);

  // 500 in one go, then PUT a shorter list: scores and tasted marks outlive the star.
  await b.applyChanges(env, 'u4', Array.from({ length: 500 }, (_, i) => ({ sku: `s${i}`, favourite: true })));
  await b.applyChanges(env, 'u4', [{ sku: 's1', score: 90 }, { sku: 's2', sampled: true }]);
  await b.replaceList(env, 'u4', 'favourites', ['s0', 's9', 'extra']);
  const l4 = b.asLists(await b.readBottles(env, 'u4'));
  assert.deepEqual([l4.favourites.sort(), l4.sampled, l4.score], [['extra', 's0', 's9'], ['s2'], { s1: 90 }]);
  await b.replaceList(env, 'u4', 'score', { s0: 0 });
  assert.deepEqual(b.asLists(await b.readBottles(env, 'u4')).score, { s0: 0 });

  // Back to the old worker and forward again: once the marker is cleared, KV wins, including over rows left in D1.
  await env.DB.prepare("DELETE FROM user_state WHERE user_id = 'u2'").run();
  assert.deepEqual(sorted(await b.readBottles(env, 'u2')).map((x) => x.sku), ['a', 'b', 'later']);

  // Site edits are capped per request and per day; sending a list that is already stored costs nothing.
  const many = (n) => Array.from({ length: n }, (_, i) => ({ sku: `m${i}`, sampled: true }));
  await assert.rejects(b.applyChanges(env, 'u6', many(5001)), b.TooManyChanges);
  await b.applyChanges(env, 'u6', many(5000));
  for (let i = 0; i < 3; i++) await b.replaceList(env, 'u6', 'sampled', many(5000).map((c) => c.sku));
  await b.replaceList(env, 'u6', 'sampled', []);
  await assert.rejects(b.applyChanges(env, 'u6', many(1)), b.TooManyChanges);
  assert.deepEqual(await b.readBottles(env, 'u6'), []);

  // A new account never looks at KV.
  await b.markNewAccount(env, 'u5');
  await env.AUTH_KV.put('acct/u5/favourites', '["ghost"]');
  assert.deepEqual(await b.readBottles(env, 'u5'), []);

  const counted = [];
  for (let i = 0; i < 5; i++) counted.push(await b.countToday(env, 'x', 3));
  assert.deepEqual(counted, [true, true, true, false, false]);
  await env.DB.prepare("INSERT INTO daily_count VALUES ('2020-01-01', 'old', 1)").run();
  await b.countToday(env, 'y', 3);
  assert.equal(await env.DB.prepare("SELECT 1 FROM daily_count WHERE name = 'old'").first(), null);
  console.log('bottle store: all checks passed');
} finally {
  await dispose();
}
