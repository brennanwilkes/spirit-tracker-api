// Drops no newsletter announces: asks each Shopify shop which products changed since the last check, in one request. A spirit that is for sale and that
// our data does not have in stock goes to the fast lane; a page published just now and not yet on sale is looked at every minute for 6 hours, because shops
// publish a page shortly before the drop. No shop list: each store is probed once. The other shops: a GitHub job (sweepOtherShops).
import { ALLOWED_ORIGIN } from '../constants';
import { dispatchWorkflow } from '../tracker_schedule';
import type { Env } from '../types';
import { kindOf, note, seenInStock } from './handoff';
import { linkKey, type Budget, type StoreFile } from './links';
import { look } from './look';
import { WATCH_MS } from './watch';

type Shop = { store: string; host: string; shopify: number; next_at: number; seen: string; newest: number };
type Changed = { handle: string; title: string; productType: string; availableForSale: boolean; updatedAt: string; publishedAt: string };

const MINUTE = 60_000;
const EVERY = 10 * MINUTE;
const AFTER_REFUSAL = 120 * MINUTE;
const REPROBE = 30 * 24 * 60 * MINUTE;
const HANDED_OVER = 60 * MINUTE; // until the site's data has the bottle
const JUST_PUBLISHED = 24 * 60 * MINUTE;
const PER_RUN = 3;
const LOOKS = 5; // per shop and check; the rest waits for the next one
const REMEMBERED = 300;
const SWEEP_EVERY = 15; // minutes

const later = (env: Env, store: string, at: number) => env.DB.prepare('UPDATE drop_quiet SET next_at = ? WHERE store = ?').bind(at, store);

async function addStores(env: Env, budget: Budget): Promise<void> {
  const res = await budget.fetch(`${ALLOWED_ORIGIN}/data/api/v1/stores.json`);
  if (!res.ok) throw new Error(`stores.json: HTTP ${res.status}`);
  const { stores } = await res.json<{ stores: Array<{ id: string; offerCount: number }> }>();
  await env.DB.batch(stores.filter((s) => s.offerCount > 0).map((s) => env.DB.prepare('INSERT OR IGNORE INTO drop_quiet (store) VALUES (?)').bind(s.id)));
}

async function storeFile(store: string, budget: Budget): Promise<StoreFile> {
  const res = await budget.fetch(`${ALLOWED_ORIGIN}/data/api/v1/lookup/store-${store}.json`);
  if (!res.ok) throw new Error(`store-${store}.json: HTTP ${res.status}`);
  return res.json<StoreFile>();
}

/** Is this store on Shopify? */
async function probe(env: Env, shop: Shop, budget: Budget): Promise<void> {
  const host = (await storeFile(shop.store, budget)).hosts[0];
  const res = await budget.fetch(`https://${host}/products.json?limit=1`);
  const shopify = res.ok && /json/.test(res.headers.get('content-type') ?? '') && (await res.json<{ products?: unknown[] }>()).products !== undefined;
  if (!shopify && !res.bodyUsed) await res.body?.cancel();
  const refused = res.status === 429 || res.status === 403 || res.status >= 500;
  await env.DB.prepare('UPDATE drop_quiet SET host = ?, shopify = ?, next_at = ? WHERE store = ?')
    .bind(shopify ? new URL(res.url).host : host, shopify ? 1 : 0, Date.now() + (shopify ? 0 : refused ? AFTER_REFUSAL : REPROBE), shop.store).run();
}

/** Shopify's public Storefront API, which needs no key. Last changed first; a sale, a restock and a new page all count as a change. Sold-out bottles that
 * the shop hides are left out. */
async function lastChanged(host: string, count: number, budget: Budget): Promise<Changed[]> {
  const query = `{ products(first: ${count}, sortKey: UPDATED_AT, reverse: true) { nodes { handle title productType availableForSale updatedAt publishedAt } } }`;
  const res = await budget.fetch(`https://${host}/api/2026-07/graphql.json`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query }) });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`HTTP ${res.status}`);
  }
  const { data, errors } = await res.json<{ data?: { products: { nodes: Changed[] } }; errors?: unknown }>();
  if (data === undefined || errors !== undefined) throw new Error(JSON.stringify(errors).slice(0, 300));
  return data.products.nodes;
}

