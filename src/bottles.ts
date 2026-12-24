import type { Env } from './types';
import { getAccountResource } from './storage';

// Stars, tasted marks and scores, one D1 row per bottle. They used to be three KV values per user, where every edit rewrote the
// whole list from a copy that could be a minute old, so two devices could undo each other's edits.

type Store = Pick<Env, 'AUTH_KV' | 'DB'>;

export type Bottle = { sku: string; favourite: boolean; sampled: boolean; score: number | null };
/** A field left out stays as it is. */
export type BottleChange = { sku: string; favourite?: boolean; sampled?: boolean; score?: number | null };
export type ListName = 'favourites' | 'sampled' | 'score';

const FIELD = { favourites: 'favourite', sampled: 'sampled', score: 'score' } as const;

// Edits from every device and app count towards this. The whole account shares 100,000 row writes a day.
export const CHANGES_PER_DAY = 10000;
const MAX_CHANGES = 5000;

/** Answered with 429, like Cloudflare's own daily limits. */
export class TooManyChanges extends Error {}

const bit = (v: boolean | undefined): number | null => (v === undefined ? null : v ? 1 : 0);

// What each changed bottle will be. In ?2, columns 1 and 2 are null for "leave as is"; column 3 says whether column 4, which may
// itself be null, is to be written.
const RESULT = `WITH c AS (
    SELECT value->>0 AS sku, value->>1 AS favourite, value->>2 AS sampled, value->>3 AS has_score, value->>4 AS score FROM json_each(?2)
  ), n AS (
    SELECT c.sku, coalesce(c.favourite, b.favourite, 0) AS favourite, coalesce(c.sampled, b.sampled, 0) AS sampled,
           CASE WHEN c.has_score = 1 THEN c.score ELSE b.score END AS score
    FROM c LEFT JOIN user_bottles b ON b.user_id = ?1 AND b.sku = c.sku
  )`;

/** Statements for one user's changes; run them as one batch. A row that would not change is not written, and one left with no
 *  star, no tasted mark and no score is deleted. */
export function changeStatements(env: Pick<Env, 'DB'>, userId: string, changes: BottleChange[], at: number): D1PreparedStatement[] {
  const rows = JSON.stringify(
    changes.map((c) => [c.sku, bit(c.favourite), bit(c.sampled), c.score === undefined ? 0 : 1, c.score === undefined ? null : c.score]),
  );
  return [
    env.DB.prepare(
      `${RESULT} DELETE FROM user_bottles
       WHERE user_id = ?1 AND sku IN (SELECT sku FROM n WHERE favourite = 0 AND sampled = 0 AND score IS NULL)`,
    ).bind(userId, rows),
    env.DB.prepare(
      `${RESULT} INSERT INTO user_bottles (user_id, sku, favourite, sampled, score, updated_at)
       SELECT ?1, sku, favourite, sampled, score, ?3 FROM n WHERE favourite = 1 OR sampled = 1 OR score IS NOT NULL
       ON CONFLICT (user_id, sku) DO UPDATE
         SET favourite = excluded.favourite, sampled = excluded.sampled, score = excluded.score, updated_at = excluded.updated_at
         WHERE user_bottles.favourite <> excluded.favourite OR user_bottles.sampled <> excluded.sampled
            OR user_bottles.score IS NOT excluded.score`,
    ).bind(userId, rows, at),
  ];
}

/** Marks a new account as having nothing to copy from KV. */
export async function markNewAccount(env: Store, userId: string): Promise<void> {
  await env.DB.prepare('INSERT INTO user_state (user_id, imported_at) VALUES (?1, ?2)').bind(userId, Date.now()).run();
}

/** Copies a user's KV lists the first time they are needed. The marker is written last and everything before it requires it to be
 *  absent, all in one transaction, so two requests at once cannot import twice or bring back a bottle that was just removed.
 *  Rows without a marker are left from before a rollback (scripts/bottles_from_kv.mjs) and give way to KV. */
