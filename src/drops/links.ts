import { NEVER_OPEN, SOCIAL } from './mail';

/** Must answer like linkKey in spirit-tracker tools/lib/store_links.mjs, which writes the files this reads; scripts/check_drops.mjs compares them. */
export function linkKey(url: string): string {
  return new URL(url).pathname.toLowerCase().replace(/\/+$/, '')
    .replace(/^\/collections\/[^/]+\/products\//, '/product/')
    .replace(/^\/products\//, '/product/')
    .replace(/^(\/product\/\d{4,})\/.*$/, '$1');
}

/** state: 1 in stock, 0 gone, 2 hidden from the site */
export type StoreFile = { rareMin: number; hosts: string[]; links: Record<string, [state: 0 | 1 | 2, price: string, rarity: number | null, name: string]> };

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
    return fetch(url, { ...init, signal: AbortSignal.timeout(8000), headers: { 'user-agent': USER_AGENT } });
  }
}

const MAX_HOPS = 5;

/** Where a mail link leads: a product page's address, or null for any other page. Shopify's mails track clicks through the shop's own domain
 *  (/_t/c/...), so reaching the shop's domain is not enough to stop. Throws when it could not find out. */
export async function follow(url: string, store: StoreFile, budget: Budget): Promise<string | null> {
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    if (NEVER_OPEN.test(url) || SOCIAL.test(url)) return null;
    if (store.hosts.includes(new URL(url).hostname.replace(/^www\./, ''))) {
      const key = linkKey(url);
      if (store.links[key] !== undefined || /^\/(product|shop|liquor|spirits?|wines?|item|p)\/./.test(key)) return url.split(/[?#]/)[0];
      if (key === '' || /^\/(collections|pages|blogs)\//.test(key)) return null;
    }
    const res = await budget.fetch(url, { redirect: 'manual' });
    await res.body?.cancel();
    if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status} from ${new URL(url).hostname}`);
    const to = res.headers.get('location');
    if (to === null) return null;
    url = new URL(to, url).href;
  }
  return null;
}
