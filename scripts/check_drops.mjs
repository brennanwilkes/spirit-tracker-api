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
globalThis.fakeConnect = () => {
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
db.exec(fs.readFileSync(path.resolve(import.meta.dirname, '../migrations/0002_drops.sql'), 'utf8'));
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
globalThis.fetch = async (url) => {
  requests++;
  const u = new URL(url);
  assert.doesNotMatch(url, NEVER_OPEN);
  assert.doesNotMatch(url, SOCIAL);
  if (u.pathname.includes('/lookup/')) {
    const file = path.join(siteDir, 'lookup', path.basename(u.pathname));
    return fs.existsSync(file) ? new Response(fs.readFileSync(file)) : new Response(null, { status: 404 });
  }
  if (u.hostname === 'track.example') return new Response(null, { status: 302, headers: { location: decodeURIComponent(u.searchParams.get('to')) } });
  if (shopDown) return new Response(null, { status: 429 });
  if (u.pathname.endsWith('.js')) return Response.json({ title: 'Springbank 12', available: inStock, price: 18999, published_at: 'x', type: '', tags: [], description: null, variants: [{ sku: '127617' }] });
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
const minute = async () => { requests = 0; await watchDrops(env); assert.ok(requests <= 44, `${requests} requests in one run`); skipped += 60_000; };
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
assert.equal(db.prepare("SELECT count(*) n FROM drop_watch WHERE url LIKE '%unknown-%'").get().n, 15);
assert.match(mailRow(9).error, /404/);
assert.equal(mailRow(10).store, '');
console.log(`100-link mail: finished in ${runs} runs, 15 pages watched`);
console.log('ok');
process.exit(0);