async function importFromKv(env: Store, userId: string): Promise<void> {
  const [favourites, sampled, score] = await Promise.all(
    (['favourites', 'sampled', 'score'] as const).map((r) => getAccountResource(env, userId, r)),
  );
  const byId = new Map<string, [sku: string, favourite: number, sampled: number, score: number | null]>();
  const rowFor = (sku: string) => {
    let row = byId.get(sku);
    if (row === undefined) byId.set(sku, (row = [sku, 0, 0, null]));
    return row;
  };
  // null = the list was never written (accounts older than that list).
  for (const sku of (favourites ?? []) as string[]) rowFor(sku)[1] = 1;
  for (const sku of (sampled ?? []) as string[]) rowFor(sku)[2] = 1;
  for (const [sku, n] of Object.entries((score ?? {}) as Record<string, number>)) rowFor(sku)[3] = n;

  const at = Date.now();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM user_bottles WHERE user_id = ?1 AND NOT EXISTS (SELECT 1 FROM user_state WHERE user_id = ?1)').bind(userId),
    env.DB.prepare(
      `INSERT INTO user_bottles (user_id, sku, favourite, sampled, score, updated_at)
       SELECT ?1, value->>0, value->>1, value->>2, value->>3, ?3 FROM json_each(?2)
       WHERE NOT EXISTS (SELECT 1 FROM user_state WHERE user_id = ?1)`,
    ).bind(userId, JSON.stringify([...byId.values()]), at),
    env.DB.prepare('INSERT INTO user_state (user_id, imported_at) VALUES (?1, ?2) ON CONFLICT DO NOTHING').bind(userId, at),
  ]);
}

const listStatement = (env: Store, userId: string) =>
  env.DB.prepare('SELECT sku, favourite, sampled, score FROM user_bottles WHERE user_id = ?1').bind(userId);
const stateStatement = (env: Store, userId: string) => env.DB.prepare('SELECT 1 AS x FROM user_state WHERE user_id = ?1').bind(userId);

export async function ensureImported(env: Store, userId: string): Promise<void> {
  if ((await stateStatement(env, userId).first()) === null) await importFromKv(env, userId);
}

export async function readBottles(env: Store, userId: string): Promise<Bottle[]> {
  const [state, list] = await env.DB.batch<any>([stateStatement(env, userId), listStatement(env, userId)]);
  let rows = list.results;
  if (state.results.length === 0) {
    await importFromKv(env, userId);
    rows = (await listStatement(env, userId).all<any>()).results;
  }
  return rows.map((r) => ({ sku: r.sku, favourite: r.favourite === 1, sampled: r.sampled === 1, score: r.score }));
}

export async function applyChanges(env: Store, userId: string, changes: BottleChange[]): Promise<void> {
  await ensureImported(env, userId);
  if (changes.length === 0) return;
  if (changes.length > MAX_CHANGES) throw new TooManyChanges(`At most ${MAX_CHANGES} bottles can be changed at once`);
  if (!(await countToday(env, `changed:${userId}`, CHANGES_PER_DAY, changes.length))) throw new TooManyChanges('Too many bottles changed today. Try again tomorrow.');
  await env.DB.batch(changeStatements(env, userId, changes, Date.now()));
}

/** The three lists in the shapes the site has always read. */
export function asLists(bottles: Bottle[]): { favourites: string[]; sampled: string[]; score: Record<string, number> } {
  const score: Record<string, number> = {};
  for (const b of bottles) if (b.score !== null) score[b.sku] = b.score;
  return {
    favourites: bottles.filter((b) => b.favourite).map((b) => b.sku),
    sampled: bottles.filter((b) => b.sampled).map((b) => b.sku),
    score,
  };
}

/** A whole list sent by PUT: everything in it is set, and everything stored but missing from it is cleared. Only differences count as changes. */
export async function replaceList(env: Store, userId: string, list: ListName, value: string[] | Record<string, number>): Promise<void> {
  const field = FIELD[list];
  const changes = new Map<string, BottleChange>();
  const wanted = new Map<string, true | number>(Array.isArray(value) ? value.map((sku) => [sku, true]) : Object.entries(value));
  for (const b of await readBottles(env, userId)) {
    if (wanted.get(b.sku) === b[field]) wanted.delete(b.sku);
    else if (!wanted.has(b.sku) && (list === 'score' ? b.score !== null : b[field] === true)) changes.set(b.sku, { sku: b.sku, [field]: list === 'score' ? null : false });
  }
  for (const [sku, v] of wanted) changes.set(sku, { sku, [field]: v });
  await applyChanges(env, userId, [...changes.values()]);
}

/** Adds to today's counter if that keeps it within the limit, and says whether it did. */
export async function countToday(env: Pick<Env, 'DB'>, name: string, limit: number, amount = 1): Promise<boolean> {
  if (amount > limit) return false;
  const day = new Date().toISOString().slice(0, 10);
  // Nothing is written once the limit is reached, so a flood costs reads only.
  const row = await env.DB.prepare(
    `INSERT INTO daily_count (day, name, n) VALUES (?1, ?2, ?4)
     ON CONFLICT (day, name) DO UPDATE SET n = n + ?4 WHERE n + ?4 <= ?3 RETURNING n`,
  ).bind(day, name, limit, amount).first<{ n: number }>();
  // The first count of a name today also clears out the days before.
  if (row?.n === amount) await env.DB.prepare('DELETE FROM daily_count WHERE day < ?1').bind(day).run();
  return row !== null;
}