async function check(env: Env, shop: Shop, budget: Budget): Promise<void> {
  const { store, host, newest } = shop;
  const now = Date.now();
  const time = (p: Changed) => Date.parse(p.updatedAt);
  let list = await lastChanged(host, 50, budget);
  const notes: D1PreparedStatement[] = [];
  if (newest === 0) {
    await env.DB.batch([
      env.DB.prepare('UPDATE drop_quiet SET next_at = ?, newest = ? WHERE store = ?').bind(now + EVERY, list.length === 0 ? now : time(list[0]), store),
      note(env, store, 'quiet start', `${list.length} products, last change ${list[0]?.updatedAt}`),
    ]);
    return;
  }
  const isNew = (p: Changed) => time(p) > newest;
  if (list.length === 50 && list.every(isNew)) {
    // A shop that touched its whole catalogue at once.
    list = await lastChanged(host, 250, budget);
    if (list.every(isNew)) notes.push(note(env, store, 'quiet overflow', `over ${list.length} changes since ${new Date(newest).toISOString()}`));
  }

  // handle -> 1: nothing for us; else the time it was handed over.
  const seen: Record<string, number> = JSON.parse(shop.seen);
  const remember = (handle: string, value: number) => {
    delete seen[handle]; // moves it to the end, the last to be forgotten
    seen[handle] = value;
  };
  let links: StoreFile['links'] | null = null;
  let looks = 0;
  let upTo = newest;
  for (const p of list.filter(isNew).reverse()) {
    const url = `https://${host}/products/${p.handle}`;
    const about = { status: 200, available: p.availableForSale, title: p.title, about: p.productType };
    const settled = seen[p.handle] === 1 || (seen[p.handle] !== undefined && now - seen[p.handle] < HANDED_OVER);
    if (!settled && kindOf(about) !== 'other') {
      if (!p.availableForSale) {
        if (now - Date.parse(p.publishedAt) < JUST_PUBLISHED) {
          notes.push(
            note(env, store, 'new page', JSON.stringify({ url, title: p.title, published: p.publishedAt })),
            env.DB.prepare('INSERT INTO drop_watch (store, url, added_at, until_at) VALUES (?, ?, ?, ?) ON CONFLICT (store, url) DO UPDATE SET until_at = max(until_at, excluded.until_at)').bind(store, url, now, now + WATCH_MS),
          );
        }
      } else {
        links ??= (await storeFile(store, budget)).links;
        const entry = links[linkKey(url)];
        // Handed over an hour ago or more and still not in our data: the store's scraper does not keep it (a glass, a liqueur).
        if (entry === undefined && seen[p.handle] !== undefined) remember(p.handle, 1);
        else if (entry === undefined || entry[0] === 0) {
          // The watch list may have been first.
          if (await env.DB.prepare('SELECT 1 FROM drop_handoff WHERE store = ? AND url = ? AND seen_at > ?').bind(store, url, now - HANDED_OVER).first() !== null) {
            remember(p.handle, now);
            upTo = time(p);
            continue;
          }
          if (looks === LOOKS || budget.left < 1) {
            upTo = Math.min(upTo, time(p) - 1); // a drop changes several bottles in the same second
            break;
          }
          looks++;
          // Its tags and description tell wine from whisky, and it has the price.
          const l = await look(url, budget);
          if (l.status === 429 || l.status === 403 || l.status >= 500) throw new Error(`HTTP ${l.status}`);
          const kind = kindOf(l);
          if (kind !== 'spirit') {
            remember(p.handle, 1);
            if (kind === 'unknown') notes.push(note(env, store, 'quiet skip', JSON.stringify({ url, title: p.title, type: p.productType })));
          } else if (l.available === true) {
            remember(p.handle, now);
            notes.push(note(env, store, entry === undefined ? 'new bottle' : 'restock', JSON.stringify({ url, title: p.title, price: l.price, changed: p.updatedAt })), seenInStock(env, store, url, l));
          }
        }
      }
    }
    upTo = time(p);
  }
  await env.DB.batch([
    env.DB.prepare('UPDATE drop_quiet SET next_at = ?, newest = ?, seen = ? WHERE store = ?').bind(now + EVERY, upTo, JSON.stringify(Object.fromEntries(Object.entries(seen).slice(-REMEMBERED))), store),
    ...notes,
  ]);
}

/** Uses only requests the bottles on the watch list left over. */
export async function checkQuietShops(env: Env, budget: Budget): Promise<void> {
  const now = Date.now();
  const { results } = await env.DB.prepare('SELECT * FROM drop_quiet WHERE next_at <= ? ORDER BY next_at LIMIT ?').bind(now, PER_RUN).all<Shop>();
  if (results.length === 0 && new Date(now).getUTCMinutes() === 7) await addStores(env, budget);
  for (const shop of results) {
    if (budget.left < 4) return;
    try {
      await (shop.shopify === 1 && shop.host !== '' ? check : probe)(env, shop, budget);
    } catch (e) {
      await env.DB.batch([later(env, shop.store, Date.now() + AFTER_REFUSAL), note(env, shop.store, 'quiet error', String(e))]);
    }
  }
}

/** The shops that are not on Shopify or refuse Cloudflare's addresses: a GitHub job asks them through a VPN and starts the fast lane itself. */
export async function sweepOtherShops(env: Env, budget: Budget): Promise<void> {
  if (new Date(Date.now()).getUTCMinutes() % SWEEP_EVERY !== 5 || budget.left < 1) return;
  const { results } = await env.DB.prepare('SELECT store FROM drop_quiet WHERE shopify = 1').all<{ store: string }>();
  if (results.length === 0) return;
  budget.left--;
  await dispatchWorkflow(env, 'hot_pages.yaml', { skip: results.map((r) => r.store).join(',') });
}
