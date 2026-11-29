// One connection to the vMix TCP API (port 8099 by default). It is a text protocol: requests are lines
// ending in CRLF, answers are lines that start with the request's name and OK or ER, except XML, whose
// answer is "XML <bytes>" followed by that many bytes of the API document.
//
//   VERSION OK 27.0.0.49           sent by vMix as soon as a client connects
//   XML                            -> XML 2345 + the document
//   TALLY                          -> TALLY OK 0121   (a digit per input: 0 off, 1 program, 2 preview)
//   SUBSCRIBE TALLY / ACTS         -> SUBSCRIBE OK TALLY, then TALLY OK … and ACTS OK … as things change
//   FUNCTION Cut                   -> FUNCTION OK Completed, or FUNCTION ER <why>
//
// XML, TALLY and SUBSCRIBE are reads. FUNCTION is the only request that changes anything, and only the
// module's operator actions call it. The API has no login.

import { EventEmitter } from 'node:events';
import { Socket } from 'node:net';

export const DEFAULT_PORT = 8099;

export class VmixError extends Error {}

interface Waiter<T> {
  resolve(v: T): void;
  reject(e: Error): void;
  timer: NodeJS.Timeout;
}

export interface ConnectionEvents {
  open: [];
  close: [Error | null];
  version: [string];
  tally: [string];
  acts: [string[]];
}

/** Turns a function name and its parameters into the text after FUNCTION. */
export function functionLine(name: string, params: Record<string, string | number> = {}): string {
  if (!/^[A-Za-z][A-Za-z0-9]*$/.test(name)) throw new VmixError(`bad function name ${name}`);
  const q = Object.entries(params)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join('&');
  return q ? `FUNCTION ${name} ${q}` : `FUNCTION ${name}`;
}

export class Connection extends EventEmitter<ConnectionEvents> {
  private socket: Socket | null = null;
  private buf: Buffer = Buffer.alloc(0);
  private xmlWaiters: Waiter<string>[] = [];
  private fnWaiters: Waiter<void>[] = [];
  private tallyWaiters: Waiter<string>[] = [];
  open = false;
  version = '';

  constructor(
    readonly host: string,
    readonly port: number,
    private readonly timeoutMs = 3000
  ) {
    super();
  }

  connect(): void {
    if (this.socket) return;
    const s = new Socket();
    this.socket = s;
    s.setNoDelay(true);
    s.setKeepAlive(true, 5000);
    s.setTimeout(this.timeoutMs * 3);
    s.on('connect', () => {
      this.open = true;
      this.emit('open');
    });
    s.on('data', (d) => this.onData(d));
    s.on('timeout', () => s.destroy(new VmixError('no answer')));
    s.on('error', () => {}); // close follows with the error
    s.on('close', () => {
      const err = (s as Socket & { errored?: Error }).errored ?? null;
      this.socket = null;
      this.open = false;
      this.buf = Buffer.alloc(0);
      this.failAll(err ?? new VmixError('connection closed'));
      this.emit('close', err);
    });
    s.connect(this.port, this.host);
  }

  close(): void {
    this.socket?.destroy();
  }

  private failAll(e: Error): void {
    for (const q of [this.xmlWaiters, this.fnWaiters, this.tallyWaiters] as Waiter<unknown>[][]) {
      for (const w of q.splice(0)) {
        clearTimeout(w.timer);
        w.reject(e);
      }
    }
  }

  private request<T>(queue: Waiter<T>[], line: string): Promise<T> {
    const s = this.socket;
    if (!s || !this.open) return Promise.reject(new VmixError('not connected'));
    return new Promise<T>((resolve, reject) => {
      const w: Waiter<T> = {
        resolve,
        reject,
        timer: setTimeout(() => {
          const at = queue.indexOf(w);
          if (at >= 0) queue.splice(at, 1);
          reject(new VmixError('no answer'));
          // Answers come in order: after a lost one the next answer would be matched to the wrong request.
          s.destroy(new VmixError('no answer'));
        }, this.timeoutMs)
      };
      queue.push(w);
      s.write(line + '\r\n');
    });
  }

