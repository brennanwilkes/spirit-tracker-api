import { changeStatements, CHANGES_PER_DAY, countToday, type BottleChange } from '../bottles';
import { getDetails, putAccountResource } from '../storage';
import type { EmailRuleV1, Env } from '../types';
import { queryWords, type QueryRule } from '../public_api';
import { validateDetails } from '../validate';
import { describe, itemLink, storeIndex, TYPES } from './bottles_view';
import { ToolError, type Ctx, type Entry, type Tool } from './context';
import { ANY } from './market';
import { ruleInWords } from './rules';

const MAX_CHANGES = 500;
const MAX_LINES = 10;
const PREVIEW_ABOVE = 20;
const KEPT_CHANGES = 20;
const CONFIRM_MS = 10 * 60 * 1000;

// ── Matching typed names ────────────────────────────────────────────────────

// In most names or in none, so they say nothing about which bottle is meant.
const FILLER = new Set(['whisky', 'whiskey', 'scotch', 'single', 'malt', 'the', 'and', 'of', 'year', 'years', 'old', 'yr', 'yo', 'bottle', 'distillery', 'aged', 'x']);

/** "2x Springbank 15yo (700ml) $180" -> springbank, 15 */
function lineWords(line: string, rules: QueryRule[]): string[] {
  const cleaned = line
    .replace(/\$\s*[\d,.]+/g, ' ')
    .replace(/\b\d+(\.\d+)?\s*(ml|cl|l)\b/gi, ' ')
    .replace(/^\s*\d+\s*x\s+/i, ' ')
    .replace(/(\d)\s*(yo|yr|yrs|years?|y)\b/gi, '$1 ');
  if (!/[a-z0-9]/i.test(cleaned)) return [];
  return [...new Set(queryWords(cleaned, rules))].filter((w) => !FILLER.has(w));
}

const matchBottles: Tool = {
  scope: 'read',
  cost: 3,
  def: {
    name: 'match_bottles',
    title: 'Match a typed list to bottles',
    description:
      `Turn names from a pasted list, menu or order into skus: up to ${MAX_LINES} lines per call, up to 3 candidates each. ` +
      '"sure" is true only when one bottle fits every word. When it is false, show the candidates and ask; never guess.',
    inputSchema: {
      type: 'object',
      properties: { lines: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: MAX_LINES } },
      required: ['lines'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async run(ctx, args) {
    const lines = args.list('lines', MAX_LINES);
    if (lines === null || lines.length === 0) throw new ToolError(`"lines" must have 1 to ${MAX_LINES} names`);
    const mine = await ctx.bottles();
    return {
      matches: lines.map((line) => {
        const words = lineWords(line.slice(0, 200), ctx.market.header.queryRules);
        const { fits, partial } = words.length === 0 ? { fits: [], partial: [] } : ctx.market.closest(words, FILLER);
        const show = (fits.length > 0 ? fits : partial).slice(0, 3);
        return {
          line,
          sure: fits.length === 1,
          ...(fits.length > 1 ? { bottles_that_fit: fits.length } : {}),
          ...(fits.length === 0 && partial.length > 0 ? { note: 'no bottle has every word; these are the nearest' } : {}),
          candidates: show.map((row) => {
            const [hit] = ctx.market.find({ ...ANY, stock: ctx.market.stockOf(row) }, [row]);
            return describe(ctx, hit, mine);
          }),
        };
      }),
    };
  },
};

// ── Changing the shortlist ──────────────────────────────────────────────────

type State = [favourite: 0 | 1, sampled: 0 | 1, score: number | null];
const NOTHING: State = [0, 0, null];
/** One edited bottle in the change log: each stored sku it touched, with its state before and after. */
type LogEntry = [sku: string, before: State, after: State][];

const sameState = (a: State, b: State): boolean => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];

async function confirmCode(ctx: Ctx, changes: unknown, expires: number): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(ctx.env.CONNECT_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, enc.encode(`confirm:${ctx.userId}:${expires}:${JSON.stringify(changes)}`));
  return `${expires.toString(36)}-${[...new Uint8Array(mac)].slice(0, 10).map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

async function saveEdits(ctx: Ctx, entries: LogEntry[], changes: BottleChange[], summary: string): Promise<string> {
  const { DB } = ctx.env;
  if (!(await countToday(ctx.env, `changed:${ctx.userId}`, CHANGES_PER_DAY, entries.length))) {
    throw new ToolError(`That would pass today's limit of ${CHANGES_PER_DAY} changed bottles. Nothing was changed.`);
  }
  const at = Date.now();
  const id = crypto.randomUUID().slice(0, 8);
  await DB.batch([
    ...changeStatements(ctx.env, ctx.userId, changes, at),
    DB.prepare('INSERT INTO change_log (user_id, changed_at, change_id, source, summary, rows, before) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)')
      .bind(ctx.userId, at, id, 'mcp', summary, entries.length, JSON.stringify(entries)),
    DB.prepare(
      `DELETE FROM change_log WHERE user_id = ?1 AND changed_at <
         (SELECT min(changed_at) FROM (SELECT changed_at FROM change_log WHERE user_id = ?1 ORDER BY changed_at DESC LIMIT ${KEPT_CHANGES}))`,
    ).bind(ctx.userId),
  ]);
  return id;
}

