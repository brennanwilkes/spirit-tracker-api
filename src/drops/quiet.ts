// Drops no newsletter announces. LOG-ONLY experiment: asks each Shopify shop for its newest products and logs new pages and restocks among them,
// to learn whether that list is sorted newest first, how early pages appear, and how often a shop can be asked. No shop list: each store is probed once.
import { ALLOWED_ORIGIN } from '../constants';
import type { Env } from '../types';
import { kindOf, note } from './handoff';
import type { Budget, StoreFile } from './links';

type Shop = { store: string; host: string; shopify: number; next_at: number; seen: string };
type Listed = { handle: string; title: string; published_at: string; product_type: string; tags: string[]; variants: Array<{ available: boolean; price: string }> };

const MINUTE = 60_000;
const EVERY = 10 * MINUTE;
const AFTER_REFUSAL = 120 * MINUTE;
const REPROBE = 30 * 24 * 60 * MINUTE;
const PER_RUN = 3;
const NEWEST = 20;
const REMEMBERED = 80;

const later = (env: Env, store: string, at: number) => env.DB.prepare('UPDATE drop_quiet SET next_at = ? WHERE store = ?').bind(at, store);

async function addStores(env: Env, budget: Budget): Promise<void> {
  const res = await budget.fetch(`${ALLOWED_ORIGIN}/data/api/v1/stores.json`);
  if (!res.ok) throw new Error(`stores.json: HTTP ${res.status}`);
  const { stores } = await res.json<{ stores: Array<{ id: string; offerCount: number }> }>();
  await env.DB.batch(stores.filter((s) => s.offerCount > 0).map((s) => env.DB.prepare('INSERT OR IGNORE INTO drop_quiet (store) VALUES (?)').bind(s.id)));
}

async function check(env: Env, shop: Shop, budget: Budget): Promise<void> {
  const now = Date.now();
  let { host } = shop;
  if (host === '') {
    const res = await budget.fetch(`${ALLOWED_ORIGIN}/data/api/v1/lookup/store-${shop.store}.json`);
    if (!res.ok) throw new Error(`store-${shop.store}.json: HTTP ${res.status}`);
    host = (await res.json<StoreFile>()).hosts[0];
  }
  const res = await budget.fetch(`https://${host}/products.json?limit=${NEWEST}`);
  const isJson = res.ok && /json/.test(res.headers.get('content-type') ?? '');
  const products = isJson ? (await res.json<{ products?: Listed[] }>()).products : undefined;
  if (!isJson) await res.body?.cancel();
  if (products === undefined) {
    const refused = res.status === 429 || res.status === 403 || res.status >= 500;
    await env.DB.batch([
      env.DB.prepare('UPDATE drop_quiet SET host = ?, next_at = ? WHERE store = ?').bind(host, now + (refused ? AFTER_REFUSAL : REPROBE), shop.store),
      ...(refused && shop.shopify === 1 ? [note(env, shop.store, 'quiet refused', `HTTP ${res.status}`)] : []),
    ]);
    return;
  }

  const before: Record<string, 0 | 1> = JSON.parse(shop.seen);
  const first = Object.keys(before).length === 0;
  const after: Record<string, 0 | 1> = {};
  const notes: D1PreparedStatement[] = [];
  for (const p of products) {
    const available = p.variants.some((v) => v.available) ? 1 : 0;
    after[p.handle] = available;
    const kind = kindOf({ status: 200, available: available === 1, title: p.title, about: `${p.product_type} | ${p.tags.join(', ')}` });
    if (first || kind === 'other') continue;
    const what = before[p.handle] === undefined ? 'new page' : before[p.handle] === 0 && available === 1 ? 'restock' : null;
    if (what !== null) notes.push(note(env, shop.store, what, JSON.stringify({ handle: p.handle, title: p.title, price: p.variants[0]?.price, available, published: p.published_at })));
  }
  if (first) {
    const times = products.map((p) => Date.parse(p.published_at));
    notes.push(note(env, shop.store, 'quiet start', `${products.length} products, ${times.every((t, i) => i === 0 || t <= times[i - 1]) ? 'newest first' : 'NOT newest first'}`));
  }
  const seen = Object.fromEntries(Object.entries({ ...after, ...Object.fromEntries(Object.entries(before).filter(([h]) => after[h] === undefined)) }).slice(0, REMEMBERED));
  await env.DB.batch([
    env.DB.prepare('UPDATE drop_quiet SET host = ?, shopify = 1, next_at = ?, seen = ? WHERE store = ?').bind(host, now + EVERY, JSON.stringify(seen), shop.store),
    ...notes,
  ]);
}

/** Uses only requests the bottles on the watch list left over. */
export async function checkQuietShops(env: Env, budget: Budget): Promise<void> {
  const now = Date.now();
  const { results } = await env.DB.prepare('SELECT * FROM drop_quiet WHERE next_at <= ? ORDER BY next_at LIMIT ?').bind(now, PER_RUN).all<Shop>();
  if (results.length === 0 && new Date(now).getUTCMinutes() === 7) await addStores(env, budget);
  for (const shop of results) {
    if (budget.left < 2) return;
    try {
      await check(env, shop, budget);
    } catch (e) {
      await env.DB.batch([later(env, shop.store, Date.now() + AFTER_REFUSAL), note(env, shop.store, 'quiet error', String(e))]);
    }
  }
}
