import { connect } from 'cloudflare:sockets';

export type RawMail = { uid: number; receivedAt: number; raw: string };

const MAX_MAIL_BYTES = 600_000;
const quoted = (s: string) => `"${s.replace(/[\\"]/g, '\\$&')}"`;

function oneCharPerByte(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192));
  return s;
}

/** Read-only view of ONE Gmail label. The mailbox is the owner's own, so nothing but that label may ever be opened. */
export class LabelReader {
  private socket = connect({ hostname: 'imap.gmail.com', port: 993 }, { secureTransport: 'on', allowHalfOpen: false });
  private reader = this.socket.readable.getReader();
  private writer = this.socket.writable.getWriter();
  private chunks: Uint8Array[] = [];
  private size = 0;
  // A read that outlived a timeout: the next one must take it over, not start a second.
  private reading: Promise<ReadableStreamReadResult<Uint8Array>> | null = null;
  private tagNo = 0;

  /** False when nothing came within the timeout. */
  private async more(timeoutMs?: number): Promise<boolean> {
    this.reading ??= this.reader.read();
    let next: ReadableStreamReadResult<Uint8Array> | null;
    if (timeoutMs === undefined) next = await this.reading;
    else {
      let timer!: ReturnType<typeof setTimeout>;
      next = await Promise.race([this.reading, new Promise<null>((r) => { timer = setTimeout(() => r(null), timeoutMs); })]);
      clearTimeout(timer);
    }
    if (next === null) return false;
    this.reading = null;
    if (next.done) throw new Error('IMAP connection closed');
    this.chunks.push(next.value);
    this.size += next.value.length;
    return true;
  }

  private joined(): Uint8Array {
    if (this.chunks.length !== 1) {
      const all = new Uint8Array(this.size);
      let at = 0;
      for (const c of this.chunks) {
        all.set(c, at);
        at += c.length;
      }
      this.chunks = [all];
    }
    return this.chunks[0];
  }

  private async take(n: number): Promise<string> {
    while (this.size < n) await this.more();
    const all = this.joined();
    this.chunks = [all.subarray(n)];
    this.size -= n;
    return oneCharPerByte(all.subarray(0, n));
  }

  /** One line, or null when none came before the deadline. */
  private async line(deadline?: number): Promise<string | null> {
    let end;
    while ((end = this.joined().indexOf(10)) === -1) {
      if (deadline === undefined) await this.more();
      else if (Date.now() >= deadline || !(await this.more(deadline - Date.now()))) return null;
    }
    return (await this.take(end + 1)).replace(/\r?\n$/, '');
  }

  private async send(line: string): Promise<void> {
    await this.writer.write(new TextEncoder().encode(`${line}\r\n`));
  }

  /** The answer's lines; a {n} literal is the element after its line. */
  private async answer(tag: string, name: string): Promise<string[]> {
    const out: string[] = [];
    while (true) {
      const line = (await this.line())!;
      if (line.startsWith(`${tag} `)) {
        if (!line.startsWith(`${tag} OK`)) throw new Error(`IMAP ${name} failed: ${line}`);
        return out;
      }
      out.push(line);
      const literal = line.match(/\{(\d+)\}$/);
      if (literal !== null) out.push(await this.take(Number(literal[1])));
    }
  }

  private async command(name: string, args: string): Promise<string[]> {
    const tag = `a${++this.tagNo}`;
    await this.send(`${tag} ${name} ${args}`);
    return this.answer(tag, name);
  }

  async open(user: string, password: string, label: string): Promise<{ uidValidity: number; lastUid: number }> {
    await this.line();
    await this.command('LOGIN', `${quoted(user)} ${quoted(password)}`);
    // EXAMINE is read-only, so nothing gets marked as read.
    const box = (await this.command('EXAMINE', quoted(label))).join('\n');
    const number = (key: string) => {
      const m = box.match(new RegExp(`\\[${key} (\\d+)\\]`));
      if (m === null) throw new Error(`IMAP EXAMINE has no ${key}`);
      return Number(m[1]);
    };
    return { uidValidity: number('UIDVALIDITY'), lastUid: number('UIDNEXT') - 1 };
  }

  /** The oldest `max` messages after a uid. */
  async after(uid: number, max: number): Promise<RawMail[]> {
    const found = (await this.command('UID SEARCH', `UID ${uid + 1}:*`)).filter((l) => l.startsWith('* SEARCH'));
    // "n:*" always includes the newest message, even when its uid is below n.
    const uids = found.flatMap((l) => l.match(/\d+/g) ?? []).map(Number).filter((n) => n > uid).sort((a, b) => a - b).slice(0, max);
    const out: RawMail[] = [];
    for (const u of uids) {
      const answer = await this.command('UID FETCH', `${u} (INTERNALDATE BODY.PEEK[]<0.${MAX_MAIL_BYTES}>)`);
      const at = answer.findIndex((l) => /\{\d+\}$/.test(l));
      if (at === -1) continue; // moved out of the label meanwhile
      const date = answer.join('\n').match(/INTERNALDATE "\s*(\d+)-(\w+)-(\d+) ([^"]+)"/);
      if (date === null) throw new Error(`IMAP FETCH ${u} has no INTERNALDATE`);
      out.push({ uid: u, receivedAt: Date.parse(`${date[1]} ${date[2]} ${date[3]} ${date[4]}`), raw: answer[at + 1] });
    }
    return out;
  }

  /** Waits for Gmail to announce new mail; false when none came before the deadline. */
  async idle(deadline: number): Promise<boolean> {
    const tag = `a${++this.tagNo}`;
    await this.send(`${tag} IDLE`);
    let news = false;
    while (!news) {
      const line = await this.line(deadline);
      if (line === null) break;
      if (line.startsWith(`${tag} `)) throw new Error(`IMAP IDLE refused: ${line}`);
      news = /^\* \d+ EXISTS/.test(line);
    }
    await this.send('DONE');
    await this.answer(tag, 'IDLE');
    return news;
  }

  async close(): Promise<void> {
    await this.socket.close().catch(() => {});
  }
}
