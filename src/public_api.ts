import { ALLOWED_ORIGIN } from './constants';

// Public, read-only product search over the files that spirit-tracker's tools/build_public_api.mjs
// publishes with each site deploy (contract: docs/public-api.md in that repo).
//
// The Free plan allows 10 ms of CPU per request and parsing whisky.json alone takes several times that.
// So a request filters on the type's small lookup file, then reads only the products on its page out of
// the big file with byte ranges.

const DATA_BASE = `${ALLOWED_ORIGIN}/data/api/v1`;
const DOCS = `${DATA_BASE}/README.md`;
const TYPES = ['gin', 'rum', 'whisky', 'untyped'];
const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 50;
// Free plan: 50 subrequests per request. A stale lookup makes us read everything twice.
const MAX_RANGES = 20;
const LOOKUP_TTL_MS = 5 * 60 * 1000;
const DAY_MS = 86_400_000;

type StoreRow = [id: string, region: string, cities: string[], favourite: boolean];

/** A spelling (regex source) and the token the search text carries for it, from viz/app/search_aliases.js. */
export type QueryRule = [pattern: string, token: string];

// Written by lookupFor() in build_public_api.mjs, which documents each column.
type Lookup = {
  generatedAt: string;
  bytes: number;
  stores: StoreRow[];
  offsets: number[];
  offers: number[];
  rarity: (number | null)[];
  first: number[];
  store: number[];
  price: number[];
  size: number[];
  pack: number[];
  drop: number[];
  event: number[];
  queryRules: QueryRule[];
  text: string;
};

type Product = { id: string; offers: unknown[]; [k: string]: unknown };
type Hit = { product: number; offers: number[]; price: number };

export class BadRequest extends Error {}
class NotFound extends Error {}
/** The lookup and the product file came from two different deploys. */
class StaleLookup extends Error {}

// Unknown values sort last in both directions.
const SORTS: Record<string, (lk: Lookup) => (h: Hit) => number> = {
  name: () => (h) => h.product,
  price: () => (h) => h.price,
  '-price': () => (h) => (h.price === Infinity ? 1 : -h.price),
  rarity: (lk) => (h) => lk.rarity[h.product] ?? 2,
  '-rarity': (lk) => (h) => -(lk.rarity[h.product] ?? -1),
  // A tracking-start date is no arrival date, so those go last too.
  '-firstSeenAt': (lk) => (h) => -Math.max(lk.first[h.product], 0),
};

const PRODUCT_PARAMS = [
  'type', 'stock', 'store', 'region', 'city', 'favourite', 'q', 'minPrice', 'maxPrice', 'minSizeMl',
  'maxSizeMl', 'unknownSize', 'pack', 'minRarity', 'maxRarity', 'newSince', 'priceDropSince', 'restockedSince',
  'soldOutSince', 'offers', 'sort', 'limit', 'offset',
];

// ── Parameters ──────────────────────────────────────────────────────────────

function checkNames(q: URLSearchParams, allowed: string[]): void {
  for (const name of new Set(q.keys())) {
    if (!allowed.includes(name)) throw new BadRequest(`unknown parameter "${name}"; allowed: ${allowed.join(', ')}`);
    if (q.getAll(name).length > 1) throw new BadRequest(`"${name}" is given twice; separate several values with commas`);
  }
}

function oneOf(q: URLSearchParams, name: string, allowed: string[]): string | null {
  const v = q.get(name);
  if (v !== null && !allowed.includes(v)) throw new BadRequest(`"${name}" must be one of: ${allowed.join(', ')}`);
  return v;
}

function listOf(q: URLSearchParams, name: string, known: Set<string>): Set<string> | null {
  const v = q.get(name);
  if (v === null) return null;
  const values = v.split(',').map((x) => x.trim());
  for (const x of values) if (!known.has(x)) throw new BadRequest(`"${name}": unknown value "${x}"; see /v1/stores`);
  return new Set(values);
}

function numberOf(q: URLSearchParams, name: string): number | null {
  const v = q.get(name);
  if (v === null) return null;
  if (!/^\d+(\.\d+)?$/.test(v)) throw new BadRequest(`"${name}" must be a number, 0 or more`);
  return Number(v);
}

function intOf(q: URLSearchParams, name: string, fallback: number, min: number, max: number): number {
  const v = q.get(name);
  if (v === null) return fallback;
  if (!/^\d{1,9}$/.test(v) || Number(v) < min || Number(v) > max) {
    throw new BadRequest(`"${name}" must be a whole number from ${min} to ${max}`);
  }
  return Number(v);
}

