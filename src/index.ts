import { ALLOWED_ORIGIN, RESOURCES, UUID_RE, JWT_TTL_SECONDS, EMAIL_VERIFY_TTL_SECONDS, PASSWORD_RESET_TTL_SECONDS } from './constants';
import type { Env, EmailEventPackV1, EmailRuleV1 } from './types';
import { handleOptions } from './cors';
import { errorJson, json } from './http';
import { requireAuthSub, requireEmailPackHmac, unsubscribeSig, verifyUnsubscribeSig } from './auth';
import { signJwt, verifyJwt } from './jwt';
import { hashPassword, verifyPassword } from './password';
import { getAccountResource, getDetails, getEmailIndex, keys, putAccountResource, putEmailIndex, defaultValue } from './storage';
import { readJson, validateDetails, validateEmailOnly, validateEmailPassword, validatePasswordResetConfirm, validateScore, validateStringArray, validateBoolMap, validateScorePatch, normalizeEmail, validateEmailEventPackV1 } from './validate';
import { handleOauth } from './oauth';
import { sendMailSmtp } from './smtp';
import { buildEmailAlert } from "./email_alert";
import { storeSales } from "./email_summary";
import { dispatchTrackerRun } from './tracker_schedule';
import { takeVerdict } from './drops/ours';
import { readFresh, saveFresh } from './fresh';
import { DROPS_CRON, watchDrops } from './drops/watch';
import { scrapeStoresWithNewsletters } from './newsletter_trigger';
import { handlePublicApi } from './public_api';
import { signTicket } from './ticket';
import { applyChanges, asLists, markNewAccount, readBottles, replaceList, TooManyChanges, type Bottle } from './bottles';

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let t: any;
  const timeout = new Promise<T>((_, rej) => {
    t = setTimeout(() => rej(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(t));
}

function nowIso(): string {
  return new Date().toISOString();
}

function trimTrailingSlashes(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/g, '') : path;
}

async function issueToken(env: Env, userId: string): Promise<string> {
  const exp = Math.floor(Date.now() / 1000) + JWT_TTL_SECONDS;
  return signJwt({ sub: userId, exp, iss: env.JWT_ISS, aud: env.JWT_AUD }, env.JWT_SECRET);
}

// --- One-time action tokens (email verify + password reset) ---

type ActionType = 'email_verify' | 'pw_reset';

function actionKey(typ: ActionType, jti: string): string {
  return `auth/action/${typ}/${jti}`;
}

async function putAction(env: Env, typ: ActionType, jti: string, userId: string, ttlSeconds: number): Promise<void> {
  await env.AUTH_KV.put(actionKey(typ, jti), userId, { expirationTtl: ttlSeconds });
}

async function takeAction(env: Env, typ: ActionType, jti: string): Promise<string | null> {
  const k = actionKey(typ, jti);
  const v = await env.AUTH_KV.get(k);
  if (!v) return null;
  await env.AUTH_KV.delete(k);
  return v;
}

async function issueActionToken(env: Env, typ: ActionType, userId: string, email: string, ttlSeconds: number): Promise<string> {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const jti = crypto.randomUUID();
  await putAction(env, typ, jti, userId, ttlSeconds);
  return signJwt({ sub: userId, exp, iss: env.JWT_ISS, aud: env.JWT_AUD, typ, jti, email }, env.JWT_SECRET);
}

async function handleAccountPost(req: Request, env: Env, userId: string, resource: (typeof RESOURCES)[number]): Promise<Response> {
  const sub = await requireAuthSub(req, env);
  if (sub !== userId) return errorJson(req, 403, 'Forbidden');

  const body = await readJson<any>(req);

  if (resource === 'favourites' || resource === 'sampled') {
    const field = resource === 'favourites' ? 'favourite' : 'sampled';
    const patch = Object.entries(validateBoolMap(body, resource));
    await applyChanges(env, userId, patch.map(([sku, on]) => ({ sku, [field]: on })));
    return json(req, 200, { ok: true });
  }

  if (resource === 'score') {
    const patch = Object.entries(validateScorePatch(body)); // number | null
    await applyChanges(env, userId, patch.map(([sku, score]) => ({ sku, score })));
    return json(req, 200, { ok: true });
  }

  return errorJson(req, 405, 'Method not allowed');
}

async function handleSignup(req: Request, env: Env): Promise<Response> {
  const STEP_MS = 15000;


  const body = await withTimeout(readJson<any>(req), STEP_MS, 'readJson');

  const { email, password } = validateEmailPassword(body);

  const existing = await withTimeout(getEmailIndex(env, email), STEP_MS, 'getEmailIndex');
  if (existing) return errorJson(req, 409, 'Email already exists');

  const userId = crypto.randomUUID();
  const pwHash = await withTimeout(hashPassword(password, env.PASSWORD_PEPPER), STEP_MS, 'hashPassword');

  await withTimeout(
    putEmailIndex(env, email, { userId, pwHash, createdAt: nowIso(), verified: false }),
    STEP_MS,
    'putEmailIndex'
  );

  await withTimeout(
    putAccountResource(env, userId, 'details', { public: false, createdAt: nowIso(), email, requiresVerify: true }),
    STEP_MS,
    'putAccountResource(details)'
  );
  await withTimeout(markNewAccount(env, userId), STEP_MS, 'markNewAccount');

  const token = await withTimeout(
    issueActionToken(env, 'email_verify', userId, email, EMAIL_VERIFY_TTL_SECONDS),
    STEP_MS,
    'issueActionToken'
  );

  const verifyUrl = new URL('/verify-email', new URL(req.url).origin);
  verifyUrl.searchParams.set('token', token);

  try {
    await withTimeout(
      sendMailSmtp(env, {
        to: email,
        subject: 'Verify your email',
        text:
          `Welcome!\n\n` +
          `To finish creating your account, open this link and enter the password you chose:\n\n` +
          `${verifyUrl.toString()}\n\n` +
          `This link expires in 24 hours.\n\n` +
          `If you didn't sign up, you can ignore this email.\n`,
      }),
      STEP_MS,
      'sendMailSmtp'
    );
  } catch (e: any) {
    // rollback best-effort
    try { await env.AUTH_KV.delete(keys.emailIndex(email)); } catch {}
    try { await env.AUTH_KV.delete(keys.acct(userId, 'details')); } catch {}
    const msg = typeof e?.message === 'string' ? e.message : 'Failed to send verification email';
    return errorJson(req, 500, msg);
  }

  return json(req, 200, { ok: true, requiresVerify: true });
}


async function handleLogin(req: Request, env: Env): Promise<Response> {
  const body = await readJson<any>(req);
  const { email, password } = validateEmailPassword(body);

  const idx = await getEmailIndex(env, email);
  if (!idx) return errorJson(req, 401, 'Invalid email or password');
  if (!idx.pwHash) return errorJson(req, 401, 'This account has no password. Log in with Google or GitHub, or use “Forgot your password?” to set one.');

  // Verify password first (avoids leaking "unverified" without correct credentials)
  const ok = await verifyPassword(password, idx.pwHash, env.PASSWORD_PEPPER);
  if (!ok) return errorJson(req, 401, 'Invalid email or password');

  // If unverified: resend verification email (best-effort) and tell the user clearly.
  if (idx.verified === false) {
    try {
      await resendVerifyEmail(env, req, idx.userId, email);
    } catch {
      // swallow; still return the user-facing message
    }
    return errorJson(
      req,
      403,
      'Email not verified. We just emailed you a new verification link — check your spam/junk folder.'
    );
  }
  
  const token = await issueToken(env, idx.userId);
  return json(req, 200, { token, userId: idx.userId });
}

async function resendVerifyEmail(env: Env, req: Request, userId: string, email: string): Promise<void> {
  const STEP_MS = 15000;
  const token = await withTimeout(
    issueActionToken(env, 'email_verify', userId, email, EMAIL_VERIFY_TTL_SECONDS),
    STEP_MS,
    'issueActionToken(email_verify)'
  );

  const verifyUrl = new URL('/verify-email', new URL(req.url).origin);
  verifyUrl.searchParams.set('token', token);

  await withTimeout(
    sendMailSmtp(env, {
      to: email,
      subject: 'Verify your email',
      text:
        `Someone tried to log in to Spirit Tracker with this address, but it isn’t verified yet.\n\n` +
        `If that was you, open this link and enter your password to unlock your account:\n\n` +
        `${verifyUrl.toString()}\n\n` +
        `This link expires in 24 hours.\n\n` +
        `If it wasn’t you, you can ignore this email.\n`,
    }),
    STEP_MS,
    'sendMailSmtp(resend verify)'
  );
}

// Whoever signed up may not own the mailbox, so opening the link is not enough: a click, or a mail scanner's prefetch, would
// switch on a password chosen by a stranger. Only someone with both the link and the password can verify.
async function handleVerifyEmail(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const token = (url.searchParams.get('token') || '').trim();
  if (!token) return errorJson(req, 400, 'Invalid token');

  let p: any;
  try {
    p = await verifyJwt(token, env.JWT_SECRET, { iss: env.JWT_ISS, aud: env.JWT_AUD });
  } catch (e: any) {
    const msg = typeof e?.message === 'string' ? e.message : 'Invalid token';
    return errorJson(req, 400, msg);
  }

  const typ = String(p?.typ || '');
  const jti = String(p?.jti || '');
  const sub = String(p?.sub || '');
  const email = normalizeEmail(String(p?.email || ''));

  if (typ !== 'email_verify' || !jti || !sub || !email) return errorJson(req, 400, 'Invalid token');

  const idx = await getEmailIndex(env, email);
  if (!idx || idx.userId !== sub) return errorJson(req, 400, 'Invalid token');

  const loginUrl = `${ALLOWED_ORIGIN}/#/login?verified=1`;
  if (idx.verified === true) return Response.redirect(loginUrl, 303);
  if (idx.pwHash === undefined) throw new Error(`Unverified account ${sub} has no password`);

  let wrongPassword = false;
  if (req.method === 'POST') {
    const password = (await req.formData()).get('password');
    wrongPassword = typeof password !== 'string' || !(await verifyPassword(password, idx.pwHash, env.PASSWORD_PEPPER));
  }

  if (req.method === 'GET' || wrongPassword) {
    return htmlPage(
      wrongPassword ? 401 : 200,
      'Verify your email',
      `<p>${wrongPassword ? 'That password is not right. Try again.' : 'Enter the password you chose when you signed up.'}</p>
    <form method="post">
      <input type="password" name="password" aria-label="Password" autocomplete="current-password" required autofocus style="border:1px solid #94a3b8;border-radius:12px;padding:10px 12px;font-size:16px;">
      <button type="submit" style="background:#0f172a;color:#ffffff;border:0;border-radius:12px;padding:10px 16px;font-size:14px;font-weight:800;cursor:pointer;">Verify</button>
    </form>
    <p><a href="${ALLOWED_ORIGIN}/#/forgot">Forgot your password?</a></p>
    <p>If you didn’t sign up for Spirit Tracker, close this page.</p>`
    );
  }

  const stored = await takeAction(env, 'email_verify', jti);
  if (!stored || stored !== sub) return errorJson(req, 400, 'Invalid token');

  await putEmailIndex(env, email, { ...idx, verified: true, verifiedAt: nowIso() });

  const details = (await getDetails(env, sub)) ?? { public: false };
  await putAccountResource(env, sub, 'details', { ...details, email, requiresVerify: false, verifiedAt: nowIso() });

  // Redirect back to SPA login with a badge param
  return Response.redirect(loginUrl, 303);
}

async function handlePasswordResetRequest(req: Request, env: Env): Promise<Response> {
  const body = await readJson<any>(req);
  const { email } = validateEmailOnly(body);

  // Always return ok to avoid enumeration
  const idx = await getEmailIndex(env, email);

  // Accounts without a password get a link too: a first sign-in with Google or GitHub removes a password that was never verified.
  if (idx !== null) {
    const token = await issueActionToken(env, 'pw_reset', idx.userId, email, PASSWORD_RESET_TTL_SECONDS);
    const resetLink = `${'https://spirit.codexwilkes.com'}/#/reset?token=${encodeURIComponent(token)}`;

    try {
      await sendMailSmtp(env, {
        to: email,
        subject: 'Reset your password',
        text:
          `A password reset was requested for your account.\n\n` +
          `Use this link to set a new password (expires in 30 minutes):\n\n` +
          `${resetLink}\n\n` +
          `If you didn't request this, you can ignore this email.\n`
      });
    } catch {
      // swallow: still return ok
    }
  }

  return json(req, 200, { ok: true });
}

async function handlePasswordResetConfirm(req: Request, env: Env): Promise<Response> {
  const body = await readJson<any>(req);
  const { token, password } = validatePasswordResetConfirm(body);

  let p: any;
  try {
    p = await verifyJwt(token, env.JWT_SECRET, { iss: env.JWT_ISS, aud: env.JWT_AUD });
  } catch (e: any) {
    const msg = typeof e?.message === 'string' ? e.message : 'Invalid token';
    return errorJson(req, 400, msg);
  }

  const typ = String(p?.typ || '');
  const jti = String(p?.jti || '');
  const sub = String(p?.sub || '');
  const email = normalizeEmail(String(p?.email || ''));

  if (typ !== 'pw_reset' || !jti || !sub || !email) return errorJson(req, 400, 'Invalid token');

  const stored = await takeAction(env, 'pw_reset', jti);
  if (!stored || stored !== sub) return errorJson(req, 400, 'Invalid token');

  const idx = await getEmailIndex(env, email);
  if (!idx || idx.userId !== sub) return errorJson(req, 400, 'Invalid token');

  const pwHash = await hashPassword(password, env.PASSWORD_PEPPER);

  // If user can reset via email, that's equivalent to mailbox verification.
  await putEmailIndex(env, email, { ...idx, pwHash, verified: true, verifiedAt: nowIso() });

  const details = (await getDetails(env, sub)) ?? { public: false };
  await putAccountResource(env, sub, 'details', { ...details, email, requiresVerify: false, verifiedAt: nowIso() });

  return json(req, 200, { ok: true });
}


type MatchedEmailEvent = {
  eventId: string;
  marketId: string;
  eventType: string;

  sku: string;
  skuName: string;
  skuImg: string;

  storeId: string;
  storeLabel: string;
  listingUrl: string;

  marketNew: boolean;
  marketReturn: boolean;
  marketOut: boolean;

  oldPrice?: string;
  newPrice?: string;
  dropAbs?: number;
  dropPct?: number | null;
  isCheapestNow?: boolean;

  rarity?: number;

  shortlisted?: boolean;
  score?: number;

  matchedRuleIds: string[];
};

function lc(s: unknown): string {
  return String(s ?? "").toLowerCase();
}

function ruleAcrossMarket(rule: EmailRuleV1): boolean {
  const f = rule.filters || {};
  if (rule.eventType === "PRICE_DROP") return false;

  if (typeof f.acrossMarket === "boolean") return f.acrossMarket;

  // Default: GLOBAL_NEW across-market unless explicitly turned off
  if (rule.eventType === "GLOBAL_NEW") return true;

  // Default: others off unless enabled
  return false;
}

function skuInShortlist(pack: EmailEventPackV1, canonSku: string, favs: Set<string>): boolean {
  if (!favs.size) return false;

  const s = pack.skus[canonSku];
  if (!s) return false;

  if (favs.has(s.sku)) return true;
  for (const m of Array.isArray(s.members) ? s.members : []) {
    if (favs.has(m)) return true;
  }
  return false;
}

function ruleMatchesEvent(pack: EmailEventPackV1, rule: EmailRuleV1, ev: any, favs: Set<string>, myStores: Set<string> | null): boolean {
  if (!rule.enabled) return false;
  const across = ruleAcrossMarket(rule);
  if (ev.eventType !== rule.eventType) {
    if (!(across && rule.eventType === "GLOBAL_RETURN" && ev.eventType === "GLOBAL_NEW" && ev.marketReturn === true)) {
      return false;
    }
  }

  const skuObj = pack.skus[ev.sku];
  const skuName = skuObj?.name || "";
  const nameL = lc(skuName);

  // scope
  if (rule.scope === "shortlist") {
    if (!skuInShortlist(pack, ev.sku, favs)) return false;
  }

  const f = rule.filters || {};

  // store filter — "My Stores" (the user's live saved set) supersedes the
  // multi-select `storeIds` (any-of), which supersedes the legacy single `storeId`.
  if (f.useMyStores === true) {
    if (!myStores || !myStores.has(String(ev.storeId || ""))) return false;
  } else if (Array.isArray(f.storeIds) && f.storeIds.length) {
    if (!f.storeIds.includes(String(ev.storeId || ""))) return false;
  } else if (typeof f.storeId === "string" && f.storeId.trim()) {
    if (String(ev.storeId || "") !== f.storeId.trim()) return false;
  }

  // spirit type filter (any-of match: rule's types vs SKU's types)
  if (Array.isArray(f.spiritTypes) && f.spiritTypes.length) {
    const skuTypes = skuObj?.spiritTypes;
    if (!skuTypes || !skuTypes.length) return false;
    if (!f.spiritTypes.some((t) => skuTypes.includes(t))) return false;
  }

  // keyword filters (substring, case-insensitive)
  if (Array.isArray(f.keywordsAny) && f.keywordsAny.length) {
    const ok = f.keywordsAny.some((k) => {
      const kk = lc(k).trim();
      return kk ? nameL.includes(kk) : false;
    });
    if (!ok) return false;
  }

  if (Array.isArray(f.keywordsNone) && f.keywordsNone.length) {
    const bad = f.keywordsNone.some((k) => {
      const kk = lc(k).trim();
      return kk ? nameL.includes(kk) : false;
    });
    if (bad) return false;
  }

  // acrossMarket semantics for the 3 event types
  if (across) {
    if (rule.eventType === "GLOBAL_NEW" && ev.marketNew !== true) return false;
    if (rule.eventType === "GLOBAL_RETURN" && ev.marketReturn !== true) return false;
    if (rule.eventType === "OUT_OF_STOCK" && ev.marketOut !== true) return false;
  }

  // PRICE_DROP filters
  if (rule.eventType === "PRICE_DROP") {
    const dropAbs = typeof ev.dropAbs === "number" ? ev.dropAbs : NaN;
    const dropPct = typeof ev.dropPct === "number" ? ev.dropPct : NaN;

    if (typeof f.minDropAbs === "number" && Number.isFinite(f.minDropAbs)) {
      if (!Number.isFinite(dropAbs) || dropAbs < f.minDropAbs) return false;
    }
    if (typeof f.minDropPct === "number" && Number.isFinite(f.minDropPct)) {
      if (!Number.isFinite(dropPct) || dropPct < f.minDropPct) return false;
    }
    if (f.requireCheapestNow === true && ev.isCheapestNow !== true) return false;
  }

  return true;
}

function matchEventsForUser(pack: EmailEventPackV1, rules: EmailRuleV1[], favs: Set<string>, myStores: Set<string> | null): MatchedEmailEvent[] {
  const byId = new Map<string, MatchedEmailEvent>();        // store-level (acrossMarket=false)
  const byMarket = new Map<string, MatchedEmailEvent>();    // market-level (acrossMarket=true)

  for (const rule of rules) {
    if (!rule?.enabled) continue;

    const across = ruleAcrossMarket(rule);

    for (const ev of pack.events) {
      if (!ruleMatchesEvent(pack, rule, ev, favs, myStores)) continue;

      const skuObj = pack.skus[ev.sku];
      const m: MatchedEmailEvent = {
        eventId: String(ev.id || ""),
        marketId: String(ev.marketId || ""),
        eventType: String(ev.eventType || ""),
        sku: String(ev.sku || ""),
        skuName: String(skuObj?.name || ""),
        skuImg: String(skuObj?.img || ""),
        storeId: String(ev.storeId || ""),
        storeLabel: String(ev.storeLabel || ""),
        listingUrl: String(ev.listingUrl || ""),
        marketNew: ev.marketNew === true && ev.unlinked !== true,
        marketReturn: ev.marketReturn === true,
        marketOut: ev.marketOut === true && ev.unlinked !== true,

        oldPrice: typeof (ev as any).oldPrice === "string" ? (ev as any).oldPrice : undefined,
        newPrice: typeof (ev as any).newPrice === "string" ? (ev as any).newPrice : undefined,
        dropAbs: typeof (ev as any).dropAbs === "number" ? (ev as any).dropAbs : undefined,
        dropPct: typeof (ev as any).dropPct === "number" || (ev as any).dropPct === null ? (ev as any).dropPct : undefined,
        isCheapestNow: (ev as any).isCheapestNow === true && ev.unlinked !== true,

        rarity: typeof (ev as any).rarity === "number" && Number.isFinite((ev as any).rarity) ? (ev as any).rarity : undefined,

        matchedRuleIds: [rule.id],
      };

      if (across) {
        const key = m.marketId || `${m.eventType}|${m.sku}`;
        const cur = byMarket.get(key);
        if (!cur) {
          byMarket.set(key, m);
        } else if (!cur.matchedRuleIds.includes(rule.id)) {
          cur.matchedRuleIds.push(rule.id);
        }
      } else {
        const key = m.eventId || `${m.eventType}|${m.sku}|${m.storeId}`;
        const cur = byId.get(key);
        if (!cur) {
          byId.set(key, m);
        } else if (!cur.matchedRuleIds.includes(rule.id)) {
          cur.matchedRuleIds.push(rule.id);
        }
      }
    }
  }

  // Prefer store-level specificity: only include market-level rows for markets not already represented by store-level matches.
  const marketIdsFromStore = new Set(Array.from(byId.values()).map((x) => x.marketId).filter(Boolean));
  const marketOnly = Array.from(byMarket.values()).filter((x) => !marketIdsFromStore.has(x.marketId));

  const out = marketOnly.concat(Array.from(byId.values()));

  out.sort((a, b) => {
    const t = a.eventType.localeCompare(b.eventType);
    if (t) return t;
    const n = a.skuName.localeCompare(b.skuName);
    if (n) return n;
    return a.storeId.localeCompare(b.storeId);
  });

  return out;
}


async function handleEmailPack(req: Request, env: Env): Promise<Response> {

  await requireEmailPackHmac(req, env);

  const body = await readJson<any>(req);
  const pack = validateEmailEventPackV1(body);
  const sales = storeSales(pack);

  const jobs: Array<{
    userId: string;
    to: string;
    shortlistName: string;
    eventCount: number;
    events: any[];
  }> = [];

  const failures: Array<{ uuid: string; error: string }> = [];
  let scannedAccounts = 0;
  let matchedAccounts = 0;

  const seenUsers = new Set<string>();
  let cursor: string | undefined = undefined;

  do {
    const res: KVNamespaceListResult<unknown> = await env.AUTH_KV.list({ prefix: "auth/email/", cursor, limit: 1000 });
    cursor = res.list_complete ? undefined : res.cursor;

    for (const k of res.keys) {
      const email = k.name.slice("auth/email/".length);
      if (!email || !email.includes("@")) continue;

      const idx = (await env.AUTH_KV.get(k.name, { type: "json" })) as any;
      if (idx?.verified === false) continue;

      const userId = typeof idx?.userId === "string" ? idx.userId : "";
      if (!userId || !UUID_RE.test(userId)) continue;

      // avoid evaluating same user twice if multiple emails ever exist
      if (seenUsers.has(userId)) continue;
      seenUsers.add(userId);

      scannedAccounts++;

      const details = (await getDetails(env, userId)) as any;
      const en = details?.emailNotifications;
      if (!en || typeof en !== "object" || Number(en.version) !== 1 || !Array.isArray(en.rules)) continue;

      const rules = en.rules.filter((r: any) => r && r.enabled === true);
      if (!rules.length) continue;

      const needsShortlist = rules.some((r: any) => r.scope === "shortlist");
      const favs = new Set<string>();
      let bottles: Bottle[] | null = null;
      if (needsShortlist) {
        // One unreadable list must not stop everyone else's alerts.
        try {
          bottles = await readBottles(env, userId);
          for (const b of bottles) if (b.favourite) favs.add(b.sku);
        } catch (e: any) {
          failures.push({ uuid: userId, error: `shortlist: ${e?.message}` });
          continue;
        }
      }

      // "My Stores" rules resolve against the user's live saved set at match time.
      const needsMyStores = rules.some((r: any) => r?.filters?.useMyStores === true);
      let myStores: Set<string> | null = null;
      if (needsMyStores) {
        const storeArr = await getAccountResource(env, userId, "stores");
        myStores = new Set(Array.isArray(storeArr) ? storeArr.filter((x: any) => typeof x === "string") : []);
      }

      const matched = matchEventsForUser(pack, rules, favs, myStores);
      if (!matched.length) continue;

      matchedAccounts++;

      // Stars and scores only rank the summary here, so the alert still goes out without them.
      if (bottles === null) {
        try {
          bottles = await readBottles(env, userId);
        } catch (e: any) {
          failures.push({ uuid: userId, error: `summary ranking: ${e?.message}` });
        }
      }
      if (bottles !== null) {
        const mine = new Map(bottles.map((b) => [b.sku, b]));
        for (const m of matched) {
          for (const sku of new Set([m.sku, ...pack.skus[m.sku].members])) {
            const b = mine.get(sku);
            if (b === undefined) continue;
            if (b.favourite) m.shortlisted = true;
            if (b.score !== null) m.score = b.score;
          }
        }
      }

      jobs.push({
        userId,
        to: email,
        shortlistName: typeof details?.shortlistName === "string" ? details.shortlistName : "",
        eventCount: matched.length,
        events: matched,
      });
    }

    if (res.list_complete) break;
  } while (cursor);

  const out = {
    ok: true,
    pack: { generatedAt: pack.generatedAt, range: pack.range ?? null, stats: pack.stats },
    scannedAccounts,
    matchedAccounts,
    accounts: jobs,
  };



  const STEP_MS = 30000;
  let attempted = 0;
  let sent = 0;
  const sentSummary: Array<{ uuid: string; skus: string[]; answer: string; messageId: string }> = [];
  
  for (const job of jobs) {
    attempted++;
    try {
      const commitSha = pack?.range && typeof (pack as any).range?.toSha === "string" ? String((pack as any).range.toSha).trim() : undefined;
      const rarityThresholds = pack?.rarityThresholds;

      const unsubUrl = new URL('/unsubscribe', new URL(req.url).origin);
      unsubUrl.searchParams.set('u', job.userId);
      unsubUrl.searchParams.set('sig', await unsubscribeSig(env, job.userId));

      const email = buildEmailAlert(
        {
          userId: job.userId,
          to: job.to,
          shortlistName: "", // ignored
          eventCount: job.eventCount,
          events: job.events,
          unsubUrl: unsubUrl.toString(),
        },
        { commitSha, rarityThresholds, sales },
      );

      const receipt = await withTimeout(
        sendMailSmtp(env, {
          to: job.to,
          subject: email.subject,
          text: email.text,
          html: email.html,
          listUnsubscribe: unsubUrl.toString(),
        }),
        STEP_MS,
        "sendMailSmtp(email pack)"
      );
  
      sent++;
      sentSummary.push({
        uuid: job.userId,
        skus: [...new Set(job.events.map((e: any) => String(e.sku)).filter(Boolean))],
        ...receipt,
      });
    } catch (e: any) {
      failures.push({
        uuid: job.userId,
        error: typeof e?.message === "string" ? e.message : String(e),
      });
    }
  }

  return json(req, 200, {
    email: { attempted, sent, failed: failures.length },
    sent: sentSummary,
    failures: failures.slice(0, 25),
  });
}


function htmlPage(status: number, title: string, bodyHtml: string): Response {
  const html = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${title}</title>
  </head>
  <body style="margin:0;padding:48px 16px;background:#f4f6f9;color:#0f172a;font-family:ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,Helvetica,Arial;text-align:center;">
    <h1 style="font-size:20px;">${title}</h1>
    ${bodyHtml}
  </body>
</html>`;
  return new Response(html, { status, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

// GET only renders a confirm button: mail scanners prefetch links, and a GET that cleared rules
// would silently unsubscribe those users. POST (the button, or RFC 8058 one-click) does the clear.
async function handleUnsubscribe(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const userId = url.searchParams.get('u') || '';
  const sig = url.searchParams.get('sig') || '';

  if (!UUID_RE.test(userId) || !(await verifyUnsubscribeSig(env, userId, sig))) {
    return htmlPage(400, 'Invalid unsubscribe link', '<p>This link is invalid. You can manage email notifications from your settings.</p>');
  }

  if (req.method === 'GET') {
    return htmlPage(
      200,
      'Unsubscribe from Spirit Tracker emails?',
      `<p>This removes all of your email notification rules.</p>
    <form method="post">
      <button type="submit" style="background:#0f172a;color:#ffffff;border:0;border-radius:12px;padding:10px 16px;font-size:14px;font-weight:800;cursor:pointer;">Unsubscribe</button>
    </form>`
    );
  }

  const details = await getDetails(env, userId);
  if (details === null) throw new Error(`Unsubscribe: no details for ${userId}`);

  await putAccountResource(env, userId, 'details', { ...details, emailNotifications: { version: 1, rules: [] } });

  return htmlPage(200, 'You’re unsubscribed', '<p>You won’t receive any more Spirit Tracker alert emails. You can set up new rules from your settings at any time.</p>');
}

// "bottles" is read-only: favourites, sampled and score in one answer.
type AccountRoute = (typeof RESOURCES)[number] | 'bottles';

function parseAccountRoute(pathname: string): { userId: string; resource: AccountRoute } | null {
  const clean = trimTrailingSlashes(pathname);
  const parts = clean.split('/').filter(Boolean);
  if (parts.length !== 3) return null;
  if (parts[0] !== 'u') return null;
  const userId = parts[1];
  const resource = parts[2];
  if (!UUID_RE.test(userId)) return null;
  if (resource !== 'bottles' && !RESOURCES.includes(resource as any)) return null;
  return { userId, resource: resource as any };
}

async function handleAccountGet(
  req: Request,
  env: Env,
  userId: string,
  resource: AccountRoute
): Promise<Response> {
  // Details are NEVER public
  if (resource === 'details') {
    const sub = await requireAuthSub(req, env);
    if (sub !== userId) return errorJson(req, 403, 'Forbidden');

    const value = (await getAccountResource(env, userId, 'details')) ?? defaultValue('details');
    return json(req, 200, value as any);
  }

  // Other resources can be public if details.public === true
  const details = (await getDetails(env, userId)) ?? (defaultValue('details') as any);
  const isPublic = typeof details?.public === 'boolean' ? details.public : false;

  if (!isPublic) {
    const sub = await requireAuthSub(req, env);
    if (sub !== userId) return errorJson(req, 403, 'Forbidden');
  }

  if (resource === 'stores') return json(req, 200, ((await getAccountResource(env, userId, 'stores')) ?? defaultValue('stores')) as any);

  const lists = asLists(await readBottles(env, userId));
  return json(req, 200, resource === 'bottles' ? lists : lists[resource]);
}

async function handleAccountPut(req: Request, env: Env, userId: string, resource: (typeof RESOURCES)[number]): Promise<Response> {
  const sub = await requireAuthSub(req, env);
  if (sub !== userId) return errorJson(req, 403, 'Forbidden');

  const body = await readJson<any>(req);

  switch (resource) {
    case 'details':
      await putAccountResource(env, userId, 'details', validateDetails(body));
      break;
    case 'stores':
      await putAccountResource(env, userId, 'stores', validateStringArray(body, 'stores'));
      break;
    case 'favourites':
    case 'sampled':
      await replaceList(env, userId, resource, validateStringArray(body, resource));
      break;
    case 'score':
      await replaceList(env, userId, 'score', validateScore(body));
      break;
  }
  return json(req, 200, { ok: true });
}

/** Only verified accounts can log in, so having a session is enough proof. */
async function handleConnectTicket(req: Request, env: Env): Promise<Response> {
  const userId = await requireAuthSub(req, env);
  if (env.CONNECT_SECRET === undefined) return errorJson(req, 503, 'Connecting apps is not set up yet');
  const { purpose, state } = await readJson<any>(req);
  if (purpose === 'manage') return json(req, 200, { ticket: await signTicket(env.CONNECT_SECRET, userId, 'manage', '') });
  if (purpose !== 'connect' || typeof state !== 'string' || state === '' || state.length > 512) return errorJson(req, 400, 'Invalid request');
  return json(req, 200, { ticket: await signTicket(env.CONNECT_SECRET, userId, 'connect', state) });
}

async function router(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const pathname = trimTrailingSlashes(url.pathname);

  const oauth = await handleOauth(req, env);
  if (oauth) return oauth;

  if (req.method === 'OPTIONS') return handleOptions(req);

  if (pathname === '' || pathname === '/') {
    if (req.method !== 'GET') return errorJson(req, 405, 'Method not allowed');
    return json(req, 200, { ok: true });
  }

  if (pathname === '/shortlists') {
    if (req.method !== 'GET') return errorJson(req, 405, 'Method not allowed');
    return handleShortlistsGet(req, env);
  }

  if (pathname === '/signup') {
    if (req.method !== 'POST') return errorJson(req, 405, 'Method not allowed');
    return handleSignup(req, env);
  }

  if (pathname === '/login') {
    if (req.method !== 'POST') return errorJson(req, 405, 'Method not allowed');
    return handleLogin(req, env);
  }

  if (pathname === '/auth/refresh') {
    if (req.method !== 'POST') return errorJson(req, 405, 'Method not allowed');
    const userId = await requireAuthSub(req, env);
    return json(req, 200, { token: await issueToken(env, userId), userId });
  }

  if (pathname === '/connect/ticket') {
    if (req.method !== 'POST') return errorJson(req, 405, 'Method not allowed');
    return handleConnectTicket(req, env);
  }

  if (pathname === '/verify-email') {
    if (req.method !== 'GET' && req.method !== 'POST') return errorJson(req, 405, 'Method not allowed');
    return handleVerifyEmail(req, env);
  }

  if (pathname === '/password-reset/request') {
    if (req.method !== 'POST') return errorJson(req, 405, 'Method not allowed');
    return handlePasswordResetRequest(req, env);
  }

  if (pathname === '/password-reset/confirm') {
    if (req.method !== 'POST') return errorJson(req, 405, 'Method not allowed');
    return handlePasswordResetConfirm(req, env);
  }

  if (pathname === '/email') {
    if (req.method !== 'POST') return errorJson(req, 405, 'Method not allowed');
    return handleEmailPack(req, env);
  }

  if (pathname === '/drops/verdict') {
    if (req.method !== 'POST') return errorJson(req, 405, 'Method not allowed');
    await requireEmailPackHmac(req, env);
    await takeVerdict(env, await readJson(req));
    return json(req, 200, { ok: true });
  }

  if (pathname === '/fresh') {
    if (req.method === 'GET') return json(req, 200, { rows: await readFresh(env) });
    if (req.method !== 'POST') return errorJson(req, 405, 'Method not allowed');
    await requireEmailPackHmac(req, env);
    await saveFresh(env, await readJson(req));
    return json(req, 200, { ok: true });
  }

  if (pathname === '/unsubscribe') {
    if (req.method !== 'GET' && req.method !== 'POST') return errorJson(req, 405, 'Method not allowed');
    return handleUnsubscribe(req, env);
  }

  const acct = parseAccountRoute(pathname);
  if (acct) {
    if (req.method === 'GET') return handleAccountGet(req, env, acct.userId, acct.resource);
    if (acct.resource === 'bottles') return errorJson(req, 405, 'Method not allowed');
    if (req.method === 'PUT') return handleAccountPut(req, env, acct.userId, acct.resource);
    if (req.method === 'POST') return handleAccountPost(req, env, acct.userId, acct.resource);
    return errorJson(req, 405, 'Method not allowed');
  }

  return errorJson(req, 404, 'Not found');
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    if (new URL(req.url).pathname.startsWith('/v1')) return handlePublicApi(req);
    try {
      return await router(req, env);
    } catch (err: any) {
      const msg = typeof err?.message === 'string' ? err.message : 'Internal error';
    
      // The second is D1's wording, for reads and for writes.
      const isDailyLimit = /put\(\)\s*limit exceeded/i.test(msg) || /exceeded D1's free tier daily/i.test(msg);

    
      const status =
        isDailyLimit || err instanceof TooManyChanges ? 429 :
        msg.includes('Missing bearer token') || msg.includes('Invalid token') || msg.includes('Token expired') ? 401 :
        msg.includes('Expected application/json') || msg.includes('Invalid') || msg.includes('must') ? 400 :
        500;
    
      return errorJson(req, status, msg);
    }
  },

  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    if (controller.cron === DROPS_CRON) return watchDrops(env);
    const results = await Promise.allSettled([
      dispatchTrackerRun(controller.scheduledTime, env),
      scrapeStoresWithNewsletters(controller.scheduledTime, env),
    ]);
    for (const r of results) if (r.status === 'rejected') throw r.reason;
  }
};

async function handleShortlistsGet(req: Request, env: Env): Promise<Response> {
  const out: Array<{ uuid: string; shortlistName: string }> = [];

  let cursor: string | undefined = undefined;
  do {
    const res: KVNamespaceListResult<unknown> = await env.AUTH_KV.list({ prefix: 'acct/', cursor, limit: 1000 });
    cursor = res.list_complete ? undefined : res.cursor;

    for (const k of res.keys) {
      // only details objects
      if (!k.name.endsWith('/details')) continue;

      // key format: acct/<uuid>/details
      const parts = k.name.split('/');
      if (parts.length !== 3) continue;
      const uuid = parts[1];
      if (!UUID_RE.test(uuid)) continue;

      const details = await env.AUTH_KV.get(k.name, { type: 'json' }) as any;
      if (!details || details.public !== true) continue;

      const name = typeof details.shortlistName === 'string' ? details.shortlistName.trim() : '';
      if (!name) continue;

      out.push({ uuid, shortlistName: name });
    }

    if (res.list_complete) break;
  } while (cursor);

  out.sort((a, b) => a.shortlistName.localeCompare(b.shortlistName));
  return json(req, 200, out);
}