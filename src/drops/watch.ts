// The drop watcher: reads store newsletters as they arrive, follows their links, and watches every linked bottle that the store did not have in stock.
// LOG-ONLY for now: it writes what it saw to D1 (migrations/0002_drops.sql; scripts/drop_report.mjs prints it) and sends, scrapes and commits nothing.
// Design and next steps: spirit-tracker docs/handoffs/email-triggered-scrapes.md.
import { ALLOWED_ORIGIN } from '../constants';
import { withTimeout } from '../smtp';
import type { Env } from '../types';
import { LabelReader, type RawMail } from './imap';
import { Budget, follow, linkKey, type StoreFile } from './links';
import { look } from './look';
import { parseMail } from './mail';

type MailRow = { uid_validity: number; uid: number; store: string; pending: string; products: string; stalls: number };
type WatchRow = { store: string; url: string; last: string };
type Product = [key: string, ...entry: unknown[]];

/** Its own cron line, so that its CPU time and request limits are not shared with the scrape clock. Same minute as "* * * * *", but another string. */
export const DROPS_CRON = '*/1 * * * *';

const LABEL = 'newsletters';
const OPEN_MS = 50_000; // the next minute's run takes over
const REQUESTS = 44; // of the free plan's 50
const LOOK_REQUESTS = 2;
const MAX_WATCHED_PER_MAIL = 15;
const WATCH_MS = 6 * 3600_000;
const REFUSED_WAIT_MS = 5 * 60_000;
const MAX_STALLS = 5;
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
  const statements = mails.map((m) => {
    const { store, subject, links } = parseMail(m.raw);
    const pending = store === null ? [] : links;
    return env.DB.prepare(
      'INSERT OR IGNORE INTO drop_mail (uid_validity, uid, store, subject, received_at, seen_at, done_at, link_count, pending, products) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind(uidValidity, m.uid, store ?? '', subject, m.receivedAt, now, pending.length === 0 ? now : null, links.length, JSON.stringify(pending), '[]');
  });
  statements.push(env.DB.prepare('UPDATE drop_mailbox SET last_uid = ? WHERE id = 1').bind(mails[mails.length - 1].uid));
  await env.DB.batch(statements);
}

async function followLinks(env: Env, mail: MailRow, budget: Budget): Promise<void> {
  const links: string[] = JSON.parse(mail.pending);
  const products: Product[] = JSON.parse(mail.products);
  const found = new Map<string, string | null>();
  const watch: string[] = [];
  let error: string | null = null;
  let giveUp = false;
  try {
    const res = await budget.fetch(`${ALLOWED_ORIGIN}/data/api/v1/lookup/store-${mail.store}.json`);
    giveUp = res.status === 404;
    if (!res.ok) throw new Error(`store-${mail.store}.json: HTTP ${res.status}`);
    const store = await res.json<StoreFile>();
    await inParallel(links, async (link) => {
      if (budget.left <= LOOK_REQUESTS) return;
      try {
        found.set(link, await follow(link, store, budget));
      } catch (e) {
        error = String(e);
      }
    });

    const known = new Set(products.map((p) => p[0]));
    let watched = products.filter((p) => p.length === 1 || p[1] === 0).length;
    for (const link of links) {
      const url = found.get(link);
      if (url === undefined || url === null || known.has(linkKey(url))) continue;
      const key = linkKey(url);
      known.add(key);
      const entry = store.links[key];
      products.push(entry === undefined ? [key] : [key, ...entry]);
      if (entry !== undefined && entry[0] !== 0) continue;
      if (++watched <= MAX_WATCHED_PER_MAIL) watch.push(url);
    }
  } catch (e) {
    error = String(e);
  }

  const now = Date.now();
  const left = links.filter((l) => !found.has(l));
  const stalls = found.size > 0 ? 0 : mail.stalls + 1;
  const done = left.length === 0 || giveUp || stalls >= MAX_STALLS;
  await env.DB.batch([
    env.DB.prepare('UPDATE drop_mail SET pending = ?, products = ?, stalls = ?, done_at = ?, error = ? WHERE uid_validity = ? AND uid = ?')
      .bind(JSON.stringify(left), JSON.stringify(products), stalls, done ? now : null, error, mail.uid_validity, mail.uid),
    ...watch.map((url) =>
      env.DB.prepare('INSERT INTO drop_watch (store, url, added_at, until_at) VALUES (?, ?, ?, ?) ON CONFLICT (store, url) DO UPDATE SET until_at = excluded.until_at')
        .bind(mail.store, url, now, now + WATCH_MS)),
  ]);
}

