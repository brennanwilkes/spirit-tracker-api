export interface Env {
  AUTH_KV: KVNamespace;
  DB: D1Database;
  SIGN_IN_LIMIT: RateLimit;
  // Shared with the MCP worker only; see ticket.ts. Unset until that worker is in use.
  CONNECT_SECRET?: string;
  JWT_SECRET: string;
  JWT_ISS: string;
  JWT_AUD: string;
  PASSWORD_PEPPER: string;

  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  GITHUB_CLIENT_ID: string;
  GH_CLIENT_SECRET: string;

  EMAIL_PACK_HMAC_SECRET: string;

  // Fine-grained PAT: spirit-tracker repo only, Actions read+write. Set by GH actions.
  GH_DISPATCH_TOKEN: string;

  // SMTP creds + config
  MAIL_HOST: string;          // e.g. "smtp.mailgun.org" or "smtp.gmail.com"
  MAIL_PORT: string;          // e.g. "587" (STARTTLS) or "465" (TLS)
  MAIL_USERNAME: string;  //set by GH actions
  MAIL_PASSWORD: string;  //set by GH actions
}

export type EmailIndex = {
  userId: string;
  pwHash?: string; // optional for OAuth-only accounts
  createdAt: string;

  verified?: boolean;
  verifiedAt?: string;
};


export type Score = Record<string, number>;

export type EmailEventType =
  | "OUT_OF_STOCK"
  | "PRICE_DROP"
  | "GLOBAL_NEW"
  | "GLOBAL_RETURN";

export type EmailRuleV1 = {
  id: string; // uuid
  enabled: boolean;
  scope: "all" | "shortlist";
  eventType: EmailEventType;
  filters?: {
    storeId?: string;          // legacy single store, e.g. "kwm"
    storeIds?: string[];       // multi-select store filter, e.g. ["kwm","bsw"] — any-of
    useMyStores?: boolean;     // dynamic ref to the user's saved "My Stores" set (any-of)
    acrossMarket?: boolean;    // apply to all stores (same bottle)
    spiritTypes?: string[];    // e.g. ["rum", "whisky"] — any-of match

    keywordsAny?: string[];
    keywordsNone?: string[];

    // PRICE_DROP only
    minDropAbs?: number;        // dollars
    minDropPct?: number;        // 0..100
    requireCheapestNow?: boolean;
  };
};
export type EmailNotificationsV1 = {
  version: 1;
  rules: EmailRuleV1[];
};

export type Details = {
  public: boolean;
  shortlistName?: string;
  emailNotifications?: EmailNotificationsV1;
  colorScheme?: "light" | "dark";
  [k: string]: unknown;
};

export type EmailPackOfferV1 = {
  storeId: string;
  storeLabel: string;
  url: string;
  price: string;
  priceNum: number | null;
};

export type EmailPackSkuV1 = {
  sku: string;
  name: string;
  img: string;
  members: string[];
  spiritTypes?: string[];    // e.g. ["rum"] or ["rum","whisky"] — absent for unclassifiable categories
  priceRangeNow: { min: number; max: number } | null;
  cheapestNow: { priceNum: number; storeIds: string[] } | null;
  offersNow: EmailPackOfferV1[];
};

export type EmailPackEventV1 = {
  id: string;
  marketId: string; // eventType|sku
  eventType: EmailEventType;
  sku: string;

  storeId: string;
  storeLabel: string;
  listingUrl: string;

  // market indicators
  marketNew: boolean;
  marketReturn: boolean;
  marketOut: boolean;
  baseInStockCount: number;
  headInStockCount: number;
  // No full run has linked this bottle yet, so nothing is known about other stores: say nothing about them.
  unlinked?: boolean;

  oldPrice?: string;
  newPrice?: string;
  dropAbs?: number;
  dropPct?: number | null;
  isCheapestNow?: boolean;

  // 0..1 rarity score for the canonical sku at pack-build time. The renderer
  // (email HTML / viz) decides what thresholds and styling to apply.
  rarity?: number;
};

export type EmailEventPackV1 = {
  version: 1;
  generatedAt: string;
  range?: { fromSha: string; toSha: string };
  stats?: any;
  // Effective rarity tier thresholds computed by the viz pipeline.
  // Renderers (email) should use these in preference to hardcoded fallbacks,
  // so tier classification stays in sync with the viz as the distribution drifts.
  rarityThresholds?: { stapleMax: number; rareMin: number };
  skus: Record<string, EmailPackSkuV1>;
  events: EmailPackEventV1[];
};