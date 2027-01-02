// The subject line and the short summary above the rows of an alert email.
import type { MatchedEmailEvent } from "./email_alert";
import type { EmailEventPackV1 } from "./types";

export type StoreSale = { count: number; maxPct: number };
export type Tone = "rare" | "sale" | "new" | "out";
export type SummaryLine = { label: string; tone: Tone; name: string; detail: string; sku: string };
export type Summary = { subject: string; lines: SummaryLine[]; counts: string };

const SALE_MIN_BOTTLES = 10;
const SALE_MIN_PCT = 5;
// A bigger cut is nearly always a store correcting a wrong price or size.
const MAX_BELIEVABLE_PCT = 60;
const MAX_LINES = 4;
const MAX_RARE = 3;
const MAX_SALES = 2;
// Minis of sought-after bottles score as rare too.
const RARE_MIN_PRICE = 40;
// Below this the subject and the rows say everything.
const SUMMARY_MIN_UPDATES = 4;

/** Stores with a general sale, counted over every listing of the run and not only the rows one user gets. */
export function storeSales(pack: EmailEventPackV1): Map<string, StoreSale> {
  const all = new Map<string, StoreSale>();
  for (const e of pack.events) {
    if (e.eventType !== "PRICE_DROP" || typeof e.dropPct !== "number" || e.dropPct < SALE_MIN_PCT || e.dropPct > MAX_BELIEVABLE_PCT) continue;
    const s = all.get(e.storeId) ?? { count: 0, maxPct: 0 };
    all.set(e.storeId, { count: s.count + 1, maxPct: Math.max(s.maxPct, e.dropPct) });
  }
  return new Map([...all].filter(([, s]) => s.count >= SALE_MIN_BOTTLES));
}

/* ---------- Words ---------- */

const KEEP_UPPER = new Set(["EH", "JP", "XO", "VSOP", "VS", "PX", "SMWS", "NAS", "G&M", "II", "III", "IV", "VI", "VII", "VIII", "USA", "BC", "KWM", "BSW"]);
const KEEP_LOWER = new Set(["of", "the", "and", "from", "in", "de", "by", "for"]);

