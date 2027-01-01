// How bottles are filtered, ranked and described to the model.
import { queryWords } from '../public_api';
import { ToolError, type Args, type Ctx, type Entry } from './context';
import { ANY, DAY_MS, type Filter, type Hit, type Market } from './market';

export const PAGE = 25;
export const TYPES = ['whisky', 'rum', 'gin'] as const;
const TIERS = ['rare', 'common', 'widely available'] as const;

export const dollars = (cents: number): number | null => (cents === 0 ? null : cents / 100);
export const dayText = (day: number): string => new Date(day * DAY_MS).toISOString().slice(0, 10);
export const today = (): number => Math.floor(Date.now() / DAY_MS);
export const itemLink = (ctx: Ctx, sku: string): string => `${ctx.env.SITE_ORIGIN}/#/item/${encodeURIComponent(sku)}`;

// Copy of the site's viz/app/shortlist_page/shortlist_scoring.js::computeScore; scripts/check_mcp.mjs asserts that they agree.
export function computeScore(price: number | null, score: number | null, sampled: boolean): number | null {
  if (score === null || price === null) return null;
  return Math.round(score * (1 + (sampled ? 0.1 : 0)) - 7 * Math.log(Math.max(1, price) / 202.74));
}

const text = (description: string) => ({ type: 'string', description });
const amount = (description: string) => ({ type: 'number', minimum: 0, description });

export const STORE_ARGS = {
  stores: { type: 'array', items: { type: 'string' }, description: 'Store ids or names from list_stores. Use "mine" for the user\'s saved stores.' },
  region: { type: 'string', enum: ['BC', 'AB'], description: 'Only stores in this province.' },
  city: text('Only stores in this city.'),
};

export const FILTER_ARGS = {
  query: text('Words that must all appear in the bottle\'s name, e.g. "springbank 15". Distillery and bottler spellings are handled.'),
  type: { type: 'array', items: { type: 'string', enum: [...TYPES] } },
  ...STORE_ARGS,
  min_price: amount('CAD before tax.'),
  max_price: amount('CAD before tax.'),
  min_size_ml: amount('Bottles whose size the store does not state always pass.'),
  max_size_ml: amount('Bottles whose size the store does not state always pass.'),
  rarity: { type: 'string', enum: [...TIERS], description: 'How hard the bottle is to find across all tracked stores.' },
};

export const PAGE_ARGS = {
  offset: { type: 'integer', minimum: 0, description: `Results come ${PAGE} at a time; give 25, 50… for the next pages.` },
};

/** Indexes of the stores the arguments select, or null for all of them. */
export async function storesOf(ctx: Ctx, args: Args): Promise<Set<number> | null> {
  const all = ctx.market.header.stores;
  const names = args.list('stores', 150);
  const region = args.oneOf('region', ['BC', 'AB']);
  const city = args.text('city');
  if (names === null && region === null && city === null) return null;

  const wanted = new Set<string>();
  for (const name of names ?? []) {
    if (name.trim().toLowerCase() === 'mine') {
      const mine = await ctx.myStores();
      if (mine.length === 0) throw new ToolError('The user has no saved stores yet. Ask which stores they mean, or leave "stores" out.');
      for (const id of mine) wanted.add(id);
    } else wanted.add(all[storeIndex(ctx.market, name)][0]);
  }
  if (city !== null && !all.some((s) => s[3].some((c) => c.toLowerCase() === city.toLowerCase()))) {
    throw new ToolError(`No tracked store in "${city}". Cities: ${[...new Set(all.flatMap((s) => s[3]))].sort().join(', ')}`);
  }
  const out = new Set<number>();
  all.forEach(([id, , storeRegion, cities], i) => {
    if (names !== null && !wanted.has(id)) return;
    if (region !== null && storeRegion.toUpperCase() !== region) return;
    if (city !== null && !cities.some((c) => c.toLowerCase() === city.toLowerCase())) return;
    out.add(i);
  });
  return out;
}

export function storeIndex(m: Market, name: string): number {
  const plain = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  const want = plain(name);
  const exact = m.header.stores.findIndex(([id, label]) => plain(id) === want || plain(label) === want);
  if (exact !== -1) return exact;
  const near = m.header.stores.filter(([id, label]) => want !== '' && (plain(label).includes(want) || plain(id).includes(want)));
  throw new ToolError(`Unknown store "${name}".${near.length > 0 ? ` Did you mean: ${near.slice(0, 5).map((s) => `${s[1]} (${s[0]})`).join(', ')}?` : ' See list_stores.'}`);
}

