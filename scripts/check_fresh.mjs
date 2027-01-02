// node scripts/check_fresh.mjs : src/fresh.ts against a real SQLite.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { readFresh, saveFresh } from '../src/fresh.ts';

const db = new DatabaseSync(':memory:');
db.exec(fs.readFileSync(new URL('../migrations/0006_fresh_rows.sql', import.meta.url), 'utf8'));
const prepare = (sql) => ({ bind: (...v) => ({ run: () => db.prepare(sql).run(...v), all: async () => ({ results: db.prepare(sql).all(...v) }) }) });
const env = { DB: { prepare, batch: async (list) => list.forEach((s) => s.run()) } };
const row = (o) => ({ store: 'Zyn', category: 'whisky', url: 'https://zyn.ca/products/a', sku: '1', name: "Ki'l \"16\"", price: '$353.00', removed: false, ...o });
const now = Date.now();

await saveFresh(env, { at: now - 1000, rows: [row({}), row({ url: 'https://zyn.ca/products/b' })] });
assert.deepEqual((await readFresh(env)).map((r) => [r.url.slice(-1), r.removed, r.name]), [['a', false, "Ki'l \"16\""], ['b', false, "Ki'l \"16\""]]);
await saveFresh(env, { at: now, rows: [row({ removed: true })] });
await saveFresh(env, { at: now - 500, rows: [row({ removed: false })] });
assert.equal((await readFresh(env)).find((r) => r.url.endsWith('a')).removed, true, 'a late, older save never wins');
await saveFresh(env, { at: now - 20 * 60_000, rows: [row({ url: 'https://zyn.ca/products/old' })] });
assert.equal((await readFresh(env)).length, 2, 'old rows are not served');
await assert.rejects(saveFresh(env, { at: now, rows: [row({ url: undefined })] }), /Invalid row/);
await assert.rejects(saveFresh(env, { at: now, rows: Array(301).fill(row({})) }), /Invalid rows/);
console.log('ok');
