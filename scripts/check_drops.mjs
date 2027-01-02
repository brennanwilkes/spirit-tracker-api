// Runs the drop watcher (src/drops/) offline, against a fake Gmail, a local SQLite in place of D1, and fake shops.
//
//   node scripts/check_drops.mjs <newsletters.mbox> <site-dir>/data/api/v1        (Node 22.18+, for .ts imports)
//
// The .mbox is a Google Takeout export of the newsletters label. It is personal mail: keep it out of the repo.
// Build the site files in spirit-tracker with: node tools/build_public_api.mjs <site-dir> <db-dir>
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

const [mbox, siteDir] = process.argv.slice(2);
if (siteDir === undefined) throw new Error('usage: node scripts/check_drops.mjs <newsletters.mbox> <api-v1-dir>');

registerHooks({
  resolve: (spec, ctx, next) => {
    if (spec === 'cloudflare:sockets') return { url: 'data:text/javascript,export const connect = (...a) => globalThis.fakeConnect(...a);', shortCircuit: true };
    return next(/^\.\.?\/[\w/]+$/.test(spec) && ctx.parentURL?.endsWith('.ts') ? `${spec}.ts` : spec, ctx);
  },
});
const { parseMail, NEVER_OPEN, SOCIAL } = await import('../src/drops/mail.ts');
const { linkKey } = await import('../src/drops/links.ts');
const { watchDrops } = await import('../src/drops/watch.ts');
const { takeVerdict, fingerprint } = await import('../src/drops/ours.ts');

// ── The two copies of linkKey agree on every tracked product ──
const tracker = await import(path.resolve(import.meta.dirname, '../../spirit-tracker/tools/lib/store_links.mjs'));
const { items } = JSON.parse(fs.readFileSync(path.join(siteDir, '../../index.json'), 'utf8'));
for (const { url } of items) if (url) assert.equal(linkKey(url), tracker.linkKey(url));
console.log(`linkKey: same answer for ${items.length} listings`);

// ── Every exported mail parses ──
const mails = fs.readFileSync(mbox, 'latin1').split(/^From .*\r?\n/m).slice(1).map((m) => m.replace(/^>(>*From )/gm, '$1').replace(/\r?\n/g, '\r\n'));
let noLinks = 0;
let slowest = 0;
for (const raw of mails) {
  const t = performance.now();
  const m = parseMail(raw);
  slowest = Math.max(slowest, performance.now() - t);
  if (m.links.length === 0) noLinks++;
  for (const l of m.links) assert.doesNotMatch(l, NEVER_OPEN);
}
console.log(`mails: ${mails.length} parsed, ${noLinks} without links, slowest ${slowest.toFixed(1)} ms`);

// ── Fake Gmail, D1 and shops ──
const inbox = []; // { uid, raw }
let sessions = 0;
let gmailDown = false;
globalThis.fakeConnect = () => {
  if (gmailDown) return { readable: new ReadableStream({ start: (c) => c.close() }), writable: new WritableStream(), close: async () => {} };
  sessions++;
  let out;
  let idleTag = null;
  const say = (s) => {
    const bytes = Buffer.from(s, 'latin1');
    for (let i = 0; i < bytes.length; i += 1000) out.enqueue(new Uint8Array(bytes.subarray(i, i + 1000)));
  };
  const announce = () => { if (idleTag !== null) say(`* ${inbox.length} EXISTS\r\n`); };
  globalThis.announceMail = announce;
  const readable = new ReadableStream({ start: (c) => { out = c; say('* OK hello\r\n'); } });
  const writable = new WritableStream({
    write: (chunk) => {
      const line = new TextDecoder().decode(chunk).trim();
      if (line === 'DONE') { say(`${idleTag} OK idle done\r\n`); idleTag = null; return; }
      const [tag, ...rest] = line.split(' ');
      const cmd = rest.join(' ');
      const top = inbox.length === 0 ? 0 : inbox[inbox.length - 1].uid;
      if (cmd.startsWith('LOGIN')) say(`${tag} OK\r\n`);
      else if (cmd.startsWith('EXAMINE')) { assert.equal(cmd, 'EXAMINE "newsletters"'); say(`* OK [UIDVALIDITY 7] ok\r\n* OK [UIDNEXT ${top + 1}] next\r\n${tag} OK [READ-ONLY]\r\n`); }
      else if (cmd.startsWith('UID SEARCH')) {
        const from = Number(cmd.match(/UID (\d+):/)[1]);
        const hits = inbox.filter((m) => m.uid >= from || m.uid === top).map((m) => m.uid);
        say(`* SEARCH ${hits.join(' ')}\r\n${tag} OK\r\n`);
      } else if (cmd.startsWith('UID FETCH')) {
        const m = inbox.find((x) => x.uid === Number(cmd.split(' ')[2]));
        say(`* 1 FETCH (UID ${m.uid} INTERNALDATE "29-Dec-2026 17:18:00 +0000" BODY[]<0> {${m.raw.length}}\r\n${m.raw})\r\n${tag} OK\r\n`);
      } else if (cmd === 'IDLE') { idleTag = tag; say('+ idling\r\n'); }
      else throw new Error(`unexpected IMAP command: ${cmd}`);
    },
  });
  return { readable, writable, close: async () => {} };
};

