// Why was a drop caught or missed?   node scripts/why_missed.mjs <part of the product address, or a store key> [days=7]
// Prints what the watcher saw in order, then that store's commits on the data branch (run `git fetch origin data` in spirit-tracker first).
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { sql } from './lib_remote.mjs';
import { dropStory } from './lib_drop_story.mjs';

const [find, days = '7'] = process.argv.slice(2);
if (find === undefined || !(Number(days) > 0)) throw new Error('usage: node scripts/why_missed.mjs <address part or store key> [days]');
const since = Date.now() - Number(days) * 86_400_000;
const { events, verdict, stores } = dropStory(sql, find, since);
const utc = (ms) => new Date(ms).toISOString().slice(0, 19) + 'Z';
for (const e of events) console.log(`${utc(e.at)}  ${e.line}`);
console.log(`\n${verdict}`);

const tracker = path.resolve(import.meta.dirname, '../../spirit-tracker');
for (const store of stores) {
  if (store === '') continue;
  console.log(`\nSaved on the data branch for ${store}:`);
  console.log(execFileSync('git', ['-C', tracker, 'log', '--first-parent', `--since=${new Date(since).toISOString()}`, '--format=%cI  %h  %s', 'origin/data', '--', `data/db/${store}__*`], { encoding: 'utf8' }));
}
