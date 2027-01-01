// Tests the MCP worker end to end: sign-in, every tool, bulk edits and undo. Runs a throwaway local worker with made-up accounts.
//   node scripts/check_mcp.mjs <site-dir> [spirit-tracker checkout]
// <site-dir>/data/api/v1 comes from spirit-tracker's tools/build_public_api.mjs. Search answers are compared with a plain filter over
// the full product files.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import { unstable_startWorker as startWorker } from 'wrangler';

const [siteDir, checkout = '../spirit-tracker'] = process.argv.slice(2);
if (siteDir === undefined) throw new Error('usage: node scripts/check_mcp.mjs <site-dir> [spirit-tracker checkout]');

// ── The site, with byte ranges as GitHub Pages serves them ──────────────────
const site = http.createServer((req, res) => {
  const file = path.join(siteDir, decodeURIComponent(new URL(req.url, 'http://x').pathname));
  if (!fs.existsSync(file)) return res.writeHead(404).end();
  const body = fs.readFileSync(file);
  const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
  if (m === null) return res.writeHead(200).end(body);
  res.writeHead(206, { 'Content-Range': `bytes ${m[1]}-${m[2]}/${body.length}` }).end(body.subarray(Number(m[1]), Number(m[2]) + 1));
});
const listen = (server) => new Promise((ok) => server.listen(0, '127.0.0.1', () => ok(server.address().port)));
const SITE = `http://localhost:${await listen(site)}`;
const probe = http.createServer();
const port = await listen(probe);
await new Promise((ok) => probe.close(ok));
const MCP = `http://localhost:${port}`;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-mcp-'));
const config = path.join(dir, 'wrangler.json');
fs.writeFileSync(config, JSON.stringify({
  name: 'st-mcp-check', main: path.resolve('src/mcp/index.ts'), compatibility_date: '2026-09-01', compatibility_flags: ['global_fetch_strictly_public'],
  kv_namespaces: [{ binding: 'AUTH_KV', id: 'a' }, { binding: 'OAUTH_KV', id: 'o' }],
  d1_databases: [{ binding: 'DB', database_name: 'x', database_id: 'x' }],
  ratelimits: [
    { name: 'TOOL_LIMIT', namespace_id: '1', simple: { limit: 100000, period: 60 } },
    { name: 'SIGN_IN_LIMIT', namespace_id: '2', simple: { limit: 1000, period: 60 } },
  ],
  vars: { CONNECT_SECRET: 'connect', MCP_ORIGIN: MCP, SITE_ORIGIN: SITE, WRITE_TOOLS: 'on' },
}));
fs.writeFileSync(path.join(dir, 'entry.ts'), `import mcp from ${JSON.stringify(path.resolve('src/mcp/index.ts'))};
  let puts = 0;
  const counting = (kv) => new Proxy(kv, { get(t, k) { const v = t[k]; if (typeof v !== 'function') return v; return (...a) => { if (k === 'put' || k === 'delete') puts++; return v.apply(t, a); }; } });
  export default { async fetch(req, env, ctx) {
    const u = new URL(req.url);
    if (u.pathname === '/_kv') { for (const [ns, k, v] of await req.json()) await env[ns].put(k, JSON.stringify(v)); return new Response('ok'); }
    if (u.pathname === '/_get') return Response.json(await env.AUTH_KV.get(u.searchParams.get('k'), 'json'));
    if (u.pathname === '/_puts') { const n = puts; puts = 0; return Response.json(n); }
    if (u.pathname === '/_sql') { const { sql, args } = await req.json(); return Response.json((await env.DB.prepare(sql).bind(...args).all()).results); }
    return mcp.fetch(req, { ...env, OAUTH_KV: counting(env.OAUTH_KV) }, ctx);
  } };`);
const worker = await startWorker({ config, entrypoint: path.join(dir, 'entry.ts'), dev: { server: { port }, persist: false, logLevel: 'error', inspector: false } });
await worker.ready;