const db = new DatabaseSync(':memory:');
for (const m of ['0002_drops', '0003_drop_handoff', '0004_drop_hot', '0005_drop_changed']) db.exec(fs.readFileSync(path.resolve(import.meta.dirname, `../migrations/${m}.sql`), 'utf8'));
const statement = (sql, args = []) => ({
  bind: (...a) => statement(sql, a),
  run: async () => { db.prepare(sql).run(...args); },
  all: async () => ({ results: db.prepare(sql).all(...args) }),
  first: async () => db.prepare(sql).get(...args) ?? null,
});
const env = { DB: { prepare: (sql) => statement(sql), batch: async (list) => { for (const s of list) await s.run(); } }, MAIL_USERNAME: 'u', MAIL_PASSWORD: 'p' };

let requests = 0;
let shopDown = false;
let inStock = false;
let notLive = false;
let githubDown = false;
const quietAsked = [];
const asks = []; // the products asked about, per request
const moved = new Map(); // handle -> the collection it is in now
const described = (handle, shelf) => ({ title: handle, productType: '', tags: [], descriptionHtml: 'x'.repeat(20_000), collections: { nodes: [{ handle: shelf }] } });
/** The shop's answer; what it is in depends on its handle only. */
const shopProduct = (handle) => {
  const p = quietShops.get('craftcellars.ca')?.find?.((x) => x.handle === handle);
  if (p === undefined) return null;
  return { ...described(handle, moved.get(handle) ?? (/wine|tignanello|moonshine|scotch-ale/.test(handle) ? 'not-read' : 'whisky')), title: p.title, availableForSale: p.availableForSale, priceRange: { minVariantPrice: { amount: '99.0' } } };
};
let shelves = ['whisky', 'rum', 'gin'];
const quietShops = new Map();
const started = []; // fast lane runs: { at, store, sightings, vpn }
const sweeps = [];
let quietLook = null;
let productDown = false;
let asksDown = false;
let productAsked = 0;
globalThis.fetch = async (url, init) => {
  requests++;
  const u = new URL(url);
  if (u.hostname === 'api.github.com') {
    if (u.pathname.endsWith('/hot_pages.yaml/dispatches')) {
      sweeps.push(JSON.parse(init.body).inputs.skip);
      return new Response(null, { status: 204 });
    }
    assert.match(u.pathname, /fast_lane\.yaml\/dispatches$/);
    if (githubDown) return new Response('no', { status: 500 });
    const { inputs } = JSON.parse(init.body);
    for (const v of Object.values(inputs)) assert.equal(typeof v, 'string');
    started.push({ at: Date.now(), ...inputs, sightings: JSON.parse(inputs.sightings) });
    return new Response(null, { status: 204 });
  }
  assert.doesNotMatch(url, NEVER_OPEN);
  assert.doesNotMatch(url, SOCIAL);
  if (u.pathname.endsWith('/stores.json') && quietLook !== null) return Response.json({ stores: [] }); // 110 stores to probe would hold up the one tested
  if (u.pathname.endsWith('/stores.json')) return new Response(fs.readFileSync(path.join(siteDir, 'stores.json')));
  if (u.pathname === '/products.json') {
    quietAsked.push(u.hostname);
    if (!quietShops.has(u.hostname)) return new Response('no', { status: 404 });
    const res = Response.json({ products: [] });
    Object.defineProperty(res, 'url', { value: `https://www.${u.hostname}/products.json` });
    return res;
  }
  if (u.pathname.endsWith('/graphql.json')) {
    assert.equal(init.headers['content-type'], 'application/json');
    const { query: asked0, variables } = JSON.parse(init.body);
    const { handle } = variables ?? {};
    const batch = [...asked0.matchAll(/p(\d+): product\(handle: "([^"]+)"\)/g)];
    if (batch.length > 0) {
      assert.ok(batch.length <= 7);
      asks.push(batch.map((m) => m[2]));
      if (asksDown) return Response.json({ errors: [{ message: 'busy' }] });
      return Response.json({ data: Object.fromEntries(batch.map((m) => [`p${m[1]}`, shopProduct(m[2])])) });
    }
    if (handle !== undefined) {
      productAsked++;
      if (productDown) return Response.json({ errors: [{ message: 'busy' }] });
      return Response.json({ data: { product: { id: 'gid://shopify/Product/7', handle, ...(shopProduct(handle) ?? described(handle, 'whisky')) } } });
    }
    assert.ok(u.hostname.startsWith('www.'), 'a redirect would turn the POST into a GET');
    quietAsked.push('query');
    const shop = quietShops.get(u.hostname.slice(4));
    if (shop === 'refuses') return new Response('no', { status: 429 });
    const count = Number(JSON.parse(init.body).query.match(/first: (\d+)/)[1]);
    return Response.json({ data: { products: { nodes: [...shop].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)).slice(0, count) } } });
  }
  if (quietLook !== null && u.pathname.endsWith('.js')) return quietLook(u);
  if (u.pathname.includes('/lookup/')) {
    const file = path.join(siteDir, 'lookup', path.basename(u.pathname));
    return fs.existsSync(file) ? Response.json({ ...JSON.parse(fs.readFileSync(file)), shelves }) : new Response(null, { status: 404 });
  }
  if (u.hostname === 'track.example') return new Response(null, { status: 302, headers: { location: decodeURIComponent(u.searchParams.get('to')) } });
  if (u.hostname === 'broken.example') return new Response(null, { status: 302, headers: { location: 'http://' } });
  if (shopDown) return new Response(null, { status: 429 });
  if (notLive && u.pathname.includes('springbank-12')) return new Response(null, { status: 404 });
  if (u.pathname.endsWith('.js')) return Response.json({ title: 'Springbank 12', available: inStock, price: 18999, published_at: 'x', id: 8381687038144, featured_image: '//cdn.example/a.png', type: u.pathname.includes('merlot') ? 'Red Wine' : 'Whisky', tags: [], description: null, variants: [{ sku: '127617' }] });
  if (u.pathname.endsWith('.json')) return Response.json({ product: { updated_at: 'x' } });
  return new Response('<title>Page</title>');
};

