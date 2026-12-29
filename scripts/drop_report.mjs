// Prints what the drop watcher logged:  node scripts/drop_report.mjs [days=7]
import { sql } from './lib_remote.mjs';

const days = Number(process.argv[2] ?? 7);
if (!(days > 0)) throw new Error('usage: node scripts/drop_report.mjs [days]');
const since = Date.now() - days * 86_400_000;
const utc = (ms) => new Date(ms).toISOString().slice(0, 19) + 'Z';

const mails = sql(`SELECT * FROM drop_mail WHERE received_at > ${since} ORDER BY received_at`);
const looks = sql(`SELECT * FROM drop_look WHERE at > ${since} ORDER BY store, url, at`);

for (const m of mails) {
  const lag = Math.round((m.seen_at - m.received_at) / 1000);
  const done = m.done_at === null ? 'links left' : `links done +${Math.round((m.done_at - m.seen_at) / 1000)} s`;
  const products = JSON.parse(m.products);
  console.log(`\n${utc(m.received_at)}  ${m.store || '(no store)'}  "${m.subject}"\n  read after ${lag} s, ${done}, ${m.link_count} links, ${products.length} products${m.error === null ? '' : `, ${m.error}`}`);
  for (const [key, state, price, rarity, name] of products) {
    if (state === undefined) console.log(`  NEW   ${key}`);
    else if (state === 0) console.log(`  BACK? ${name}  ${price}  rarity ${rarity}`);
  }
}
console.log('\nWatched pages, one line per change:');
let last = '';
for (const l of looks) {
  if (l.url !== last) console.log(`\n${l.store}  ${l.url}`);
  last = l.url;
  const { status, available, price, title, updatedAt, publishedAt } = JSON.parse(l.look);
  const stock = available === null ? 'stock unknown' : available ? 'IN STOCK' : 'gone';
  console.log(`  ${utc(l.at)}  HTTP ${status}  ${stock}  ${price ?? ''}  ${title ?? ''}  updated ${updatedAt ?? '-'}  published ${publishedAt ?? '-'}`);
}
