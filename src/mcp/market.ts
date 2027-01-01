import type { QueryRule } from '../public_api';

// Reader for market.bin (spirit-tracker tools/lib/market_bin.mjs, which documents the layout): every tracked bottle and offer
// as number columns. Nothing is parsed or split up front, so matching a whole shortlist stays within the Free plan's 10 ms.

const FORMAT = 1;
export const DAY_MS = 86_400_000;

type StoreRow = [id: string, label: string, region: string, cities: string[], favourite: boolean];
type FileRow = [name: string, type: string | null, stock: 'in' | 'out', bytes: number];

type Header = {
  format: number;
  generatedAt: string;
  seed: number;
  thresholds: { stapleMax: number; rareMin: number };
  queryRules: QueryRule[];
  stores: StoreRow[];
  files: FileRow[];
  cols: Record<string, [type: 'u8' | 'u16' | 'u32' | 'i32' | 'f32', at: number, length: number]>;
};

const TYPES = { u8: Uint8Array, u16: Uint16Array, u32: Uint32Array, i32: Int32Array, f32: Float32Array };

export type Filter = {
  words: string[];
  stock: 'in' | 'out';
  types: Set<string> | null;
  stores: Set<number> | null;
  // Cents.
  minPrice: number | null;
  maxPrice: number | null;
  minSize: number | null;
  maxSize: number | null;
  minRarity: number | null;
  maxRarity: number | null;
  // Days since 1970.
  newSince: number | null;
  dropSince: number | null;
  eventSince: number | null;
};

/** One product row and which of its offers passed the filter (as offer indexes). price = cheapest of them in cents, 0 = unknown. */
export type Hit = { row: number; offers: number[]; price: number };

export class Market {
  readonly header: Header;
  // Per product row. first: day first seen, negative when that is only the day tracking began.
  readonly file: Uint8Array;
  readonly at: Uint32Array;
  readonly bytes: Uint32Array;
  readonly rarity: Float32Array;
  readonly first: Int32Array;
  readonly offers: Uint32Array;
  // Per offer. drop: day the price fell to today's; was: the price before its last change; event: day restocked or sold out. 0 = none.
  readonly store: Uint8Array;
  readonly price: Uint32Array;
  readonly was: Uint32Array;
  readonly size: Uint32Array;
  readonly pack: Uint8Array;
  readonly drop: Uint16Array;
  readonly event: Uint16Array;

  private readonly skuHash: Uint32Array;
  private readonly skuRow: Uint16Array;
  private readonly nameAt: Uint32Array;
  private readonly name: Uint8Array;
  private readonly idAt: Uint32Array;
  private readonly id: Uint8Array;
  private readonly textAt: Uint32Array;
  private readonly textBytes: Uint8Array;
  private text: string | null = null;
  private readonly decoder = new TextDecoder();

  constructor(buf: ArrayBuffer) {
    const headerBytes = new DataView(buf).getUint32(0, true);
    this.header = JSON.parse(this.decoder.decode(new Uint8Array(buf, 4, headerBytes))) as Header;
    if (this.header.format !== FORMAT) throw new Error(`market.bin has format ${this.header.format}, this worker reads ${FORMAT}`);
    const base = (4 + headerBytes + 3) & ~3;
    const col = <T>(key: string): T => {
      const [type, at, length] = this.header.cols[key];
      return new TYPES[type](buf, base + at, length) as T;
    };
    this.file = col('file');
    this.at = col('at');
    this.bytes = col('bytes');
    this.rarity = col('rarity');
    this.first = col('first');
    this.offers = col('offers');
    this.store = col('store');
    this.price = col('price');
    this.was = col('was');
    this.size = col('size');
    this.pack = col('pack');
    this.drop = col('drop');
    this.event = col('event');
    this.skuHash = col('skuHash');
    this.skuRow = col('skuRow');
    this.nameAt = col('nameAt');
    this.name = col('name');
    this.idAt = col('idAt');
    this.id = col('id');
    this.textAt = col('textAt');
    this.textBytes = col('text');
  }

