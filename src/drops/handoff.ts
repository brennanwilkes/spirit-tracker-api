// Starts spirit-tracker's fast lane (.github/workflows/fast_lane.yaml): it saves the bottles we saw, deploys, alerts, then scans the whole store.
import { dispatchWorkflow } from '../tracker_schedule';
import type { Env } from '../types';
import type { Budget } from './links';
import type { Look } from './look';

type HandoffRow = { id: number; store: string; sighting: string | null };
type ScanRow = { store: string; next_at: number; drop_at: number | null };

const MINUTE = 60_000;
const SCAN_SOON = 15 * MINUTE; // for two hours after a drop
const SCAN_LATER = 60 * MINUTE; // then up to a day
const MAX_SIGHTINGS = 20; // a dispatch may carry 65,535 characters

const TRACKED = /whisk|scotch|bourbon|\brye\b|\bmalt\b|\brh?um\b|\bgin\b/i;
const OTHER = /wine|beer|cider|champagne|prosecco|\bsake\b|vodka|tequila|mezcal|liqueur|cooler|cognac|brandy|makgeolli|soju|shochu|baijiu/i;
const NOT_A_BOTTLE = /cooler|ready[- ]to|cocktail|\bfees?\b|\bpop\b|\bmix(es|ers?)?\b|syrup|ticket|tasting|membership|event|gift card/i; // as a product type
const CASK = /cask|barrel|finish|wood/i; // "Tequila Cask" may be a whisky

/** From what a shop's page says. 'unknown' is treated as a spirit for bottles a newsletter names, not for products that merely changed. */
export function kindOf(l: Look): 'spirit' | 'other' | 'unknown' {
  const title = l.title ?? '';
  const [type = '', tags = '', ...description] = (l.about ?? '').split(' | ');
  if (NOT_A_BOTTLE.test(type) && !TRACKED.test(type)) return 'other';
  if (TRACKED.test(`${title} ${type} ${tags}`)) return 'spirit';
  // Before the description: tequilas and cognacs mention the whiskey barrels they were aged in.
  if (OTHER.test(type.replace(/wines?\s*(&|and|\/|,)\s*spirits?/i, 'spirits')) || (OTHER.test(`${title} ${tags}`) && !CASK.test(`${title} ${tags}`))) return 'other';
  if (/\bspirits?\b/i.test(type)) return 'spirit';
  return TRACKED.test(description.join(' ')) ? 'spirit' : 'unknown';
}

export const note = (env: Env, store: string, what: string, detail: string): D1PreparedStatement =>
  env.DB.prepare('INSERT INTO drop_log (at, store, what, detail) VALUES (?, ?, ?, ?)').bind(Date.now(), store, what, detail.slice(0, 2000));

export const scanOnce = (env: Env, store: string): D1PreparedStatement =>
  env.DB.prepare('INSERT INTO drop_scan (store, next_at) VALUES (?1, ?2) ON CONFLICT (store) DO UPDATE SET next_at = min(next_at, ?2)').bind(store, Date.now());

/** drop_at keeps the scans going for a day. */
export const scanAfterDrop = (env: Env, store: string, next: number): D1PreparedStatement =>
  env.DB.prepare('INSERT INTO drop_scan (store, next_at, drop_at) VALUES (?1, ?2, ?3) ON CONFLICT (store) DO UPDATE SET next_at = min(next_at, ?2), drop_at = ?3').bind(store, next, Date.now());

/** A bottle seen in stock, for the fast lane. Without a price only the store scan can save it. */
export function seenInStock(env: Env, store: string, url: string, l: Look): D1PreparedStatement {
  const { title, price, sku, about, id, image } = l;
  const at = Date.now();
  const sighting = price === undefined ? null : JSON.stringify({ url, title, price, sku, id, image, about, at: new Date(at).toISOString() });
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

/** Anything not accepted stays in its table and is tried again next minute. */
export async function handOff(env: Env, budget: Budget): Promise<void> {
  const { results: waiting } = await env.DB.prepare('SELECT id, store, sighting FROM drop_handoff WHERE sent_at IS NULL ORDER BY id LIMIT ?').bind(MAX_SIGHTINGS).all<HandoffRow>();
  for (const store of new Set(waiting.map((r) => r.store))) {
    if (budget.left <= 0) return;
    const rows = waiting.filter((r) => r.store === store);
    const error = await start(env, budget, store, rows.filter((r) => r.sighting !== null).map((r) => JSON.parse(r.sighting!)));
    const now = Date.now();
    const statements = rows.map((r) => env.DB.prepare('UPDATE drop_handoff SET sent_at = ?, error = ? WHERE id = ?').bind(error === null ? now : null, error, r.id));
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