// One minute's run is 50 s of waiting: make its clock run SPEED times faster.
const SPEED = 250;
const realTimeout = globalThis.setTimeout;
const realNow = Date.now;
const t0 = realNow();
let skipped = 0;
globalThis.setTimeout = (f, ms, ...a) => realTimeout(f, ms / SPEED, ...a);
Date.now = () => t0 + skipped + (realNow() - t0) * SPEED;
const minute = async (ms = 60_000) => { requests = 0; await watchDrops(env); assert.ok(requests <= 44, `${requests} requests in one run`); skipped += ms; };
const mailRow = (uid) => db.prepare('SELECT * FROM drop_mail WHERE uid = ?').get(uid);
const tracked = (to) => `https://track.example/c?to=${encodeURIComponent(to)}`;
const newsletter = (store, links) =>
  `To: spirit+${store}@codexwilkes.com\r\nSubject: =?utf-8?q?Limited_Release?=\r\nContent-Type: text/html\r\n\r\n${links.map((l) => `<a href="${l}">Shop</a>`).join('')}<a href="https://track.example/x">Unsubscribe</a>`;

inbox.push({ uid: 5, raw: newsletter('craftcellars', ['https://craftcellars.ca/products/old']) });
await minute();
assert.equal(mailRow(5), undefined, 'the first run must not replay old mail');

