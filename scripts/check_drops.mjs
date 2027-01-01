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
const { kindOf } = await import('../src/drops/handoff.ts');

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
for (const m of ['0002_drops', '0003_drop_handoff', '0004_drop_hot']) db.exec(fs.readFileSync(path.resolve(import.meta.dirname, `../migrations/${m}.sql`), 'utf8'));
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
const quietShops = new Map();
const started = []; // fast lane runs: { at, store, sightings, vpn }
let hotList = [];
const sweeps = [];
let hotLook = null;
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
  if (u.pathname.endsWith('/stores.json')) return new Response(fs.readFileSync(path.join(siteDir, 'stores.json')));
  if (u.pathname === '/products.json') {
    quietAsked.push(u.hostname);
    if (!quietShops.has(u.hostname)) return new Response('no', { status: 404 });
    return Response.json({ products: quietShops.get(u.hostname) });
  }
  if (u.pathname.endsWith('/lookup/hot.json')) return Response.json({ pages: hotList });
  if (hotLook !== null && u.pathname.endsWith('.js')) return hotLook(u);
  if (u.pathname.includes('/lookup/')) {
    const file = path.join(siteDir, 'lookup', path.basename(u.pathname));
    return fs.existsSync(file) ? new Response(fs.readFileSync(file)) : new Response(null, { status: 404 });
  }
  if (u.hostname === 'track.example') return new Response(null, { status: 302, headers: { location: decodeURIComponent(u.searchParams.get('to')) } });
  if (u.hostname === 'broken.example') return new Response(null, { status: 302, headers: { location: 'http://' } });
  if (shopDown) return new Response(null, { status: 429 });
  if (notLive && u.pathname.includes('springbank-12')) return new Response(null, { status: 404 });
  if (u.pathname.endsWith('.js')) return Response.json({ title: 'Springbank 12', available: inStock, price: 18999, published_at: 'x', id: 8381687038144, featured_image: '//cdn.example/a.png', type: u.pathname.includes('merlot') ? 'Red Wine' : 'Whisky', tags: [], description: null, variants: [{ sku: '127617' }] });
  if (u.pathname.endsWith('.json')) return Response.json({ product: { updated_at: 'x' } });
  return new Response('<title>Page</title>');
};

// One minute's run is 50 s of waiting: make its clock run 100 times faster.
const realTimeout = globalThis.setTimeout;
const realNow = Date.now;
const t0 = realNow();
let skipped = 0;
globalThis.setTimeout = (f, ms, ...a) => realTimeout(f, ms / 100, ...a);
Date.now = () => t0 + skipped + (realNow() - t0) * 100;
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
for (const [want, title, about] of [
  ['other', 'G4 Reposado Madera Tequila', " | 750ml, Reposado, Tequila | aged in vintage Jack Daniel's whiskey barrels"],
  ['other', 'Hennessy VS Cognac 1.75L', ' | Cognac, Hennessy, Spirits, Spirits35 | Matured in new oak barrels'],
  ['other', 'Patron Gran Platinum', 'Tequila | Gift-boxed-spirits, weekly-flyer | an ultra-premium tequila'],
  ['spirit', 'Springbank 12 Year Old Cask Strength 2025', ' | Campbeltown, Scotch Whisky, Single Malt | rum casks'],
  ['spirit', 'Kilchoman Tequila Cask', ' |  | Islay single malt'],
  ['spirit', 'Longrow Red', 'Spirits |  | finished in wine casks'],
  ['unknown', 'Arran Amarone Wine Cask', ' |  | '],
  ['unknown', 'Mystery Bottle', ' |  | '],
]) assert.equal(kindOf({ status: 200, available: true, title, about }), want, title);

// Linked in the mail, its page a 404 for 63 more minutes, then on sale for about 3.
const SB12 = 'https://craftcellars.ca/products/springbank-12-year-old-cask-strength-copy';
notLive = true;
db.exec('UPDATE drop_watch SET until_at = 0; DELETE FROM drop_scan; DELETE FROM drop_handoff');
started.length = 0;
inbox.push({ uid: 11, raw: newsletter('craftcellars', ['https://', 'https://broken.example/x', tracked(SB12), 'https://craftcellars.ca/products/merlot']) });
await minute();
assert.ok(mailRow(11).done_at !== null && mailRow(11).error === null, 'malformed links must not hold up the mail');
const sb12 = () => db.prepare('SELECT at, look FROM drop_look WHERE url = ? ORDER BY at').all(SB12).map((r) => ({ at: r.at, ...JSON.parse(r.look) }));
assert.deepEqual(started.map((s) => [s.store, s.sightings.length]), [['craftcellars', 0]], 'every newsletter gets one store scan');
assert.equal(db.prepare("SELECT until_at FROM drop_watch WHERE url LIKE '%merlot'").get().until_at, 0, 'wine is not watched');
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
const [bottle] = started[1].sightings;
assert.deepEqual([bottle.url, bottle.price, bottle.sku, bottle.id, bottle.image], [SB12, '189.99', '127617', 8381687038144, 'https://cdn.example/a.png']);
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

