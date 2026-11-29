// Watches one vMix computer and sends the operator's commands to it.
//
// Reading: one TCP connection. On connect it subscribes to tally and activator changes (both reads) and
// reads the API document every readMs (1 s by default). An activator change that matters (an input to
// program or preview, an overlay, recording, streaming, fade to black, a mute) reads the document again
// at once, so the keys follow vMix within a moment without reading it many times a second, which loads
// vMix on a large show. Tally pushes update the key colours straight away. Everything read is kept in
// memory only.

import { EventEmitter } from 'node:events';
import { parseState, parseTally, tallyFromState, type Tally, type VmixState } from './vmix/model.js';
import { Connection, DEFAULT_PORT, VmixError } from './vmix/tcp.js';

export interface ComputerEntry {
  id: string;
  host: string;
  /** 0: the default TCP API port, 8099. */
  port: number;
  label: string;
}

/** Everything the module can ask a vMix computer to do. Each maps to one vMix function. */
export type Command =
  | { action: 'preview'; input: string }
  | { action: 'cut' }
  | { action: 'fade' }
  | { action: 'ftb' }
  | { action: 'overlay'; n: number; on: boolean }
  | { action: 'output'; what: OutputKind; on: boolean }
  | { action: 'mute'; target: string; muted: boolean };

export type OutputKind = 'recording' | 'streaming' | 'external' | 'multicorder';
export const OUTPUTS: OutputKind[] = ['recording', 'streaming', 'external', 'multicorder'];
const OUTPUT_FN: Record<OutputKind, string> = { recording: 'Recording', streaming: 'Streaming', external: 'External', multicorder: 'MultiCorder' };
export const OUTPUT_NAME: Record<OutputKind, string> = { recording: 'Recording', streaming: 'Streaming', external: 'External output', multicorder: 'MultiCorder' };

export class CommandError extends Error {}

export interface ComputerView {
  id: string;
  name: string;
  host: string;
  port: number;
  reachable: boolean;
  /** True once the document has been read since connecting. */
  read: boolean;
  lastError: string;
  state: VmixState | null;
  /** Tally per input, in input order. */
  tally: Tally[];
}

// Activators that change what the keys and views show. Volume and meter activators arrive many times a
// second while a fader moves; the regular read picks those up.
const ACTS_REFRESH = /^(Input|InputPreview|Overlay\d|FadeToBlack|Recording|Streaming|External|MultiCorder|Fullscreen|PlayList|InputPlaying|InputAudio|MasterAudio|Bus[A-G]Audio)$/;

/** Turns a command into the vMix function and parameters that carry it out. */
export function toFunction(cmd: Command, s: VmixState, fadeMs: number): { name: string; params: Record<string, string | number> } {
  switch (cmd.action) {
    case 'preview':
      return { name: 'PreviewInput', params: { Input: cmd.input } };
    case 'cut':
      return { name: 'Cut', params: {} };
    case 'fade':
      return { name: 'Fade', params: fadeMs > 0 ? { Duration: fadeMs } : {} };
    case 'ftb':
      return { name: 'FadeToBlack', params: {} };
    case 'overlay': {
      if (!Number.isInteger(cmd.n) || cmd.n < 1 || cmd.n > 4) throw new CommandError('No such overlay');
      if (!cmd.on) return { name: `OverlayInput${cmd.n}Out`, params: {} };
      const pvw = s.inputs.find((i) => i.number === s.preview);
      if (!pvw) throw new CommandError('Nothing on preview to put on the overlay');
      return { name: `OverlayInput${cmd.n}In`, params: { Input: pvw.key } };
    }
    case 'output':
      if (!OUTPUTS.includes(cmd.what)) throw new CommandError('No such output');
      return { name: `${cmd.on ? 'Start' : 'Stop'}${OUTPUT_FN[cmd.what]}`, params: {} };
    case 'mute': {
      const on = cmd.muted ? 'Off' : 'On';
      if (cmd.target === 'master') return { name: `MasterAudio${on}`, params: {} };
      if (/^[A-G]$/.test(cmd.target)) return { name: `BusXAudio${on}`, params: { Value: cmd.target } };
      if (!s.inputs.some((i) => i.key === cmd.target)) throw new CommandError('That input is gone');
      return { name: `Audio${on}`, params: { Input: cmd.target } };
    }
  }
}

export function describe(cmd: Command, s: VmixState | null): string {
  const title = (key: string) => s?.inputs.find((i) => i.key === key)?.title ?? 'input';
  switch (cmd.action) {
    case 'preview':
      return `${title(cmd.input)} to preview`;
    case 'cut':
      return 'Cut';
    case 'fade':
      return 'Fade';
    case 'ftb':
      return s?.fadeToBlack ? 'Fade up from black' : 'Fade to black';
    case 'overlay': {
      const pvw = s?.inputs.find((i) => i.number === s.preview);
      return cmd.on ? `Overlay ${cmd.n} on${pvw ? ` (${pvw.title})` : ''}` : `Overlay ${cmd.n} off`;
    }
    case 'output':
      return `${cmd.on ? 'Start' : 'Stop'} ${OUTPUT_NAME[cmd.what].toLowerCase()}`;
    case 'mute': {
      const what = cmd.target === 'master' ? 'Master' : /^[A-G]$/.test(cmd.target) ? `Bus ${cmd.target}` : title(cmd.target);
      return `${cmd.muted ? 'Mute' : 'Unmute'} ${what}`;
    }
  }
}