const craft = JSON.parse(fs.readFileSync(path.join(siteDir, 'lookup/store-craftcellars.json'), 'utf8'));
const live = Object.entries(craft.links).find(([, e]) => e[0] === 1)[0].replace('/product/', '/products/');
const NEW = 'https://craftcellars.ca/products/brand-new-bottle';
const running = minute();
await new Promise((r) => realTimeout(r, 100));
inbox.push({ uid: 6, raw: newsletter('craftcellars', [tracked(`https://craftcellars.ca${live}?utm=1`), tracked(NEW), 'https://craftcellars.ca/collections/whisky', tracked('https://x.example/unsubscribe'), tracked('https://www.instagram.com/shop/')]) });
globalThis.announceMail();
await running;
let row = mailRow(6);
assert.ok(row.done_at !== null && row.seen_at - row.received_at !== 0);
assert.equal(row.subject, 'Limited Release');
assert.deepEqual(JSON.parse(row.products).map((p) => p.length), [5, 1]);
assert.deepEqual(db.prepare('SELECT url FROM drop_watch').all().map((r) => r.url), [NEW], 'only the bottle not in stock is watched');
console.log('new mail during IDLE: read, followed and watched in the same run');

inStock = true;
await minute();
await minute();
const looks = db.prepare('SELECT look FROM drop_look ORDER BY at').all().map((r) => JSON.parse(r.look).available);
assert.deepEqual(looks, [false, true], 'one row per change');

shopDown = true;
await minute();
const refused = db.prepare('SELECT * FROM drop_watch').get();
assert.ok(refused.retry_at > refused.checked_at);
inbox.push({ uid: 7, raw: newsletter('craftcellars', ['https://craftcellars.ca/_t/c/abc']) });
await minute();
assert.equal(mailRow(7).done_at, null, 'a refused link stays pending');
shopDown = false;
await minute();
assert.ok(mailRow(7).done_at !== null);
console.log('shop refusing us: waits, then finishes the mail');

const many = Array.from({ length: 100 }, (_, i) => tracked(`https://craftcellars.ca/products/unknown-${i}`));
inbox.push({ uid: 8, raw: newsletter('craftcellars', many) }, { uid: 9, raw: newsletter('nosuchstore', [NEW]) }, { uid: 10, raw: 'To: someone@example.com\r\nSubject: hi\r\n\r\nhttps://a.example/' });
let runs = 0;
while (mailRow(8)?.done_at == null) { await minute(); assert.ok(++runs < 10); }
assert.equal(JSON.parse(mailRow(8).products).length, 100);
assert.equal(db.prepare("SELECT count(*) n FROM drop_watch WHERE url LIKE '%unknown-%'").get().n, 40);
assert.match(mailRow(9).error, /404/);
assert.equal(mailRow(10).store, '');
console.log(`100-link mail: finished in ${runs} runs, 40 pages watched`);

