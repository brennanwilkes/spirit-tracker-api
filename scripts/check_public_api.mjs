// Checks src/public_api.ts against a local build of the data files, with fetch() served from disk.
// Every query's answer is compared with a plain filter over the full product files.
//
//   node scripts/check_public_api.mjs <site-dir>/data/api/v1 [spirit-tracker checkout]        (Node 22.18+, for .ts imports)
//
// Build the files in spirit-tracker with: node tools/build_public_api.mjs <site-dir> <db-dir>
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { registerHooks } from 'node:module';

registerHooks({
  resolve: (spec, ctx, next) => next(/^\.\/\w+$/.test(spec) && ctx.parentURL?.endsWith('.ts') ? `${spec}.ts` : spec, ctx),
});
const [dir, checkout = '../spirit-tracker'] = process.argv.slice(2);
if (dir === undefined) throw new Error('usage: node scripts/check_public_api.mjs <api-v1-dir> [spirit-tracker checkout]');

const disk = new Map();
const read = (name) => {
  if (!disk.has(name)) disk.set(name, fs.readFileSync(path.join(dir, name)));
  return disk.get(name);
};
let fetches = 0;
let staleLookups = 0;
globalThis.fetch = async (url, init = {}) => {
  fetches++;
  const u = new URL(url);
  const name = u.pathname.replace('/data/api/v1/', '');
  let body = read(name);
  if (name.startsWith('lookup/') && staleLookups > 0) {
    staleLookups--;
    const old = JSON.parse(body);
    old.offsets = old.offsets.map((o) => o + 7);
    body = Buffer.from(JSON.stringify(old));
  }
  const range = init.headers?.Range;
  if (range === undefined) return new Response(body);
  const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(range).map(Number);
  if (b >= body.length) return new Response(null, { status: 416 });
  return new Response(body.subarray(a, b + 1), {
    status: 206,
    headers: { 'Content-Range': `bytes ${a}-${b}/${body.length}` },
  });
};

const { handlePublicApi, queryWords } = await import('../src/public_api.ts');
const get = async (route) => {
  fetches = 0;
  const res = await handlePublicApi(new Request(`https://api.test${route}`));
  assert.ok(fetches <= 50, `${route}: ${fetches} subrequests`);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), '*');
  return { status: res.status, body: await res.json() };
};

const stores = new Map(JSON.parse(read('stores.json')).stores.map((s) => [s.id, s]));
const day = (iso) => iso.slice(0, 10);
const { generatedAt } = JSON.parse(read('index.json'));
const daysAgo = (n) => new Date(Date.parse(generatedAt) - n * 86400000).toISOString().slice(0, 10);
const words = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ');

// params -> the same filter written directly against the published fields
const recent = daysAgo(14);
const month = daysAgo(30);
const CASES = [
  ['', () => true],
  ['&store=gull,strath&maxPrice=150', (o) => ['gull', 'strath'].includes(o.store) && o.price !== null && o.price <= 150],
  ['&region=ab&minPrice=60.5', (o) => stores.get(o.store).region === 'ab' && o.price !== null && o.price >= 60.5],
  ['&city=victoria,calgary', (o) => stores.get(o.store).cities.some((c) => ['victoria', 'calgary'].includes(c))],
  ['&favourite=true&offers=all', (o) => stores.get(o.store).favourite],
  ['&minSizeMl=500&pack=false', (o) => o.sizeMl !== null && o.sizeMl >= 500 && !o.pack],
  ['&maxSizeMl=375&unknownSize=include', (o) => o.sizeMl === null || o.sizeMl <= 375],
  ['&minRarity=0.7', (o, p) => p.rarity !== null && p.rarity >= 0.7],
  ['&maxRarity=0.2', (o, p) => p.rarity !== null && p.rarity <= 0.2],
  [`&newSince=${month}`, (o, p) => !p.firstSeenAtTrackingStart && p.firstSeenAt !== null && day(p.firstSeenAt) >= month],
  ['&q=12+year', (o, p) => ['12', 'year'].every((w) => p.offers.some((x) => words(x.name).includes(w)) || words(p.name).includes(w))],
];
const IN = [
  [`&priceDropSince=${recent}`, (o) => o.previousPrice !== null && o.previousPrice > o.price && day(o.priceChangedAt) >= recent],
  [`&restockedSince=${recent}`, (o) => o.lastSoldOutAt !== null && day(o.inStockSince) >= recent],
];
const OUT = [[`&soldOutSince=${recent}`, (o) => o.soldOutAt !== null && day(o.soldOutAt) >= recent]];

