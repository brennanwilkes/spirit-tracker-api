// Quiet restocks of known pages. LOG-ONLY experiment: looks at the sold-out pages that the site build ranks most likely to come back and sell out fast
// (spirit-tracker tools/lib/hot_pages.mjs, recomputed at every deploy) and logs each change, to compare with what the newsletters and scrapes caught.
import { ALLOWED_ORIGIN } from '../constants';
import type { Env } from '../types';
import { dispatchWorkflow } from '../tracker_schedule';
import { note } from './handoff';
import type { Budget } from './links';
import { look } from './look';

type HotFile = { pages: Array<[store: string, url: string, name: string, score: number]> };
type HotRow = { store: string; url: string; name: string; score: number; in_stock: number | null; changed_at: number };

const MINUTE = 60_000;
const LIST_MINUTE = 37; // of every hour
const PAGES = 100;
const PER_RUN = 10; // the minute picks which, so each page is looked at every 10 minutes and a look that finds nothing writes nothing
const SWEEP_EVERY = 15; // minutes
const AFTER_REFUSAL = 60 * MINUTE;
const FOLLOW_RESTOCK = 3 * 24 * 60 * MINUTE; // a restock leaves the site's list, but how long it lasts is what we want to know

async function loadList(env: Env, budget: Budget): Promise<void> {
  const res = await budget.fetch(`${ALLOWED_ORIGIN}/data/api/v1/lookup/hot.json`);
  if (!res.ok) throw new Error(`hot.json: HTTP ${res.status}`);
  const { pages } = await res.json<HotFile>();
  const { results } = await env.DB.prepare('SELECT store FROM drop_quiet WHERE shopify = 1').all<{ store: string }>();
  const shopify = new Set(results.map((r) => r.store));
  const list = JSON.stringify(pages.filter(([store]) => shopify.has(store)).slice(0, PAGES));
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO drop_hot (store, url, name, score) SELECT value ->> 0, value ->> 1, value ->> 2, value ->> 3 FROM json_each(?) WHERE true
       ON CONFLICT (store, url) DO UPDATE SET score = excluded.score WHERE score <> excluded.score`,
    ).bind(list),
    env.DB.prepare('DELETE FROM drop_hot WHERE url NOT IN (SELECT value ->> 1 FROM json_each(?)) AND (in_stock IS NOT 1 OR changed_at < ?)').bind(list, Date.now() - FOLLOW_RESTOCK),
  ]);
}

/** The shops that are not on Shopify or refuse Cloudflare's addresses: a GitHub job checks their pages through a VPN. Not before the site has a list. */
async function sweepOtherShops(env: Env, budget: Budget): Promise<void> {
  const { results } = await env.DB.prepare('SELECT store FROM drop_quiet WHERE shopify = 1 AND EXISTS (SELECT 1 FROM drop_hot)').all<{ store: string }>();
  if (results.length === 0) return;
  budget.left--;
  await dispatchWorkflow(env, 'hot_pages.yaml', { skip: results.map((r) => r.store).join(',') });
}

/** Uses only requests that the newsletters' bottles and the quiet-shop checks left over. */
export async function checkHotPages(env: Env, budget: Budget): Promise<void> {
  const now = Date.now();
  if (new Date(now).getUTCMinutes() === LIST_MINUTE && budget.left > 0) await loadList(env, budget);
  if (new Date(now).getUTCMinutes() % SWEEP_EVERY === 5 && budget.left > 0) await sweepOtherShops(env, budget).catch((e) => note(env, '', 'hot error', String(e)).run());
  const turns = PAGES / PER_RUN;
  const { results } = await env.DB.prepare('SELECT store, url, name, score, in_stock, changed_at FROM (SELECT *, row_number() OVER (ORDER BY url) AS n FROM drop_hot) WHERE n % ? = ? AND retry_at <= ? LIMIT ?')
    .bind(turns, Math.floor(now / MINUTE) % turns, now, Math.floor(budget.left / 2)).all<HotRow>();
  if (results.length === 0) return;
  const statements: D1PreparedStatement[] = [];
  const refusals = new Map<string, string>();
  const check = async (row: HotRow) => {
    let answer: number | null = null;
    let price: string | undefined;
    try {
      const l = await look(row.url, budget);
      price = l.price;
      if (l.status === 429 || l.status === 403 || l.status >= 500) refusals.set(row.store, `HTTP ${l.status}`);
      else answer = l.available === true ? 1 : l.available === false || l.status === 404 || l.status === 410 ? 0 : null;
    } catch (e) {
      refusals.set(row.store, String(e));
    }
    const changed = answer !== null && answer !== row.in_stock;
    if (!changed) return;
    statements.push(env.DB.prepare('UPDATE drop_hot SET in_stock = ?, changed_at = ? WHERE store = ? AND url = ?').bind(answer, now, row.store, row.url));
    // The first look at a sold-out page says nothing new.
    if ((row.in_stock === null && answer === 0)) return;
    const detail = { url: row.url, name: row.name, price, score: row.score, ...(answer === 0 ? { minutes: Math.round((now - row.changed_at) / MINUTE) } : { first: row.in_stock === null }) };
    statements.push(note(env, row.store, answer === 1 ? 'hot restock' : 'hot sold out', JSON.stringify(detail)));
  };
  // A Worker opens at most 6 connections at once, and the mailbox holds one.
  for (let i = 0; i < results.length; i += 5) await Promise.all(results.slice(i, i + 5).map(check));
  for (const [store, why] of refusals) {
    statements.push(env.DB.prepare('UPDATE drop_hot SET retry_at = ? WHERE store = ?').bind(now + AFTER_REFUSAL, store), note(env, store, 'hot refused', why));
  }
  if (statements.length > 0) await env.DB.batch(statements);
}