// ── The benchmark: Springbank 12 CS at Craft Cellars, 2026-12-29 ──
// Linked in the mail, its page a 404 for 63 more minutes, then on sale for about 3.
const SB12 = 'https://craftcellars.ca/products/springbank-12-year-old-cask-strength-copy';
notLive = true;
db.exec('UPDATE drop_watch SET until_at = 0; DELETE FROM drop_scan; DELETE FROM drop_handoff');
started.length = 0;
inbox.push({ uid: 11, raw: newsletter('craftcellars', ['https://', 'https://broken.example/x', tracked(SB12)]) });
await minute();
assert.ok(mailRow(11).done_at !== null && mailRow(11).error === null, 'malformed links must not hold up the mail');
const sb12 = () => db.prepare('SELECT at, look FROM drop_look WHERE url = ? ORDER BY at').all(SB12).map((r) => ({ at: r.at, ...JSON.parse(r.look) }));
assert.deepEqual(started.map((s) => [s.store, s.sightings.length]), [['craftcellars', 0]], 'every newsletter gets one store scan');
for (let m = 0; m < 15; m++) await minute(4 * 60_000);
assert.equal(started.length, 1);
assert.deepEqual(sb12().map((l) => l.status), [404]);
const live12 = Date.now();
notLive = false;
inStock = true;
githubDown = true;
await minute();
assert.equal(started.length, 1);
githubDown = false;
gmailDown = true;
await assert.rejects(minute());
skipped += 60_000;
gmailDown = false;
assert.equal(started.length, 2, 'retried although GitHub refused once and Gmail is down');
await minute();
inStock = false;
await minute();
assert.equal(started.length, 2, 'one hand-off per arrival');
await takeVerdict(env, { store: 'craftcellars', kept: [SB12], notKept: [] });
const [bottle] = started[1].sightings;
assert.deepEqual([bottle.url, bottle.price, bottle.sku, bottle.product.handle], [SB12, '189.99', '127617', 'springbank-12-year-old-cask-strength-copy']);
assert.ok(Date.parse(bottle.at) - live12 <= 120_000, 'the time it was seen, not the time it was sent');
const seen12 = sb12();
assert.deepEqual(seen12.map((l) => l.available), [null, true, false]);
const wait = Math.round((seen12[1].at - live12) / 1000);
assert.ok(wait <= 120, `seen ${wait} s after going on sale`);
console.log(`Springbank 12 benchmark: seen in stock ${wait} s after going on sale, and its sell-out recorded`);
const { dropStory } = await import('./lib_drop_story.mjs');
const story = dropStory((q) => db.prepare(q).all(), 'springbank-12', 0);
assert.match(story.verdict, /handed to the fast lane/);
for (const part of [/mail read/, /watching/, /HTTP 404/, /IN STOCK/, /refused: .*500/, /error: .*closed/, /fast lane started/, /not in stock/]) assert.ok(story.events.some((e) => part.test(e.line)), String(part));
console.log(story.events.slice(-9).map((e) => `  ${new Date(e.at).toISOString().slice(11, 19)}  ${e.line}`).join('\n'));

for (let m = 0; m < 24; m++) await minute(5 * 60_000);
const scans = started.slice(2);
assert.ok(scans.length >= 7 && scans.length <= 9 && scans.every((s) => s.sightings.length === 0), `${scans.length} scans in two hours`);
console.log(`after the drop: ${scans.length} store scans in two hours`);

db.prepare('UPDATE drop_mailbox SET last_run_at = last_run_at - 600000').run();
await minute();
assert.match(db.prepare("SELECT detail FROM drop_log WHERE what = 'gap' ORDER BY id DESC").get().detail, /without a run/);

