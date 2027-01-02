// The drop watcher: reads store newsletters as they arrive, follows their links, and watches every linked bottle that the store did not have in stock.
// Between newsletters it looks for quiet drops: new bottles and restocks (quiet.ts).
// A bottle that comes in stock is handed to spirit-tracker's fast lane (handoff.ts). Everything seen is kept in D1: scripts/drop_report.mjs lists it,
// scripts/why_missed.mjs tells the story of one bottle. Design: spirit-tracker docs/handoffs/email-triggered-scrapes.md.
import { ALLOWED_ORIGIN } from '../constants';
import { withTimeout } from '../smtp';
import type { Env } from '../types';
import { handOff, note, scanAfterDrop, scanOnce, seenInStock } from './handoff';
import { LabelReader, type RawMail } from './imap';
import { Budget, follow, linkKey, type StoreFile } from './links';
import { look, type Look } from './look';
import { parseMail } from './mail';
import { askShop, fingerprint, handleOf, mayBeOurs, PER_ASK, readMemory } from './ours';
import { checkQuietShops, sweepOtherShops } from './quiet';

type MailRow = { uid_validity: number; uid: number; store: string; pending: string; products: string; elsewhere: string; stalls: number };
type WatchRow = { store: string; url: string; last: string; known: number; in_stock: number };
type Product = [key: string, ...entry: unknown[]];

/** Its own cron line, so that its CPU time and request limits are not shared with the scrape clock. Same minute as "* * * * *", but another string. */
export const DROPS_CRON = '*/1 * * * *';

const LABEL = 'newsletters';
const OPEN_MS = 50_000; // the next minute's run takes over
const REQUESTS = 44; // of the free plan's 50
const HANDOFF_REQUESTS = 4; // kept back from the looks
const LOOK_REQUESTS = 2;
const MAX_WATCHED_PER_MAIL = 40;
export const WATCH_MS = 6 * 3600_000;
const REFUSED_WAIT_MS = 5 * 60_000;
const MAX_STALLS = 5;
const MAX_GAP_MS = 150_000;
const PARALLEL = 5; // a Worker opens at most 6 connections at once, and the mailbox holds one

async function inParallel<T>(items: T[], work: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  const worker = async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item);
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));
}

