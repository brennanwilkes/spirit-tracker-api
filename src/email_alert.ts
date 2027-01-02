// src/email_alert.ts
import type { EmailEventType } from "./types";
import { buildSummary, type StoreSale, type Summary, type Tone } from "./email_summary";

export type MatchedEmailEvent = {
  eventType: EmailEventType;

  sku: string;
  skuName: string;
  skuImg: string;

  storeId: string;
  storeLabel: string;

  marketNew: boolean;
  marketReturn: boolean;
  marketOut: boolean;

  oldPrice?: string;
  newPrice?: string;

  dropAbs?: number;
  dropPct?: number | null;

  isCheapestNow?: boolean;

  // 0..1 rarity score from the pack. Renderer thresholds it locally.
  rarity?: number;

  // The user's own star and score. They only rank the summary.
  shortlisted?: boolean;
  score?: number;

  // optional future field (if you emit it separately)
  priceNow?: string;
};

export type EmailAlertJob = {
  userId: string;
  to: string;
  shortlistName: string; // unused
  eventCount: number; // unused
  events: MatchedEmailEvent[];
  unsubUrl: string;
};

const REPO = "https://github.com/brennanwilkes/spirit-tracker";
const SITE = "https://spirit.codexwilkes.com";

function escHtml(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function itemUrl(sku: string): string {
  return `${SITE}/#/item/${encodeURIComponent(String(sku || "").trim())}`;
}

// A collision-split key `c:<sku>:<tag>` (spirit-tracker data/sku_collisions.json) displays as its bare sku.
function displaySku(sku: string): string {
  const m = sku.match(/^c:([^:]+):[a-z0-9]+$/);
  return m ? m[1] : sku;
}

function commitUrl(sha: string): string {
  return `${REPO}/commit/${encodeURIComponent(sha)}`;
}

function fmtPctWhole(n: number | null | undefined): string {
  if (typeof n !== "number" || !Number.isFinite(n)) return "";
  return `${Math.round(Math.abs(n))}%`;
}

function fmtSaveAbsWhole(n: number | undefined): string {
  if (typeof n !== "number" || !Number.isFinite(n)) return "";
  return `$${Math.round(n)}`;
}

/* ---------- Badges (light theme) ---------- */

function badge(text: string, tone: "good" | "bad" | "neutral" | "best" | "accent" = "neutral"): string {
  const base =
    "display:inline-block;font-size:11px;line-height:1;padding:6px 10px;border-radius:999px;border:1px solid #d6dde6;background:#f7f9fc;color:#44536a;margin:0 6px 0 0;white-space:nowrap;";
  const t =
    tone === "good"
      ? "border-color:rgba(42,165,90,0.30);background:rgba(42,165,90,0.08);color:rgba(42,120,70,1);"
      : tone === "bad"
        ? "border-color:rgba(200,80,80,0.30);background:rgba(200,80,80,0.08);color:rgba(150,40,40,1);"
        : tone === "best"
          ? "border-color:rgba(210,170,60,0.35);background:rgba(210,170,60,0.12);color:rgba(140,105,20,1);"
          : tone === "accent"
            ? "border-color:rgba(20,120,200,0.25);background:rgba(20,120,200,0.08);color:rgba(20,90,150,1);"
            : "";
  return `<span style="${base}${t}">${escHtml(text)}</span>`;
}

function eventBadge(ev: MatchedEmailEvent): { label: string; tone: "good" | "bad" | "neutral" | "accent" } {
  switch (ev.eventType) {
    case "PRICE_DROP":
      return { label: "ON SALE", tone: "good" };
    case "GLOBAL_NEW":
      return { label: "JUST LANDED", tone: "accent" };
    case "GLOBAL_RETURN":
      return { label: "BACK IN STOCK", tone: "accent" };
    case "OUT_OF_STOCK":
      return { label: "OUT OF STOCK", tone: "bad" };
    default:
      return { label: String(ev.eventType), tone: "neutral" };
  }
}

function computedBadge(ev: MatchedEmailEvent): { label: string; tone: "best" | "neutral" } | null {
  if (ev.isCheapestNow) return { label: "BEST PRICE", tone: "best" };
  if (ev.marketNew) return { label: "NEW TO MARKET", tone: "neutral" };
  if (ev.marketReturn) return { label: "MARKET RETURN", tone: "neutral" };
  if (ev.marketOut) return { label: "ACROSS MARKET", tone: "neutral" };
  return null;
}

function pickBadges(ev: MatchedEmailEvent): string[] {
  const out: string[] = [];
  const eb = eventBadge(ev);
  out.push(badge(eb.label, eb.tone));

  const cb = computedBadge(ev);
  if (cb) out.push(badge(cb.label, cb.tone));

  // cap to avoid wrapping in iOS Mail
  return out.slice(0, 2);
}

/* ---------- Grouping ---------- */

function groupTitle(t: EmailEventType): string {
  if (t === "PRICE_DROP") return "On sale";
  if (t === "GLOBAL_NEW") return "Just landed";
  if (t === "GLOBAL_RETURN") return "Back in stock";
  if (t === "OUT_OF_STOCK") return "Out of stock";
  return String(t);
}

/* ---------- Summary ---------- */

const TONE_COLOR: Record<Tone, string> = {
  rare: "#7e22ce",
  sale: "rgba(42,120,70,1)",
  new: "rgba(20,90,150,1)",
  out: "rgba(150,40,40,1)",
};

function renderSummaryHtml({ lines, counts }: Summary): string {
  if (!counts) return "";
  const rows = lines
    .map((l) =>
      `
<a href="${escHtml(itemUrl(l.sku))}" style="display:block;text-decoration:none;color:#0f172a;padding:0 0 12px;">
  <span style="display:block;font-size:12px;line-height:1.3;font-weight:800;color:${TONE_COLOR[l.tone]};">${escHtml(l.label)}</span>
  <span style="display:block;font-size:15px;line-height:1.3;font-weight:800;color:#0f172a;">${escHtml(l.name)}</span>
  <span style="display:block;font-size:13px;line-height:1.4;color:#475569;">${escHtml(l.detail)}</span>
</a>
      `.trim(),
    )
    .join("");
  return `<div style="margin:0 4px 16px;">${rows}<div style="font-size:12px;line-height:1.4;color:#64748b;">${escHtml(counts)}</div></div>`;
}

/* ---------- Price rendering ---------- */

function renderPriceHtml(ev: MatchedEmailEvent): string {
  // PRICE DROP: wrap "Save ..." onto its own line
  if (ev.eventType === "PRICE_DROP") {
    const oldP = String(ev.oldPrice || "").trim();
    const newP = String(ev.newPrice || "").trim();

    const saveAbs = fmtSaveAbsWhole(ev.dropAbs);
    const savePct = fmtPctWhole(ev.dropPct);

    const wasNow =
      oldP && newP
        ? `Was <span style="color:#66758a;">${escHtml(oldP)}</span> → Now <span style="color:#0f172a;font-weight:900;">${escHtml(
            newP,
          )}</span>`
        : newP
          ? `Now <span style="color:#0f172a;font-weight:900;">${escHtml(newP)}</span>`
          : "";

    const save =
      saveAbs || savePct
        ? `Save <span style="color:rgba(42,120,70,1);font-weight:900;">${escHtml(saveAbs)}${
            savePct ? ` (${escHtml(savePct)})` : ""
          }</span>`
        : "";

    if (!wasNow && !save) return "";

    return `
      ${wasNow ? `<div style="font-size:13px;color:#475569;line-height:1.25;">${wasNow}</div>` : ""}
      ${save ? `<div style="margin-top:4px;font-size:13px;color:#475569;line-height:1.25;">${save}</div>` : ""}
    `.trim();
  }

  // NEW/RETURN/OUT: show current price if present (unrounded)
  const cur = String(ev.priceNow || ev.newPrice || "").trim();
  if (!cur) return "";

  return `<div style="font-size:13px;color:#475569;line-height:1.25;">Price <span style="color:#0f172a;font-weight:900;">${escHtml(
    cur,
  )}</span></div>`;
}

/* ---------- Rarity tier styling (mirrors viz/style.css light-theme tokens) ----------
 *
 * Visual language must stay in sync with viz/style.css. Thresholds are
 * normally supplied by the pack (rarityThresholds), which carries the
 * dynamic 10th/90th percentile values the viz computes per build. The
 * fallback constants below match the viz's recent distribution and are
 * only used if the pack omits thresholds (older builds).
 *
 * Email-client caveats:
 *  - `background-image` (gradient + SVG data-URI) works in Apple Mail,
 *    iOS Mail, Gmail webmail. Outlook strips it; falls back to background-color.
 *  - `box-shadow` works in modern clients; Outlook ignores it.
 *  - The `border-color` change always renders, so the tier is always
 *    visually distinguishable even in stripped-down clients.
 */
const RARITY_STAPLE_MAX_FALLBACK = 0.178;
const RARITY_RARE_MIN_FALLBACK = 0.60;

type RarityTier = "staple" | "rare" | "common";
type RarityThresholds = { stapleMax: number; rareMin: number };

function tierForRarity(r: number | undefined, t: RarityThresholds): RarityTier {
  if (typeof r !== "number" || !Number.isFinite(r)) return "common";
  if (r <= t.stapleMax) return "staple";
  if (r >= t.rareMin) return "rare";
  return "common";
}

// Gold star pattern for rare cards, with its diagonal fade baked into the image.
// The source SVG is committed at viz/email-assets/rare-stars-fade.svg and served
// from the static site by the Pages deploy. Hosted at an https URL (rather than
// embedded as a data URI) because Gmail's desktop sanitizer strips
// `background-image:url(data:...)`, even though every other major client renders
// data URIs fine. With a hosted URL, Gmail proxies the image through
// googleusercontent and shows it.
//
// No opaque colour may sit in a gradient layer. Gmail's dark mode inverts solid
// colours (background-color, text) but never gradients: the old fade, a gradient
// to #ffffff over a repeating tile, stayed white under the inverted light text.
const RARE_STAR_URL = `${SITE}/email-assets/rare-stars-fade.svg`;

function cardOuterStyle(tier: RarityTier): string {
  if (tier === "staple") {
    return [
      "border:1px solid rgba(71,85,105,0.75)",
      "background:#ffffff",
      "border-radius:14px",
      "margin:10px 0",
      "box-shadow:0 0 14px rgba(71,85,105,0.25), 0 1px 2px rgba(15,23,42,0.06)",
    ].join(";");
  }
  if (tier === "rare") {
    // Layered background (listed first = on top):
    //   1. RARE_STAR_URL — gold stars fading out along the diagonal, so the
    //      bottom-right of the card stays clean for text legibility.
    //   2. purpleWash — purple radial-gradient anchored at top-left.
    const purpleWash =
      "radial-gradient(ellipse 110% 110% at 0% 0%, rgba(126,34,206,0.22) 0%, rgba(126,34,206,0.08) 30%, transparent 60%)";

    return [
      "border:1px solid rgba(126,34,206,0.85)",
      "background-color:#ffffff",
      `background-image:url(${RARE_STAR_URL}), ${purpleWash}`,
      "background-position:0 0, 0 0",
      "background-repeat:no-repeat, no-repeat",
      "border-radius:14px",
      "margin:10px 0",
      "box-shadow:0 0 16px rgba(126,34,206,0.22), 0 6px 22px rgba(126,34,206,0.22)",
    ].join(";");
  }
  // common — original styling
  return [
    "border:1px solid #d6dde6",
    "background:#ffffff",
    "border-radius:14px",
    "margin:10px 0",
    "box-shadow:0 1px 2px rgba(15,23,42,0.06)",
  ].join(";");
}

function titleBorderColor(tier: RarityTier): string {
  if (tier === "staple") return "rgba(71,85,105,0.40)";
  if (tier === "rare") return "rgba(126,34,206,0.24)";
  return "#eef2f7";
}

/* ---------- Card ---------- */

function renderEventCard(ev: MatchedEmailEvent, thresholds: RarityThresholds): string {
  const url = itemUrl(ev.sku);
  const img = String(ev.skuImg || "").trim();
  const name = ev.skuName || `(SKU ${displaySku(ev.sku)})`;
  const store = String(ev.storeLabel || "").trim();
  const pills = pickBadges(ev);
  const priceHtml = renderPriceHtml(ev);

  const tier = tierForRarity(ev.rarity, thresholds);
  const outerStyle = cardOuterStyle(tier);
  const titleBorder = titleBorderColor(tier);

  return `
<a href="${escHtml(url)}" style="text-decoration:none;color:inherit;display:block;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0"
         style="${outerStyle};">
    <!-- Title row (full width) -->
    <tr>
      <td style="padding:12px 12px 10px;border-bottom:1px solid ${titleBorder};">
        <div style="font-size:15px;font-weight:900;line-height:1.25;margin:0;color:#0f172a;">
          ${escHtml(name)}
        </div>
      </td>
    </tr>

    <!-- Content row -->
    <tr>
      <td style="padding:12px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
          <tr>
            <td width="72" valign="middle" style="width:72px;padding-right:12px;vertical-align:middle;">
              ${
                img
                  ? `<img src="${escHtml(img)}" width="72" height="72" alt="${escHtml(
                      name,
                    )}" style="display:block;width:72px;height:72px;object-fit:cover;border-radius:12px;border:1px solid #e6edf5;background:#f3f6fa;">`
                  : `<div style="width:72px;height:72px;border-radius:12px;border:1px solid #e6edf5;background:#f3f6fa;"></div>`
              }
            </td>

            <td valign="middle" style="padding:0;vertical-align:middle;">
              ${
                store
                  ? `<div style="font-size:13px;color:#475569;line-height:1.25;font-weight:700;margin:0 0 6px;">${escHtml(
                      store,
                    )}</div>`
                  : ""
              }
              ${priceHtml ? `<div style="margin:0 0 10px;">${priceHtml}</div>` : `<div style="margin:0 0 10px;"></div>`}

              <div style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
                ${pills.join("")}
              </div>
            </td>

          </tr>
        </table>
      </td>
    </tr>
  </table>
