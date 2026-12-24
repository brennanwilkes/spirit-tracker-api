import type { ConsentDescription } from '@cloudflare/workers-oauth-provider';
import type { Scope } from './context';

const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const SCOPE_TEXT: Record<Scope, string> = {
  read: 'See your shortlist, scores and settings',
  shortlist: 'Edit your shortlist and scores',
  settings: 'Edit your stores and alerts',
};

// Colours, radii and the icon are the site's own (viz/style.css, viz/icons/make_icons.py), so this reads as one app with it.
const GLASS = `<svg class="glass" viewBox="0 0 192 192" aria-hidden="true"><path d="M59 89h74c2 24-8 41-26 42H85c-18-1-28-18-26-42z" fill="#d98324"/><path d="M68 26c1 26-12 42-12 66 0 24 11 40 29 40h22c18 0 29-16 29-40 0-24-13-40-12-66zM85 133c0 17-5 24-22 31h66c-17-7-22-14-22-31" fill="none" stroke="currentColor" stroke-width="5" stroke-linejoin="round"/></svg>`;

const shell = (title: string, body: string): string => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title>
<style>
:root{color-scheme:light dark;--bg:#dde3ea;--panel:#fff;--text:#0f172a;--muted:#64748b;--border:#d1d8e0;--accent:#1565c0;--on:#fff}
@media(prefers-color-scheme:dark){:root{--bg:#0b0d10;--panel:#12161b;--text:#e7edf3;--muted:#9aa6b2;--border:#242c35;--accent:#7dd3fc;--on:#0b0d10}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;min-height:100svh;display:grid;place-items:center;padding:18px;background:var(--bg);color:var(--text);font:16px/1.4 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,Helvetica,Arial;overflow-wrap:anywhere}
main{width:100%;max-width:380px;background:var(--panel);border:1px solid var(--border);border-radius:14px;padding:28px 22px 18px;text-align:center}
.glass{width:64px;height:64px;margin-bottom:10px}
h1{font-size:19px;font-weight:800;margin:0}p{margin:6px 0 0}.muted{color:var(--muted);font-size:13px}
.can{margin:22px 0;padding:0;list-style:none;text-align:left;border:1px solid var(--border);border-radius:12px}
.can label{display:flex;gap:12px;align-items:center;min-height:48px;padding:10px 14px}.can li+li{border-top:1px solid var(--border)}
input[type=checkbox]{width:20px;height:20px;margin:0;flex:none;accent-color:var(--accent)}
button{width:100%;min-height:48px;border:0;border-radius:12px;background:none;color:var(--muted);font:inherit;font-weight:700;cursor:pointer}
button.main{background:var(--accent);color:var(--on);margin-bottom:4px}
button:focus-visible,input:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
</style></head><body><main>${GLASS}${body}</main></body></html>`;

export const messagePage = (title: string, text: string): string => shell(title, `<h1>${esc(title)}</h1><p class="muted">${esc(text)}</p>`);

/** Everything in `d` except the domain is chosen by the app itself, hence the escaping. Who made the app and where the access
 *  goes must stay on the page: they are how a person spots an app that only claims to be Claude. */
export function consentPage(d: ConsentDescription, handle: string, offered: Scope[]): string {
  const asked = new Set(d.scope);
  const maker = d.clientDomain === undefined ? '<strong style="color:var(--text)">Unverified app</strong>' : esc(d.clientDomain);
  const goesTo = d.redirectIsLoopback ? ' · on this computer' : d.redirectHost === d.clientDomain ? '' : ` · goes to ${esc(d.redirectHost)}`;
  const boxes = offered
    .map((s) => {
      const box = s === 'read' ? 'checked disabled' : `name="scope" value="${s}"${asked.has(s) ? ' checked' : ''}`;
      return `<li><label><input type="checkbox" ${box}><span>${SCOPE_TEXT[s]}</span></label></li>`;
    })
    .join('');
  const can = offered.length === 1 ? `<p style="margin:20px 0">It can see your shortlist, scores and settings, but not change them.</p>` : `<ul class="can">${boxes}</ul>`;
  return shell(
    `Connect ${d.clientName}`,
    `<h1>Connect ${esc(d.clientName)}?</h1><p class="muted">${maker}${goesTo}</p>
<form method="post"><input type="hidden" name="handle" value="${esc(handle)}">${can}
<button class="main" name="decision" value="allow">Allow</button><button name="decision" value="deny">Cancel</button></form>
${d.redirectIsLoopback ? '<p class="muted">Only allow this if you just started it.</p>' : ''}`,
  );
}