function titleCase(s: string): string {
  return s
    .split(" ")
    .map((w, i) => {
      if (KEEP_UPPER.has(w) || !/[A-Z]/.test(w)) return w;
      const lower = w.toLowerCase();
      if (i > 0 && KEEP_LOWER.has(lower)) return lower;
      return lower.replace(/(^|[-(/&.])([a-z])/g, (m) => m.toUpperCase());
    })
    .join(" ");
}

/** Store titles carry the usual size, strength and category words: "ORPHAN BARREL 25 YEAR OLD WHISKY | 41% ALC | 750ML". */
export function shortName(raw: string, max: number): string {
  let s = raw.replace(/\s+/g, " ").trim();
  const tidy = s
    .replace(/\(?(?<![\d.])(7[05]0\s?ml|7[05]\s?cl|0?\.7[05]?\s?l)\b\.?\)?/gi, "")
    .replace(/\(?\b\d+(\.\d+)?\s?(%\s?(abv|alc\.?(\/vol\.?)?)?|abv\b)\)?/gi, "")
    .replace(/\bgordon (&|and) macphail('s)?(?= \S)/gi, "G&M")
    .replace(/ (from )?(?:the )?(\S+) distillery\b/gi, " $2")
    .replace(/[-*(]*\s*\b(limit )?(1|one) per customer\b\)?/gi, "")
    .replace(/\b(kentucky )?straight (bourbon|rye) whiske?y\b/gi, "$2")
    .replace(/\b(single malt )?scotch whisky\b|\bsingle malt( whisky)?\b/gi, "")
    .replace(/\b(\d+)[\s-]*(years?[\s-]+old|years?|yrs?|y\/?o)\b\.?/gi, "$1 Year")
    .replace(/\s*\|\s*/g, " ")
    .replace(/\s+[-–—]+\s+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s,.*-]+|[\s,.*-]+$/g, "");
  if (tidy.includes(" ")) s = tidy;
  const letters = s.replace(/[^A-Za-z]/g, "");
  if (letters.replace(/[^A-Z]/g, "").length > letters.length * 0.7) s = titleCase(s);
  if (s.length <= max) return s;
  return `${s.slice(0, max).replace(/\s+\S*$/, "")}…`;
}

function num(s: string | undefined): number | null {
  if (!s) return null;
  const n = Number(s.replace(/[^0-9.]/g, ""));
  return n > 0 ? n : null;
}

function price(s: string | undefined): string {
  const n = num(s);
  if (n === null) return "";
  if (n >= 100) return `$${Math.round(n).toLocaleString("en-US")}`;
  return `$${n.toFixed(2).replace(/\.00$/, "")}`;
}

/* ---------- Ranking ---------- */

type Pick = { points: number; notable: boolean; rows: number; subject: string; line: SummaryLine };

// A bottle no store ever had before has no sales history, so its rarity score is only a guess.
function isRareArrival(e: MatchedEmailEvent, rareMin: number): boolean {
  if (e.eventType !== "GLOBAL_NEW" && e.eventType !== "GLOBAL_RETURN") return false;
  const p = num(e.newPrice);
  return !e.marketNew && e.rarity !== undefined && e.rarity >= rareMin && p !== null && p >= RARE_MIN_PRICE;
}

function points(e: MatchedEmailEvent): number {
  let n = (e.shortlisted ? 1.5 : 0) + (e.score !== undefined && e.score >= 85 ? 1 : 0);
  if (e.rarity !== undefined && !e.marketNew) n += e.rarity * 2;
  if (e.eventType === "PRICE_DROP") {
    if (typeof e.dropPct !== "number" || e.dropPct > MAX_BELIEVABLE_PCT) return n;
    n += e.dropPct / 10;
    if (e.dropAbs !== undefined) n += Math.min(e.dropAbs, 200) / 40;
    if (e.isCheapestNow) n += 1.5;
  } else if (e.eventType !== "OUT_OF_STOCK" && e.marketNew) {
    const p = num(e.newPrice);
    n += 2 + (p === null ? 0 : Math.min(p, 500) / 100);
  }
  return n;
}

function pickOf(e: MatchedEmailEvent, rareMin: number): Pick {
  const short = shortName(e.skuName || e.sku, 45);
  const now = price(e.newPrice);
  const at = `at ${e.storeLabel}`;
  const pick = (label: string, tone: Tone, detail: string, subject: string, notable = true): Pick => ({
    points: points(e),
    notable,
    rows: 1,
    subject,
    line: { label, tone, name: shortName(e.skuName || e.sku, 60), detail, sku: e.sku },
  });

  if (e.eventType === "PRICE_DROP") {
    const pct = typeof e.dropPct === "number" ? `${Math.round(e.dropPct)}% off` : "";
    return pick(
      e.isCheapestNow ? "Best price" : "On sale",
      "sale",
      `${now} ${at}, was ${price(e.oldPrice)}${pct && ` (${pct})`}`,
      `${short} ${now} ${at}${pct && ` (${pct})`}`,
    );
  }
  if (e.eventType === "OUT_OF_STOCK") {
    const notable = e.shortlisted === true || (e.rarity !== undefined && e.rarity >= rareMin);
    return e.marketOut
      ? pick("Gone everywhere", "out", `last ${at}`, `Gone everywhere: ${short}`, notable)
      : pick("Sold out", "out", at, `Sold out: ${short} ${at}`, notable);
  }
  const detail = `${now} ${at}`.trim();
  const tail = `${short} ${at}${now && `, ${now}`}`;
  const landed = e.eventType === "GLOBAL_NEW";
  if (isRareArrival(e, rareMin)) return pick(landed ? "Rare, just landed" : "Rare, back in stock", "rare", detail, `Rare: ${tail}`);
  if (e.marketNew) return pick("New to market", "new", detail, `New: ${tail}`);
  return pick(landed ? "Just landed" : "Back in stock", "new", detail, `${landed ? "Landed" : "Back"}: ${tail}`);
}

function salePick(sale: StoreSale, rows: MatchedEmailEvent[]): Pick {
  const best = rows.reduce((a, b) => (points(b) > points(a) ? b : a));
  const store = best.storeLabel;
  const now = price(best.newPrice);
  return {
    points: sale.count,
    notable: true,
    rows: rows.length,
    subject: `${store} sale: ${sale.count} bottles, ${shortName(best.skuName || best.sku, 30)} ${now}`,
    line: {
      label: `${store} sale: ${sale.count} bottles, up to ${Math.round(sale.maxPct)}% off`,
      tone: "sale",
      sku: best.sku,
      name: shortName(best.skuName || best.sku, 60),
      detail: `Best deal: ${now}, was ${price(best.oldPrice)}${typeof best.dropPct === "number" ? ` (${Math.round(best.dropPct)}% off)` : ""}`,
    },
  };
}

export function buildSummary(events: MatchedEmailEvent[], rareMin: number, sales: Map<string, StoreSale>): Summary {
  if (events.length === 0) throw new Error("an alert email needs at least one event");

  const rare: Pick[] = [];
  const rest: Pick[] = [];
  const onSale = new Map<string, MatchedEmailEvent[]>();
  const rareSkus = new Set<string>();
  const count: Record<string, number> = {};
  for (const e of events) {
    count[e.eventType] = (count[e.eventType] ?? 0) + 1;
    if (e.eventType === "PRICE_DROP" && sales.has(e.storeId)) {
      onSale.set(e.storeId, [...(onSale.get(e.storeId) ?? []), e]);
    } else if (isRareArrival(e, rareMin)) {
      rareSkus.add(e.sku);
      rare.push(pickOf(e, rareMin));
    } else {
      rest.push(pickOf(e, rareMin));
    }
  }
  const general = [...onSale].map(([storeId, rows]) => salePick(sales.get(storeId)!, rows));

  // A bottle arriving at several stores is one line.
  const top = (picks: Pick[], max: number) => {
    const bySku = new Map<string, Pick>();
    for (const p of picks.sort((a, b) => b.points - a.points)) if (!bySku.has(p.line.sku)) bySku.set(p.line.sku, p);
    return [...bySku.values()].slice(0, max);
  };
  const ranked = [...top(rare, MAX_RARE), ...top(general, MAX_SALES), ...top(rest, MAX_LINES)];

  const more = events.length - ranked[0].rows;
  const subject = ranked[0].subject + (more > 0 ? ` + ${more} more` : "");
  if (events.length < SUMMARY_MIN_UPDATES && general.length === 0) return { subject, lines: [], counts: "" };

  const counts = [
    [rareSkus.size, rareSkus.size === 1 ? "rare arrival" : "rare arrivals"],
    [count.PRICE_DROP, count.PRICE_DROP === 1 ? "price drop" : "price drops"],
    [count.GLOBAL_NEW, "just landed"],
    [count.GLOBAL_RETURN, "back in stock"],
    [count.OUT_OF_STOCK, "sold out"],
  ]
    .filter(([n]) => n)
    .map(([n, what]) => `${n} ${what}`)
    .join(" · ");
  return { subject, lines: ranked.filter((p) => p.notable).slice(0, MAX_LINES).map((p) => p.line), counts };
}
