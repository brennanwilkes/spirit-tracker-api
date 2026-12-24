// Going back from D1 to KV: writes every copied user's lists into KV. Run this BEFORE deploying the older worker, which reads KV.
// Edits made between this and that deploy stay in D1 only: do both at a quiet time, then run scripts/check_bottles.mjs, which lists them.
// To come back to the new worker later, see scripts/bottles_from_kv.mjs first.
//   node scripts/bottles_to_kv.mjs           shows what would be written
//   node scripts/bottles_to_kv.mjs --write   writes it (3 KV writes per user, of the account's 1,000 a day)
import { putKv, readD1Lists } from './lib_remote.mjs';

const entries = [];
for (const [user, lists] of Object.entries(readD1Lists())) {
  console.log(`${user}: ${lists.favourites.length} starred, ${lists.sampled.length} tasted, ${Object.keys(lists.score).length} scored`);
  for (const [list, value] of Object.entries(lists)) entries.push({ key: `acct/${user}/${list}`, value: JSON.stringify(value) });
}
if (process.argv.includes('--write')) putKv(entries);
else console.log(`${entries.length} KV writes needed. Nothing written; add --write to do it.`);
