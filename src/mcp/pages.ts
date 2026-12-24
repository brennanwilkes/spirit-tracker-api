import type { ConsentDescription } from '@cloudflare/workers-oauth-provider';
import type { Scope } from './context';

const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const SCOPE_TEXT: Record<Scope, string> = {
  read: 'See your shortlist, scores, saved stores and alert rules',
  shortlist: 'Add, remove and score bottles',
  settings: 'Change your saved stores and alert rules',
};

const shell = (title: string, body: string): string => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title>
<style>
:root{color-scheme:light dark;--bg:#f4f6f9;--card:#fff;--text:#0f172a;--muted:#5b6675;--line:#d8dee7;--warn:#8a4b00;--warnbg:#fff4e0}
@media(prefers-color-scheme:dark){:root{--bg:#0b0f14;--card:#121922;--text:#e7edf3;--muted:#9aa6b2;--line:#263241;--warn:#ffc36b;--warnbg:#2a2010}}
*{box-sizing:border-box}body{margin:0;padding:24px 16px;background:var(--bg);color:var(--text);font:16px/1.45 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:440px;margin:0 auto;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:22px}
h1{font-size:20px;line-height:1.25;margin:0 0 10px;overflow-wrap:anywhere}p{margin:0 0 14px;overflow-wrap:anywhere}.muted{color:var(--muted);font-size:14px}
.warn{color:var(--warn);background:var(--warnbg);border-radius:10px;padding:10px 12px;font-size:14px}
label{display:flex;gap:12px;align-items:flex-start;padding:12px 0;border-top:1px solid var(--line)}input[type=checkbox]{width:20px;height:20px;margin:1px 0 0;flex:none}
.row{display:flex;gap:10px;margin-top:16px}button{flex:1;min-height:46px;border-radius:12px;border:1px solid var(--line);background:transparent;color:inherit;font:inherit;font-weight:600;cursor:pointer}
button.main{background:var(--text);color:var(--card);border-color:var(--text)}
</style></head><body><main>${body}</main></body></html>`;

export const messagePage = (title: string, text: string): string => shell(title, `<h1>${esc(title)}</h1><p>${esc(text)}</p>`);

/** Everything in `d` except the domain is chosen by the app itself, hence the escaping. */
export function consentPage(d: ConsentDescription, handle: string, offered: Scope[]): string {
  const asked = new Set(d.scope);
  const boxes = offered
    .map((s) =>
      s === 'read'
        ? `<label><input type="checkbox" checked disabled><span>${SCOPE_TEXT.read}</span></label>`
        : `<label><input type="checkbox" name="scope" value="${s}"${asked.has(s) ? ' checked' : ''}><span>${SCOPE_TEXT[s]}</span></label>`,
    )
    .join('');
  const domain = d.clientDomain === undefined ? 'The maker of this app is not verified.' : `Published by <strong>${esc(d.clientDomain)}</strong>.`;
  return shell(
    `Connect ${d.clientName}`,
    `<h1>Let ${esc(d.clientName)} use your Spirit Tracker account?</h1>
<p class="muted">${domain} Access goes to <strong>${esc(d.redirectHost)}</strong>.</p>
${d.redirectIsLoopback ? '<p class="warn">This gives access to an app running on this computer. Continue only if you just started connecting from it.</p>' : ''}
<form method="post"><input type="hidden" name="handle" value="${esc(handle)}">${boxes}
<div class="row"><button name="decision" value="deny">Deny</button><button class="main" name="decision" value="allow">Allow</button></div></form>
<p class="muted" style="margin:16px 0 0">Next you sign in on the Spirit Tracker site. The app never sees your password or email address, and you can disconnect it in Settings.</p>`,
  );
}
