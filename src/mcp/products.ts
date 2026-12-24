import type { Ctx } from './context';

// Full details (links, dates, every offer) live in the public product files, read by byte range as src/public_api.ts does.

export type Offer = {
  store: string; sku: string; name: string; price: number | null; sizeMl: number | null; url: string; firstSeenAt: string | null;
  inStockSince?: string | null; lastSoldOutAt?: string | null; previousPrice?: number | null; priceChangedAt?: string | null; soldOutAt?: string | null;
};
export type Product = { id: string; aliases: string[]; name: string; type: string | null; image: string | null; firstSeenAt: string | null; offers: Offer[] };

/** The market file and the product files came from two different deploys. */
export class StaleMarket extends Error {}

/** One outside fetch per row, so callers keep this to 20 rows (the Free plan allows 50 fetches). */
export async function readProducts(ctx: Ctx, rows: number[]): Promise<Map<number, Product>> {
  const m = ctx.market;
  const found = await Promise.all(
    rows.map(async (r): Promise<[number, Product]> => {
      const [file, , , total] = m.header.files[m.file[r]];
      const from = m.at[r];
      const to = from + m.bytes[r] - 1;
      const res = await fetch(`${ctx.env.SITE_ORIGIN}/data/api/v1/${file}?v=${encodeURIComponent(m.header.generatedAt)}`, {
        // identity: a range of a compressed file could not be decoded.
        headers: { Range: `bytes=${from}-${to}`, 'Accept-Encoding': 'identity' },
      });
      if (res.status !== 206 || res.headers.get('Content-Range') !== `bytes ${from}-${to}/${total}`) {
        await res.body?.cancel();
        if (res.status === 206 || res.status === 416) throw new StaleMarket();
        throw new Error(`${file}: expected a partial response, got HTTP ${res.status}`);
      }
      let product: Product;
      try {
        product = await res.json();
      } catch {
        throw new StaleMarket();
      }
      if (product.id !== m.skusOf(r)[0]) throw new StaleMarket();
      return [r, product];
    }),
  );
  return new Map(found);
}
