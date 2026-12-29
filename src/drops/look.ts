import type { Budget } from './links';

/** What a product page says right now. available null = it does not say. */
export type Look = { status: number; available: boolean | null; title?: string; price?: string; sku?: string; about?: string; updatedAt?: string; publishedAt?: string };

type ShopifyProduct = { title: string; available: boolean; price: number; published_at: string; type: string; tags: string[]; description: string | null; variants: Array<{ sku: string | null }> };

const plain = (html: string) => html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();

export async function look(url: string, budget: Budget): Promise<Look> {
  if (/\/products\/[^/]+$/.test(url)) {
    const res = await budget.fetch(`${url}.js`);
    if (res.ok && /javascript|json/.test(res.headers.get('content-type') ?? '')) {
      const p = await res.json<ShopifyProduct>();
      const out: Look = {
        status: res.status,
        available: p.available,
        title: p.title,
        price: (p.price / 100).toFixed(2),
        sku: p.variants[0]?.sku ?? undefined,
        about: `${p.type} | ${p.tags.join(', ')} | ${plain(p.description ?? '').slice(0, 300)}`,
        publishedAt: p.published_at,
      };
      // Only the .json twin has updated_at: logged to learn what moves it, nothing decides on it.
      const twin = await budget.fetch(`${url}.json`);
      if (twin.ok) out.updatedAt = (await twin.json<{ product: { updated_at: string } }>()).product.updated_at;
      else await twin.body?.cancel();
      return out;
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