export async function filterOf(ctx: Ctx, args: Args): Promise<Filter> {
  const { rareMin, stapleMax } = ctx.market.header.thresholds;
  const types = args.list('type', 3);
  for (const t of types ?? []) if (!TYPES.includes(t as any)) throw new ToolError(`"type" must be from: ${TYPES.join(', ')}`);
  const query = args.text('query');
  const tier = args.oneOf('rarity', TIERS);
  const cents = (v: number | null) => (v === null ? null : Math.round(v * 100));
  return {
    ...ANY,
    words: query === null ? [] : queryWords(query, ctx.market.header.queryRules),
    types: types === null || types.length === 0 ? null : new Set(types),
    stores: await storesOf(ctx, args),
    minPrice: cents(args.number('min_price', 0, 1e6)),
    maxPrice: cents(args.number('max_price', 0, 1e6)),
    minSize: args.number('min_size_ml', 0, 1e5),
    maxSize: args.number('max_size_ml', 0, 1e5),
    // The tiers meet at the thresholds: "rare" includes rareMin, "widely available" includes stapleMax.
    minRarity: tier === 'rare' ? rareMin : tier === 'common' ? stapleMax + 1e-6 : tier === null ? null : 0,
    maxRarity: tier === 'widely available' ? stapleMax : tier === 'common' ? rareMin - 1e-6 : null,
  };
}

export type Marks = { on_shortlist?: true; score?: number; tasted?: true };

export function marksOf(e: Entry | undefined): Marks {
  if (e === undefined) return {};
  return {
    ...(e.favourite ? { on_shortlist: true as const } : {}),
    ...(e.score === null ? {} : { score: e.score }),
    ...(e.sampled ? { tasted: true as const } : {}),
  };
}

/** One bottle in a list: name, price, where, and the user's own marks. */
export function describe(ctx: Ctx, hit: Hit, mine: Map<string, Entry>): Record<string, unknown> {
  const m = ctx.market;
  const sku = m.skusOf(hit.row)[0];
  const live = m.stockOf(hit.row) === 'in';
  const cheapest = [...hit.offers].sort((a, b) => (m.price[a] || Infinity) - (m.price[b] || Infinity));
  const drop = cheapest.find((k) => m.drop[k] !== 0 && m.drop[k] >= today() - 14);
  const size = cheapest.map((k) => m.size[k]).find((x) => x !== 0);
  const label = (k: number) => m.header.stores[m.store[k]][1];
  return {
    sku,
    name: m.nameOf(hit.row),
    type: m.typeOf(hit.row),
    ...(live ? {} : { sold_out: true }),
    [live ? 'price' : 'last_price']: dollars(hit.price),
    ...(size === undefined ? {} : { size_ml: size }),
    // Cheapest first. Sold-out stores get their own key and wording: under "stores", they read as having the bottle.
    [live ? 'stores' : 'sold_out_at']: cheapest
      .slice(0, 4)
      .map((k) => `${label(k)}${m.price[k] === 0 ? '' : live ? ` $${m.price[k] / 100}` : ` (last price $${m.price[k] / 100})`}`),
    ...(cheapest.length > 4 ? { [live ? 'more_stores' : 'more_sold_out_stores']: cheapest.length - 4 } : {}),
    rarity: m.tierOf(hit.row),
    ...(drop === undefined ? {} : { price_drop: `was $${m.was[drop] / 100} at ${label(drop)} until ${dayText(m.drop[drop])}` }),
    ...marksOf(mine.get(sku)),
    link: itemLink(ctx, sku),
  };
}

export const SORTS = ['best', 'price', 'price_desc', 'rarity', 'newest', 'name', 'score'] as const;
export type Sort = (typeof SORTS)[number];

/** Returns a sorted copy. Unknown values go last in every order; equal ones keep name order (the file is sorted by name). */
export function sortHits(ctx: Ctx, hits: Hit[], sort: Sort, mine: Map<string, Entry>): Hit[] {
  const m = ctx.market;
  const byRow = new Map<number, Entry>();
  for (const e of mine.values()) for (const r of e.rows) byRow.set(r, e);
  const last = Infinity;
  const key: Record<Sort, (h: Hit) => number> = {
    best: (h) => {
      const e = byRow.get(h.row);
      const w = e === undefined ? null : computeScore(dollars(h.price), e.score, e.sampled);
      return w === null ? last : -w;
    },
    score: (h) => {
      const s = byRow.get(h.row)?.score ?? null;
      return s === null ? last : -s;
    },
    price: (h) => (h.price === 0 ? last : h.price),
    price_desc: (h) => (h.price === 0 ? last : -h.price),
    rarity: (h) => (m.rarity[h.row] < 0 ? last : -m.rarity[h.row]),
    // Negative first-seen days are only the start of tracking.
    newest: (h) => (m.first[h.row] <= 0 ? last : -m.first[h.row]),
    name: () => 0,
  };
  const keyed = hits.map((h) => ({ h, k: key[sort](h) }));
  const rank = new Map<number, string>();
  const nameOf = (r: number) => {
    let n = rank.get(r);
    if (n === undefined) rank.set(r, (n = m.nameOf(r)));
    return n;
  };
  const mixed = new Set(hits.map((h) => m.file[h.row])).size > 1;
  // Rows of one file are already in name order, so names are only read when several files are mixed and the keys tie.
  keyed.sort((a, b) => (a.k === b.k ? (mixed && sort === 'name' ? (nameOf(a.h.row) < nameOf(b.h.row) ? -1 : 1) : a.h.row - b.h.row) : a.k - b.k));
  return keyed.map((x) => x.h);
}