export class Computer extends EventEmitter<{ change: [] }> {
  private conn: Connection | null = null;
  private stopped = true;
  private timer: NodeJS.Timeout | null = null;
  private retry: NodeJS.Timeout | null = null;
  private soonTimer: NodeJS.Timeout | null = null;
  private reading: Promise<void> | null = null;
  private retryMs = 1000;
  private pushedTally: Tally[] | null = null;
  view: ComputerView;

  constructor(
    readonly entry: ComputerEntry,
    private readMs: number,
    private readonly timeoutMs = 3000
  ) {
    super();
    this.view = { id: entry.id, name: entry.label || entry.host, host: entry.host, port: this.port, reachable: false, read: false, lastError: '', state: null, tally: [] };
  }

  get port(): number {
    return this.entry.port || DEFAULT_PORT;
  }

  setReadMs(ms: number): void {
    this.readMs = ms;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.open();
  }

  stop(): void {
    this.stopped = true;
    for (const t of [this.timer, this.retry, this.soonTimer]) if (t) clearTimeout(t);
    this.timer = this.retry = this.soonTimer = null;
    const c = this.conn;
    this.conn = null;
    c?.removeAllListeners();
    c?.close();
  }

  private open(): void {
    if (this.stopped) return;
    const c = new Connection(this.entry.host, this.port, this.timeoutMs);
    this.conn = c;
    c.on('open', () => {
      if (this.conn !== c) return;
      this.retryMs = 1000;
      c.subscribe('TALLY');
      c.subscribe('ACTS');
      void this.read();
    });
    c.on('tally', (digits) => {
      if (this.conn !== c) return;
      this.pushedTally = parseTally(digits);
      if (this.view.state) this.applyTally();
      this.emit('change');
    });
    c.on('acts', (parts) => {
      if (this.conn !== c || !ACTS_REFRESH.test(parts[0] ?? '')) return;
      this.soon();
    });
    c.on('close', (err) => {
      if (this.conn !== c) return;
      this.conn = null;
      if (this.timer) clearTimeout(this.timer);
      this.timer = null;
      const was = this.view.reachable;
      this.view = { ...this.view, reachable: false, read: false, lastError: was ? `Lost vMix: ${why(err)}` : `No answer from ${this.entry.host}:${this.port} (${why(err)})` };
      this.pushedTally = null;
      this.emit('change');
      if (this.stopped) return;
      this.retry = setTimeout(() => {
        this.retry = null;
        this.open();
      }, this.retryMs);
      this.retryMs = Math.min(10_000, this.retryMs * 2);
    });
    c.connect();
  }

  /** Reads the document again in a moment (several activators often come together). */
  private soon(): void {
    if (this.soonTimer || this.stopped) return;
    this.soonTimer = setTimeout(() => {
      this.soonTimer = null;
      void this.read();
    }, 40);
  }

  /** Reads the document now, or waits for the read already running. */
  read(): Promise<void> {
    if (this.reading) return this.reading;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const c = this.conn;
    if (!c?.open) return Promise.resolve();
    this.reading = c
      .xml()
      .then((doc) => {
        if (this.conn !== c) return;
        const state = parseState(doc);
        this.view = { ...this.view, reachable: true, read: true, lastError: '', state, tally: [] };
        this.pushedTally = null; // the document is newer than any push before it
        this.applyTally();
        this.emit('change');
      })
      .catch((e: Error) => {
        if (this.conn !== c) return;
        this.view = { ...this.view, lastError: e instanceof VmixError ? e.message : `Could not read vMix: ${e.message}` };
        this.emit('change');
      })
      .finally(() => {
        this.reading = null;
        if (!this.stopped && this.conn === c && c.open) this.timer = setTimeout(() => void this.read(), this.readMs);
      });
    return this.reading;
  }

  private applyTally(): void {
    const s = this.view.state;
    if (!s) return;
    this.view.tally = this.pushedTally && this.pushedTally.length === s.inputs.length ? this.pushedTally : tallyFromState(s);
  }

  /** Sends one command. Callers check Allow controls first. */
  async send(cmd: Command, fadeMs: number): Promise<string> {
    const c = this.conn;
    const s = this.view.state;
    if (!c?.open || !s || !this.view.reachable) throw new CommandError(`${this.view.name} is not connected`);
    const f = toFunction(cmd, s, fadeMs);
    try {
      await c.run(f.name, f.params);
    } catch (e) {
      throw new CommandError(`vMix refused ${describe(cmd, s).toLowerCase()}: ${(e as Error).message}`);
    }
    void this.read();
    return describe(cmd, s);
  }
}

function why(err: Error | null): string {
  if (!err) return 'connection closed';
  const code = (err as NodeJS.ErrnoException).code;
  if (code === 'ECONNREFUSED') return 'refused: is vMix running, with the TCP API on?';
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return 'unreachable';
  if (code === 'ETIMEDOUT') return 'timed out';
  return err.message;
}