// ── Quiet drops: one question per shop, "what changed"; only bottles that our data does not have in stock start the fast lane ──
const site = (n) => JSON.parse(fs.readFileSync(path.join(siteDir, 'lookup', 'store-craftcellars.json'))).links[n];
const allLinks = Object.entries(JSON.parse(fs.readFileSync(path.join(siteDir, 'lookup', 'store-craftcellars.json'))).links).filter(([k]) => k.startsWith('/product/'));
const handleOf = (state) => allLinks.find(([, e]) => e[0] === state)[0].slice('/product/'.length);
const [onShelf, gone] = [handleOf(1), handleOf(0)];
assert.ok(site(`/product/${onShelf}`)[0] === 1 && site(`/product/${gone}`)[0] === 0);
const shop = [];
const change = (handle, availableForSale, more = {}) => {
  const i = shop.findIndex((p) => p.handle === handle);
  if (i >= 0) shop.splice(i, 1);
  shop.push({ handle, title: handle, productType: '129948', availableForSale, updatedAt: new Date(Date.now()).toISOString(), publishedAt: '2025-01-01T00:00:00Z', ...more });
};
const savedLook = (u) => {
  const handle = u.pathname.split('/').pop().replace('.js', '');
  const p = shop.find((x) => x.handle === handle);
  return Response.json({ title: p.title, available: p.availableForSale, price: 9900, published_at: 'x', id: 7, featured_image: null, type: p.productType, tags: [/wine|tignanello/.test(handle) ? 'Red Wine' : 'Scotch Whisky'], description: null, variants: [{ sku: '55' }] });
};
quietLook = savedLook;
const quietLog = () => db.prepare("SELECT what FROM drop_log WHERE what IN ('new page', 'new bottle', 'restock', 'quiet start', 'quiet error', 'quiet overflow') ORDER BY id").all().map((r) => r.what);
const minutes = async (n, each = 1) => { for (let m = 0; m < n; m++) await minute(each * 60_000); };
quietShops.set('craftcellars.ca', shop);
change(onShelf, true);
skipped += ((10 - new Date(Date.now()).getUTCMinutes() + 60) % 60) * 60_000; // at :07 it looks for new stores
db.exec("DELETE FROM drop_quiet; INSERT INTO drop_quiet (store) VALUES ('craftcellars'), ('kwm'); DELETE FROM drop_log; DELETE FROM drop_scan; UPDATE drop_watch SET until_at = 0");
quietAsked.length = 0;
asks.length = 0;
const beforeQuiet = started.length;
await minutes(3);
assert.equal(started.length, beforeQuiet, 'the first answer is where it starts from');
assert.equal(quietAsked.filter((h) => h === 'query').length, 1);
assert.equal(quietAsked.length, 3, 'each store is probed once');
change(onShelf, true); // an ordinary sale
change('tignanello-2022', true);
change(gone, true);
change('springbank-99', true, { publishedAt: new Date(Date.now()).toISOString() });
await minutes(3, 4);
assert.deepEqual(asks.map((a) => [...a].sort()), [['springbank-99', gone, 'tignanello-2022'].sort()], 'one request for all three; an ordinary sale is not asked about');
assert.deepEqual(started.slice(beforeQuiet).flatMap((r) => r.sightings.map((x) => [x.url, x.price])).sort(), [[`https://www.craftcellars.ca/products/${gone}`, '99.00'], ['https://www.craftcellars.ca/products/springbank-99', '99.00']].sort());
assert.equal(started.length, beforeQuiet + 1, 'both in one run');
assert.deepEqual(quietLog().sort(), ['new bottle', 'quiet start', 'restock']);
// Products whose names sound like ours (the emails of 2027-01-01) never leave the Worker, however often the shop edits them.
const sentSince = (n) => started.slice(n).flatMap((r) => r.sightings.map((x) => x.url.split('/').pop()));
const notOurs = () => db.prepare("SELECT count(*) n FROM drop_log WHERE what = 'not ours'").get().n;
let n = started.length;
for (let k = 0; k < 3; k++) {
  for (const h of ['ole-smoky-strawberry-moonshine-50ml', 'a-wee-angry-scotch-ale', 'tignanello-2022']) change(h, true);
  change(gone, true);
  await minutes(3, 4);
}
assert.deepEqual(sentSince(n), [], 'in no collection the scraper reads');
assert.equal(notOurs(), 3, 'one line each, not one per edit');
moved.set('tignanello-2022', 'whisky');
change('tignanello-2022', true);
await minutes(3, 4);
assert.deepEqual(sentSince(n), ['tignanello-2022'], 'moved to a collection we read: sent at once');

// A scraper that goes through the whole shop: only the job can tell, and its no holds until the product changes.
shelves = null;
n = started.length;
change('wine-of-the-week', true);
await minutes(3, 4);
assert.deepEqual(sentSince(n), ['wine-of-the-week']);
const wineUrl = started.at(-1).sightings[0].url;
await minutes(13, 5);
change('wine-of-the-week', true);
await minutes(3, 4);
assert.deepEqual(sentSince(n), ['wine-of-the-week', 'wine-of-the-week'], 'a job that never answered is no answer');
await takeVerdict(env, { store: 'craftcellars', kept: [], notKept: [wineUrl] });
await minutes(13, 5);
change('wine-of-the-week', true);
await minutes(3, 4);
assert.equal(sentSince(n).length, 2, 'rejected and unchanged');
moved.set('wine-of-the-week', 'whisky');
change('wine-of-the-week', true);
await minutes(3, 4);
assert.equal(sentSince(n).length, 3, 'rejected, then changed: asked again');
shelves = ['whisky', 'rum', 'gin'];
n = started.length;
change(gone, true);
await minutes(3, 4);
assert.deepEqual(sentSince(n), [gone], 'a restock of a bottle we know');
assert.equal(started.at(-1).sightings[0].product.collections.nodes[0].handle, 'whisky');
assert.equal(started.at(-1).sightings[0].product.descriptionHtml.length, 10_000);
assert.equal(fingerprint(started.at(-1).sightings[0].product), fingerprint(shopProduct(gone)), 'the job and the Worker mean the same product');

