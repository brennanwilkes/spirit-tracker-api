import type { Env } from './types';

// What the fast lane saved in the last minutes. The site adds it to its own list (viz/app/fresh.js), so an alert's link works before the
// site has been rebuilt. Kept only until that build is surely done: after that the site's own files are right and this could be out of date.
const KEEP = 15 * 60_000;
const MAX_ROWS = 300;

type Row = { store: string; category: string; url: string; sku: string; name: string };

export async function saveFresh(env: Env, { at, rows }: { at: number; rows: Row[] }): Promise<void> {
  if (!Number.isInteger(at) || !Array.isArray(rows) || rows.length > MAX_ROWS) throw new Error('Invalid rows');
  for (const r of rows) for (const k of ['store', 'category', 'url', 'sku', 'name'] as const) if (typeof r[k] !== 'string' || r[k] === '') throw new Error(`Invalid row: no ${k}`);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM fresh_rows WHERE at < ?').bind(Date.now() - KEEP),
    env.DB.prepare(
      `INSERT INTO fresh_rows (store, category, url, at, row)
       SELECT value ->> 'store', value ->> 'category', value ->> 'url', ?, value FROM json_each(?) WHERE true
       ON CONFLICT DO UPDATE SET at = excluded.at, row = excluded.row WHERE excluded.at >= fresh_rows.at`,
    ).bind(at, JSON.stringify(rows)),
  ]);
}

export async function readFresh(env: Env): Promise<Row[]> {
  const { results } = await env.DB.prepare('SELECT row FROM fresh_rows WHERE at >= ?').bind(Date.now() - KEEP).all<{ row: string }>();
  return results.map((r) => JSON.parse(r.row) as Row);
}