async function lookAtWatched(env: Env, budget: Budget): Promise<void> {
  const now = Date.now();
  const { results } = await env.DB.prepare('SELECT store, url, last FROM drop_watch WHERE until_at > ? AND retry_at <= ? AND checked_at < ? ORDER BY checked_at LIMIT ?')
    .bind(now, now, now - 30_000, Math.floor(budget.left / LOOK_REQUESTS)).all<WatchRow>();
  const statements: D1PreparedStatement[] = [];
  await inParallel(results, async (row) => {
    let seen: string;
    let refused = false;
    try {
      const l = await look(row.url, budget);
      refused = l.status === 429 || l.status === 403 || l.status >= 500;
      seen = JSON.stringify(l);
    } catch (e) {
      refused = true;
      seen = JSON.stringify({ status: 0, available: null, title: String(e) });
    }
    statements.push(env.DB.prepare('UPDATE drop_watch SET checked_at = ?, retry_at = ?, last = ? WHERE store = ? AND url = ?').bind(now, refused ? now + REFUSED_WAIT_MS : 0, seen, row.store, row.url));
    if (seen !== row.last) statements.push(env.DB.prepare('INSERT OR REPLACE INTO drop_look (store, url, at, look) VALUES (?, ?, ?, ?)').bind(row.store, row.url, Date.now(), seen));
  });
  if (statements.length > 0) await env.DB.batch(statements);
}

async function work(env: Env, budget: Budget): Promise<void> {
  const { results } = await env.DB.prepare('SELECT uid_validity, uid, store, pending, products, stalls FROM drop_mail WHERE done_at IS NULL ORDER BY uid DESC LIMIT 3').all<MailRow>();
  for (const mail of results) if (budget.left > 2 * LOOK_REQUESTS) await followLinks(env, mail, budget);
  if (budget.left >= LOOK_REQUESTS) await lookAtWatched(env, budget);
}

export async function watchDrops(env: Env): Promise<void> {
  const deadline = Date.now() + OPEN_MS;
  const budget = new Budget(REQUESTS);
  const box = new LabelReader();
  try {
    const { uidValidity, lastUid } = await withTimeout(box.open(env.MAIL_USERNAME, env.MAIL_PASSWORD, LABEL), 20_000, 'IMAP open');
    const state = await env.DB.prepare('SELECT uid_validity, last_uid FROM drop_mailbox WHERE id = 1').first<{ uid_validity: number; last_uid: number }>();
    let from: number;
    if (state !== null && state.uid_validity === uidValidity) from = state.last_uid;
    else {
      // First run, or Gmail renumbered the label: start from now, don't replay old mail.
      from = lastUid;
      await env.DB.prepare('INSERT OR REPLACE INTO drop_mailbox (id, uid_validity, last_uid) VALUES (1, ?, ?)').bind(uidValidity, from).run();
    }
    const readNew = async () => {
      const mails = await withTimeout(box.after(from, 3), 20_000, 'IMAP read');
      if (mails.length === 0) return;
      await keep(env, uidValidity, mails);
      from = mails[mails.length - 1].uid;
    };
    if (lastUid > from) await readNew();
    await work(env, budget);
    while (Date.now() < deadline - 2000 && (await box.idle(deadline))) {
      await readNew();
      await work(env, budget);
    }
  } finally {
    await box.close();
  }
}