let compared = 0;
for (const type of ['gin', 'rum', 'whisky', 'untyped']) {
  for (const stock of ['in', 'out']) {
    const all = JSON.parse(read(`${type}${stock === 'out' ? '-soldout' : ''}.json`)).products;
    for (const [params, keep] of [...CASES, ...(stock === 'in' ? IN : OUT)]) {
      const allOffers = params.includes('offers=all');
      const want = [];
      for (const p of all) {
        const offers = p.offers.filter((o) => keep(o, p));
        if (offers.length > 0) want.push({ ...p, offers: allOffers ? p.offers : offers });
      }
      const base = `/v1/products?type=${type}&stock=${stock}${params}`;
      for (const offset of new Set([0, 50, Math.max(0, want.length - 3)])) {
        const { status, body } = await get(`${base}&limit=50&offset=${offset}`);
        assert.equal(status, 200, `${base}: ${JSON.stringify(body)}`);
        assert.equal(body.total, want.length, base);
        assert.deepEqual(body.products, want.slice(offset, offset + 50), base);
        compared++;
      }
    }
    const cheapest = (p) => Math.min(...p.offers.map((o) => o.price ?? Infinity));
    for (const [sort, key] of [
      ['price', cheapest],
      ['-price', (p) => (cheapest(p) === Infinity ? 1 : -cheapest(p))],
      ['rarity', (p) => p.rarity ?? 2],
      ['-rarity', (p) => -(p.rarity ?? -1)],
      ['-firstSeenAt', (p) => (p.firstSeenAtTrackingStart || p.firstSeenAt === null ? 0 : -Date.parse(`${day(p.firstSeenAt)}T00:00:00Z`))],
    ]) {
      const want = all.map((p, i) => [key(p), i, p]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map((x) => x[2]);
      const { body } = await get(`/v1/products?type=${type}&stock=${stock}&sort=${sort}&limit=50`);
      assert.deepEqual(body.products.map((p) => p.id), want.slice(0, 50).map((p) => p.id), `${type} ${stock} ${sort}`);
      compared++;
    }
    for (const p of [all[0], all.at(-1), all.find((x) => x.aliases.length > 0)].filter(Boolean)) {
      for (const sku of [p.id, ...p.aliases.slice(0, 2)]) {
        const { body } = await get(`/v1/products/${encodeURIComponent(sku)}?type=${type}&stock=${stock}`);
        assert.deepEqual(body.product, p);
        compared++;
      }
    }
  }
}

// Spellings: read exactly as the site's search box reads them, and every way of writing a bottler finds the same bottles.
const { searchTokens } = await import(path.resolve(checkout, 'viz/app/search_text.js'));
const { queryRules } = JSON.parse(read('lookup/whisky.json'));
for (const spellings of [
  ['g&m', 'G & M', 'g and m', 'gm', 'Gordon & MacPhail', "Gordon and Macphail's"],
  ['smos', 'S.M.O.S.', 'single malts of scotland'],
  ['tbwc', 'boutique-y', 'boutiquey', 'That Boutique-y Whisky Company'],
  ['scn', 'single cask nation'],
  ['bbr', 'berry bros & rudd', 'berry brothers'],
  ['omc', 'old malt cask'],
  ['ad rattray', 'A.D. Rattray', 'a d rattray'],
  ['cadenheads', "cadenhead's", 'cadenhead'],
  ['signatory vintage', 'signatory'],
]) {
  const totals = [];
  for (const q of spellings) {
    for (const typed of [q, `${q} 12`, `macallan ${q}`]) assert.deepEqual(queryWords(typed, queryRules), searchTokens(typed), typed);
    totals.push((await get(`/v1/products?type=whisky&q=${encodeURIComponent(q)}`)).body.total);
  }
  assert.ok(totals[0] > 0 && totals.every((n) => n === totals[0]), `${spellings}: ${totals}`);
  console.log(`${spellings[0]}: ${totals[0]} whiskies, however it is written`);
}

for (const bad of [
  '/v1/products', '/v1/products?type=vodka', '/v1/products?type=gin&foo=1', '/v1/products?type=gin&type=rum',
  '/v1/products?type=gin&store=nope', '/v1/products?type=gin&maxPrice=cheap', '/v1/products?type=gin&maxPrice=',
  '/v1/products?type=gin&limit=51', '/v1/products?type=gin&limit=0', '/v1/products?type=gin&offset=-1',
  '/v1/products?type=gin&newSince=2026-02-31', '/v1/products?type=gin&q=%26', '/v1/products?type=gin&sort=cheap',
  '/v1/products?type=gin&stock=out&priceDropSince=2026-12-01', '/v1/products?type=gin&soldOutSince=2026-12-01',
  '/v1/products/%E0%A4%A?type=gin',
]) {
  assert.equal((await get(bad)).status, 400, bad);
}
assert.equal((await get('/v1/products/nope?type=gin')).status, 404);
assert.equal((await get('/v1/nothing')).status, 404);
assert.match((await get('/v1/')).body.docs, /README\.md$/);
assert.equal((await get('/v1/stores')).body.stores.length, stores.size);

// A deploy between the two reads: one stale lookup recovers, a permanent mismatch is a clean 503.
const realNow = Date.now;
Date.now = () => realNow() + 3600_000;
staleLookups = 1;
assert.equal((await get('/v1/products?type=rum&limit=50&sort=price')).status, 200);
assert.equal(staleLookups, 0);
Date.now = () => realNow() + 7200_000;
staleLookups = 2;
console.error = () => {};
assert.equal((await get('/v1/products?type=rum&limit=50&sort=price')).status, 503);

// CPU with an empty isolate cache (each round is past the cache time) and with a warm one.
for (const type of ['gin', 'whisky']) {
  const route = `/v1/products?type=${type}&q=cask&maxPrice=200&sort=price&limit=50`;
  const cost = async (n, step) => {
    const ms = [];
    for (let i = 0; i < n; i++) {
      Date.now = () => realNow() + 1e8 + i * step;
      const before = process.cpuUsage();
      await get(route);
      const used = process.cpuUsage(before);
      ms.push((used.user + used.system) / 1000);
    }
    return ms.sort((a, b) => a - b)[n >> 1].toFixed(1);
  };
  console.log(`${type}: median CPU cold ${await cost(21, 3600_000)} ms, warm ${await cost(21, 0)} ms (this machine, incl. the test's own work)`);
}
console.log(`ok: ${compared} answers match`);
