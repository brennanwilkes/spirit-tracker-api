// Starts spirit-tracker's fast lane (.github/workflows/fast_lane.yaml): it saves the bottles we saw, deploys, alerts, then scans the whole store.
import { dispatchWorkflow } from '../tracker_schedule';
import type { Env } from '../types';
import type { Budget } from './links';
import type { Look } from './look';
import { storefrontProduct } from './product';

type HandoffRow = { id: number; store: string; url: string; seen_at: number; sighting: string | null };
type ScanRow = { store: string; next_at: number; drop_at: number | null };

const MINUTE = 60_000;
export const SCAN_SOON = 15 * MINUTE; // for two hours after a drop
const SCAN_LATER = 60 * MINUTE; // then up to a day
const MAX_SIGHTINGS = 20;
const MAX_CHARS = 55_000; // a dispatch may carry 65,535
const WAIT_FOR_PRODUCT = 3 * MINUTE;

export const note = (env: Env, store: string, what: string, detail: string): D1PreparedStatement =>
  env.DB.prepare('INSERT INTO drop_log (at, store, what, detail) VALUES (?, ?, ?, ?)').bind(Date.now(), store, what, detail.slice(0, 2000));

export const scanOnce = (env: Env, store: string): D1PreparedStatement =>
  env.DB.prepare('INSERT INTO drop_scan (store, next_at) VALUES (?1, ?2) ON CONFLICT (store) DO UPDATE SET next_at = min(next_at, ?2)').bind(store, Date.now());

/** drop_at keeps the scans going for a day. */
export const scanAfterDrop = (env: Env, store: string, next: number): D1PreparedStatement =>
  env.DB.prepare('INSERT INTO drop_scan (store, next_at, drop_at) VALUES (?1, ?2, ?3) ON CONFLICT (store) DO UPDATE SET next_at = min(next_at, ?2), drop_at = ?3').bind(store, next, Date.now());

/** A bottle seen in stock, for the fast lane. Without a price only the store scan can save it. */
export function seenInStock(env: Env, store: string, url: string, l: Pick<Look, 'title' | 'price' | 'sku'>): D1PreparedStatement {
  const { title, price, sku } = l;
  const at = Date.now();
  const sighting = price === undefined ? null : JSON.stringify({ url, title, price, sku, at: new Date(at).toISOString() });
  return env.DB.prepare('INSERT INTO drop_handoff (store, url, seen_at, sighting) VALUES (?, ?, ?, ?)').bind(store, url, at, sighting);
}

/** Shops that refuse Cloudflare's addresses also refuse GitHub's, so those go through the VPN. A wrong guess costs one retry: the workflow tries the other way. */
async function needsVpn(env: Env, store: string): Promise<boolean> {
  const row = await env.DB.prepare(`SELECT 1 AS refused FROM drop_watch WHERE store = ? AND json_extract(nullif(last, ''), '$.status') = 403 LIMIT 1`).bind(store).first();
  return row !== null;
}

async function start(env: Env, budget: Budget, store: string, sightings: unknown[]): Promise<string | null> {
  const vpn = await needsVpn(env, store);
  budget.left--;
  try {
    await dispatchWorkflow(env, 'fast_lane.yaml', { store, sightings: JSON.stringify(sightings), vpn: String(vpn) });
    return null;
  } catch (e) {
    return String(e);
  }
}

/** The sighting with the shop's own data on the bottle, which decides whether the store's scraper keeps it. null = ask again next minute. */
async function complete(env: Env, budget: Budget, row: HandoffRow): Promise<string | null> {
  const sighting = JSON.parse(row.sighting!);
  if (sighting.product !== undefined) return row.sighting;
  try {
    const shop = await env.DB.prepare('SELECT host FROM drop_quiet WHERE store = ? AND shopify = 1').bind(row.store).first<{ host: string }>();
    const url = new URL(row.url);
    const product = await storefrontProduct(shop?.host || url.host, decodeURIComponent(url.pathname.split('/products/')[1]), budget);
    return product === null ? row.sighting : JSON.stringify({ ...sighting, product });
  } catch (e) {
    await env.DB.prepare('UPDATE drop_handoff SET error = ? WHERE id = ?').bind(String(e), row.id).run();
    // Without it the bottle is left to the store scan, which should not wait any longer.
    return Date.now() - row.seen_at > WAIT_FOR_PRODUCT ? row.sighting : null;
  }
}

/** Anything not accepted stays in its table and is tried again next minute. */
export async function handOff(env: Env, budget: Budget): Promise<void> {
  const { results: waiting } = await env.DB.prepare('SELECT id, store, url, seen_at, sighting FROM drop_handoff WHERE sent_at IS NULL ORDER BY id LIMIT ?').bind(MAX_SIGHTINGS).all<HandoffRow>();
  for (const store of new Set(waiting.map((r) => r.store))) {
    if (budget.left <= 0) return;
    const rows: HandoffRow[] = [];
    let chars = 0;
    for (const row of waiting.filter((r) => r.store === store)) {
      if (row.sighting !== null) {
        if (budget.left < 2) break; // one for the dispatch
        const sighting = await complete(env, budget, row);
        if (sighting === null) continue;
        row.sighting = sighting;
        chars += JSON.stringify(sighting).length;
        if (rows.length > 0 && chars > MAX_CHARS) break;
      }
      rows.push(row);
    }
    if (rows.length === 0) continue;
    const error = await start(env, budget, store, rows.filter((r) => r.sighting !== null).map((r) => JSON.parse(r.sighting!)));
    const now = Date.now();
    const statements = rows.map((r) => env.DB.prepare('UPDATE drop_handoff SET sent_at = ?, error = ?, sighting = ? WHERE id = ?').bind(error === null ? now : null, error, r.sighting, r.id));
    // The fast lane scans the store itself right after saving the bottles.
    if (error === null) statements.push(env.DB.prepare('UPDATE drop_scan SET next_at = ? WHERE store = ?').bind(now + SCAN_SOON, store));
    else statements.push(note(env, store, 'refused', error));
    await env.DB.batch(statements);
  }

  const { results: due } = await env.DB.prepare('SELECT store, next_at, drop_at FROM drop_scan WHERE next_at <= ?').bind(Date.now()).all<ScanRow>();
  for (const { store, drop_at } of due) {
    if (budget.left <= 0) return;
    const error = await start(env, budget, store, []);
    if (error !== null) {
      await note(env, store, 'refused', error).run();
      continue;
    }
    const now = Date.now();
    const since = drop_at === null ? Infinity : now - drop_at;
    await env.DB.batch([
      since > 24 * 60 * MINUTE
        ? env.DB.prepare('DELETE FROM drop_scan WHERE store = ?').bind(store)
        : env.DB.prepare('UPDATE drop_scan SET next_at = ? WHERE store = ?').bind(now + (since < 120 * MINUTE ? SCAN_SOON : SCAN_LATER), store),
      note(env, store, 'scan', drop_at === null ? 'after a newsletter' : 'after a drop'),
    ]);
  }
}
