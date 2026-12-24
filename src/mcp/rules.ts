import type { EmailRuleV1 } from '../types';

const EVENT_WORDS = {
  PRICE_DROP: 'a price drop',
  GLOBAL_NEW: 'a new arrival',
  GLOBAL_RETURN: 'a return to stock',
  OUT_OF_STOCK: 'a sell-out',
} as const;

/** An alert rule as a sentence. labels: store id -> name. */
export function ruleInWords(r: EmailRuleV1, labels: Map<string, string>): string {
  const f = r.filters ?? {};
  const parts = [`Email on ${EVENT_WORDS[r.eventType]} of ${r.scope === 'shortlist' ? 'a shortlisted bottle' : 'any bottle'}`];
  if (f.spiritTypes !== undefined) parts.push(`type ${f.spiritTypes.join(' or ')}`);
  const ids = f.storeIds ?? (f.storeId === undefined ? [] : [f.storeId]);
  if (f.useMyStores === true) parts.push('at the saved stores');
  else if (ids.length > 0) parts.push(`at ${ids.map((id) => labels.get(id) ?? id).join(', ')}`);
  // Without a setting, only new arrivals count across the whole market.
  const across = r.eventType !== 'PRICE_DROP' && (f.acrossMarket ?? r.eventType === 'GLOBAL_NEW');
  if (r.eventType !== 'PRICE_DROP') parts.push(across ? 'counted across the whole market' : 'counted per store');
  if (f.keywordsAny !== undefined) parts.push(`name has ${f.keywordsAny.map((k) => `"${k}"`).join(' or ')}`);
  if (f.keywordsNone !== undefined) parts.push(`name does not have ${f.keywordsNone.map((k) => `"${k}"`).join(' or ')}`);
  if (f.minDropAbs !== undefined) parts.push(`at least $${f.minDropAbs} off`);
  if (f.minDropPct !== undefined) parts.push(`at least ${f.minDropPct}% off`);
  if (f.requireCheapestNow === true) parts.push('only if now the cheapest');
  return parts.join('; ');
}