function dayOf(q: URLSearchParams, name: string): number | null {
  const v = q.get(name);
  if (v === null) return null;
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(v) ? Date.parse(`${v}T00:00:00Z`) : NaN;
  // The round trip rejects dates such as 2026-02-31, which some engines roll over.
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== v) {
    throw new BadRequest(`"${name}" must be a date, YYYY-MM-DD (UTC)`);
  }
  return ms / DAY_MS;
}

function requireType(q: URLSearchParams): string {
  const type = oneOf(q, 'type', TYPES);
  if (type === null) throw new BadRequest(`"type" is required: one of ${TYPES.join(', ')}`);
  return type;
}

/** Same steps as searchTokens() in the site's viz/app/search_text.js: bottler spellings become one token ("g&m"), accents are
 *  folded, single letters in a row are joined ("a.d."). Every word must match, as a substring unless one letter. */
export function queryWords(raw: string, rules: QueryRule[]): string[] {
  const plain = raw.replace(/['’`]s\b/gi, '');
  const words = rules
    .reduce((s, [pattern, token]) => s.replace(new RegExp(pattern, 'gi'), ` ${token} `), plain)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\b[a-z](?: [a-z]\b)+/g, (run) => run.replace(/ /g, ''))
    .split(' ')
    .filter((w) => w !== '');
  if (words.length === 0) throw new BadRequest('"q" has no letters or digits');
  return words;
}

// ── Files ───────────────────────────────────────────────────────────────────

// Parsing a lookup is most of a request's CPU, so an isolate keeps the parsed ones for a few minutes.
const lookups = new Map<string, { at: number; lookup: Lookup }>();

async function loadLookup(file: string, fresh: boolean): Promise<Lookup> {
  const cached = lookups.get(file);
  if (!fresh && cached !== undefined && Date.now() - cached.at < LOOKUP_TTL_MS) return cached.lookup;
  const url = `${DATA_BASE}/lookup/${file}${fresh ? `?t=${Date.now()}` : ''}`;
  const res = await fetch(url, fresh ? {} : { cf: { cacheEverything: true, cacheTtlByStatus: { '200-299': 300 } } });
  if (!res.ok) throw new Error(`${file} lookup: HTTP ${res.status}`);
  const lookup = await res.json<Lookup>();
  lookups.set(file, { at: Date.now(), lookup });
  return lookup;
}

/** Reads the given products, joining the ones closest together until at most MAX_RANGES reads remain. */
async function readProducts(file: string, lk: Lookup, wanted: number[]): Promise<Product[]> {
  if (wanted.length === 0) return [];
  const sorted = [...wanted].sort((a, b) => a - b);
  const gaps: { at: number; size: number }[] = [];
  for (let i = 1; i < sorted.length; i++) {
    gaps.push({ at: i, size: lk.offsets[sorted[i]] - lk.offsets[sorted[i - 1] + 1] });
  }
  const splits = gaps
    .filter((g) => g.size > 0)
    .sort((a, b) => b.size - a.size)
    .slice(0, MAX_RANGES - 1)
    .map((g) => g.at)
    .sort((a, b) => a - b);
  const starts = [0, ...splits];

  const found = new Map<number, Product>();
  await Promise.all(
    starts.map(async (from, r) => {
      const members = sorted.slice(from, starts[r + 1] ?? sorted.length);
      const base = lk.offsets[members[0]];
      const end = lk.offsets[members[members.length - 1] + 1];
      const res = await fetch(`${DATA_BASE}/${file}?v=${encodeURIComponent(lk.generatedAt)}`, {
        // identity: a range of a compressed file could not be decoded.
        headers: { Range: `bytes=${base}-${end - 1}`, 'Accept-Encoding': 'identity' },
      });
      const expected = `bytes ${base}-${end - 1}/${lk.bytes}`;
      if (res.status !== 206 || res.headers.get('Content-Range') !== expected) {
        await res.body?.cancel();
        if (res.status === 206 || res.status === 416) throw new StaleLookup();
        throw new Error(`${file}: expected a partial response, got HTTP ${res.status}`);
      }
      const bytes = await res.arrayBuffer();
      const decoder = new TextDecoder();
      for (const i of members) {
        // Each product is followed by two separator bytes.
        const slice = new Uint8Array(bytes, lk.offsets[i] - base, lk.offsets[i + 1] - lk.offsets[i] - 2);
        found.set(i, parseProduct(decoder.decode(slice)));
      }
    }),
  );

  const lines = lk.text.split('\n');
  return wanted.map((i) => {
    const product = found.get(i)!;
    if (product.id !== lines[i].split(/[ \t]/, 1)[0] || product.offers.length !== lk.offers[i]) throw new StaleLookup();
    return product;
  });
}

function parseProduct(text: string): Product {
  try {
    return JSON.parse(text) as Product;
  } catch {
    throw new StaleLookup();
  }
}

/** A deploy can land between reading the lookup and reading the products: then start over, once. */
async function withLookup<T>(file: string, run: (lk: Lookup) => Promise<T>): Promise<T> {
  try {
    return await run(await loadLookup(file, false));
  } catch (err) {
    if (!(err instanceof StaleLookup)) throw err;
    return run(await loadLookup(file, true));
  }
}

// ── Routes ──────────────────────────────────────────────────────────────────

function findHits(lk: Lookup, q: URLSearchParams, stock: string): Hit[] {
  const storeIds = listOf(q, 'store', new Set(lk.stores.map((s) => s[0])));
  const regions = listOf(q, 'region', new Set(lk.stores.map((s) => s[1])));
  const cities = listOf(q, 'city', new Set(lk.stores.flatMap((s) => s[2])));
  const favourite = oneOf(q, 'favourite', ['true', 'false']);
  const pack = oneOf(q, 'pack', ['true', 'false']);
  const unknownSize = oneOf(q, 'unknownSize', ['include', 'exclude']) === 'include';
  const minPrice = numberOf(q, 'minPrice');
  const maxPrice = numberOf(q, 'maxPrice');
  const minSize = numberOf(q, 'minSizeMl');
  const maxSize = numberOf(q, 'maxSizeMl');
  const minRarity = numberOf(q, 'minRarity');
  const maxRarity = numberOf(q, 'maxRarity');
  const newSince = dayOf(q, 'newSince');
  const dropSince = dayOf(q, 'priceDropSince');
  const restockedSince = dayOf(q, 'restockedSince');
  const soldOutSince = dayOf(q, 'soldOutSince');
  if (stock === 'out' && (dropSince !== null || restockedSince !== null)) {
    throw new BadRequest('"priceDropSince" and "restockedSince" need stock=in');
  }
  if (stock === 'in' && soldOutSince !== null) throw new BadRequest('"soldOutSince" needs stock=out');
  const eventSince = stock === 'in' ? restockedSince : soldOutSince;

  const storeOk = lk.stores.map(
    ([id, region, storeCities, fav]) =>
      (storeIds === null || storeIds.has(id)) &&
      (regions === null || regions.has(region)) &&
      (cities === null || storeCities.some((c) => cities.has(c))) &&
      (favourite === null || fav === (favourite === 'true')),
  );

  const rawQ = q.get('q');
  const words = rawQ === null ? [] : queryWords(rawQ, lk.queryRules);
  const lines = words.length > 0 ? lk.text.split('\n') : [];
  const textOk = (i: number): boolean => {
    const hay = ` ${lines[i].slice(lines[i].indexOf('\t') + 1)} `;
    return words.every((w) => hay.includes(w.length === 1 ? ` ${w} ` : w));
  };

  const hits: Hit[] = [];
  let next = 0;
  for (let i = 0; i < lk.offers.length; i++) {
    const from = next;
    next += lk.offers[i];
    const rarity = lk.rarity[i];
    if (minRarity !== null && (rarity === null || rarity < minRarity)) continue;
    if (maxRarity !== null && (rarity === null || rarity > maxRarity)) continue;
    // Negative = the day we began tracking the store, not an arrival; 0 = unknown.
    if (newSince !== null && (lk.first[i] <= 0 || lk.first[i] < newSince)) continue;

    const offers: number[] = [];
    let price = Infinity;
    for (let k = from; k < next; k++) {
      if (!storeOk[lk.store[k]]) continue;
      const p = lk.price[k];
      if (minPrice !== null && (p === 0 || p < minPrice)) continue;
      if (maxPrice !== null && (p === 0 || p > maxPrice)) continue;
      const size = lk.size[k];
      if (size === 0) {
        if ((minSize !== null || maxSize !== null) && !unknownSize) continue;
      } else if ((minSize !== null && size < minSize) || (maxSize !== null && size > maxSize)) continue;
      if (pack !== null && (lk.pack[k] === 1) !== (pack === 'true')) continue;
      if (dropSince !== null && (lk.drop[k] === 0 || lk.drop[k] < dropSince)) continue;
      if (eventSince !== null && (lk.event[k] === 0 || lk.event[k] < eventSince)) continue;
      offers.push(k - from);
      if (p !== 0 && p < price) price = p;
    }
    if (offers.length === 0) continue;
    if (words.length > 0 && !textOk(i)) continue;
    hits.push({ product: i, offers, price });
  }
  return hits;
}

const fileFor = (type: string, stock: string): string => `${type}${stock === 'out' ? '-soldout' : ''}.json`;

async function searchProducts(q: URLSearchParams): Promise<unknown> {
  checkNames(q, PRODUCT_PARAMS);
  const type = requireType(q);
  const stock = oneOf(q, 'stock', ['in', 'out']) ?? 'in';
  const allOffers = oneOf(q, 'offers', ['matching', 'all']) === 'all';
  const sort = oneOf(q, 'sort', Object.keys(SORTS)) ?? 'name';
  const limit = intOf(q, 'limit', DEFAULT_LIMIT, 1, MAX_LIMIT);
  const offset = intOf(q, 'offset', 0, 0, 1_000_000);

  const file = fileFor(type, stock);
  return withLookup(file, async (lk) => {
    const hits = findHits(lk, q, stock);
    const keyOf = SORTS[sort](lk);
    // Equal keys (Infinity - Infinity is NaN) fall back to name order, so pages never overlap.
    hits.sort((a, b) => keyOf(a) - keyOf(b) || a.product - b.product);
    const page = hits.slice(offset, offset + limit);
    const products = await readProducts(file, lk, page.map((h) => h.product));
    if (!allOffers) products.forEach((p, i) => (p.offers = page[i].offers.map((k) => p.offers[k])));
    return { version: 1, generatedAt: lk.generatedAt, type, stock, total: hits.length, limit, offset, products };
  });
}

async function getProduct(sku: string, q: URLSearchParams): Promise<unknown> {
  checkNames(q, ['type', 'stock']);
  const type = requireType(q);
  const stock = oneOf(q, 'stock', ['in', 'out']) ?? 'in';
  const file = fileFor(type, stock);
  return withLookup(file, async (lk) => {
    const lines = lk.text.split('\n');
    const at = lines.findIndex((l) => l.slice(0, l.indexOf('\t')).split(' ').includes(sku));
    if (at === -1) throw new NotFound(`no ${type} product with sku "${sku}" and stock=${stock}`);
    const [product] = await readProducts(file, lk, [at]);
    return { version: 1, generatedAt: lk.generatedAt, type, stock, product };
  });
}

function reply(status: number, body: BodyInit | null, maxAge: number): Response {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': maxAge > 0 ? `public, max-age=${maxAge}` : 'no-store',
    },
  });
}

