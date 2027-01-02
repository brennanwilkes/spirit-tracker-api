import { NEVER_OPEN, SOCIAL } from './mail';

/** Must answer like linkKey in spirit-tracker tools/lib/store_links.mjs, which writes the files this reads; scripts/check_drops.mjs compares them. */
export function linkKey(url: string): string {
  return new URL(url).pathname.toLowerCase().replace(/\/+$/, '')
    .replace(/^\/collections\/[^/]+\/products\//, '/product/')
    .replace(/^\/products\//, '/product/')
    .replace(/^(\/product\/\d{4,})\/.*$/, '$1');
}

/** state: 1 in stock, 0 gone, 2 hidden from the site. shelves: the collections the store's scraper reads, see ours.ts */
export type StoreFile = { generatedAt: string; rareMin: number; hosts: string[]; shelves: string[] | null; links: Record<string, [state: 0 | 1 | 2, price: string, rarity: number | null, name: string]> };

const USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

/** The requests one run may still make: the free plan allows 50. */
export class Budget {
  left: number;
  constructor(left: number) {
    this.left = left;
  }
  async fetch(url: string, init: RequestInit = {}): Promise<Response> {
    if (this.left <= 0) throw new Error('request budget spent');
    this.left--;
    return fetch(url, { ...init, signal: AbortSignal.timeout(8000), headers: { 'user-agent': USER_AGENT, ...init.headers } });
  }
}

const MAX_HOPS = 5;

/** Where a mail link leads, and whether that is a product page. Shopify's mails track clicks through the shop's own domain
 *  (/_t/c/...), so reaching the shop's domain is not enough to stop. Throws when it could not find out. */
export async function follow(url: string, store: StoreFile, budget: Budget): Promise<{ url: string; product: boolean }> {
  const other = () => ({ url: url.split(/[?#]/)[0].slice(0, 200), product: false });
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    // A malformed link leads nowhere, so retrying it would only keep the mail open.
    if (!URL.canParse(url) || NEVER_OPEN.test(url) || SOCIAL.test(url)) return other();
    if (store.hosts.includes(new URL(url).hostname.replace(/^www\./, ''))) {
      const key = linkKey(url);
      if (store.links[key] !== undefined || /^\/(product|shop|liquor|spirits?|wines?|item|p)\/./.test(key)) return { url: url.split(/[?#]/)[0], product: true };
      if (key === '' || /^\/(collections|pages|blogs)\//.test(key)) return other();
    }
    const res = await budget.fetch(url, { redirect: 'manual' });
    await res.body?.cancel();
    if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status} from ${new URL(url).hostname}`);
    const to = res.headers.get('location');
    if (to === null || !URL.canParse(to, url)) return other();
    url = new URL(to, url).href;
  }
  return other();
}
