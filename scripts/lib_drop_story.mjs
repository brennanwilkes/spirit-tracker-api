/** What the drop watcher knew about one bottle, in order, and the first step that failed. Used by why_missed.mjs and checked by check_drops.mjs.
 *  sql(text) -> rows. find = part of a product address, or a store key for everything from that store. */
export function dropStory(sql, find, since) {
  const text = find.toLowerCase().replace(/'/g, "''");
  const all = (table, time) => sql(`SELECT * FROM ${table} WHERE ${time} > ${since} ORDER BY ${time}`);
  const hit = (s) => s.toLowerCase().includes(find.toLowerCase());

  const watches = sql(`SELECT * FROM drop_watch WHERE added_at > ${since} AND (lower(url) LIKE '%${text}%' OR store = '${text}')`);
  const looks = sql(`SELECT * FROM drop_look WHERE at > ${since} AND (lower(url) LIKE '%${text}%' OR store = '${text}') ORDER BY at`);
  const handoffs = sql(`SELECT * FROM drop_handoff WHERE seen_at > ${since} AND (lower(url) LIKE '%${text}%' OR store = '${text}') ORDER BY seen_at`);
  const mails = all('drop_mail', 'received_at').filter((m) => m.store === find || hit(m.products) || hit(m.elsewhere) || watches.some((w) => w.store === m.store));
  const stores = new Set([...mails, ...watches, ...looks, ...handoffs].map((r) => r.store));
  const logs = all('drop_log', 'at').filter((l) => l.store === '' || stores.has(l.store) || hit(l.detail));

  const events = [];
  const add = (at, line) => events.push({ at, line });
  for (const m of mails) {
    add(m.received_at, `mail from ${m.store}: "${m.subject}", ${m.link_count} links`);
    add(m.seen_at, 'mail read');
    if (m.done_at !== null) add(m.done_at, `links followed: ${JSON.parse(m.products).length} products, ${JSON.parse(m.elsewhere).length} other pages${m.error === null ? '' : `, ${m.error}`}`);
    const other = JSON.parse(m.elsewhere).filter(hit);
    if (other.length > 0) add(m.done_at ?? m.seen_at, `NOT taken for a product page: ${other.join(' ')}`);
  }
  for (const w of watches) add(w.added_at, `watching ${w.url}`);
  for (const l of looks) {
    const { status, available, price, title } = JSON.parse(l.look);
    add(l.at, `${l.url.split('/').pop()}: HTTP ${status}, ${available === null ? 'stock unknown' : available ? 'IN STOCK' : 'not in stock'} ${price ?? ''} ${title ?? ''}`);
  }
  for (const h of handoffs) {
    add(h.seen_at, `came in stock: ${h.url}${h.sighting === null ? ' (page gives no price)' : ''}`);
    if (h.sent_at !== null) add(h.sent_at, `fast lane started, ${Math.round((h.sent_at - h.seen_at) / 1000)} s later`);
    else add(h.seen_at, `fast lane NOT started: ${h.error ?? 'not tried yet'}`);
  }
  for (const l of logs) add(l.at, `${l.what}: ${l.detail}`);
  events.sort((a, b) => a.at - b.at);

  let verdict;
  if (logs.some((l) => l.what === 'not ours' && hit(l.detail))) verdict = 'Seen, and not saved: the store\'s scraper does not keep it. The "not ours" line says which collections it was in.';
  else if (handoffs.some((h) => h.sent_at !== null)) verdict = 'Seen in stock and handed to the fast lane. If it is not on the data branch, the fault is in that GitHub run.';
  else if (handoffs.length > 0) verdict = 'Seen in stock, but GitHub never accepted the fast lane run.';
  else if (looks.some((l) => JSON.parse(l.look).status === 403)) verdict = 'The shop refused the watcher, so only the store scans could see it.';
  else if (looks.length > 0) verdict = 'Watched, and never in stock at any look. Check for gaps, for 429s, and whether it went on sale after the watch ended.';
  else if (watches.length > 0) verdict = 'On the watch list, but never looked at.';
  else if (mails.some((m) => JSON.parse(m.elsewhere).some(hit))) verdict = 'Linked in a mail, but not recognised as a product page (links.ts).';
  else if (mails.some((m) => hit(m.products))) verdict = 'Linked in a mail, but not watched: we already had it in stock, or the mail had too many products.';
  else if (mails.length > 0) verdict = 'The store wrote, but no link led to this bottle.';
  else verdict = 'No newsletter about it: only timed scans or the quiet-drop checks could have caught it.';
  return { events, verdict, stores: [...stores] };
}