// ── Quiet drops: finds the Shopify shops by itself, logs a new page and a restock, asks nobody else again ──
const listed = (handle, available, type = 'Whisky') => ({ handle, title: handle, published_at: '2027-01-01T00:00:00Z', product_type: type, tags: [], variants: [{ available, price: '99.00' }] });
quietShops.set('craftcellars.ca', [listed('a', true), listed('b', false)]);
db.exec("DELETE FROM drop_quiet; INSERT INTO drop_quiet (store) VALUES ('craftcellars'), ('kwm'); DELETE FROM drop_log; DELETE FROM drop_scan; UPDATE drop_watch SET until_at = 0");
quietAsked.length = 0;
await minute();
assert.equal(quietAsked.length, 2);
quietShops.set('craftcellars.ca', [listed('c', false), listed('merlot', true, 'Red Wine'), listed('a', true), listed('b', true)]);
for (let m = 0; m < 12; m++) await minute();
assert.equal(quietAsked.filter((h) => h !== 'craftcellars.ca').length, 1, 'a shop that is not on Shopify is left alone');
assert.ok(quietAsked.length >= 3 && quietAsked.length <= 4, 'about every 10 minutes');
assert.deepEqual(db.prepare("SELECT what FROM drop_log WHERE what IN ('new page', 'restock') ORDER BY id").all().map((r) => r.what), ['new page', 'restock']);
console.log('quiet drops: new page and restock logged, wine ignored');

// ── Hot pages: the list comes from the site build, changes are logged, nothing is started ──
const page = (n) => `https://craftcellars.ca/products/hot-${n}`;
hotList = [['kwm', 'https://kwm.example/p/1', 'not on Shopify', 9], ...Array.from({ length: 120 }, (_, n) => ['craftcellars', page(n), `Hot ${n}`, 8 - n / 100])];
const onSale = new Set();
let refusing = false;
const asked = [];
hotLook = (u) => {
  asked.push(u.pathname);
  if (refusing) return new Response('no', { status: 429 });
  return Response.json({ title: 'x', available: onSale.has(u.pathname.match(/hot-(\d+)/)?.[1]), price: 9900, published_at: 'x', id: 1, featured_image: null, type: 'Whisky', tags: [], description: null, variants: [{ sku: '1' }] });
};
const hotLog = () => db.prepare("SELECT what, detail FROM drop_log WHERE what LIKE 'hot %' ORDER BY id").all().map((l) => [l.what, l.detail.startsWith('{') ? JSON.parse(l.detail).name : l.detail]);
const startedBefore = started.length;
skipped += ((37 - new Date(Date.now()).getUTCMinutes() + 60) % 60) * 60_000;
await minute();
assert.equal(db.prepare('SELECT count(*) n FROM drop_hot').get().n, 100, 'the best 100, Shopify shops only');
for (let m = 0; m < 12; m++) await minute();
assert.equal(new Set(asked).size, 100, 'every page looked at');
assert.ok(asked.length <= 140, `${asked.length} looks in 13 minutes`);
assert.deepEqual(hotLog(), [], 'a page that is still sold out is not news');
onSale.add('3');
for (let m = 0; m < 12; m++) await minute();
onSale.delete('3');
for (let m = 0; m < 12; m++) await minute();
assert.deepEqual(hotLog(), [['hot restock', 'Hot 3'], ['hot sold out', 'Hot 3']]);
assert.equal(started.length, startedBefore, 'log-only');
assert.ok(dropStory((q) => db.prepare(q).all(), 'hot-3', 0).events.some((e) => /hot restock/.test(e.line)));
refusing = true;
asked.length = 0;
for (let m = 0; m < 5; m++) await minute();
assert.ok(asked.length <= 10, 'a shop that refuses is left alone');
assert.equal(hotLog().filter(([w]) => w === 'hot refused').length, 1);
refusing = false;
hotList = hotList.slice(0, 11);
for (let m = 0; m < 65; m++) await minute();
assert.equal(db.prepare('SELECT count(*) n FROM drop_hot').get().n, 10, 'pages leave with the list');
assert.equal(db.prepare("SELECT count(*) n FROM drop_log WHERE what = 'hot error'").get().n, 0);
assert.ok(sweeps.length >= 6 && sweeps.length <= 9 && sweeps.every((s) => s === 'craftcellars'), `${sweeps.length} sweeps in about two hours`);
console.log('hot pages: list follows the site, restock and sell-out logged, refusals respected, no run started');
console.log('ok');
process.exit(0);
