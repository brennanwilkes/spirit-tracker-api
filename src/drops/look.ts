import type { Budget } from './links';

/** What a product page says right now. available null = it does not say. */
export type Look = { status: number; available: boolean | null; title?: string; price?: string; sku?: string; about?: string; publishedAt?: string; id?: number; image?: string };

type ShopifyProduct = { id: number; featured_image: string | null; title: string; available: boolean; price: number; published_at: string; type: string; tags: string[]; description: string | null; variants: Array<{ sku: string | null }> };

const plain = (html: string) => html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();

export async function look(url: string, budget: Budget): Promise<Look> {
  if (/\/products\/[^/]+$/.test(url)) {
    const res = await budget.fetch(`${url}.js`);
    if (res.ok && /javascript|json/.test(res.headers.get('content-type') ?? '')) {
      const p = await res.json<ShopifyProduct>();
      // The .json twin's updated_at is no use: it is the time of the request (measured 2026-12-29).
      return {
        status: res.status,
        available: p.available,
        title: p.title,
        price: (p.price / 100).toFixed(2),
        sku: p.variants[0]?.sku ?? undefined,
        about: `${p.type} | ${p.tags.join(', ')} | ${plain(p.description ?? '').slice(0, 300)}`,
        publishedAt: p.published_at,
        id: p.id,
        image: p.featured_image?.replace(/^\/\//, 'https://'),
      };
    }
    await res.body?.cancel();
    if (!res.ok) return { status: res.status, available: null };
  }
  const res = await budget.fetch(url);
  if (!res.ok) {
    await res.body?.cancel();
    return { status: res.status, available: null };
  }
  const html = await res.text();
  const tag = html.match(/"availability"\s*:\s*"[^"]*?(\w+)"/i)?.[1] ?? html.match(/availability"[^>]*?(?:content|href)="[^"]*?([\w ]+)"/i)?.[1];
  return {
    status: res.status,
    available: tag === undefined ? null : /^(in ?stock|limitedavailability|onlineonly)$/i.test(tag),
    title: plain(html.match(/<title[^>]*>([^<]*)/i)?.[1] ?? '').slice(0, 150),
  };
}
