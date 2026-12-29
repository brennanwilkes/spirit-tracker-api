// A raw message -> store key, subject and links. `raw` is one character per byte.

export type Mail = { store: string | null; subject: string; links: string[] };

const STORE_ADDRESS = /(?<![\w.+-])spirit\+([a-z0-9]+)@codexwilkes\.com/i;
// Opening one of these could unsubscribe the owner or confirm something.
export const NEVER_OPEN = /unsub|opt-?out|forward-to-friend|\/profile\?|confirm|verify|activate|lost-password/i;
const NEVER_TEXT = /unsub|opt.?out|preference|confirm|verify|activate|subscri|password|privacy|update your|browser|web ?page|forward/i;
export const SOCIAL = /^https?:\/\/([\w-]+\.)*(facebook|instagram|twitter|x|tiktok|youtube|pinterest|linkedin|google|goo|apple|mailchimp|klaviyo)\.(com|gl)(\/|$)/i;

function decode(raw: string, charset: string): string {
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(charset);
  } catch {
    decoder = new TextDecoder(); // links are ASCII, so a charset nobody knows costs an accent at most
  }
  return decoder.decode(bytes);
}

const unquote = (s: string) => s.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));

function split(part: string): { header: (name: string) => string; body: string } {
  const gap = part.match(/\r?\n\r?\n/);
  const end = gap === null ? part.length : gap.index!;
  const head = part.slice(0, end).replace(/\r?\n[ \t]+/g, ' ');
  return {
    header: (name) => head.match(new RegExp(`^${name}:[ \\t]*(.*)$`, 'im'))?.[1].trim() ?? '',
    body: gap === null ? '' : part.slice(end + gap[0].length),
  };
}

function decodeSubject(s: string): string {
  return s
    .replace(/\?=\s+=\?/g, '?==?')
    .replace(/=\?([^?*]+)[^?]*\?([bq])\?([^?]*)\?=/gi, (_, charset, kind, text) => decode(kind.toLowerCase() === 'b' ? atob(text) : unquote(text.replace(/_/g, ' ')), charset));
}

type Text = { html: boolean; text: string };

/** The first HTML part, else the first plain-text one. */
function findText(raw: string, depth = 0): Text | null {
  const { header, body } = split(raw);
  const type = header('Content-Type');
  const boundary = type.match(/boundary="?([^";]+)"?/i)?.[1];
  if (/^multipart\//i.test(type) && boundary !== undefined && depth < 5) {
    let plain: Text | null = null;
    for (const part of body.split(`--${boundary}`).slice(1)) {
      if (part.startsWith('--')) break;
      const found = findText(part.replace(/^\r?\n/, ''), depth + 1);
      if (found?.html) return found;
      plain ??= found;
    }
    return plain;
  }
  const html = /^text\/html/i.test(type);
  if (!html && type !== '' && !/^text\/plain/i.test(type)) return null;
  const encoding = header('Content-Transfer-Encoding').toLowerCase();
  const bytes = encoding === 'base64' ? atob(body.replace(/[^A-Za-z0-9+/=]/g, '')) : encoding === 'quoted-printable' ? unquote(body) : body;
  return { html, text: decode(bytes, type.match(/charset="?([^";\s]+)/i)?.[1] ?? 'utf-8') };
}

function linksOf({ html, text }: Text): string[] {
  const out = new Set<string>();
  const add = (url: string, label: string) => {
    if (/^https?:\/\//i.test(url) && !NEVER_OPEN.test(url) && !NEVER_TEXT.test(label) && !SOCIAL.test(url)) out.add(url);
  };
  if (!html) {
    for (const [url] of text.matchAll(/https?:\/\/[^\s<>"')\]]+/g)) add(url, '');
    return [...out];
  }
  for (const [, attrs, inner] of text.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const href = attrs.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    if (href === null) continue;
    const alts = [...inner.matchAll(/\balt="([^"]*)"/gi)].map((m) => m[1]).join(' ');
    const url = (href[1] ?? href[2] ?? href[3]).replace(/&amp;|&#38;/g, '&').replace(/&#x3d;|&#61;/gi, '=').trim();
    add(url, `${alts} ${inner.replace(/<[^>]*>/g, ' ')}`);
  }
  return [...out];
}

export function parseMail(raw: string): Mail {
  const { header } = split(raw);
  const store = `${header('To')} ${header('Cc')} ${header('Delivered-To')}`.match(STORE_ADDRESS)?.[1].toLowerCase() ?? null;
  const subject = decodeSubject(header('Subject'));
  // Every button in a sign-up mail changes the subscription.
  if (/confirm|verify|activate|account has been/i.test(subject)) return { store, subject, links: [] };
  const found = findText(raw);
  return { store, subject, links: found === null ? [] : linksOf(found) };
}
