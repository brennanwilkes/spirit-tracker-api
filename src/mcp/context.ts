import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider';
import { readBottles, type Bottle } from '../bottles';
import { kvGetJson, keys } from '../storage';
import { BadRequest } from '../public_api';
import type { ToolDef, ToolResult } from './protocol';
import { Market } from './market';

export type McpEnv = {
  AUTH_KV: KVNamespace;
  OAUTH_KV: KVNamespace;
  DB: D1Database;
  TOOL_LIMIT: RateLimit;
  SIGN_IN_LIMIT: RateLimit;
  CONNECT_SECRET: string;
  MCP_ORIGIN: string;
  SITE_ORIGIN: string;
  // "on" offers the tools that change things.
  WRITE_TOOLS: string;
  OAUTH_PROVIDER: OAuthHelpers;
};

export type Scope = 'read' | 'shortlist' | 'settings';

/** A mistake in what the model sent: told to it as the tool's answer, so that it can correct itself. */
export { BadRequest as ToolError };

export type Tool = {
  def: ToolDef;
  scope: Scope;
  /** How much of the per-minute allowance a call uses. */
  cost: number;
  run(ctx: Ctx, args: Args): Promise<Record<string, unknown>>;
};

export const asResult = (value: unknown): ToolResult => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
export const asError = (message: string): ToolResult => ({ content: [{ type: 'text', text: message }], isError: true });

/** Checked access to a tool's arguments. */
export class Args {
  constructor(private readonly raw: Record<string, unknown>, def: ToolDef) {
    const known = Object.keys(def.inputSchema.properties);
    for (const k of Object.keys(raw)) if (!known.includes(k)) throw new BadRequest(`Unknown argument "${k}". This tool takes: ${known.join(', ') || 'nothing'}`);
    for (const k of def.inputSchema.required ?? []) if (raw[k] === undefined) throw new BadRequest(`"${k}" is required`);
  }

  private get(name: string): unknown {
    const v = this.raw[name];
    return v === null ? undefined : v;
  }

  has(name: string): boolean {
    return this.get(name) !== undefined;
  }

  text(name: string, max = 200): string | null {
    const v = this.get(name);
    if (v === undefined) return null;
    if (typeof v !== 'string' || v.length > max) throw new BadRequest(`"${name}" must be text of at most ${max} characters`);
    return v.trim() === '' ? null : v.trim();
  }

  number(name: string, min: number, max: number): number | null {
    const v = this.get(name);
    if (v === undefined) return null;
    if (typeof v !== 'number' || !(v >= min && v <= max)) throw new BadRequest(`"${name}" must be a number from ${min} to ${max}`);
    return v;
  }

  integer(name: string, min: number, max: number, unset: number): number {
    const v = this.number(name, min, max);
    if (v === null) return unset;
    if (!Number.isInteger(v)) throw new BadRequest(`"${name}" must be a whole number`);
    return v;
  }

  flag(name: string): boolean | null {
    const v = this.get(name);
    if (v === undefined) return null;
    if (typeof v !== 'boolean') throw new BadRequest(`"${name}" must be true or false`);
    return v;
  }

  oneOf<T extends string>(name: string, allowed: readonly T[]): T | null {
    const v = this.get(name);
    if (v === undefined) return null;
    if (!allowed.includes(v as T)) throw new BadRequest(`"${name}" must be one of: ${allowed.join(', ')}`);
    return v as T;
  }

  list(name: string, max: number): string[] | null {
    const v = this.get(name);
    if (v === undefined) return null;
    if (!Array.isArray(v) || v.length > max || v.some((x) => typeof x !== 'string')) throw new BadRequest(`"${name}" must be a list of at most ${max} texts`);
    return v as string[];
  }

  objects(name: string, max: number): Record<string, unknown>[] {
    const v = this.get(name);
    if (!Array.isArray(v) || v.length === 0 || v.length > max || v.some((x) => x === null || typeof x !== 'object' || Array.isArray(x))) {
      throw new BadRequest(`"${name}" must be a list of 1 to ${max} objects`);
    }
    return v as Record<string, unknown>[];
  }
}

/** A bottle on the user's lists. Everything stored under any sku of its product is folded into one entry, as the site does. */
export type Entry = {
  main: string;
  rows: number[];
  stored: Bottle[];
  favourite: boolean;
  sampled: boolean;
  score: number | null;
};

const MARKET_TTL_MS = 5 * 60 * 1000;
let cached: { at: number; url: string; market: Market } | null = null;

export class Ctx {
  private entries: Map<string, Entry> | null = null;
  private storeIds: string[] | null = null;
  market!: Market;

  constructor(readonly env: McpEnv, readonly userId: string) {}

  async loadMarket(fresh = false): Promise<Market> {
    const url = `${this.env.SITE_ORIGIN}/data/api/v1/market.bin`;
    if (fresh || cached === null || cached.url !== url || Date.now() - cached.at >= MARKET_TTL_MS) {
      const res = await fetch(fresh ? `${url}?t=${Date.now()}` : url, fresh ? {} : { cf: { cacheEverything: true, cacheTtlByStatus: { '200-299': 300 } } });
      if (!res.ok) throw new Error(`market.bin: HTTP ${res.status}`);
      cached = { at: Date.now(), url, market: new Market(await res.arrayBuffer()) };
    }
    this.market = cached.market;
    return this.market;
  }

  mainSku(sku: string): string {
    const rows = this.market.rowsOf(sku);
    return rows.length > 0 ? this.market.skusOf(rows[0])[0] : sku;
  }

  /** The user's bottles by main sku. */
  async bottles(): Promise<Map<string, Entry>> {
    if (this.entries !== null) return this.entries;
    const out = new Map<string, Entry>();
    for (const b of await readBottles(this.env, this.userId)) {
      const rows = this.market.rowsOf(b.sku);
      const main = rows.length > 0 ? this.market.skusOf(rows[0])[0] : b.sku;
      const e = out.get(main);
      if (e === undefined) {
        out.set(main, { main, rows, stored: [b], favourite: b.favourite, sampled: b.sampled, score: b.score });
        continue;
      }
      e.stored.push(b);
      e.favourite ||= b.favourite;
      e.sampled ||= b.sampled;
      // A score stored under the main sku wins over one left under an older sku.
      if (b.score !== null && (e.score === null || b.sku === main)) e.score = b.score;
    }
    this.entries = out;
    return out;
  }

  async myStores(): Promise<string[]> {
    if (this.storeIds === null) this.storeIds = (await kvGetJson<string[]>(this.env.AUTH_KV, keys.acct(this.userId, 'stores'))) ?? [];
    return this.storeIds;
  }
}
