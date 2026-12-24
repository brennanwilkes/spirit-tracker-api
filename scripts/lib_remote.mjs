// Shared by the hand-run D1 rollout scripts. Every command goes through wrangler with the owner's own login.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const NAMESPACE_ID = 'b412523876c5462bac391571617cc689'; // spirit-tracker-api-kv
export const DATABASE = 'spirit-tracker-db';
const ACCOUNT_ID = 'a53d0d3cb40662b52e001ffd082d2f1f';

const wrangler = (args) =>
  execFileSync('npx', ['wrangler', ...args], {
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID },
  });

export const sql = (command) =>
  JSON.parse(wrangler(['d1', 'execute', DATABASE, '--config', 'wrangler.mcp.jsonc', '--remote', '--json', '--command', command]))[0].results;

/** { userId: { favourites, sampled, score } } as KV holds them; a list that was never written is empty. */
export function readKvLists() {
  const names = JSON.parse(wrangler(['kv', 'key', 'list', '--namespace-id', NAMESPACE_ID, '--remote', '--prefix', 'acct/'])).map((k) => k.name);
  const users = [...new Set(names.map((n) => n.split('/')[1]))];
  const wanted = names.filter((n) => /\/(favourites|sampled|score)$/.test(n));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-kv-'));
  try {
    const out = Object.fromEntries(users.map((u) => [u, { favourites: [], sampled: [], score: {} }]));
    // Bulk get takes 100 keys at a time.
    for (let i = 0; i < wanted.length; i += 100) {
      const file = path.join(dir, 'keys.json');
      const keys = wanted.slice(i, i + 100);
      fs.writeFileSync(file, JSON.stringify(keys));
      const values = JSON.parse(wrangler(['kv', 'bulk', 'get', '--namespace-id', NAMESPACE_ID, '--remote', file]));
      for (const k of keys) {
        if (!(k in values)) throw new Error(`Bulk get returned nothing for ${k}`);
        const raw = values[k] === null || typeof values[k] === 'string' ? values[k] : values[k].value;
        const [, user, list] = k.split('/');
        if (raw !== null) out[user][list] = JSON.parse(raw);
      }
    }
    return out;
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
}

export const putKv = (entries) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-kv-'));
  try {
    const file = path.join(dir, 'entries.json');
    fs.writeFileSync(file, JSON.stringify(entries));
    process.stdout.write(wrangler(['kv', 'bulk', 'put', '--namespace-id', NAMESPACE_ID, '--remote', file]));
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
};

/** The same shape as readKvLists, from D1. Only users already copied to D1 appear. */
export function readD1Lists() {
  const out = {};
  for (const { user_id } of sql('SELECT user_id FROM user_state')) out[user_id] = { favourites: [], sampled: [], score: {} };
  for (const r of sql('SELECT user_id, sku, favourite, sampled, score FROM user_bottles')) {
    if (r.favourite === 1) out[r.user_id].favourites.push(r.sku);
    if (r.sampled === 1) out[r.user_id].sampled.push(r.sku);
    if (r.score !== null) out[r.user_id].score[r.sku] = r.score;
  }
  return out;
}
