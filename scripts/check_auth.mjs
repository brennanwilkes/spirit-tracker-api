// End-to-end test of sign-up, verification, reset and OAuth, against a throwaway local worker: node scripts/check_auth.mjs
// Made-up accounts and secrets only. Mail is captured, and Google and GitHub are faked, so nothing leaves this machine.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { unstable_startWorker as startWorker } from 'wrangler';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-auth-'));
// A copy of the source whose smtp.ts keeps mail instead of sending it.
fs.cpSync('src', path.join(dir, 'src'), { recursive: true });
fs.renameSync(path.join(dir, 'src/smtp.ts'), path.join(dir, 'src/smtp_real.ts'));
fs.writeFileSync(
  path.join(dir, 'src/smtp.ts'),
  `export * from './smtp_real';
   export const sent = [];
   export async function sendMailSmtp(_env, mail) { sent.push(mail); }`,
);
fs.writeFileSync(
  path.join(dir, 'entry.ts'),
  `import api from './src/index';
   import { sent } from './src/smtp';
   let person = '';
   globalThis.fetch = async (input) => {
     const { hostname, pathname } = new URL(input);
     if (hostname === 'oauth2.googleapis.com' || pathname === '/login/oauth/access_token') return Response.json({ access_token: 't' });
     if (hostname === 'openidconnect.googleapis.com') return Response.json({ email: person, email_verified: true });
     if (hostname === 'api.github.com') return Response.json([{ email: person, primary: true, verified: true }]);
     throw new Error('Unexpected fetch: ' + input);
   };
   export default { async fetch(req, env) {
     const u = new URL(req.url);
     if (u.pathname === '/_person') { person = await req.text(); return new Response('ok'); }
     if (u.pathname === '/_mail') return Response.json(sent.splice(0));
     if (u.pathname === '/_get') return Response.json(await env.AUTH_KV.get(u.searchParams.get('key'), 'json'));
     if (u.pathname === '/_sql') { await env.DB.prepare(await req.text()).run(); return new Response('ok'); }
     return api.fetch(req, env);
   } };`,
);
const config = path.join(dir, 'wrangler.json');
fs.writeFileSync(
  config,
  JSON.stringify({
    name: 'st-auth-check',
    main: path.join(dir, 'entry.ts'),
    compatibility_date: '2026-09-01',
    compatibility_flags: ['nodejs_compat'],
    kv_namespaces: [{ binding: 'AUTH_KV', id: 'x' }],
    d1_databases: [{ binding: 'DB', database_name: 'x', database_id: 'x' }],
    ratelimits: [{ name: 'SIGN_IN_LIMIT', namespace_id: '1', simple: { limit: 100, period: 60 } }],
    vars: { JWT_SECRET: 'jwt', JWT_ISS: 'iss', JWT_AUD: 'aud', PASSWORD_PEPPER: 'p', GOOGLE_CLIENT_ID: 'g', GOOGLE_CLIENT_SECRET: 'gs', GITHUB_CLIENT_ID: 'h', GH_CLIENT_SECRET: 'hs' },
  }),
);
const worker = await startWorker({ config, dev: { server: { port: 0 }, persist: false, logLevel: 'none', inspector: false } });
const send = (p, init) => worker.fetch(`http://x${p}`, { redirect: 'manual', ...init });
const post = (p, body) => send(p, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });

const SITE_LOGIN = 'https://spirit.codexwilkes.com/#/login?verified=1';
const STRANGER = 'stranger-password';
const OWNER = 'owner-password';