</a>
  `.trim();
}

/* ---------- Main builder ---------- */

export function buildEmailAlert(
  job: EmailAlertJob,
  meta: { commitSha?: string; rarityThresholds?: RarityThresholds; sales: Map<string, StoreSale> },
): { subject: string; text: string; html: string } {
  const thresholds: RarityThresholds = meta.rarityThresholds ?? {
    stapleMax: RARITY_STAPLE_MAX_FALLBACK,
    rareMin: RARITY_RARE_MIN_FALLBACK,
  };
  const total = Array.isArray(job.events) ? job.events.length : 0;
  const s = total === 1 ? "" : "s";
  const summary = buildSummary(job.events, thresholds.rareMin, meta.sales);
  const { subject } = summary;

  const order: EmailEventType[] = ["PRICE_DROP", "GLOBAL_NEW", "GLOBAL_RETURN", "OUT_OF_STOCK"];
  const groups = new Map<EmailEventType, MatchedEmailEvent[]>();
  for (const t of order) groups.set(t, []);
  for (const ev of job.events || []) {
    const t = ev?.eventType as EmailEventType;
    if (!groups.has(t)) groups.set(t, []);
    groups.get(t)!.push(ev);
  }

  const shaFull = String(meta.commitSha || "").trim();
  const shaShort = shaFull ? shaFull.slice(0, 12) : "unknown";
  const reportHref = shaFull ? commitUrl(shaFull) : REPO;

  // text (keep it useful but not spammy)
  const lines: string[] = [];
  lines.push(`Spirit Tracker`);
  lines.push(`${total} update${s}`);
  lines.push("");
  for (const l of summary.lines) lines.push(`${l.label}: ${l.name} | ${l.detail}`);
  if (summary.counts) lines.push(summary.counts, "");

  for (const t of order) {
    const arr = groups.get(t) || [];
    if (!arr.length) continue;
    lines.push(`${groupTitle(t)} (${arr.length})`);
    for (const ev of arr) {
      const url = itemUrl(ev.sku);
      const name = ev.skuName || `(SKU ${displaySku(ev.sku)})`;

      if (ev.eventType === "PRICE_DROP") {
        const oldP = String(ev.oldPrice || "").trim();
        const newP = String(ev.newPrice || "").trim();
        const saveAbs = fmtSaveAbsWhole(ev.dropAbs);
        const savePct = fmtPctWhole(ev.dropPct);
        const best = ev.isCheapestNow ? " [Best price]" : "";
        const line1 = `${oldP ? `Was ${oldP} → ` : ""}${newP ? `Now ${newP}` : "Price updated"}`;
        const line2 = saveAbs || savePct ? `Save ${saveAbs}${saveAbs && savePct ? " " : ""}${savePct ? `(${savePct})` : ""}` : "";
        lines.push(`- ${name}${best}: ${line1}${line2 ? ` | ${line2}` : ""} — ${url}`);
      } else {
        const eb = eventBadge(ev).label;
        const cb = computedBadge(ev);
        const cur = String(ev.priceNow || ev.newPrice || "").trim();
        const extra = [cb ? cb.label : "", cur ? `Price ${cur}` : ""].filter(Boolean).join(", ");
        lines.push(`- ${name}: ${eb}${extra ? ` (${extra})` : ""} — ${url}`);
      }
    }
    lines.push("");
  }

  lines.push(`Commit: ${shaShort}`);
  lines.push(`View full report: ${reportHref}`);
  lines.push("");
  lines.push(`Unsubscribe: ${job.unsubUrl}`);

  const sections = order
    .map((t) => {
      const arr = groups.get(t) || [];
      if (!arr.length) return "";
      return `
