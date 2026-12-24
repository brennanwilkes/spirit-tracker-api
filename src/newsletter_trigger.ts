import { connect } from 'cloudflare:sockets';
import { ALLOWED_ORIGIN } from './constants';
import { withTimeout } from './smtp';
import { startTrackerRun } from './tracker_schedule';
import type { Env } from './types';

// Each store newsletter is subscribed as spirit+<storeKey>@codexwilkes.com, and that mail is forwarded to a Gmail
// account of its own (NEWSLETTER_USERNAME), so this never reads the owner's mailbox (MAIL_USERNAME). Every minute
// this looks for new mail and starts a scrape of that store. The recipient names the store because the sender
// can't: newsletters come from shared services (Klaviyo, Mailchimp, Shopify).

const IMAP_HOST = 'imap.gmail.com';
// Not INBOX: a filter that archives newsletters would hide them.
const MAILBOX = '[Gmail]/All Mail';
const STORE_ADDRESS = /(?<![\w.+-])spirit\+([a-z0-9]+)@codexwilkes\.com/gi;
const REPEAT_WINDOW_MS = 15 * 60 * 1000;
// Unrelated mail also moves the position. Saving it in steps keeps KV writes (1,000/day, shared with logins) low.
const SAVE_POSITION_EVERY = 25;

type State = { uidValidity: number; lastUid: number; lastRun: Record<string, number> };
type NewMail = { uidValidity: number; lastUid: number; storeKeys: Set<string> };

const quoted = (s: string) => `"${s.replace(/[\\"]/g, '\\$&')}"`;

async function readNewMail(env: Env, state: State | null): Promise<NewMail> {
  const socket = connect({ hostname: IMAP_HOST, port: 993 }, { secureTransport: 'on', allowHalfOpen: false });
  const reader = socket.readable.getReader();
  const writer = socket.writable.getWriter();
  const decoder = new TextDecoder();
  let buffer = '';
  let tagNo = 0;

  const readUntil = async (end: RegExp): Promise<{ text: string; match: RegExpMatchArray }> => {
    while (true) {
      const match = buffer.match(end);
      if (match) {
        const cut = match.index! + match[0].length;
        const text = buffer.slice(0, cut);
        buffer = buffer.slice(cut);
        return { text, match };
      }
      const { done, value } = await reader.read();
      if (done) throw new Error('IMAP connection closed');
      buffer += decoder.decode(value, { stream: true });
    }
  };
  const command = async (name: string, args: string): Promise<string> => {
    const tag = `a${++tagNo}`;
    await writer.write(new TextEncoder().encode(`${tag} ${name} ${args}\r\n`));
    const { text, match } = await readUntil(new RegExp(`^${tag} (OK|NO|BAD)([^\\r\\n]*)\\r\\n`, 'm'));
    if (match[1] !== 'OK') throw new Error(`IMAP ${name} failed: ${match[1]}${match[2]}`);
    return text;
  };
  const numberFrom = (text: string, pattern: RegExp): number => {
    const m = text.match(pattern);
    if (m === null) throw new Error(`IMAP reply has no ${pattern}`);
    return Number(m[1]);
  };

  try {
    await readUntil(/^\* OK[^\r\n]*\r\n/);
    await command('LOGIN', `${quoted(env.NEWSLETTER_USERNAME)} ${quoted(env.NEWSLETTER_PASSWORD)}`);
    // EXAMINE is read-only, so nothing gets marked as read.
    const box = await command('EXAMINE', quoted(MAILBOX));
    const uidValidity = numberFrom(box, /\[UIDVALIDITY (\d+)\]/);
    let lastUid = numberFrom(box, /\[UIDNEXT (\d+)\]/) - 1;
    const storeKeys = new Set<string>();

    // First run, or Gmail renumbered the mailbox: start from now, don't replay old mail.
    if (state === null || state.uidValidity !== uidValidity) return { uidValidity, lastUid, storeKeys };
    if (lastUid <= state.lastUid) return { uidValidity, lastUid: state.lastUid, storeKeys };

    const fetched = await command('UID FETCH', `${state.lastUid + 1}:${lastUid} (UID BODY.PEEK[HEADER.FIELDS (TO CC DELIVERED-TO)])`);
    for (const m of fetched.matchAll(STORE_ADDRESS)) storeKeys.add(m[1].toLowerCase());
    return { uidValidity, lastUid, storeKeys };
  } finally {
    await socket.close().catch(() => {});
  }
}

async function knownStoreKeys(): Promise<Set<string>> {
  const res = await fetch(`${ALLOWED_ORIGIN}/data/api/v1/stores.json`);
  if (!res.ok) throw new Error(`stores.json: HTTP ${res.status}`);
  const { stores } = await res.json<{ stores: Array<{ id: string }> }>();
  return new Set(stores.map((s) => s.id));
}

export async function scrapeStoresWithNewsletters(now: number, env: Env): Promise<void> {
  if (!env.NEWSLETTER_USERNAME?.includes('@') || !env.NEWSLETTER_PASSWORD) {
    throw new Error('NEWSLETTER_USERNAME (full address) / NEWSLETTER_PASSWORD not configured');
  }
  // Per account: message numbers from one mailbox mean nothing in another.
  const stateKey = `newsletter/state/${env.NEWSLETTER_USERNAME}`;
  const state = await env.AUTH_KV.get<State>(stateKey, 'json');
  const mail = await withTimeout(readNewMail(env, state), 20000, 'IMAP check');

  const lastRun = state === null ? {} : { ...state.lastRun };
  const toRun: string[] = [];
  if (mail.storeKeys.size > 0) {
    const known = await knownStoreKeys();
    for (const key of mail.storeKeys) {
      if (!known.has(key)) {
        console.warn(`newsletter: no store "${key}"`);
      } else if (key in lastRun && now - lastRun[key] < REPEAT_WINDOW_MS) {
        console.log(`newsletter: ${key} already started in the last 15 min`);
      } else {
        lastRun[key] = now;
        toRun.push(key);
      }
    }
  }

  // Saved before the dispatch: if KV refuses the write (daily limit), this throws here instead of starting
  // the same scrape again every minute.
  if (
    state === null ||
    state.uidValidity !== mail.uidValidity ||
    mail.storeKeys.size > 0 ||
    mail.lastUid - state.lastUid >= SAVE_POSITION_EVERY
  ) {
    const next: State = { uidValidity: mail.uidValidity, lastUid: mail.lastUid, lastRun };
    await env.AUTH_KV.put(stateKey, JSON.stringify(next));
  }

  if (toRun.length > 0) {
    // Same settings as the scheduled small runs. The workflow retries a failed store without the VPN.
    await startTrackerRun(env, { mode: 'small', vpn: 'true', stores: toRun.join(',') });
  }
}
