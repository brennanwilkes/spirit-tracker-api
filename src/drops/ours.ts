// Is this product one the store's scraper would save? Nothing here looks at words: the site publishes which collections each scraper reads
// (spirit-tracker tools/lib/kept_by_scraper.mjs, shelvesOf), the shop says which ones the product is in. Where that cannot settle it, the fast lane runs
// the real scraper on the product and reports back (takeVerdict).
import type { Env } from '../types';
import { note, scanAfterDrop, SCAN_SOON } from './handoff';
import type { Budget } from './links';

type Described = { title: string; descriptionHtml: string; productType: string; tags: string[]; collections: { nodes: Array<{ handle: string }> } };
export type Asked = Described & { availableForSale: boolean; priceRange: { minVariantPrice: { amount: string } } };

const MAX_COLLECTIONS = 100;
const FIELDS = `title descriptionHtml productType tags availableForSale priceRange { minVariantPrice { amount } } collections(first: ${MAX_COLLECTIONS}) { nodes { handle } }`;
export const PER_ASK = 7; // the shop's limit is about 1,000 points, and each product costs a little over 100

/** One request for up to PER_ASK products. A handle that is missing from the answer is not shown by the shop. */
export async function askShop(host: string, handles: string[], budget: Budget): Promise<Map<string, Asked>> {
  const query = `query @inContext(country: CA) { ${handles.map((h, i) => `p${i}: product(handle: ${JSON.stringify(h)}) { ${FIELDS} }`).join(' ')} }`;
  const res = await budget.fetch(`https://${host}/api/2026-07/graphql.json`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query }) });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`collections: HTTP ${res.status}`);
  }
  const { data, errors } = await res.json<{ data?: Record<string, Asked | null>; errors?: unknown }>();
  if (data === undefined || errors !== undefined) throw new Error(`collections: ${JSON.stringify(errors).slice(0, 300)}`);
  return new Map(handles.flatMap((h, i) => (data[`p${i}`] === null ? [] : [[h, data[`p${i}`]!] as const])));
}

/** false = in no collection the scraper reads. shelves null = the scraper goes through the whole shop, so only running it can tell. */
export function mayBeOurs(shelves: string[] | null, p: Asked): boolean {
  const { nodes } = p.collections;
  return shelves === null || nodes.length === MAX_COLLECTIONS || nodes.some((c) => shelves.includes(c.handle));
}

/** What the scrapers decide by. A rejected product stays rejected for as long as this stays the same, and no longer. */
export function fingerprint(p: Described): string {
  const text = JSON.stringify([p.title, p.productType, [...p.tags].sort(), p.collections.nodes.map((c) => c.handle).sort(), p.descriptionHtml.slice(0, 10_000)]);
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = (Math.imul(h, 33) ^ text.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

/** Per product: the change already dealt with, when it was handed to the fast lane (0 = not), and the fingerprint it was rejected with ('' = not). */
export type Memory = Record<string, [version: number, handed: number, rejected: string]>;

/** Older rows hold plain numbers, which say nothing now. */
export const readMemory = (json: string): Memory => Object.fromEntries(Object.entries(JSON.parse(json) as Memory).filter(([, v]) => Array.isArray(v)));

export const handleOf = (url: string): string => decodeURIComponent(new URL(url).pathname.split('/products/')[1]);

/** The fast lane's answer after running the store's scraper on what we sent. A job that failed sends none, so a failure is never taken for a no. */
export async function takeVerdict(env: Env, { store, kept, notKept }: { store: string; kept: string[]; notKept: string[] }): Promise<void> {
  const statements: D1PreparedStatement[] = [];
  if (kept.length > 0) statements.push(scanAfterDrop(env, store, Date.now() + SCAN_SOON));
  for (const url of kept) statements.push(env.DB.prepare('UPDATE drop_watch SET known = 1 WHERE store = ? AND url = ?').bind(store, url));
  const row = notKept.length === 0 ? null : await env.DB.prepare('SELECT seen FROM drop_quiet WHERE store = ?').bind(store).first<{ seen: string }>();
  const seen = row === null ? {} : readMemory(row.seen);
  for (const url of notKept) {
    statements.push(
      env.DB.prepare('UPDATE drop_watch SET until_at = 0 WHERE store = ? AND url = ?').bind(store, url),
      note(env, store, 'not ours', JSON.stringify({ url, by: 'its scraper' })),
    );
    const sent = await env.DB.prepare('SELECT sighting FROM drop_handoff WHERE store = ? AND url = ? AND sighting IS NOT NULL ORDER BY id DESC LIMIT 1').bind(store, url).first<{ sighting: string }>();
    const product: Described | undefined = sent === null ? undefined : JSON.parse(sent.sighting).product;
    if (product !== undefined) seen[handleOf(url)] = [seen[handleOf(url)]?.[0] ?? 0, 0, fingerprint(product)];
  }
  if (row !== null) statements.push(env.DB.prepare('UPDATE drop_quiet SET seen = ? WHERE store = ?').bind(JSON.stringify(seen), store));
  if (statements.length > 0) await env.DB.batch(statements);
}
