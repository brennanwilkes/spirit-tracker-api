import { getDetails } from '../storage';
import type { Env } from '../types';
import {
  computeScore, dayText, describe, dollars, FILTER_ARGS, filterOf, itemLink, marksOf, PAGE, PAGE_ARGS, SORTS, sortHits, STORE_ARGS, storeIndex,
  storesOf, today, TYPES,
} from './bottles_view';
import { ToolError, type Ctx, type Entry, type Tool } from './context';
import { ANY, type Hit } from './market';
import { readProducts, type Product } from './products';
import { ruleInWords } from './rules';

const READ_ONLY = { readOnlyHint: true, openWorldHint: false as const };
const MAX_SHOWN_DETAILS = 20;

const pageOf = (ctx: Ctx, hits: Hit[], offset: number, mine: Map<string, Entry>) => ({
  total: hits.length,
  ...(hits.length > offset + PAGE ? { next_offset: offset + PAGE } : {}),
  bottles: hits.slice(offset, offset + PAGE).map((h) => describe(ctx, h, mine)),
});

const searchBottles: Tool = {
  scope: 'read',
  cost: 2,
  def: {
    name: 'search_bottles',
    title: 'Search bottles',
    description:
      'Search every whisky, rum and gin tracked at about 110 BC and Alberta liquor stores. Use it to find a bottle, compare prices, or see what is new, ' +
      'dropped in price or back in stock across the whole market. Prices are CAD before tax. Bottles already on the user\'s shortlist are marked.',
    inputSchema: {
      type: 'object',
      properties: {
        ...FILTER_ARGS,
        stock: { type: 'string', enum: ['in', 'out'], description: '"in" (default) = in stock now. "out" = sold out at the matching stores; may be in stock elsewhere.' },
        new_within_days: { type: 'integer', minimum: 1, maximum: 365, description: 'First seen anywhere within this many days.' },
        price_drop_within_days: { type: 'integer', minimum: 1, maximum: 365 },
        restocked_within_days: { type: 'integer', minimum: 1, maximum: 365 },
        sort: { type: 'string', enum: [...SORTS], description: 'Default "name". "best" and "score" use the user\'s own scores.' },
        ...PAGE_ARGS,
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  async run(ctx, args) {
    const f = await filterOf(ctx, args);
    f.stock = args.oneOf('stock', ['in', 'out']) ?? 'in';
    const since = (name: string) => {
      const days = args.integer(name, 1, 365, 0);
      return days === 0 ? null : today() - days;
    };
    f.newSince = since('new_within_days');
    f.dropSince = since('price_drop_within_days');
    f.eventSince = since('restocked_within_days');
    if (f.stock === 'out' && (f.dropSince !== null || f.eventSince !== null)) throw new ToolError('Price drops and restocks only apply to bottles in stock.');
    const mine = await ctx.bottles();
    const hits = sortHits(ctx, ctx.market.find(f, null), args.oneOf('sort', SORTS) ?? 'name', mine);
    return pageOf(ctx, hits, args.integer('offset', 0, 1e5, 0), mine);
  },
};

const LISTS = ['shortlist', 'tasted', 'scored', 'all'] as const;

const getShortlist: Tool = {
  scope: 'read',
  cost: 2,
  def: {
    name: 'get_shortlist',
    title: 'Get my shortlist',
    description:
      'The user\'s own bottles: the ones they starred (their shortlist), tasted or scored, with today\'s prices and stock. ' +
      'The default order "best" is the site\'s value ranking: their score, adjusted down for expensive bottles and up for tasted ones.',
    inputSchema: {
      type: 'object',
      properties: {
        list: { type: 'string', enum: [...LISTS], description: 'Default "shortlist" (starred).' },
        stock: { type: 'string', enum: ['in', 'out', 'any'], description: 'Default "any". "out" = in stock at none of the matching stores.' },
        ...FILTER_ARGS,
        min_score: { type: 'number', description: 'Only bottles the user scored at least this, out of 100.' },
        scored: { type: 'boolean', description: 'true = only scored bottles, false = only those not scored yet.' },
        tasted: { type: 'boolean' },
        sort: { type: 'string', enum: [...SORTS] },
        ...PAGE_ARGS,
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  async run(ctx, args) {
    const list = args.oneOf('list', LISTS) ?? 'shortlist';
    const stock = args.oneOf('stock', ['in', 'out', 'any']) ?? 'any';
    const minScore = args.number('min_score', -1e6, 1e6);
    const scored = args.flag('scored');
    const tasted = args.flag('tasted');
    const mine = await ctx.bottles();
    const all = [...mine.values()].filter((e) => list === 'all' || (list === 'shortlist' ? e.favourite : list === 'tasted' ? e.sampled : e.score !== null));
    const wanted = all.filter(
      (e) => (minScore === null || (e.score !== null && e.score >= minScore)) && (scored === null || (e.score !== null) === scored) && (tasted === null || e.sampled === tasted),
    );
    const f = await filterOf(ctx, args);
    const rows = wanted.flatMap((e) => e.rows);
    const live = ctx.market.find({ ...f, stock: 'in' }, rows);
    let hits = stock === 'out' ? [] : live;
    if (stock !== 'in') {
      const shown = new Set(live.map((h) => ctx.market.skusOf(h.row)[0]));
      hits = [...hits, ...ctx.market.find({ ...f, stock: 'out' }, rows).filter((h) => !shown.has(ctx.market.skusOf(h.row)[0]))];
    }
    hits = sortHits(ctx, hits, args.oneOf('sort', SORTS) ?? 'best', mine);
    const unlisted = wanted.filter((e) => e.rows.length === 0);
    return {
      summary: { bottles_on_this_list: all.length, matching: hits.length, matching_in_stock: stock === 'out' ? 0 : live.length },
      ...pageOf(ctx, hits, args.integer('offset', 0, 1e5, 0), mine),
      // On the user's list, but at no tracked store at all, not even as sold out. Filters cannot be applied to these.
      ...(unlisted.length > 0 ? { not_listed_anywhere_now: unlisted.map((e) => ({ sku: e.main, ...marksOf(e), link: itemLink(ctx, e.main) })).slice(0, PAGE) } : {}),
    };
  },
};

const getBottle: Tool = {
  scope: 'read',
  cost: 2,
  def: {
    name: 'get_bottle',
    title: 'Get one bottle',
    description: 'Everything known about one bottle: every store that has it or used to, with price, link and dates, and on request its price history.',
    inputSchema: {
      type: 'object',
      properties: {
        sku: { type: 'string', description: 'A sku from another tool.' },
        history: { type: 'boolean', description: 'true = add each store\'s price and stock changes over time.' },
      },
      required: ['sku'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  async run(ctx, args) {
    const sku = args.text('sku', 256);
    const rows = sku === null ? [] : ctx.market.rowsOf(sku);
    if (rows.length === 0) throw new ToolError(`No tracked bottle has the sku "${sku}". Use search_bottles to find it by name.`);
    const m = ctx.market;
    const [products, mine] = await Promise.all([readProducts(ctx, rows), ctx.bottles()]);
    const main = m.skusOf(rows[0]);
    const label = (id: string) => m.header.stores[storeIndex(m, id)][1];
    const day = (iso: string | null | undefined) => (iso === null || iso === undefined ? null : iso.slice(0, 10));
    const first = products.get(rows[0])!;
    const out: Record<string, unknown> = {
      sku: main[0],
      name: first.name,
      type: first.type,
      rarity: m.tierOf(rows[0]),
      first_seen: day(first.firstSeenAt),
      ...marksOf(mine.get(main[0])),
      link: itemLink(ctx, main[0]),
    };
    for (const r of rows) {
      const p = products.get(r)!;
      if (m.stockOf(r) === 'in') {
        out.in_stock = p.offers.map((o) => ({
          store: label(o.store), listed_as: o.name, price: o.price, size_ml: o.sizeMl, since: day(o.inStockSince), link: o.url,
          ...(typeof o.previousPrice === 'number' ? { previous_price: o.previousPrice, price_changed: day(o.priceChangedAt) } : {}),
        }));
      } else out.sold_out = p.offers.map((o) => ({ store: label(o.store), last_price: o.price, sold_out: day(o.soldOutAt), link: o.url }));
    }
    if (args.flag('history') === true) out.history = await priceHistory(ctx, main);
    return out;
  },
};

/** Changes per store, oldest first, at most the last 15: [day, price], price null = sold out. */
async function priceHistory(ctx: Ctx, skus: string[]): Promise<Record<string, [string, string | null][]>> {
  const files = await Promise.all(
    skus.slice(0, MAX_SHOWN_DETAILS).map(async (s) => {
      const res = await fetch(`${ctx.env.SITE_ORIGIN}/data/skus/${encodeURIComponent(s)}.json`);
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`history of ${s}: HTTP ${res.status}`);
      return res.json<{ stores: Record<string, { label: string; events: { ts: string; p?: string }[] }> }>();
    }),
  );
  const byStore = new Map<string, { ts: number; p: string | null }[]>();
  for (const f of files) {
    if (f === null) continue;
    for (const { label, events } of Object.values(f.stores)) {
      const list = byStore.get(label) ?? [];
      for (const e of events) list.push({ ts: Date.parse(e.ts), p: e.p === undefined ? null : e.p });
      byStore.set(label, list);
    }
  }
  const out: Record<string, [string, string | null][]> = {};
  for (const [label, events] of byStore) {
    out[label] = events.sort((a, b) => a.ts - b.ts).slice(-15).map((e) => [new Date(e.ts).toISOString().slice(0, 10), e.p]);
  }
  return out;
}

const listStores: Tool = {
  scope: 'read',
  cost: 1,
  def: {
    name: 'list_stores',
    title: 'List stores',
    description: 'The tracked stores, and how many of the user\'s shortlisted bottles each has in stock now. Good for choosing where to order.',
    inputSchema: { type: 'object', properties: STORE_ARGS, additionalProperties: false },
    annotations: READ_ONLY,
  },
  async run(ctx, args) {
    const wanted = await storesOf(ctx, args);
    const saved = new Set(await ctx.myStores());
    const counts = new Map<number, number>();
    for (const e of (await ctx.bottles()).values()) {
      if (!e.favourite) continue;
      const here = new Set(ctx.market.find(ANY, e.rows).flatMap((h) => h.offers.map((k) => ctx.market.store[k])));
      for (const s of here) counts.set(s, (counts.get(s) ?? 0) + 1);
    }
    const stores = ctx.market.header.stores
      .map(([id, label, region, cities], i) => ({ i, id, name: label, region, cities, saved: saved.has(id), shortlist_in_stock: counts.get(i) ?? 0 }))
      .filter((s) => wanted === null || wanted.has(s.i))
      .sort((a, b) => b.shortlist_in_stock - a.shortlist_in_stock)
      .map(({ i, ...s }) => s);
    return { total: stores.length, stores };
  },
};

const findOpportunities: Tool = {
  scope: 'read',
  cost: 3,
  def: {
    name: 'find_opportunities',
    title: 'Find opportunities',
    description:
      'What is worth a look right now: price drops, bottles back in stock, bottles down to one store, and new rare arrivals. ' +
      'Looks at the user\'s shortlist unless told to look at the whole market.',
    inputSchema: {
      type: 'object',
      properties: {
        look_at: { type: 'string', enum: ['shortlist', 'market'], description: 'Default "shortlist".' },
        days: { type: 'integer', minimum: 1, maximum: 60, description: 'How far back to look. Default 7.' },
        type: { type: 'array', items: { type: 'string', enum: [...TYPES] } },
        ...STORE_ARGS,
        max_price: { type: 'number', minimum: 0 },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  async run(ctx, args) {
    const m = ctx.market;
    const whole = args.oneOf('look_at', ['shortlist', 'market']) === 'market';
    const since = today() - args.integer('days', 1, 60, 7);
    const mine = await ctx.bottles();
    const rows = whole ? null : [...mine.values()].filter((e) => e.favourite).flatMap((e) => e.rows);
    const stores = await storesOf(ctx, args);
    const types = args.list('type', 3);
    const max = args.number('max_price', 0, 1e6);
    const f = { ...ANY, stores, types: types === null || types.length === 0 ? null : new Set(types), maxPrice: max === null ? null : Math.round(max * 100) };
    const rare = m.header.thresholds.rareMin;
    const TOP = 10;

    const cut = (h: Hit) => Math.max(...h.offers.map((k) => (m.was[k] === 0 ? 0 : 1 - m.price[k] / m.was[k])));
    const drops = m.find({ ...f, dropSince: since }, rows).map((h) => ({ h, cut: cut(h) })).sort((a, b) => b.cut - a.cut).map((x) => x.h);
    const back = sortHits(ctx, m.find({ ...f, eventSince: since }, rows), whole ? 'rarity' : 'best', mine);
    // Across the whole market, thousands of bottles are at one store only, so there it takes a rare one to matter.
    const single = sortHits(
      ctx, m.find({ ...f, minRarity: whole ? rare : null }, rows).filter((h) => m.offers[h.row + 1] - m.offers[h.row] === 1), whole ? 'rarity' : 'best', mine,
    );
    const fresh = sortHits(ctx, m.find({ ...f, newSince: since, minRarity: rare }, null), 'rarity', mine);
    const group = (hits: Hit[]) => ({ total: hits.length, top: hits.slice(0, TOP).map((h) => describe(ctx, h, mine)) });
    return {
      looked_at: whole ? 'whole market' : 'shortlist',
      since: dayText(since),
      price_drops: group(drops),
      back_in_stock: group(back),
      only_one_store_has_it: group(single),
      // Always the whole market: something new cannot be on the shortlist yet.
      new_and_rare_anywhere: group(fresh),
    };
  },
};

const planOrder: Tool = {
  scope: 'read',
  cost: 3,
  def: {
    name: 'plan_order',
    title: 'Plan an order',
    description:
      'Help fill out an order at one store: prices the bottles already chosen and suggests others from the user\'s shortlist that the store has in stock, best first, ' +
      'within a budget. Gives product links and a total before tax. It does not know shipping costs and cannot place the order.',
    inputSchema: {
      type: 'object',
      properties: {
        store: { type: 'string', description: 'Store id or name.' },
        budget: { type: 'number', minimum: 0, description: 'CAD before tax, for everything including the chosen bottles.' },
        chosen: { type: 'array', items: { type: 'string' }, maxItems: 10, description: 'Skus already going into the order.' },
        max_price: { type: 'number', minimum: 0, description: 'Highest price for one suggested bottle.' },
        skip_tasted: { type: 'boolean', description: 'true = do not suggest bottles the user has tasted.' },
      },
      required: ['store'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  async run(ctx, args) {
    const m = ctx.market;
    const store = storeIndex(m, args.text('store') ?? '');
    const budget = args.number('budget', 0, 1e6);
    const maxPrice = args.number('max_price', 0, 1e6);
    const mine = await ctx.bottles();
    const here = { ...ANY, stores: new Set([store]) };

    const chosen: { sku: string; hit: Hit | null }[] = [...new Set((args.list('chosen', 10) ?? []).map((s) => ctx.mainSku(s)))].map((sku) => ({
      sku, hit: m.find(here, m.rowsOf(sku))[0] ?? null,
    }));
    const taken = new Set(chosen.map((c) => c.sku));
    const wanted = [...mine.values()].filter((e) => e.favourite && !taken.has(e.main) && !(args.flag('skip_tasted') === true && e.sampled));
    const candidates = sortHits(ctx, m.find({ ...here, maxPrice: maxPrice === null ? null : Math.round(maxPrice * 100) }, wanted.flatMap((e) => e.rows)), 'best', mine);

    let total = chosen.reduce((n, c) => n + (c.hit === null ? 0 : c.hit.price), 0);
    const add: Hit[] = [];
    const rest: Hit[] = [];
    for (const h of candidates) {
      const fits = h.price !== 0 && add.length < MAX_SHOWN_DETAILS - chosen.length && (budget === null ? add.length < 10 : total + h.price <= budget * 100);
      if (!fits) {
        rest.push(h);
        continue;
      }
      add.push(h);
      total += h.price;
    }

    const products = await readProducts(ctx, [...chosen.flatMap((c) => (c.hit === null ? [] : [c.hit.row])), ...add.map((h) => h.row)]);
    const storeId = m.header.stores[store][0];
    const line = (h: Hit) => {
      const product = products.get(h.row) as Product;
      const offer = product.offers.filter((o) => o.store === storeId).sort((a, b) => (a.price ?? Infinity) - (b.price ?? Infinity))[0];
      const elsewhere = m.find(ANY, [h.row])[0].offers.filter((k) => m.store[k] !== store && m.price[k] !== 0).map((k) => m.price[k]);
      const sku = product.id;
      const e = mine.get(sku);
      return {
        sku, name: product.name, price: dollars(h.price), ...marksOf(e),
        value_rank: e === undefined ? null : computeScore(dollars(h.price), e.score, e.sampled),
        rarity: m.tierOf(h.row),
        elsewhere: elsewhere.length === 0 ? 'no other tracked store has it' : `from $${Math.min(...elsewhere) / 100} at ${elsewhere.length} other${elsewhere.length === 1 ? '' : 's'}`,
        order_link: offer.url,
      };
    };
    return {
      store: m.header.stores[store][1],
      total_before_tax: total / 100,
      ...(budget === null ? {} : { budget, left: Math.round(budget * 100 - total) / 100 }),
      ...(chosen.length === 0 ? {} : { chosen: chosen.map((c) => (c.hit === null ? { sku: c.sku, problem: 'not in stock at this store' } : line(c.hit))) }),
      suggested: add.map(line),
      other_shortlist_bottles_here: { total: rest.length, top: rest.slice(0, 15).map((h) => ({ sku: m.skusOf(h.row)[0], name: m.nameOf(h.row), price: dollars(h.price) })) },
      note: 'Shipping, deposits and tax are not included. Prices and stock can have changed since the data time; the store\'s own page decides.',
    };
  },
};

const getSettings: Tool = {
  scope: 'read',
  cost: 1,
  def: {
    name: 'get_settings',
    title: 'Get my settings',
    description: 'The user\'s saved stores and their email alert rules.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: READ_ONLY,
  },
  async run(ctx) {
    const [details, stores] = await Promise.all([getDetails(ctx.env as unknown as Env, ctx.userId), ctx.myStores()]);
    const label = new Map(ctx.market.header.stores.map(([id, name]) => [id, name]));
    const rules = details?.emailNotifications?.rules ?? [];
    return {
      saved_stores: stores.map((id) => ({ id, name: label.get(id) ?? 'no longer tracked' })),
      alert_rules: rules.map((r) => ({ id: r.id, on: r.enabled, rule: ruleInWords(r, label) })),
      shortlist_is_public: details?.public === true,
    };
  },
};

export const READ_TOOLS: Tool[] = [searchBottles, getBottle, listStores, getShortlist, findOpportunities, planOrder, getSettings];