const updateShortlist: Tool = {
  scope: 'shortlist',
  cost: 2,
  def: {
    name: 'update_shortlist',
    title: 'Change my shortlist',
    description:
      `Add, remove, score or mark as tasted up to ${MAX_CHANGES} bottles in one call. Always send all changes together, never one call per bottle. ` +
      `Only the fields given are changed. If more than ${PREVIEW_ABOVE} bottles would lose their star or score, nothing is saved yet: the answer is a preview with a ` +
      'confirm code; show it to the user, and only if they agree repeat the same call with the code. Every change can be undone with undo_change.',
    inputSchema: {
      type: 'object',
      properties: {
        changes: {
          type: 'array', minItems: 1, maxItems: MAX_CHANGES,
          items: {
            type: 'object',
            properties: {
              sku: { type: 'string' },
              on_shortlist: { type: 'boolean' },
              tasted: { type: 'boolean' },
              score: { type: ['number', 'null'], minimum: 0, maximum: 100, description: 'Out of 100. null removes the score.' },
            },
            required: ['sku'], additionalProperties: false,
          },
        },
        confirm: { type: 'string', description: 'The code from the preview, once the user has agreed.' },
      },
      required: ['changes'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  async run(ctx, args) {
    const raw = args.objects('changes', MAX_CHANGES);
    const wanted = new Map<string, { on_shortlist?: boolean; tasted?: boolean; score?: number | null }>();
    const mine = await ctx.bottles();
    const unknown: string[] = [];
    for (const c of raw) {
      for (const k of Object.keys(c)) if (!['sku', 'on_shortlist', 'tasted', 'score'].includes(k)) throw new ToolError(`Unknown field "${k}" in a change`);
      if (typeof c.sku !== 'string') throw new ToolError('Every change needs a "sku"');
      for (const k of ['on_shortlist', 'tasted']) if (c[k] !== undefined && typeof c[k] !== 'boolean') throw new ToolError(`"${k}" must be true or false (${c.sku})`);
      if (c.score !== undefined && c.score !== null && !(typeof c.score === 'number' && c.score >= 0 && c.score <= 100)) {
        throw new ToolError(`"score" must be from 0 to 100, or null (${c.sku})`);
      }
      const main = ctx.mainSku(c.sku);
      if (ctx.market.rowsOf(c.sku).length === 0 && !mine.has(main)) {
        unknown.push(c.sku);
        continue;
      }
      const { sku, ...fields } = c;
      wanted.set(main, { ...wanted.get(main), ...fields });
    }

    const edits: LogEntry[] = [];
    const changes: BottleChange[] = [];
    const tally = { added: 0, removed: 0, scored: 0, scores_removed: 0, tasted: 0, untasted: 0 };
    const losing: { sku: string; name: string; loses: string }[] = [];
    let unchanged = 0;
    for (const [main, c] of wanted) {
      const e: Entry | undefined = mine.get(main);
      const now: State = e === undefined ? NOTHING : [e.favourite ? 1 : 0, e.sampled ? 1 : 0, e.score];
      const next: State = [
        c.on_shortlist === undefined ? now[0] : c.on_shortlist ? 1 : 0,
        c.tasted === undefined ? now[1] : c.tasted ? 1 : 0,
        c.score === undefined ? now[2] : c.score,
      ];
      if (sameState(now, next)) {
        unchanged++;
        continue;
      }
      if (next[0] !== now[0]) tally[next[0] === 1 ? 'added' : 'removed']++;
      if (next[1] !== now[1]) tally[next[1] === 1 ? 'tasted' : 'untasted']++;
      if (next[2] !== now[2]) tally[next[2] === null ? 'scores_removed' : 'scored']++;
      const loses = [next[0] < now[0] ? 'star' : '', next[2] === null && now[2] !== null ? `score ${now[2]}` : ''].filter((x) => x !== '');
      if (loses.length > 0) losing.push({ sku: main, name: e !== undefined && e.rows.length > 0 ? ctx.market.nameOf(e.rows[0]) : main, loses: loses.join(' and ') });

      // What is stored under the bottle's older skus moves to its main one. On the main sku only the fields asked for or moved are
      // written, so an edit made elsewhere at the same moment keeps the others.
      const stored = new Map((e?.stored ?? []).map((b): [string, State] => [b.sku, [b.favourite ? 1 : 0, b.sampled ? 1 : 0, b.score]]));
      const was = stored.get(main) ?? NOTHING;
      const change: BottleChange = { sku: main };
      if (c.on_shortlist !== undefined || was[0] !== next[0]) change.favourite = next[0] === 1;
      if (c.tasted !== undefined || was[1] !== next[1]) change.sampled = next[1] === 1;
      if (c.score !== undefined || was[2] !== next[2]) change.score = next[2];
      changes.push(change);
      const entry: LogEntry = [[main, was, next]];
      for (const [sku, before] of stored) {
        if (sku === main) continue;
        entry.push([sku, before, NOTHING]);
        changes.push({ sku, favourite: false, sampled: false, score: null });
      }
      edits.push(entry);
    }

    const report = {
      ...Object.fromEntries(Object.entries(tally).filter(([, n]) => n > 0)),
      unchanged,
      ...(unknown.length > 0 ? { unknown_skus: unknown.slice(0, 50), unknown_total: unknown.length } : {}),
    };
    if (edits.length === 0) return { saved: false, reason: 'nothing to change', ...report };

    if (losing.length > PREVIEW_ABOVE) {
      const given = args.text('confirm');
      const expires = given === null ? NaN : parseInt(given.split('-')[0], 36);
      if (given === null || !(expires > Date.now()) || (await confirmCode(ctx, raw, expires)) !== given) {
        return {
          saved: false,
          ...(given === null ? {} : { problem: 'That confirm code is for another list or has expired.' }),
          needs_confirmation: `${losing.length} bottles would lose their star or score. Ask the user, then repeat this exact call with "confirm".`,
          confirm: await confirmCode(ctx, raw, Date.now() + CONFIRM_MS),
          ...report,
          would_lose: losing.slice(0, 50),
        };
      }
    }

    const summary = Object.entries(tally).filter(([, n]) => n > 0).map(([k, n]) => `${n} ${k.replace('_', ' ')}`).join(', ');
    const change_id = await saveEdits(ctx, edits, changes, summary);
    return { saved: true, change_id, ...report };
  },
};

// ?2 = [entry, sku, before, after] rows. An entry is put back whole, and only if every field it changed still has the value it was
// given; the fields it did not change are left as they are now. Checked in the same statement that writes, so no edit can slip in between.
const UNDO = `WITH l AS (
    SELECT value->>0 AS entry, value->>1 AS sku, value->>'$[2][0]' AS f0, value->>'$[2][1]' AS t0, value->>'$[2][2]' AS s0,
           value->>'$[3][0]' AS f1, value->>'$[3][1]' AS t1, value->>'$[3][2]' AS s1 FROM json_each(?2)
  ), n AS (
    SELECT l.*, coalesce(b.favourite, 0) AS f, coalesce(b.sampled, 0) AS t, b.score AS s
    FROM l LEFT JOIN user_bottles b ON b.user_id = ?1 AND b.sku = l.sku
  )
  INSERT INTO user_bottles (user_id, sku, favourite, sampled, score, updated_at)
  SELECT ?1, sku, iif(f0 <> f1, f0, f), iif(t0 <> t1, t0, t), iif(s0 IS NOT s1, s0, s), ?3 FROM n
  WHERE entry NOT IN (SELECT entry FROM n WHERE (f0 <> f1 AND f <> f1) OR (t0 <> t1 AND t <> t1) OR (s0 IS NOT s1 AND s IS NOT s1))
    AND EXISTS (SELECT 1 FROM change_log WHERE user_id = ?1 AND changed_at = ?4 AND change_id = ?5 AND undone_at IS NULL)
  ON CONFLICT (user_id, sku) DO UPDATE
    SET favourite = excluded.favourite, sampled = excluded.sampled, score = excluded.score, updated_at = excluded.updated_at
  RETURNING sku`;

const undoChange: Tool = {
  scope: 'shortlist',
  cost: 2,
  def: {
    name: 'undo_change',
    title: 'Undo a shortlist change',
    description:
      `Undo an earlier update_shortlist: the last one unless a change id is given. The last ${KEPT_CHANGES} are kept. Bottles edited since then, for example on the site, are left alone and listed.`,
    inputSchema: { type: 'object', properties: { change_id: { type: 'string' } }, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  async run(ctx, args) {
    const { DB } = ctx.env;
    const id = args.text('change_id', 20);
    const log = await DB.prepare(
      `SELECT changed_at, change_id, summary, before FROM change_log
       WHERE user_id = ?1 AND undone_at IS NULL AND (?2 IS NULL OR change_id = ?2) ORDER BY changed_at DESC LIMIT 1`,
    ).bind(ctx.userId, id).first<{ changed_at: number; change_id: string; summary: string; before: string }>();
    if (log === null) throw new ToolError(id === null ? 'There is no change left to undo.' : `No change "${id}" that can still be undone.`);

    const entries = JSON.parse(log.before) as LogEntry[];
    const rows = JSON.stringify(entries.flatMap((entry, i) => entry.map(([sku, before, after]) => [i, sku, before, after])));
    const at = Date.now();
    const [written, , marked] = await DB.batch<{ sku: string }>([
      DB.prepare(UNDO).bind(ctx.userId, rows, at, log.changed_at, log.change_id),
      DB.prepare('DELETE FROM user_bottles WHERE user_id = ?1 AND favourite = 0 AND sampled = 0 AND score IS NULL').bind(ctx.userId),
      DB.prepare('UPDATE change_log SET undone_at = ?4 WHERE user_id = ?1 AND changed_at = ?2 AND change_id = ?3 AND undone_at IS NULL')
        .bind(ctx.userId, log.changed_at, log.change_id, at),
    ]);
    if (marked.meta.changes === 0) throw new ToolError(`Change "${log.change_id}" was undone a moment ago.`);
    const back = new Set(written.results.map((r) => r.sku));
    const skipped = entries.map(([[main]]) => main).filter((main) => !back.has(main));
    const nameOf = (sku: string) => {
      const rows = ctx.market.rowsOf(sku);
      return { sku, name: rows.length > 0 ? ctx.market.nameOf(rows[0]) : sku, link: itemLink(ctx, sku) };
    };
    return {
      undone: { change_id: log.change_id, what: log.summary, when: new Date(log.changed_at).toISOString() },
      bottles_restored: entries.length - skipped.length,
      ...(skipped.length > 0 ? { left_alone_because_edited_since: skipped.slice(0, 50).map(nameOf), left_alone_total: skipped.length } : {}),
    };
  },
};

// ── Settings (KV, like the site) ────────────────────────────────────────────

const setMyStores: Tool = {
  scope: 'settings',
  cost: 2,
  def: {
    name: 'set_my_stores',
    title: 'Change my saved stores',
    description: 'Add stores to, or remove them from, the user\'s saved stores. Alert rules that use the saved stores follow the new list.',
    inputSchema: {
      type: 'object',
      properties: {
        add: { type: 'array', items: { type: 'string' }, description: 'Store ids or names.' },
        remove: { type: 'array', items: { type: 'string' } },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  async run(ctx, args) {
    const all = ctx.market.header.stores;
    const ids = (name: string) => (args.list(name, 150) ?? []).map((s) => all[storeIndex(ctx.market, s)][0]);
    const add = ids('add');
    const remove = new Set(ids('remove'));
    if (add.length + remove.size === 0) throw new ToolError('Give stores to "add" or "remove"');
    const before = await ctx.myStores();
    const next = [...new Set([...before, ...add])].filter((id) => !remove.has(id));
    const changed = next.length !== before.length || next.some((id, i) => id !== before[i]);
    if (changed) await putAccountResource(ctx.env as unknown as Env, ctx.userId, 'stores', next);
    const label = new Map(all.map(([id, name]) => [id, name]));
    return { saved: changed, saved_stores: next.map((id) => ({ id, name: label.get(id) ?? 'no longer tracked' })) };
  },
};

const EVENTS = { price_drop: 'PRICE_DROP', new_arrival: 'GLOBAL_NEW', back_in_stock: 'GLOBAL_RETURN', sold_out: 'OUT_OF_STOCK' } as const;
const MAX_RULES = 50; // Same as validate.ts, which drops the ones above it without saying so.

const setAlertRule: Tool = {
  scope: 'settings',
  cost: 2,
  def: {
    name: 'set_alert_rule',
    title: 'Change an email alert rule',
    description:
      'Create, change, switch on or off, or delete ONE of the user\'s email alert rules; the others are never touched. Get rule ids from get_settings. ' +
      'For "update", only the fields given change; an empty list removes that filter.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['create', 'update', 'switch_on', 'switch_off', 'delete'] },
        id: { type: 'string', description: 'Needed for everything except "create".' },
        event: { type: 'string', enum: Object.keys(EVENTS), description: 'Needed for "create".' },
        bottles: { type: 'string', enum: ['shortlist', 'all'], description: 'Which bottles. Needed for "create".' },
        types: { type: 'array', items: { type: 'string', enum: [...TYPES] } },
        stores: { type: 'array', items: { type: 'string' }, description: 'Store ids or names, or ["mine"] to follow the saved stores.' },
        whole_market: {
          type: 'boolean',
          description: 'true = only when it is new, back or sold out across all stores; false = at any single matching store. Not for price drops.',
        },
        name_has_any: { type: 'array', items: { type: 'string' }, maxItems: 16 },
        name_has_none: { type: 'array', items: { type: 'string' }, maxItems: 16 },
        min_drop_dollars: { type: 'number', minimum: 0 },
        min_drop_percent: { type: 'number', minimum: 0, maximum: 100 },
        only_if_cheapest: { type: 'boolean', description: 'Price drops only.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  async run(ctx, args) {
    const env = ctx.env as unknown as Env;
    const details = await getDetails(env, ctx.userId);
    if (details === null) throw new Error(`No details for ${ctx.userId}`);
    const rules = [...(details.emailNotifications?.rules ?? [])];
    const action = args.oneOf('action', ['create', 'update', 'switch_on', 'switch_off', 'delete'])!;
    const labels = new Map(ctx.market.header.stores.map(([id, name]) => [id, name]));

    const id = args.text('id');
    const at = rules.findIndex((r) => r.id === id);
    if (action !== 'create' && at === -1) throw new ToolError(`No alert rule with id "${id}". See get_settings.`);
    if (action === 'create' && rules.length >= MAX_RULES) throw new ToolError(`The user already has ${MAX_RULES} rules, the most allowed.`);

    const save = async (next: EmailRuleV1[]) => {
      try {
        await putAccountResource(env, ctx.userId, 'details', validateDetails({ ...details, emailNotifications: { version: 1, rules: next } }));
      } catch (err) {
        if (err instanceof Error && /must|invalid/i.test(err.message)) throw new ToolError(err.message);
        throw err;
      }
    };
    if (action === 'delete') {
      const [gone] = rules.splice(at, 1);
      await save(rules);
      return { deleted: ruleInWords(gone, labels), rules_left: rules.length };
    }

    let rule: EmailRuleV1;
    if (action === 'switch_on' || action === 'switch_off') rule = { ...rules[at], enabled: action === 'switch_on' };
    else {
      const event = args.oneOf('event', Object.keys(EVENTS) as (keyof typeof EVENTS)[]);
      const bottles = args.oneOf('bottles', ['shortlist', 'all']);
      if (action === 'create' && (event === null || bottles === null)) throw new ToolError('"create" needs "event" and "bottles"');
      const old = action === 'create' ? null : rules[at];
      const f: NonNullable<EmailRuleV1['filters']> = { ...old?.filters };
      const listInto = (arg: string, key: 'spiritTypes' | 'keywordsAny' | 'keywordsNone') => {
        const v = args.list(arg, 16);
        if (v === null) return;
        if (v.length === 0) delete f[key];
        else f[key] = v;
      };
      listInto('types', 'spiritTypes');
      for (const t of f.spiritTypes ?? []) if (!TYPES.includes(t as any)) throw new ToolError(`"types" must be from: ${TYPES.join(', ')}`);
      listInto('name_has_any', 'keywordsAny');
      listInto('name_has_none', 'keywordsNone');
      const stores = args.list('stores', 150);
      if (stores !== null) {
        delete f.useMyStores;
        delete f.storeId;
        delete f.storeIds;
        if (stores.some((s) => s.trim().toLowerCase() === 'mine')) {
          if (stores.length > 1) throw new ToolError('Use either "mine" or named stores, not both');
          f.useMyStores = true;
        } else if (stores.length > 0) f.storeIds = stores.map((s) => ctx.market.header.stores[storeIndex(ctx.market, s)][0]);
      }
      const eventType = event === null ? old!.eventType : EVENTS[event];
      const across = args.flag('whole_market');
      if (across !== null) f.acrossMarket = across;
      const abs = args.number('min_drop_dollars', 0, 100000);
      const pct = args.number('min_drop_percent', 0, 100);
      const cheapest = args.flag('only_if_cheapest');
      if (eventType === 'PRICE_DROP') {
        if (across !== null) throw new ToolError('"whole_market" does not apply to price drops');
        if (abs !== null) f.minDropAbs = abs;
        if (pct !== null) f.minDropPct = pct;
        if (cheapest !== null) f.requireCheapestNow = cheapest;
      } else if (abs !== null || pct !== null || cheapest !== null) throw new ToolError('Minimum drops and "only_if_cheapest" are for price drops only');
      rule = {
        id: old === null ? crypto.randomUUID() : old.id,
        enabled: old === null ? true : old.enabled,
        scope: bottles === null ? old!.scope : bottles,
        eventType,
        ...(Object.keys(f).length > 0 ? { filters: f } : {}),
      };
    }
    if (action === 'create') rules.push(rule);
    else rules[at] = rule;
    await save(rules);
    return { saved: true, id: rule.id, on: rule.enabled, rule: ruleInWords(rule, labels) };
  },
};

export const WRITE_TOOLS: Tool[] = [matchBottles, updateShortlist, undoChange, setMyStores, setAlertRule];
