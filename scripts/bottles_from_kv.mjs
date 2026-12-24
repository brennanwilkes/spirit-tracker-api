// Going forward again after a rollback: makes KV the source once more, so that edits made on the older worker are not lost. Run it while
// the OLDER worker is still live, then deploy the new one: each user's lists are copied from KV again at their first visit.
//   node scripts/bottles_from_kv.mjs           shows how many users are affected; compare first with scripts/check_bottles.mjs
//   node scripts/bottles_from_kv.mjs --write   does it. What D1 holds now gives way to KV, so only after bottles_to_kv.mjs --write ran.
import { sql } from './lib_remote.mjs';

const [{ n }] = sql('SELECT count(*) AS n FROM user_state');
if (process.argv.includes('--write')) {
  sql('DELETE FROM user_state');
  console.log(`${n} users will be copied from KV again.`);
} else console.log(`${n} users would be copied from KV again. Nothing changed; add --write to do it.`);