const signup = async (email, password) => assert.equal((await post('/signup', { email, password })).status, 200);
const login = async (email, password) => (await post('/login', { email, password })).status;
const record = async (email) => (await send(`/_get?key=${encodeURIComponent(`auth/email/${email}`)}`)).json();
const lastMail = async () => (await (await send('/_mail')).json()).at(-1);
const verifyLink = async () => {
  const url = new URL((await lastMail()).text.match(/https?:\S+\/verify-email\S+/)[0]);
  return url.pathname + url.search;
};
const submit = (link, password) => send(link, { method: 'POST', body: new URLSearchParams({ password }) });
const oauth = async (provider, email) => {
  await send('/_person', { method: 'POST', body: email });
  const state = new URL((await send(`/oauth/${provider}/start`)).headers.get('Location')).searchParams.get('state');
  const res = await send(`/oauth/${provider}/callback?code=c&state=${encodeURIComponent(state)}`);
  assert.equal(res.status, 200);
  return (await res.text()).match(/userId=([0-9a-f-]+)/)[1];
};
const reset = async (email, password) => {
  await lastMail();
  assert.equal((await post('/password-reset/request', { email })).status, 200);
  const token = decodeURIComponent((await lastMail()).text.match(/#\/reset\?token=(\S+)/)[1]);
  assert.equal((await post('/password-reset/confirm', { token, password })).status, 200);
};

try {
  const sql = fs.readFileSync('migrations/0001_user_bottles.sql', 'utf8').replace(/--.*$/gm, '');
  for (const s of sql.split(';')) if (s.trim() !== '') await send('/_sql', { method: 'POST', body: s });

  // A stranger signs up with someone's address, then its owner arrives through OAuth: the stranger's password must not work.
  for (const provider of ['google', 'github']) {
    const email = `${provider}@example.com`;
    await signup(email, STRANGER);
    const link = await verifyLink();
    const { userId } = await record(email);
    assert.equal(await login(email, STRANGER), 403);
    assert.equal(await oauth(provider, email), userId);
    assert.equal(await login(email, STRANGER), 401);

    // The old link, even with the password, does not bring it back.
    assert.equal((await submit(link, STRANGER)).headers.get('Location'), SITE_LOGIN);
    assert.equal(await login(email, STRANGER), 401);

    // The owner can still set a password, on the same account, and later sign-ins leave it alone.
    await reset(email, OWNER);
    assert.equal(await login(email, OWNER), 200);
    assert.equal(await login(email, STRANGER), 401);
    assert.equal(await oauth(provider, email), userId);
    assert.equal(await login(email, OWNER), 200);
  }

  // Opening the emailed link proves nothing about the password, so it changes nothing. Both kinds of verification email are tried.
  const VICTIM = 'victim@example.com';
  await signup(VICTIM, STRANGER);
  const links = [await verifyLink()];
  assert.equal(await login(VICTIM, STRANGER), 403);
  links.push(await verifyLink());
  for (const link of links) {
    const page = await send(link);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /type="password"/);
    assert.equal((await submit(link, 'not-the-password')).status, 401);
    assert.equal((await submit(link, '')).status, 401);
    assert.equal((await record(VICTIM)).verified, false);
    assert.equal(await login(VICTIM, STRANGER), 403);
  }
  await reset(VICTIM, OWNER);
  assert.equal(await login(VICTIM, OWNER), 200);
  assert.equal(await login(VICTIM, STRANGER), 401);

  // Someone who really signed up: a typo first, then the right password. The link can be opened again afterwards.
  const NEW = 'new@example.com';
  await signup(NEW, OWNER);
  const link = await verifyLink();
  assert.equal((await submit(link, 'typo')).status, 401);
  const done = await submit(link, OWNER);
  assert.deepEqual([done.status, done.headers.get('Location')], [303, SITE_LOGIN]);
  assert.equal(await login(NEW, OWNER), 200);
  assert.equal((await send(link)).headers.get('Location'), SITE_LOGIN);
  assert.equal((await send('/verify-email?token=nope')).status, 400);

  // A verified password survives an OAuth sign-in, and an account that never had one can get one.
  await oauth('google', NEW);
  assert.equal(await login(NEW, OWNER), 200);
  const ONLY = 'only-google@example.com';
  await oauth('google', ONLY);
  assert.equal(await login(ONLY, OWNER), 401);
  await reset(ONLY, OWNER);
  assert.equal(await login(ONLY, OWNER), 200);

  // No account, no email.
  await lastMail();
  assert.equal((await post('/password-reset/request', { email: 'nobody@example.com' })).status, 200);
  assert.equal(await lastMail(), undefined);

  console.log('sign-up and sign-in: all checks passed');
} finally {
  await worker.dispose();
  fs.rmSync(dir, { recursive: true });
}