  /** The product rows a sku belongs to: at most one per stock state, in stock first. Empty = in no current file. */
  rowsOf(sku: string): number[] {
    let h = this.header.seed >>> 0;
    for (let i = 0; i < sku.length; i++) h = Math.imul(h ^ sku.charCodeAt(i), 16777619);
    h >>>= 0;
    const H = this.skuHash;
    let lo = 0;
    let hi = H.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (H[mid] < h) lo = mid + 1;
      else hi = mid;
    }
    const rows: number[] = [];
    // The build guarantees that no two known skus share a hash, but an unknown one could hit a known one's.
    for (; H[lo] === h; lo++) if (rows.length > 0 || this.skusOf(this.skuRow[lo]).includes(sku)) rows.push(this.skuRow[lo]);
    return rows.sort((a, b) => Number(this.stockOf(a) === 'out') - Number(this.stockOf(b) === 'out'));
  }

  nameOf(row: number): string {
    return this.decoder.decode(this.name.subarray(this.nameAt[row], this.nameAt[row + 1]));
  }

  /** The product's main sku first, then every other sku it is known by. */
  skusOf(row: number): string[] {
    return this.decoder.decode(this.id.subarray(this.idAt[row], this.idAt[row + 1])).split(' ');
  }

  typeOf(row: number): string | null {
    return this.header.files[this.file[row]][1];
  }

  stockOf(row: number): 'in' | 'out' {
    return this.header.files[this.file[row]][2];
  }

  tierOf(row: number): 'common' | 'rare' | 'widely available' | null {
    const r = this.rarity[row];
    if (r < 0) return null;
    return r >= this.header.thresholds.rareMin ? 'rare' : r <= this.header.thresholds.stapleMax ? 'widely available' : 'common';
  }

  /** Which rows contain every word. A word is a substring of the row's search text, or a whole word if it is one letter. */
  private rowsWithWords(words: string[]): Uint8Array {
    if (this.text === null) this.text = new TextDecoder('latin1').decode(this.textBytes);
    const text = this.text;
    const at = this.textAt;
    const needles = words.map((w) => (w.length === 1 ? ` ${w} ` : w)).sort((a, b) => b.length - a.length);
    const found = new Uint8Array(this.file.length);
    let row = 0;
    for (let p = text.indexOf(needles[0]); p !== -1; ) {
      while (at[row + 1] <= p) row++;
      const end = at[row + 1];
      let all = true;
      for (let i = 1; i < needles.length && all; i++) {
        const q = text.slice(at[row], end).indexOf(needles[i]);
        all = q !== -1;
      }
      if (all) found[row] = 1;
      p = text.indexOf(needles[0], end);
    }
    return found;
  }

  /** Bottles for a typed name. fits: rows with every word; partial: only if there are none, rows with most of them. Best first,
   *  one row per product. Numbers must be whole words, so that "12" does not find 2012. */
  closest(words: string[], ignore: Set<string>): { fits: number[]; partial: number[] } {
    if (this.text === null) this.text = new TextDecoder('latin1').decode(this.textBytes);
    const text = this.text;
    const at = this.textAt;
    const needles = words
      .map((w) => {
        const number = /^\d+$/.test(w);
        return { find: number ? ` ${w}` : w.length === 1 ? ` ${w} ` : w, number, weight: number ? 2 : Math.min(w.length, 8) / 2 };
      })
      .sort((a, b) => b.weight - a.weight || b.find.length - a.find.length);
    // A number must stand alone or carry its unit: "35" is in "35 year" and "35yr", not in "350".
    const next = (s: string, n: { find: string; number: boolean }, from: number): number => {
      let p = s.indexOf(n.find, from);
      while (n.number && p !== -1 && s[p + n.find.length] !== ' ' && s[p + n.find.length] !== 'y') p = s.indexOf(n.find, p + 1);
      return p;
    };
    const full = needles.reduce((n, x) => n + x.weight, 0);
    const scored = new Map<number, number>();
    // A misspelt or missing word must not hide the bottle, so the second-heaviest word gets a turn when the heaviest finds no fit.
    for (const anchor of needles.slice(0, 2)) {
      let row = 0;
      for (let p = next(text, anchor, 0); p !== -1; ) {
        while (at[row + 1] <= p) row++;
        if (!scored.has(row)) {
          const line = text.slice(at[row], at[row + 1]);
          let got = 0;
          for (const n of needles) if (next(line, n, 0) !== -1) got += n.weight;
          scored.set(row, got);
        }
        p = next(text, anchor, at[row + 1]);
      }
      if ([...scored.values()].includes(full)) break;
    }
    const best = Math.max(0, ...scored.values());
    if (best < full * 0.5) return { fits: [], partial: [] };
    // The text also holds other shops' names and related distilleries, so the closest is the one whose own name has the words and
    // the fewest others.
    const distance = (r: number) => {
      const has = new Set(this.nameOf(r).toLowerCase().replace(/\b\d+(\.\d+)?\s*(ml|cl|l)\b/g, ' ').match(/[a-z]+|\d+/g));
      const missing = words.filter((w) => !has.has(w)).length;
      return missing * 100 + [...has].filter((w) => !words.includes(w) && !ignore.has(w)).length;
    };
    const top = [...scored].filter(([, got]) => got >= best - 1e-9).map(([r]) => ({ r, d: distance(r) }))
      .sort((a, b) => a.d - b.d || Number(this.stockOf(a.r) === 'out') - Number(this.stockOf(b.r) === 'out')).map((x) => x.r);
    const rows: number[] = [];
    const seen = new Set<string>();
    for (const r of top) {
      const sku = this.skusOf(r)[0];
      if (seen.has(sku)) continue;
      seen.add(sku);
      rows.push(r);
    }
    return best >= full - 1e-9 ? { fits: rows, partial: [] } : { fits: [], partial: rows };
  }

  /** `only`: look at these rows instead of the whole market. */
  find(f: Filter, only: number[] | null): Hit[] {
    const textOk = f.words.length > 0 ? this.rowsWithWords(f.words) : null;
    const fileOk = this.header.files.map(([, type, stock]) => stock === f.stock && (f.types === null || (type !== null && f.types.has(type))));
    const storeOk = this.header.stores.map((_, i) => f.stores === null || f.stores.has(i));
    const hits: Hit[] = [];
    const count = only === null ? this.file.length : only.length;
    for (let n = 0; n < count; n++) {
      const r = only === null ? n : only[n];
      if (!fileOk[this.file[r]]) continue;
      if (textOk !== null && textOk[r] === 0) continue;
      if (f.minRarity !== null && this.rarity[r] < f.minRarity) continue;
      if (f.maxRarity !== null && (this.rarity[r] < 0 || this.rarity[r] > f.maxRarity)) continue;
      if (f.newSince !== null && this.first[r] < Math.max(f.newSince, 1)) continue;
      const offers: number[] = [];
      let price = 0;
      for (let k = this.offers[r]; k < this.offers[r + 1]; k++) {
        if (!storeOk[this.store[k]]) continue;
        const p = this.price[k];
        if (f.minPrice !== null && (p === 0 || p < f.minPrice)) continue;
        if (f.maxPrice !== null && (p === 0 || p > f.maxPrice)) continue;
        const size = this.size[k];
        // An unstated size passes: many shops never state one.
        if (size !== 0 && ((f.minSize !== null && size < f.minSize) || (f.maxSize !== null && size > f.maxSize))) continue;
        if (f.dropSince !== null && this.drop[k] < Math.max(f.dropSince, 1)) continue;
        if (f.eventSince !== null && this.event[k] < Math.max(f.eventSince, 1)) continue;
        offers.push(k);
        if (p !== 0 && (price === 0 || p < price)) price = p;
      }
      if (offers.length > 0) hits.push({ row: r, offers, price });
    }
    return hits;
  }
}

export const ANY: Filter = {
  words: [], stock: 'in', types: null, stores: null, minPrice: null, maxPrice: null, minSize: null, maxSize: null,
  minRarity: null, maxRarity: null, newSince: null, dropSince: null, eventSince: null,
};