/** Saves the mails before anything can go wrong with them: from here on a failure is retried from the row, never lost or repeated. */
async function keep(env: Env, uidValidity: number, mails: RawMail[]): Promise<void> {
  const now = Date.now();
  const scans: D1PreparedStatement[] = [];
  const statements = mails.map((m) => {
    const { store, subject, links } = parseMail(m.raw);
    // All pictures, no links: the store scan is all we can do.
    if (store !== null && links.length === 0) scans.push(scanOnce(env, store));
    const pending = store === null ? [] : links;
    return env.DB.prepare(
      'INSERT OR IGNORE INTO drop_mail (uid_validity, uid, store, subject, received_at, seen_at, done_at, link_count, pending, products) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind(uidValidity, m.uid, store ?? '', subject, m.receivedAt, now, pending.length === 0 ? now : null, links.length, JSON.stringify(pending), '[]');
  });
  statements.push(...scans, env.DB.prepare('UPDATE drop_mailbox SET last_uid = ? WHERE id = 1').bind(mails[mails.length - 1].uid));
  await env.DB.batch(statements);
}

/** Which of these pages the store's scraper would not save. Shopify only: the other shops do not say, so their pages are watched. */
async function rejected(env: Env, store: string, shelves: string[] | null, urls: string[], budget: Budget): Promise<string[]> {
  const shop = await env.DB.prepare('SELECT host, seen FROM drop_quiet WHERE store = ? AND shopify = 1').bind(store).first<{ host: string; seen: string }>();
  if (shop === null) return [];
  const seen = readMemory(shop.seen);
  const pages = urls.filter((u) => u.includes('/products/'));
  const out: string[] = [];
  for (let i = 0; i < pages.length && budget.left > LOOK_REQUESTS + HANDOFF_REQUESTS; i += PER_ASK) {
    const batch = pages.slice(i, i + PER_ASK);
    const answers = await askShop(shop.host, batch.map(handleOf), budget);
    for (const url of batch) {
      const a = answers.get(handleOf(url));
      if (a !== undefined && (!mayBeOurs(shelves, a) || seen[handleOf(url)]?.[2] === fingerprint(a))) out.push(url);
    }
  }
  return out;
}

async function followLinks(env: Env, mail: MailRow, budget: Budget): Promise<void> {
  const links: string[] = JSON.parse(mail.pending);
  const products: Product[] = JSON.parse(mail.products);
  const elsewhere: string[] = JSON.parse(mail.elsewhere);
  const found = new Map<string, { url: string; product: boolean }>();
  const watch: Array<{ url: string; known: number }> = [];
  const notes: D1PreparedStatement[] = [];
  const unwatched: string[] = [];
  let error: string | null = null;
  let giveUp = false;
  try {
    const res = await budget.fetch(`${ALLOWED_ORIGIN}/data/api/v1/lookup/store-${mail.store}.json`);
    giveUp = res.status === 404;
    if (!res.ok) throw new Error(`store-${mail.store}.json: HTTP ${res.status}`);
    const store = await res.json<StoreFile>();
    await inParallel(links, async (link) => {
      if (budget.left <= LOOK_REQUESTS + HANDOFF_REQUESTS) return;
      try {
        found.set(link, await follow(link, store, budget));
      } catch (e) {
        error = String(e);
      }
    });

    const known = new Set(products.map((p) => p[0]));
    let watched = products.filter((p) => p.length === 1 || p[1] === 0).length;
    const inMail: Array<{ url: string; key: string; entry: StoreFile['links'][string] | undefined }> = [];
    for (const link of links) {
      const end = found.get(link);
      if (end === undefined) continue;
      if (!end.product) {
        elsewhere.push(end.url);
        continue;
      }
      const { url } = end;
      if (known.has(linkKey(url))) continue;
      const key = linkKey(url);
      known.add(key);
      const entry = store.links[key];
      inMail.push({ url, key, entry });
    }

    const notOurs = new Set<string>();
    try {
      for (const url of await rejected(env, mail.store, store.shelves, inMail.filter((p) => p.entry === undefined).map((p) => p.url), budget)) notOurs.add(url);
    } catch (e) {
      error = String(e); // then they are watched
    }
    for (const { url, key, entry } of inMail) {
      if (notOurs.has(url)) {
        products.push([key, 'not ours']);
        notes.push(note(env, mail.store, 'not ours', JSON.stringify({ url, from: 'newsletter' })));
        continue;
      }
      products.push(entry === undefined ? [key] : [key, ...entry]);
      if (entry !== undefined && entry[0] !== 0) continue;
      if (++watched <= MAX_WATCHED_PER_MAIL) watch.push({ url, known: entry === undefined ? 0 : 1 });
      else unwatched.push(url);
    }
  } catch (e) {
    error = String(e);
  }

  const now = Date.now();
  const left = links.filter((l) => !found.has(l));
  const stalls = found.size > 0 ? 0 : mail.stalls + 1;
  const done = left.length === 0 || giveUp || stalls >= MAX_STALLS;
  await env.DB.batch([
    env.DB.prepare('UPDATE drop_mail SET pending = ?, products = ?, elsewhere = ?, stalls = ?, done_at = ?, error = ? WHERE uid_validity = ? AND uid = ?')
      .bind(JSON.stringify(left), JSON.stringify(products), JSON.stringify(elsewhere), stalls, done ? now : null, error, mail.uid_validity, mail.uid),
    ...watch.map(({ url, known }) =>
      env.DB.prepare('INSERT INTO drop_watch (store, url, added_at, until_at, known) VALUES (?, ?, ?, ?, ?) ON CONFLICT (store, url) DO UPDATE SET until_at = excluded.until_at, known = excluded.known')
        .bind(mail.store, url, now, now + WATCH_MS, known)),
    ...notes,
    ...(unwatched.length === 0 ? [] : [note(env, mail.store, 'not watched', unwatched.join(' '))]),
    ...(done && !giveUp ? [scanOnce(env, mail.store)] : []),
  ]);
}

async function lookAtWatched(env: Env, budget: Budget): Promise<void> {
  const now = Date.now();
  const { results } = await env.DB.prepare('SELECT store, url, last, known, in_stock FROM drop_watch WHERE until_at > ? AND retry_at <= ? AND checked_at < ? ORDER BY checked_at LIMIT ?')
    .bind(now, now, now - 30_000, Math.floor((budget.left - HANDOFF_REQUESTS) / LOOK_REQUESTS)).all<WatchRow>();
  const statements: D1PreparedStatement[] = [];
  await inParallel(results, async (row) => {
    let seen: string;
    let refused = false;
    let l: Look | null = null;
    try {
      l = await look(row.url, budget);
      refused = l.status === 429 || l.status === 403 || l.status >= 500;
      seen = JSON.stringify(l);
    } catch (e) {
      refused = true;
      seen = JSON.stringify({ status: 0, available: null, title: String(e) });
    }
    const gone = l !== null && (l.available === false || l.status === 404 || l.status === 410);
    const inStock = l !== null && l.available === true ? 1 : gone ? 0 : row.in_stock;
    statements.push(env.DB.prepare('UPDATE drop_watch SET checked_at = ?, retry_at = ?, last = ?, in_stock = ? WHERE store = ? AND url = ?')
      .bind(now, refused ? now + REFUSED_WAIT_MS : 0, seen, inStock, row.store, row.url));
    if (l !== null && inStock === 1 && row.in_stock === 0) {
      statements.push(seenInStock(env, row.store, row.url, l));
      if (row.known === 1) statements.push(scanAfterDrop(env, row.store, now + WATCH_MS));
      // At a Shopify shop the fast lane's answer decides about further scans (takeVerdict).
      else if (!row.url.includes('/products/')) statements.push(scanOnce(env, row.store));
    }
    if (seen !== row.last) statements.push(env.DB.prepare('INSERT OR REPLACE INTO drop_look (store, url, at, look) VALUES (?, ?, ?, ?)').bind(row.store, row.url, Date.now(), seen));
  });
  if (statements.length > 0) await env.DB.batch(statements);
}

async function work(env: Env, budget: Budget): Promise<void> {
  const { results } = await env.DB.prepare('SELECT uid_validity, uid, store, pending, products, elsewhere, stalls FROM drop_mail WHERE done_at IS NULL ORDER BY uid DESC LIMIT 3').all<MailRow>();
  for (const mail of results) if (budget.left > LOOK_REQUESTS + HANDOFF_REQUESTS) await followLinks(env, mail, budget);
  if (budget.left >= LOOK_REQUESTS + HANDOFF_REQUESTS) await lookAtWatched(env, budget);
  await handOff(env, budget);
}

/** Minutes in which nothing was watched are the first thing to rule out when a drop was missed. */
async function noteGap(env: Env): Promise<void> {
  const now = Date.now();
  const row = await env.DB.prepare('SELECT last_run_at FROM drop_mailbox WHERE id = 1').first<{ last_run_at: number }>();
  if (row === null) return;
  const gap = now - row.last_run_at;
  await env.DB.batch([
    env.DB.prepare('UPDATE drop_mailbox SET last_run_at = ? WHERE id = 1').bind(now),
    ...(row.last_run_at > 0 && gap > MAX_GAP_MS ? [note(env, '', 'gap', `${Math.round(gap / 1000)} s without a run, from ${new Date(row.last_run_at).toISOString()}`)] : []),
  ]);
}

export async function watchDrops(env: Env): Promise<void> {
  const deadline = Date.now() + OPEN_MS;
  const budget = new Budget(REQUESTS);
  await noteGap(env);
  const box = new LabelReader();
  let worked = false;
  try {
    const { uidValidity, lastUid } = await withTimeout(box.open(env.MAIL_USERNAME, env.MAIL_PASSWORD, LABEL), 20_000, 'IMAP open');
    const state = await env.DB.prepare('SELECT uid_validity, last_uid FROM drop_mailbox WHERE id = 1').first<{ uid_validity: number; last_uid: number }>();
    let from: number;
    if (state !== null && state.uid_validity === uidValidity) from = state.last_uid;
    else {
      // First run, or Gmail renumbered the label: start from now, don't replay old mail.
      from = lastUid;
      await env.DB.prepare('INSERT OR REPLACE INTO drop_mailbox (id, uid_validity, last_uid, last_run_at) VALUES (1, ?, ?, ?)').bind(uidValidity, from, Date.now()).run();
    }
    const readNew = async () => {
      const mails = await withTimeout(box.after(from, 3), 20_000, 'IMAP read');
      if (mails.length === 0) return;
      await keep(env, uidValidity, mails);
      from = mails[mails.length - 1].uid;
    };
    if (lastUid > from) await readNew();
    await work(env, budget);
    worked = true;
    await checkQuietShops(env, budget).catch((e) => note(env, '', 'quiet error', String(e)).run());
    await sweepOtherShops(env, budget).catch((e) => note(env, '', 'sweep error', String(e)).run());
    await handOff(env, budget);
    while (Date.now() < deadline - 2000 && (await box.idle(deadline))) {
      await readNew();
      await work(env, budget);
    }
  } catch (e) {
    await note(env, '', 'error', String(e)).run();
    // Gmail being down must not stop the watch on bottles we already know about.
    if (!worked) await work(env, budget);
    throw e;
  } finally {
    await box.close();
  }
}