// A newsletter's wine is never watched; a page that is not live yet is.
db.exec("DELETE FROM drop_watch");
change('wine-by-mail', true);
change('ardbeg-by-mail', false);
quietLook = null;
inbox.push({ uid: 20, raw: newsletter('craftcellars', ['wine-by-mail', 'ardbeg-by-mail', 'not-live-yet'].map((h) => `https://craftcellars.ca/products/${h}`)) });
await minute();
assert.deepEqual(db.prepare('SELECT url FROM drop_watch ORDER BY url').all().map((r) => r.url.split('/').pop()).filter((h) => h !== 'wine-by-mail'), ['ardbeg-by-mail', 'not-live-yet']);
assert.ok(!db.prepare('SELECT url FROM drop_watch').all().some((r) => /wine-by-mail/.test(r.url)));
quietLook = savedLook;
db.exec("DELETE FROM drop_scan; UPDATE drop_watch SET until_at = 0");
await minutes(3, 4);

asksDown = true;
n = started.length;
change('ardbeg-97', true);
await minutes(3, 4);
assert.equal(started.length, n);
asksDown = false;
await minutes(4, 4);
assert.deepEqual(sentSince(n), ['ardbeg-97'], 'a shop that failed once is asked again ten minutes later');

productDown = true;
n = started.length;
change('ardbeg-99', true);
await minutes(12, 1);
assert.equal(started.length, n + 1, 'waits for the product data, then goes without it');
assert.equal(started.at(-1).sightings[0].product, undefined);
productDown = false;
const asked = productAsked;
githubDown = true;
change('ardbeg-98', true);
await minutes(12, 1);
githubDown = false;
await minutes(2);
assert.equal(started.at(-1).sightings[0].product.handle, 'ardbeg-98');
assert.equal(productAsked, asked + 1, 'the product data is asked for once');
const beforeHazel = started.length;

change('hazelburn-99', false, { publishedAt: new Date(Date.now()).toISOString() });
await minutes(3, 4);
assert.equal(started.length, beforeHazel);
assert.equal(quietLog().at(-1), 'new page');
change('hazelburn-99', true, { publishedAt: new Date(Date.now()).toISOString() });
await minutes(2);
assert.deepEqual(started.slice(beforeHazel).flatMap((r) => r.sightings.map((x) => x.url)), ['https://www.craftcellars.ca/products/hazelburn-99'], 'handed over the minute it goes on sale');
assert.ok(dropStory((q) => db.prepare(q).all(), 'hazelburn-99', 0).events.some((e) => /new page/.test(e.line)));
db.exec('DELETE FROM drop_scan; UPDATE drop_watch SET until_at = 0');
console.log('quiet drops: restock, new bottle and page before its drop all start the fast lane; sales and wine do not');

const before = started.length;
for (let n = 0; n < 120; n++) change(`wine-${n}`, false);
change('wine-0', false);
for (const n of [1, 2, 3, 4, 5, 6, 7]) change(`bulk-${n}`, true);
for (let n = 20; n < 120; n++) change(`wine-${n}`, false);
await minutes(8, 5);
assert.deepEqual(started.slice(before).flatMap((r) => r.sightings.map((x) => x.url.split('/').pop())).sort(), [1, 2, 3, 4, 5, 6, 7].map((n) => `bulk-${n}`), 'found under a bulk update, 5 looks at a time');
quietAsked.length = 0;
quietShops.set('craftcellars.ca', 'refuses');
await minutes(60);
assert.equal(quietAsked.filter((h) => h === 'query').length, 1, 'a shop that refuses is left alone for two hours');
assert.equal(quietLog().at(-1), 'quiet error');
assert.ok(sweeps.length >= 3 && sweeps.every((s) => s === 'craftcellars'), `${sweeps.length} sweeps`);
assert.equal(db.prepare("SELECT count(*) n FROM drop_log WHERE what = 'sweep error'").get().n, 0);
console.log('quiet drops: bulk updates read in full, refusals respected, the other shops swept');
console.log('ok');
process.exit(0);