const json = (body) => ({ method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
const go = (url, init = {}) => fetch(url, { redirect: 'manual', ...init });
const sqlRun = async (sql, ...args) => (await go(`${MCP}/_sql`, json({ sql, args }))).json();
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const ticket = (sub, typ, jti, { seconds = 60, secret = 'connect' } = {}) => {
  const data = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub, typ, jti, exp: Math.floor(Date.now() / 1000) + seconds, iss: 'spirit-tracker-api', aud: 'spirit-tracker-mcp' })}`;
  return `${data}.${crypto.createHmac('sha256', secret).update(data).digest('base64url')}`;
};

// ── Sign-in, as a browser and an app would do it ────────────────────────────
const REDIRECT = 'https://app.example/callback';
const cookies = (res, jar) => {
  for (const c of res.headers.getSetCookie()) {
    const [pair] = c.split(';');
    const at = pair.indexOf('=');
    if (/max-age=0/i.test(c) || pair.length === at + 1) jar.delete(pair.slice(0, at));
    else jar.set(pair.slice(0, at), pair.slice(at + 1));
  }
};
const jarHeader = (jar) => ({ Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') });

async function openConsent(scope = 'read shortlist settings') {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const q = new URLSearchParams({
    response_type: 'code', client_id: 'app', redirect_uri: REDIRECT, scope, state: 'st', resource: `${MCP}/mcp`, code_challenge_method: 'S256',
    code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
  });
  const res = await go(`${MCP}/authorize?${q}`);
  const html = await res.text();
  assert.equal(res.status, 200, html);
  const jar = new Map();
  cookies(res, jar);
  return { verifier, jar, html, res, handle: /name="handle" value="([^"]+)"/.exec(html)[1] };
}
async function decide(c, decision, scopes, jar = c.jar) {
  const form = new URLSearchParams({ handle: c.handle, decision });
  for (const s of scopes) form.append('scope', s);
  const res = await go(`${MCP}/authorize`, { method: 'POST', body: form, headers: jarHeader(jar) });
  cookies(res, jar);
  return res;
}
const stateOf = (res) => new URLSearchParams(new URL(res.headers.get('Location')).hash.split('?')[1]).get('state');
const connected = (c, state, t, jar = c.jar) => go(`${MCP}/connected?${new URLSearchParams({ state, ticket: t })}`, { headers: jarHeader(jar) });
const tokenCall = async (params) => {
  const res = await go(`${MCP}/oauth/token`, { method: 'POST', body: new URLSearchParams({ client_id: 'app', ...params }) });
  return { status: res.status, body: await res.json() };
};
async function signIn(user, scopes = ['shortlist', 'settings']) {
  const c = await openConsent();
  const state = stateOf(await decide(c, 'allow', scopes));
  const back = await connected(c, state, ticket(user, 'connect', state));
  assert.equal(back.status, 302, await back.text());
  const to = new URL(back.headers.get('Location'));
  assert.equal(to.origin + to.pathname, REDIRECT);
  const { status, body } = await tokenCall({ grant_type: 'authorization_code', code: to.searchParams.get('code'), redirect_uri: REDIRECT, code_verifier: c.verifier });
  assert.equal(status, 200, JSON.stringify(body));
  return body;
}

let rpcId = 0;
const rpc = async (token, method, params = {}, headers = {}) => {
  const res = await go(`${MCP}/mcp`, {
    method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}`, ...headers },
  });
  return { status: res.status, headers: res.headers, body: res.status === 200 || res.status === 400 || res.status === 404 ? await res.json() : null };
};
const callRaw = async (token, name, args = {}) => (await rpc(token, 'tools/call', { name, arguments: args })).body.result;
const call = async (token, name, args) => {
  const r = await callRaw(token, name, args);
  assert.ok(!r.isError, `${name}: ${r.content[0].text}`);
  return JSON.parse(r.content[0].text);
};
const refused = async (token, name, args, pattern) => {
  const r = await callRaw(token, name, args);
  assert.equal(r.isError, true, `${name} should have been refused: ${r.content[0].text.slice(0, 200)}`);
  assert.match(r.content[0].text, pattern);
};

const passed = [];
const section = async (name, run) => {
  await run();
  passed.push(name);
};

const read = (f) => JSON.parse(fs.readFileSync(path.join(siteDir, 'data/api/v1', f), 'utf8')).products;
const live = ['whisky', 'rum', 'gin', 'untyped'].flatMap((t) => read(`${t}.json`));
const ME = crypto.randomUUID();
const YOU = crypto.randomUUID();

