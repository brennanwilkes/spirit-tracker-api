import type { Budget } from './links';

// What a store's scraper needs to decide whether it keeps a bottle. Read by fromStorefront in spirit-tracker tools/lib/kept_by_scraper.mjs.
const PRODUCT = `id handle title descriptionHtml vendor productType tags images(first: 1) { nodes { url } }
  variants(first: 20) { nodes { title sku availableForSale price { amount } } } collections(first: 100) { nodes { handle } }`;
const MAX_DESCRIPTION = 10_000; // a dispatch may carry 65,535 characters

/** One bottle with its collections, from Shopify's public Storefront API. null = the shop does not show it (any more). Throws when the shop did not answer. */
export async function storefrontProduct(host: string, handle: string, budget: Budget): Promise<object | null> {
  const res = await budget.fetch(`https://${host}/api/2026-07/graphql.json`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: `query ($handle: String!) @inContext(country: CA) { product(handle: $handle) { ${PRODUCT} } }`, variables: { handle } }),
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`product data: HTTP ${res.status}`);
  }
  const { data, errors } = await res.json<{ data?: { product: { descriptionHtml: string } | null }; errors?: unknown }>();
  if (data === undefined || errors !== undefined) throw new Error(`product data: ${JSON.stringify(errors).slice(0, 300)}`);
  if (data.product === null) return null;
  return { ...data.product, descriptionHtml: data.product.descriptionHtml.slice(0, MAX_DESCRIPTION) };
}
