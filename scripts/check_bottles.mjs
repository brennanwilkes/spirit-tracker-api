// After the move to D1: does every copied user's D1 list equal their KV list? Reads only.
//   node scripts/check_bottles.mjs
// Edits made since the move show up as differences; a user who has not used the site since is "not copied yet".
import { readD1Lists, readKvLists } from './lib_remote.mjs';

const kv = readKvLists();
const d1 = readD1Lists();
let differing = 0;
for (const [user, old] of Object.entries(kv)) {
  const now = d1[user];
  const size = `${new Set(old.favourites).size} starred, ${new Set(old.sampled).size} tasted, ${Object.keys(old.score).length} scored`;
  if (now === undefined) {
    console.log(`${user}: not copied yet (KV: ${size})`);
    continue;
  }
  const diffs = [];
  for (const list of ['favourites', 'sampled']) {
    const a = new Set(old[list]);
    const b = new Set(now[list]);
    for (const s of a) if (!b.has(s)) diffs.push(`${list}: ${s} only in KV`);
    for (const s of b) if (!a.has(s)) diffs.push(`${list}: ${s} only in D1`);
  }
  for (const s of new Set([...Object.keys(old.score), ...Object.keys(now.score)])) {
    if (old.score[s] !== now.score[s]) diffs.push(`score: ${s} is ${old.score[s]} in KV, ${now.score[s]} in D1`);
  }
  if (diffs.length > 0) differing++;
  console.log(`${user}: ${diffs.length === 0 ? `same (${size})` : `${diffs.length} differences`}`);
  for (const d of diffs.slice(0, 20)) console.log(`    ${d}`);
}
console.log(differing === 0 ? 'No differences.' : `${differing} users differ. Expected only for edits made after the move.`);