try {
  const schema = fs.readFileSync('migrations/0001_user_bottles.sql', 'utf8').replace(/--.*$/gm, '');
  for (const s of schema.split(';')) if (s.trim() !== '') await sqlRun(s);
  const kwm = live.filter((p) => p.type === 'whisky' && p.offers.some((o) => o.store === 'kwm' && o.price !== null));
  const starred = kwm.filter((_, i) => i % 9 === 0).slice(0, 60);
  const aliased = live.find((p) => p.aliases.length > 1 && p.type === 'whisky' && !starred.includes(p));
  await go(`${MCP}/_kv`, json([
    ['OAUTH_KV', 'client:app', { clientId: 'app', redirectUris: [REDIRECT], clientName: '<b>App</b>', tokenEndpointAuthMethod: 'none', grantTypes: ['authorization_code', 'refresh_token'], responseTypes: ['code'] }],
    ['AUTH_KV', `acct/${ME}/details`, { public: false, email: 'me@example.com' }],
    ['AUTH_KV', `acct/${ME}/favourites`, [...starred.map((p) => p.id), aliased.aliases[0], 'gone123']],
    ['AUTH_KV', `acct/${ME}/score`, Object.fromEntries(starred.slice(0, 30).map((p, i) => [p.id, 60 + i]))],
    ['AUTH_KV', `acct/${ME}/sampled`, [starred[0].id]],
    ['AUTH_KV', `acct/${ME}/stores`, ['kwm']],
  ]));

  let token;
  await section('sign-in', async () => {
    const no = await rpc('nonsense', 'tools/list');
    assert.equal(no.status, 401);
    const meta = await (await go(/resource_metadata="([^"]+)"/.exec(no.headers.get('WWW-Authenticate'))[1])).json();
    assert.equal(meta.resource, `${MCP}/mcp`);
    const as = await (await go(`${MCP}/.well-known/oauth-authorization-server`)).json();
    assert.equal(as.client_id_metadata_document_supported, true);
    assert.ok(as.token_endpoint_auth_methods_supported.includes('none'));
    assert.equal(as.registration_endpoint, undefined);

    await (await go(`${MCP}/_puts`)).json();
    const t = await signIn(ME);
    console.log(`KV writes for one connection: ${await (await go(`${MCP}/_puts`)).json()}`);
    const again = await tokenCall({ grant_type: 'refresh_token', refresh_token: t.refresh_token });
    assert.equal(again.status, 200);
    console.log(`KV writes for one renewal: ${await (await go(`${MCP}/_puts`)).json()}`);
    assert.equal(t.expires_in, 86400);
    token = again.body.access_token;

    const c = await openConsent();
    assert.ok(!c.html.includes('<b>App</b>') && c.html.includes('&#60;b&#62;App'));
    assert.match(c.res.headers.get('Content-Security-Policy'), /frame-ancestors 'none'/);
    const denied = await decide(c, 'deny', []);
    assert.equal(new URL(denied.headers.get('Location')).searchParams.get('error'), 'access_denied');
    // The consent page of one browser cannot be answered by another.
    assert.equal((await decide(await openConsent(), 'allow', [], new Map())).status, 400);
    // Nor can the last step, even with a valid ticket.
    const d = await openConsent();
    const state = stateOf(await decide(d, 'allow', []));
    const good = ticket(YOU, 'connect', state);
    assert.equal((await connected(d, state, good, new Map())).status, 400);
    for (const bad of [
      ticket(YOU, 'connect', state, { seconds: -1 }), ticket(YOU, 'connect', 'other'), ticket(YOU, 'manage', state),
      ticket(YOU, 'connect', state, { secret: 'jwt' }), 'junk', '',
    ]) assert.equal((await connected(d, state, bad)).status, 400);
    assert.equal((await connected(d, state, good)).status, 302);
    assert.equal((await connected(d, state, good)).status, 400, 'a sign-in works once');
    const badScope = await openConsent();
    assert.equal((await decide(badScope, 'allow', ['admin'])).status, 400);
    assert.equal((await go(`${MCP}/authorize?client_id=nobody&response_type=code&redirect_uri=https://evil.example/`)).status, 400);
  });

  await section('protocol', async () => {
    const init = (await rpc(token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } })).body.result;
    assert.equal(init.protocolVersion, '2025-06-18');
    const names = (await rpc(token, 'tools/list')).body.result.tools.map((t) => t.name);
    assert.equal(names.length, 12);
    const V = '2026-07-28';
    const meta = { _meta: { 'io.modelcontextprotocol/protocolVersion': V } };
    const h = (method, name) => ({ 'MCP-Protocol-Version': V, 'Mcp-Method': method, ...(name ? { 'Mcp-Name': name } : {}) });
    const found = (await rpc(token, 'server/discover', meta, h('server/discover'))).body.result;
    assert.ok(found.supportedVersions.includes(V) && found.resultType === 'complete' && found.ttlMs > 0);
    assert.equal((await rpc(token, 'tools/call', { name: 'get_settings', arguments: {}, ...meta }, h('tools/call', 'get_settings'))).body.result.resultType, 'complete');
    assert.equal((await rpc(token, 'tools/call', { name: 'get_settings', arguments: {}, ...meta }, h('tools/call', 'other'))).body.error.code, -32020);
    assert.equal((await rpc(token, 'nope', meta, h('nope'))).status, 404);
    const note = await go(`${MCP}/mcp`, { method: 'POST', body: '{"jsonrpc":"2.0","method":"notifications/initialized"}', headers: { Authorization: `Bearer ${token}` } });
    assert.equal(note.status, 202);
    assert.equal((await go(`${MCP}/mcp`, { headers: { Authorization: `Bearer ${token}` } })).status, 405);
  });

  await section('search equals a plain filter', async () => {
    const regionOf = new Map(JSON.parse(fs.readFileSync(path.join(siteDir, 'data/api/v1/stores.json'), 'utf8')).stores.map((s) => [s.id, s.region]));
    const day = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
    const cases = [
      [{ type: ['whisky'], max_price: 60 }, (p, o) => p.type === 'whisky' && o.price !== null && o.price <= 60],
      [{ stores: ['kwm'] }, (p, o) => o.store === 'kwm'],
      [{ stores: ['mine'], type: ['rum'] }, (p, o) => o.store === 'kwm' && p.type === 'rum'],
      [{ region: 'BC', min_price: 500 }, (p, o) => regionOf.get(o.store).toUpperCase() === 'BC' && o.price !== null && o.price >= 500],
      [{ price_drop_within_days: 30 }, (p, o) => o.previousPrice !== null && o.previousPrice > o.price && o.priceChangedAt.slice(0, 10) >= day(30)],
      [{ restocked_within_days: 30 }, (p, o) => o.lastSoldOutAt !== null && o.inStockSince.slice(0, 10) >= day(30)],
      [{ new_within_days: 30 }, (p) => p.firstSeenAt !== null && !p.firstSeenAtTrackingStart && p.firstSeenAt.slice(0, 10) >= day(30)],
    ];
    for (const [args, ok] of cases) {
      const want = live.filter((p) => p.offers.some((o) => ok(p, o)));
      const got = await call(token, 'search_bottles', args);
      assert.equal(got.total, want.length, JSON.stringify(args));
      const ids = new Set(want.map((p) => p.id));
      for (const b of got.bottles) assert.ok(ids.has(b.sku), JSON.stringify(b));
    }
    const seen = new Set();
    for (let offset = 0; ; ) {
      const r = await call(token, 'search_bottles', { query: 'springbank', sort: 'price', offset });
      for (const b of r.bottles) seen.add(b.sku);
      if (r.next_offset === undefined) {
        assert.equal(seen.size, r.total);
        assert.ok(r.total > 5);
        break;
      }
      offset = r.next_offset;
    }
    const spelt = await Promise.all(['g&m', 'Gordon and MacPhail'].map((query) => call(token, 'search_bottles', { query })));
    assert.ok(spelt[0].total > 5 && spelt[0].total === spelt[1].total);
    await refused(token, 'search_bottles', { stores: ['kensington'] }, /Unknown store/);
    await refused(token, 'search_bottles', { colour: 'red' }, /Unknown argument/);
  });

  await section('reading tools', async () => {
    const list = await call(token, 'get_shortlist', {});
    assert.equal(list.summary.bottles_on_this_list, 62);
    assert.equal(list.not_listed_anywhere_now[0].sku, 'gone123');
    const scoring = await import(path.resolve(checkout, 'viz/app/shortlist_page/shortlist_scoring.js'));
    const { outputFiles } = await build({ entryPoints: ['src/mcp/bottles_view.ts'], bundle: true, format: 'esm', write: false, external: ['@cloudflare/*'] });
    const view = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`);
    for (const price of [null, 0.5, 40, 202.74, 1500]) for (const score of [null, 0, 71.5, 100]) for (const sampled of [true, false]) {
      assert.ok(Object.is(view.computeScore(price, score, sampled), scoring.computeScore({ priceNum: price ?? NaN, scoreNum: score ?? NaN, sampled })) );
    }
    const values = list.bottles.map((b) => view.computeScore(b.price, b.score ?? null, b.tasted === true));
    const known = values.filter((v) => v !== null);
    assert.deepEqual(known, [...known].sort((a, b) => b - a));
    assert.equal((await call(token, 'get_shortlist', { scored: true })).total, 30);
    assert.equal((await call(token, 'get_shortlist', { list: 'tasted' })).total, 1);

    const one = await call(token, 'get_bottle', { sku: aliased.aliases[0], history: true });
    assert.equal(one.sku, aliased.id);
    assert.equal(one.on_shortlist, true);
    assert.deepEqual(one.in_stock.map((o) => o.link).sort(), aliased.offers.map((o) => o.url).sort());
    assert.ok(Object.keys(one.history).length > 0);
    await refused(token, 'get_bottle', { sku: 'nope' }, /No tracked bottle/);

    const stores = await call(token, 'list_stores', {});
    const k = stores.stores.find((s) => s.id === 'kwm');
    assert.ok(k.saved && k.shortlist_in_stock >= 60);

    const opp = await call(token, 'find_opportunities', { days: 30 });
    assert.ok(opp.price_drops.top.every((b) => b.on_shortlist));
    const market = await call(token, 'find_opportunities', { look_at: 'market', days: 30 });
    assert.ok(market.price_drops.total > opp.price_drops.total && market.only_one_store_has_it.top.every((b) => b.rarity === 'rare'));

    const chosen = kwm.find((p) => !starred.includes(p));
    const plan = await call(token, 'plan_order', { store: 'KWM', budget: 700, chosen: [chosen.id, 'gone123'] });
    const lines = [...plan.chosen.filter((c) => c.price), ...plan.suggested];
    assert.ok(plan.suggested.length > 0 && plan.total_before_tax <= 700);
    assert.match(String(plan.left), /^\d+(\.\d{1,2})?$/);
    assert.equal(Math.round(lines.reduce((n, l) => n + l.price * 100, 0)), Math.round(plan.total_before_tax * 100));
    for (const l of lines) {
      const offers = live.find((p) => p.id === l.sku).offers.filter((o) => o.store === 'kwm');
      assert.ok(offers.some((o) => o.url === l.order_link && o.price === l.price), JSON.stringify(l));
    }
    const settings = JSON.stringify(await call(token, 'get_settings', {}));
    assert.ok(!settings.includes('example.com'), 'the email address must never be sent');
  });

  await section('unticked boxes', async () => {
    const limited = (await signIn(YOU, [])).access_token;
    assert.equal((await call(limited, 'get_shortlist', {})).summary.bottles_on_this_list, 0);
    await refused(limited, 'update_shortlist', { changes: [{ sku: starred[0].id, on_shortlist: true }] }, /did not allow/);
    await refused(limited, 'undo_change', {}, /did not allow/);
    await refused(limited, 'set_my_stores', { add: ['kwm'] }, /did not allow/);
    await refused(limited, 'set_alert_rule', { action: 'create', event: 'sold_out', bottles: 'all' }, /did not allow/);
  });

  await section('bulk edits and undo', async () => {
    const rowsOf = async () => JSON.stringify(await sqlRun('SELECT sku, favourite, sampled, score FROM user_bottles WHERE user_id = ? ORDER BY sku', ME));
    const before = await rowsOf();
    const fresh = live.filter((p) => p.type === 'whisky' && !starred.includes(p) && p !== aliased).slice(0, 300);
    const big = await call(token, 'update_shortlist', { changes: [...fresh.map((p) => ({ sku: p.id, on_shortlist: true, score: 80 })), { sku: 'nope', on_shortlist: true }] });
    assert.deepEqual([big.saved, big.added, big.scored, big.unknown_skus], [true, 300, 300, ['nope']]);
    // The same again writes nothing.
    assert.equal((await call(token, 'update_shortlist', { changes: fresh.map((p) => ({ sku: p.id, on_shortlist: true, score: 80 })) })).unchanged, 300);
    // A phone edit in between survives the undo.
    await sqlRun('UPDATE user_bottles SET score = 95 WHERE user_id = ? AND sku = ?', ME, fresh[7].id);
    const undone = await call(token, 'undo_change', {});
    assert.equal(undone.bottles_restored, 299);
    assert.equal(undone.left_alone_because_edited_since[0].sku, fresh[7].id);
    await sqlRun('DELETE FROM user_bottles WHERE user_id = ? AND sku = ?', ME, fresh[7].id);
    assert.equal(await rowsOf(), before);
    await refused(token, 'undo_change', {}, /no change left/);

    // A bottle stored under an old sku moves to its main one, and comes back exactly on undo.
    const moved = await call(token, 'update_shortlist', { changes: [{ sku: aliased.id, score: 0 }] });
    const stored = JSON.parse(await rowsOf());
    assert.deepEqual(stored.find((r) => r.sku === aliased.id), { sku: aliased.id, favourite: 1, sampled: 0, score: 0 });
    assert.ok(!stored.some((r) => r.sku === aliased.aliases[0]));
    await call(token, 'undo_change', { change_id: moved.change_id });
    assert.equal(await rowsOf(), before);

    // Calls at the same moment, on different fields of one bottle, keep each other's edits; each is undone on its own.
    const one = fresh[0].id;
    const both = await Promise.all([{ score: 90 }, { tasted: true }, { on_shortlist: true }].map((f) => call(token, 'update_shortlist', { changes: [{ sku: one, ...f }] })));
    const rowOf = async () => (await sqlRun('SELECT favourite, sampled, score FROM user_bottles WHERE user_id = ? AND sku = ?', ME, one))[0];
    assert.deepEqual(await rowOf(), { favourite: 1, sampled: 1, score: 90 });
    await call(token, 'undo_change', { change_id: both[1].change_id });
    assert.deepEqual(await rowOf(), { favourite: 1, sampled: 0, score: 90 });
    // Undoing the same change twice at once works once.
    const twice = await Promise.all([1, 2].map(() => callRaw(token, 'undo_change', { change_id: both[0].change_id })));
    assert.equal(twice.filter((r) => r.isError).length, 1);
    assert.deepEqual(await rowOf(), { favourite: 1, sampled: 0, score: null });
    await call(token, 'undo_change', { change_id: both[2].change_id });
    assert.equal(await rowsOf(), before);

    // Removing many needs a code that fits exactly this list.
    const remove = starred.slice(0, 40).map((p) => ({ sku: p.id, on_shortlist: false }));
    const preview = await call(token, 'update_shortlist', { changes: remove });
    assert.equal(preview.saved, false);
    assert.equal(await rowsOf(), before);
    assert.equal((await call(token, 'update_shortlist', { changes: starred.slice(0, 41).map((p) => ({ sku: p.id, on_shortlist: false })), confirm: preview.confirm })).saved, false);
    const done = await call(token, 'update_shortlist', { changes: remove, confirm: preview.confirm });
    assert.deepEqual([done.saved, done.removed], [true, 40]);
    assert.equal((await call(token, 'get_shortlist', {})).summary.bottles_on_this_list, 22);
    await call(token, 'undo_change', {});
    assert.equal(await rowsOf(), before);
    await refused(token, 'update_shortlist', { changes: [{ sku: starred[0].id, score: 101 }] }, /0 to 100/);
    await sqlRun('UPDATE daily_count SET n = 9999 WHERE name = ?', `changed:${ME}`);
    await refused(token, 'update_shortlist', { changes: fresh.slice(0, 2).map((p) => ({ sku: p.id, on_shortlist: true })) }, /limit/);
    assert.equal(await rowsOf(), before);
  });

  await section('name matching', async () => {
    // Shops glue the age to its unit ("35yr"); a typed "35" must still find the bottle.
    const glued = (await call(token, 'search_bottles', { query: '12yr' })).bottles.filter((b) => /12yr/i.test(b.name)).slice(0, 5);
    assert.ok(glued.length > 0);
    const own = await call(token, 'match_bottles', { lines: glued.map((b) => b.name.replace(/12yr/i, '12')) });
    own.matches.forEach((m, i) => assert.ok(m.candidates.some((c) => c.sku === glued[i].sku), m.line));
    const r = await call(token, 'match_bottles', { lines: ['Lagavulin 16', '2x Springbank 10yo (700ml) $130', 'Ardbeg Uigeadail', 'Glenfarclas 105', 'zzqqy', '???', 'Bunnahabain Stiuireadair'] });
    for (const m of r.matches) console.log(`  ${m.line} -> ${m.sure ? 'sure' : 'ask'}: ${m.candidates.map((c) => c.name).join(' | ') || 'nothing'}`);
    assert.match(r.matches[0].candidates[0].name, /lagavulin.*16/i);
    assert.match(r.matches[2].candidates[0].name, /uigeadail/i);
    assert.equal(r.matches[4].candidates.length, 0);
  });

  await section('settings', async () => {
    const s = await call(token, 'set_my_stores', { add: ['bcl'], remove: ['KWM'] });
    assert.deepEqual(s.saved_stores.map((x) => x.id), ['bcl']);
    const made = await call(token, 'set_alert_rule', { action: 'create', event: 'price_drop', bottles: 'shortlist', stores: ['mine'], min_drop_percent: 10 });
    const second = await call(token, 'set_alert_rule', { action: 'create', event: 'new_arrival', bottles: 'all', name_has_any: ['springbank'] });
    await call(token, 'set_alert_rule', { action: 'update', id: made.id, min_drop_percent: 20 });
    await call(token, 'set_alert_rule', { action: 'switch_off', id: made.id });
    const details = await (await go(`${MCP}/_get?k=acct/${ME}/details`)).json();
    assert.equal(details.email, 'me@example.com');
    assert.deepEqual(details.emailNotifications.rules[0], { id: made.id, enabled: false, scope: 'shortlist', eventType: 'PRICE_DROP', filters: { useMyStores: true, minDropPct: 20 } });
    await call(token, 'set_alert_rule', { action: 'delete', id: second.id });
    assert.equal((await call(token, 'get_settings', {})).alert_rules.length, 1);
    await refused(token, 'set_alert_rule', { action: 'update', id: second.id, bottles: 'all' }, /No alert rule/);
    await refused(token, 'set_alert_rule', { action: 'create', event: 'sold_out', bottles: 'all', min_drop_dollars: 5 }, /price drops only/);
  });

  await section('connected apps', async () => {
    const ask = (user, init = {}) => go(`${MCP}/connections`, { ...init, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ticket(user, 'manage', '')}` } });
    const { apps } = await (await ask(ME)).json();
    assert.equal(apps.length, 1);
    assert.equal(apps[0].name, '<b>App</b>');
    assert.ok(Math.abs(apps[0].connectedAt - Date.now()) < 600000);
    assert.equal((await go(`${MCP}/connections`, { headers: { Authorization: `Bearer ${ticket(ME, 'connect', '')}` } })).status, 401);
    // Another person's ticket cannot disconnect it.
    await ask(YOU, { method: 'POST', body: JSON.stringify({ disconnect: apps[0].id }) });
    assert.equal((await rpc(token, 'tools/list')).status, 200);
    // KV can go on serving a disconnected app's tokens: the database refuses them, for calls and for renewals.
    await sqlRun('INSERT INTO disconnected_app VALUES (?, ?, 1)', ME, apps[0].id);
    await refused(token, 'get_shortlist', {}, /disconnected this app/);
    await sqlRun('DELETE FROM disconnected_app');
    const other = await signIn(YOU);
    await sqlRun('INSERT INTO disconnected_app VALUES (?, ?, 1)', YOU, other.access_token.split(':')[1]);
    const renewal = await tokenCall({ grant_type: 'refresh_token', refresh_token: other.refresh_token });
    assert.deepEqual([renewal.status, renewal.body.error], [400, 'invalid_grant']);
    assert.equal((await ask(ME, { method: 'POST', body: JSON.stringify({ disconnect: apps[0].id }) })).status, 200);
    assert.equal((await rpc(token, 'tools/list')).status, 401);
  });
  console.log(`MCP worker: all checks passed (${passed.join(', ')})`);
} catch (err) {
  console.error(`Passed before the failure: ${passed.join(', ') || 'nothing'}`);
  throw err;
} finally {
  await worker.dispose();
  site.close();
  fs.rmSync(dir, { recursive: true });
}