  /** Reads the whole API document. */
  xml(): Promise<string> {
    return this.request(this.xmlWaiters, 'XML');
  }

  /** Reads tally: a digit per input. */
  tally(): Promise<string> {
    return this.request(this.tallyWaiters, 'TALLY');
  }

  /** Asks vMix to push tally (TALLY) or activator changes (ACTS). A read. */
  subscribe(what: 'TALLY' | 'ACTS'): void {
    if (this.open) this.socket?.write(`SUBSCRIBE ${what}\r\n`);
  }

  /** Runs a vMix function. The only call here that changes the show. */
  run(name: string, params: Record<string, string | number> = {}): Promise<void> {
    let line: string;
    try {
      line = functionLine(name, params);
    } catch (e) {
      return Promise.reject(e);
    }
    return this.request(this.fnWaiters, line);
  }

  private onData(d: Buffer): void {
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    for (;;) {
      // Blank lines between answers are skipped.
      let start = 0;
      while (start < this.buf.length && (this.buf[start] === 0x0d || this.buf[start] === 0x0a)) start++;
      if (start) this.buf = this.buf.subarray(start);
      const nl = this.buf.indexOf(0x0a);
      if (nl < 0) {
        if (this.buf.length > 64 * 1024) this.socket?.destroy(new VmixError('line too long'));
        return;
      }
      const line = this.buf.subarray(0, nl).toString('utf8').replace(/\r$/, '');
      const m = /^XML (\d+)$/.exec(line);
      if (m) {
        const n = Number(m[1]);
        if (this.buf.length < nl + 1 + n) {
          if (n > 32 * 1024 * 1024) this.socket?.destroy(new VmixError('document too large'));
          return;
        }
        let end = nl + 1 + n;
        let doc = this.buf.subarray(nl + 1, end).toString('utf8').trim();
        if (!doc.endsWith('</vmix>')) {
          // The count is taken as bytes of UTF-8, as the Companion module reads it. Should a vMix version
          // count characters instead, a title with accents would cut the document short: read on to its end.
          const close = this.buf.indexOf('</vmix>', nl + 1);
          if (close >= 0) {
            end = close + 7;
            doc = this.buf.subarray(nl + 1, end).toString('utf8').trim();
          } else if (this.buf.length < end + 4096) return;
        }
        this.buf = this.buf.subarray(end);
        this.settle(this.xmlWaiters, doc);
        continue;
      }
      this.buf = this.buf.subarray(nl + 1);
      this.onLine(line);
    }
  }

  private settle<T>(queue: Waiter<T>[], v: T | Error): void {
    const w = queue.shift();
    if (!w) return;
    clearTimeout(w.timer);
    if (v instanceof Error) w.reject(v);
    else w.resolve(v);
  }

  private onLine(line: string): void {
    const [cmd, status, ...rest] = line.split(' ');
    const tail = rest.join(' ');
    switch (cmd) {
      case 'VERSION':
        this.version = tail;
        this.emit('version', tail);
        return;
      case 'TALLY':
        // A pushed tally (after SUBSCRIBE TALLY) and an answer to TALLY look the same.
        if (status === 'OK') {
          if (this.tallyWaiters.length) this.settle(this.tallyWaiters, tail);
          this.emit('tally', tail);
        } else this.settle(this.tallyWaiters, new VmixError(tail || 'tally refused'));
        return;
      case 'FUNCTION':
        this.settle(this.fnWaiters, status === 'OK' ? undefined : new VmixError(tail || 'refused'));
        return;
      case 'ACTS':
        if (status === 'OK') this.emit('acts', rest);
        return;
      case 'XML':
        // "XML ER …": the document could not be made.
        this.settle(this.xmlWaiters, new VmixError(tail || 'no document'));
        return;
    }
  }
}