<div style="margin-top:14px;">
  <div style="font-size:14px;font-weight:900;color:#0f172a;margin:0 0 6px;">
    ${escHtml(groupTitle(t))} <span style="color:#64748b;font-weight:800;">(${arr.length})</span>
  </div>
  ${arr.map((ev) => renderEventCard(ev, thresholds)).join("")}
</div>
      `.trim();
    })
    .join("");

  // footer: commit + button on one line (horizontal commit)
  const footerHtml = `
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"
       style="margin-top:18px;border:1px solid #d6dde6;background:#ffffff;border-radius:14px;box-shadow:0 1px 2px rgba(15,23,42,0.06);">
  <tr>
    <td style="padding:14px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
        <tr>
          <td valign="middle" style="padding-right:10px;white-space:nowrap;">
            <span style="font-size:13px;color:#0f172a;font-weight:800;">
              Commit:
              <span style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-weight:900;">${escHtml(
                shaShort,
              )}</span>
            </span>
          </td>
          <td valign="middle" align="right" style="white-space:nowrap;">
            <a href="${escHtml(reportHref)}"
               style="display:inline-block;background:#0f172a;color:#ffffff;text-decoration:none;border-radius:12px;padding:10px 14px;font-size:13px;font-weight:900;">
              View full report
            </a>
          </td>
        </tr>
      </table>
    </td>
  </tr>
</table>
  `.trim();

  const html = `
<!doctype html>
<html>
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${escHtml(subject)}</title>
  </head>
  <body style="margin:0;padding:0;background:#f4f6f9;color:#0f172a;font-family:ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,Helvetica,Arial;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#f4f6f9" style="background:#f4f6f9;margin:0;padding:0;">
      <tr>
        <td align="center" style="padding:18px 10px;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:680px;">
            <tr>
              <td>
                ${renderSummaryHtml(summary)}
                ${sections}
                ${footerHtml}
                <div style="margin-top:16px;color:#94a3b8;font-size:11px;line-height:1.5;">
                  You’re receiving this because email notifications are enabled.
                  <a href="${escHtml(job.unsubUrl)}" style="color:#94a3b8;text-decoration:underline;">Unsubscribe</a>
                </div>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>
  `.trim();

  return { subject, text: lines.join("\n"), html };
}