// End-to-end test of the account routes on D1, against a throwaway local worker: node scripts/check_api_bottles.mjs
// Made-up accounts and secrets only; the real wrangler.toml is not used and nothing remote is touched.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { unstable_startWorker as startWorker } from 'wrangler';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-api-'));
const config = path.join(dir, 'wrangler.json');
fs.writeFileSync(
  config,
  JSON.stringify({
    name: 'st-api-check',
    main: path.resolve('src/index.ts'),
    compatibility_date: '2026-09-01',
    compatibility_flags: ['nodejs_compat'],
    kv_namespaces: [{ binding: 'AUTH_KV', id: 'x' }],
    d1_databases: [{ binding: 'DB', database_name: 'x', database_id: 'x' }],
    ratelimits: [{ name: 'SIGN_IN_LIMIT', namespace_id: '1', simple: { limit: 5, period: 60 } }],
    vars: { JWT_SECRET: 'jwt', JWT_ISS: 'iss', JWT_AUD: 'aud', PASSWORD_PEPPER: 'p', EMAIL_PACK_HMAC_SECRET: 'mail', CONNECT_SECRET: 'connect', GOOGLE_CLIENT_ID: 'g', GITHUB_CLIENT_ID: 'h', MAIL_HOST: 'localhost', MAIL_PORT: '1' },
  }),
);
// A seeding worker in front of the real one: tests need to write KV and read D1.
fs.writeFileSync(
  path.join(dir, 'entry.ts'),
  `import api from ${JSON.stringify(path.resolve('src/index.ts'))};
   export default { ...api, async fetch(req, env) {
     const u = new URL(req.url);
     if (u.pathname === '/_kv') { for (const [k, v] of Object.entries(await req.json())) await env.AUTH_KV.put(k, JSON.stringify(v)); return new Response('ok'); }
     if (u.pathname === '/_sql') { const { sql, args } = await req.json(); return Response.json((await env.DB.prepare(sql).bind(...args).all()).results); }
     return api.fetch(req, env);
   } };`,
);
const worker = await startWorker({ config, entrypoint: path.join(dir, 'entry.ts'), dev: { server: { port: 0 }, persist: false, logLevel: 'none', inspector: false } });
const send = (p, init) => worker.fetch(`http://x${p}`, init);
const post = (p, body, headers = {}) => send(p, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', ...headers } });

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const sign = (payload, secret) => {
  const data = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}`;
  return `${data}.${crypto.createHmac('sha256', secret).update(data).digest('base64url')}`;
};
const session = (sub, extra = {}) => ({ Authorization: `Bearer ${sign({ sub, exp: Date.now() / 1000 + 600, iss: 'iss', aud: 'aud', ...extra }, 'jwt')}` });

const ME = crypto.randomUUID();
const OTHER = crypto.randomUUID();
try {
  const sql = fs.readFileSync('migrations/0001_user_bottles.sql', 'utf8').replace(/--.*$/gm, '');
  for (const s of sql.split(';')) if (s.trim() !== '') await post('/_sql', { sql: s, args: [] });
  const rule = { id: crypto.randomUUID(), enabled: true, scope: 'shortlist', eventType: 'GLOBAL_NEW' };
  await post('/_kv', {
    [`acct/${ME}/details`]: { public: false, emailNotifications: { version: 1, rules: [rule] } },
    [`acct/${ME}/favourites`]: ['a', 'b'],
    [`acct/${ME}/score`]: { a: 80 },
    [`acct/${OTHER}/details`]: { public: true, shortlistName: 'Open' },
    [`acct/${OTHER}/favourites`]: ['z'],
    'auth/email/me@example.com': { userId: ME, verified: true },
  });
  const get = async (user, what, headers) => {
    const res = await send(`/u/${user}/${what}`, { headers });
    return [res.status, await res.json()];
  };

  // The email pack is the first thing to touch this account: its KV list must be found, or alerts would stop silently.
  // There is no mail server here, so a matched user shows up as a failed send.
  const pack = { version: 1, generatedAt: 'x', skus: { c: { sku: 'c', name: 'C', members: ['b'] } }, events: [{ id: '1', marketId: '1', eventType: 'GLOBAL_NEW', sku: 'c', storeId: 'kwm', marketNew: true }] };
  const mail = async () => {
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = crypto.createHmac('sha256', 'mail').update(`${ts}.${JSON.stringify(pack)}`).digest('hex');
    return (await (await post('/email', pack, { 'X-Spirit-Timestamp': ts, 'X-Spirit-Signature': sig })).json()).email;
  };
  assert.equal((await mail()).attempted, 1);

  assert.deepEqual(await get(ME, 'bottles', session(ME)), [200, { favourites: ['a', 'b'], sampled: [], score: { a: 80 } }]);
  assert.deepEqual(await get(ME, 'favourites', session(ME)), [200, ['a', 'b']]);
  assert.deepEqual(await get(ME, 'sampled', session(ME)), [200, []]);
  assert.deepEqual(await get(ME, 'score', session(ME)), [200, { a: 80 }]);
  assert.equal((await get(ME, 'bottles', {}))[0], 401);
  assert.equal((await get(ME, 'bottles', session(OTHER)))[0], 403);
  assert.deepEqual(await get(OTHER, 'bottles', {}), [200, { favourites: ['z'], sampled: [], score: {} }]);

  const save = async (method, what, body, user = ME) =>
    (await send(`/u/${ME}/${what}`, { method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', ...session(user) } })).status;
  assert.equal(await save('POST', 'favourites', { b: false, c: true }), 200);
  assert.equal(await save('POST', 'sampled', { b: true }), 200);
  assert.equal(await save('POST', 'score', { a: null, b: 0 }), 200);
  assert.equal(await save('POST', 'favourites', { q: true }, OTHER), 403);
  assert.equal(await save('POST', 'score', { a: 'high' }), 400);
  assert.equal(await save('PUT', 'bottles', {}), 405);
  assert.deepEqual((await get(ME, 'bottles', session(ME)))[1], { favourites: ['a', 'c'], sampled: ['b'], score: { b: 0 } });
  assert.equal(await save('PUT', 'favourites', ['c']), 200);
  assert.equal(await save('PUT', 'stores', ['kwm']), 200);
  assert.deepEqual((await get(ME, 'stores', session(ME)))[1], ['kwm']);
  assert.deepEqual((await get(ME, 'bottles', session(ME)))[1], { favourites: ['c'], sampled: ['b'], score: { b: 0 } });
  await save('PUT', 'favourites', []);
  assert.equal((await mail()).attempted, 0);

  // Too many bottles at once is refused before anything is written.
  assert.equal(await save('POST', 'favourites', Object.fromEntries(Array.from({ length: 5001 }, (_, i) => [`x${i}`, true]))), 429);
  assert.deepEqual((await get(ME, 'favourites', session(ME)))[1], []);

  // The proof of identity that the MCP worker accepts: signed with CONNECT_SECRET, for one minute, for one sign-in attempt.
  const ticket = (body, headers) => post('/connect/ticket', body, headers);
  assert.equal((await ticket({ purpose: 'connect', state: 's1' })).status, 401);
  for (const bad of [{ purpose: 'connect' }, { purpose: 'connect', state: '' }, { purpose: 'connect', state: 'x'.repeat(513) }, { purpose: 'other', state: 's1' }])
    assert.equal((await ticket(bad, session(ME))).status, 400);
  for (const [body, jti] of [[{ purpose: 'connect', state: 's1' }, 's1'], [{ purpose: 'manage' }, '']]) {
    const [h, p, sig] = (await (await ticket(body, session(ME))).json()).ticket.split('.');
    assert.equal(sig, crypto.createHmac('sha256', 'connect').update(`${h}.${p}`).digest('base64url'));
    const claims = JSON.parse(Buffer.from(p, 'base64url'));
    assert.deepEqual([claims.sub, claims.typ, claims.jti, claims.aud], [ME, body.purpose, jti, 'spirit-tracker-mcp']);
    assert.ok(claims.exp - Date.now() / 1000 <= 60);
  }

  // Sign-in starts are capped per address.
  const starts = [];
  for (let i = 0; i < 8; i++) starts.push((await send('/oauth/google/start', { redirect: 'manual' })).status);
  assert.deepEqual(starts, [302, 302, 302, 302, 302, 429, 429, 429]);

  console.log('account routes on D1: all checks passed');
} finally {
  await worker.dispose();
  fs.rmSync(dir, { recursive: true });
}