/** Every /v1/ request. Never throws, so a fault here cannot reach the account routes' error handling. */
export async function handlePublicApi(req: Request): Promise<Response> {
  try {
    if (req.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET',
          'Access-Control-Allow-Headers': '*',
          'Access-Control-Max-Age': '86400',
        },
      });
    }
    if (req.method !== 'GET') return reply(405, JSON.stringify({ error: 'Method not allowed' }), 0);

    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, '');
    if (path === '/v1/products') return reply(200, JSON.stringify(await searchProducts(url.searchParams)), 600);
    if (path.startsWith('/v1/products/')) {
      let sku: string;
      try {
        sku = decodeURIComponent(path.slice('/v1/products/'.length));
      } catch {
        throw new BadRequest('bad sku');
      }
      return reply(200, JSON.stringify(await getProduct(sku, url.searchParams)), 600);
    }
    if (path === '/v1/stores') {
      checkNames(url.searchParams, []);
      const res = await fetch(`${DATA_BASE}/stores.json`, {
        cf: { cacheEverything: true, cacheTtlByStatus: { '200-299': 300 } },
      });
      if (!res.ok) throw new Error(`stores.json: HTTP ${res.status}`);
      return reply(200, res.body, 600);
    }
    if (path === '/v1') {
      return reply(200, JSON.stringify({ docs: DOCS, routes: ['/v1/products', '/v1/products/<sku>', '/v1/stores'] }), 600);
    }
    throw new NotFound(`Not found. See ${DOCS}`);
  } catch (err) {
    if (err instanceof BadRequest) return reply(400, JSON.stringify({ error: err.message }), 0);
    if (err instanceof NotFound) return reply(404, JSON.stringify({ error: err.message }), 0);
    console.error('public api:', err);
    return reply(503, JSON.stringify({ error: 'Data temporarily unavailable, try again shortly' }), 0);
  }
}
