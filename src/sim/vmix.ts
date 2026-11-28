// A simulated vMix: the TCP API (port 8099) and the web API (port 8088, /api) served from one model, so
// the module can be developed and tested without a vMix computer. It answers XML, TALLY, SUBSCRIBE TALLY
// and SUBSCRIBE ACTS like vMix does, and runs the functions the module uses (plus a few more) the way
// vMix would. Functions sent to the web API stand for another operator: vMix's own window, a Companion
// button, a second controller.
//
// It is a stand-in written from the documented protocol and the Companion module's reading of it, not
// from a capture of a real vMix. Differences found on a real vMix belong in docs/modules/vmix.md.

import { createServer as createHttp, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import { createServer as createTcp, type Server as TcpServer, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { encode } from '../vmix/xml.js';

export interface SimInput {
  key: string;
  number: number;
  type: string;
  title: string;
  state: 'Running' | 'Paused' | 'Completed';
  position: number;
  duration: number;
  loop: boolean;
  /** null: the input has no audio. */
  audio: { muted: boolean; volume: number; buses: string } | null;
  layers: string[];
}

export interface SimBus {
  name: string; // master, busA…
  volume: number;
  muted: boolean;
}

export interface Received {
  fn: string;
  params: Record<string, string>;
  via: 'tcp' | 'http';
}

const SEED: [string, string, number, boolean][] = [
  // type, title, clip length (ms, 0 = live), has audio
  ['Capture', 'Camera 1 - Wide', 0, true],
  ['Capture', 'Camera 2 - Lectern', 0, true],
  ['Capture', 'Camera 3 - Audience', 0, false],
  ['Capture', 'Camera 4 - Stage left', 0, false],
  ['Video', 'Walk-in loop.mp4', 90_000, true],
  ['Video', 'Sponsor reel.mp4', 45_000, true],
  ['GT', 'Lower third - Name.gtzip', 0, false],
  ['Image', 'Logo bug.png', 0, false],
  ['NDI', 'Slides (PC-LAPTOP)', 0, true],
  ['VideoCall', 'Remote guest', 0, true],
  ['Virtual', 'Two box', 0, false],
  ['Colour', 'Black', 0, false]
];

export class SimVmix {
  version = '27.0.0.49';
  edition = '4K';
  inputs: SimInput[] = [];
  overlays: (number | null)[] = [null, null, null, null];
  preview = 2;
  active = 1;
  fadeToBlack = false;
  recording = false;
  recordingStarted = 0;
  streams = [false, false, false];
  external = false;
  multiCorder = false;
  buses: SimBus[] = [
    { name: 'master', volume: 100, muted: false },
    { name: 'busA', volume: 80, muted: false },
    { name: 'busB', volume: 100, muted: true }
  ];
  /** Every function received, in order. */
  readonly commands: Received[] = [];
  /** Requests other than FUNCTION (XML, TALLY, SUBSCRIBE…), counted. */
  readonly reads = new Map<string, number>();
  /** Stops answering TCP requests (the connection stays open), to try timeouts. */
  silent = false;

  private tcp: TcpServer | null = null;
  private http: HttpServer | null = null;
  private clients = new Set<Socket>();
  private subs = new Map<Socket, Set<string>>();
  private lastTally = '';
  private clock: NodeJS.Timeout | null = null;
  private fades = new Set<NodeJS.Timeout>();

  constructor() {
    this.setInputs(SEED.length);
    this.overlays[0] = 8; // the logo bug is on air
  }

  /** Rebuilds the input list with n inputs (12 is the show above; more repeats cameras). */
  setInputs(n: number): void {
    const old = new Map(this.inputs.map((i) => [i.number, i]));
    this.inputs = Array.from({ length: Math.max(1, Math.min(400, n)) }, (_, i) => {
      const prev = old.get(i + 1);
      if (prev) return prev;
      const [type, title, duration, audio] = SEED[i] ?? ['Capture', `Camera ${i - SEED.length + 5}`, 0, false];
      return {
        key: randomUUID(),
        number: i + 1,
        type,
        title,
        state: duration && i === 4 ? 'Running' : duration ? 'Paused' : 'Running',
        position: 0,
        duration,
        loop: i === 4,
        audio: audio ? { muted: i === 9, volume: i === 4 ? 60 : 100, buses: 'M' + (i < 2 ? ',A' : '') } : null,
        layers: []
      };
    });
    const two = this.inputs[10];
    if (two && this.inputs[1] && this.inputs[9]) two.layers = [this.inputs[1].key, this.inputs[9].key];
    const has = (x: number) => x >= 1 && x <= this.inputs.length;
    if (!has(this.active)) this.active = 1;
    if (!has(this.preview)) this.preview = Math.min(2, this.inputs.length);
    this.overlays = this.overlays.map((o) => (o !== null && has(o) ? o : null));
    this.changed();
  }

  async listen(tcpPort = 8099, httpPort: number | null = 0, host = '127.0.0.1'): Promise<{ tcp: number; http: number | null }> {
    this.tcp = createTcp((s) => this.onClient(s));
    await new Promise<void>((res, rej) => this.tcp!.once('error', rej).listen(tcpPort, host, () => res()));
    let http: number | null = null;
    if (httpPort !== null) {
      this.http = createHttp((req, res) => this.onHttp(req, res));
      await new Promise<void>((res, rej) => this.http!.once('error', rej).listen(httpPort, host, () => res()));
      http = (this.http.address() as AddressInfo).port;
    }
    // Clips play, meters move and the recording clock runs.
    this.clock = setInterval(() => this.tick(250), 250);
    return { tcp: (this.tcp.address() as AddressInfo).port, http };
  }

  async close(): Promise<void> {
    if (this.clock) clearInterval(this.clock);
    for (const t of this.fades) clearTimeout(t);
    for (const s of this.clients) s.destroy();
    await Promise.all([this.tcp, this.http].map((srv) => (srv ? new Promise<void>((r) => srv.close(() => r())) : Promise.resolve())));
  }

  /** Drops every TCP client, as when vMix is closed or the network blips. */
  dropClients(): void {
    for (const s of this.clients) s.destroy();
  }

  private tick(ms: number): void {
    for (const i of this.inputs) {
      if (!i.duration || i.state !== 'Running') continue;
      i.position += ms;
      if (i.position >= i.duration) {
        if (i.loop) i.position %= i.duration;
        else {
          i.position = i.duration;
          i.state = 'Completed';
          this.acts(`InputPlaying ${i.number} 0`);
        }
      }
    }
  }

  // ---- the document -----------------------------------------------------------------------------

  private meter(audio: { muted: boolean; volume: number } | null, on = true): [number, number] {
    if (!audio || audio.muted || !on) return [0, 0];
    const base = (audio.volume / 100) * (0.25 + Math.random() * 0.5);
    return [base, base * (0.85 + Math.random() * 0.3)];
  }

  xml(): string {
    const q = (v: string | number | boolean) => `"${encode(typeof v === 'boolean' ? (v ? 'True' : 'False') : String(v))}"`;
    const b = (v: boolean) => (v ? 'True' : 'False');
    const inputs = this.inputs
      .map((i) => {
        let attrs = `key=${q(i.key)} number=${q(i.number)} type=${q(i.type)} title=${q(i.title)} shortTitle=${q(i.title)} state=${q(i.state)} position=${q(Math.round(i.position))} duration=${q(i.duration)} loop=${q(i.loop)}`;
        if (i.audio) {
          const [f1, f2] = this.meter(i.audio);
          attrs += ` muted=${q(i.audio.muted)} volume=${q(i.audio.volume)} balance="0" solo="False" soloPFL="False" audiobusses=${q(i.audio.buses)} meterF1=${q(f1.toFixed(4))} meterF2=${q(f2.toFixed(4))} gainDb="0"`;
        }
        const layers = i.layers.map((k, n) => `<overlay index="${n}" key="${k}"/>`).join('');
        return `<input ${attrs}>${encode(i.title)}${layers}</input>`;
      })
      .join('\n');
    const overlays = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => {
      const v = this.overlays[n - 1] ?? null;
      return v === null ? `<overlay number="${n}"/>` : `<overlay number="${n}">${v}</overlay>`;
    });
    const rec = this.recording ? ` duration="${Math.floor((Date.now() - this.recordingStarted) / 1000)}"` : '';
    const streams = this.streams.map((on, n) => ` channel${n + 1}="${b(on)}"`).join('');
    const buses = this.buses
      .map((x) => {
        const [f1, f2] = this.meter(x);
        const extra = x.name === 'master' ? ' headphonesVolume="74.4"' : ' solo="False" sendToMaster="False"';
        return `<${x.name} volume="${x.volume}" muted="${b(x.muted)}" meterF1="${f1.toFixed(4)}" meterF2="${f2.toFixed(4)}"${extra}/>`;
      })
      .join('');
    return [
      '<vmix>',
      `<version>${this.version}</version>`,
      `<edition>${this.edition}</edition>`,
      '<preset>C:\\Users\\Show\\Documents\\vMixStorage\\Conference.vmix</preset>',
      `<inputs>${inputs}</inputs>`,
      `<overlays>${overlays.join('')}</overlays>`,
      `<preview>${this.preview}</preview>`,
      `<active>${this.active}</active>`,
      `<fadeToBlack>${b(this.fadeToBlack)}</fadeToBlack>`,
      '<transitions><transition number="1" effect="Fade" duration="500"/><transition number="2" effect="Merge" duration="1000"/><transition number="3" effect="Wipe" duration="1000"/><transition number="4" effect="CubeZoom" duration="1000"/></transitions>',
      `<recording${rec}>${b(this.recording)}</recording>`,
      `<external>${b(this.external)}</external>`,
      `<streaming${streams}>${b(this.streams.some(Boolean))}</streaming>`,
      '<playList>False</playList>',
      `<multiCorder>${b(this.multiCorder)}</multiCorder>`,
      '<fullscreen>False</fullscreen>',
      `<audio>${buses}</audio>`,
      '</vmix>'
    ].join('\n');
  }

  /** Tally digits, worked out like vMix: layers of an input count with it, overlays by where they are. */
  tally(): string {
    const out = this.inputs.map(() => '0');
    const mark = (n: number, d: string, seen = new Set<number>()) => {
      const i = this.inputs[n - 1];
      if (!i || seen.has(n)) return;
      seen.add(n);
      if (d === '1' || out[n - 1] === '0') out[n - 1] = d;
      for (const k of i.layers) {
        const l = this.inputs.find((x) => x.key === k);
        if (l) mark(l.number, d, seen);
      }
    };
    mark(this.preview, '2');
    mark(this.active, '1');
    for (const o of this.overlays.slice(0, 4)) if (o !== null) mark(o, '1');
    return out.join('');
  }

  // ---- TCP --------------------------------------------------------------------------------------

  private onClient(s: Socket): void {
    this.clients.add(s);
    this.subs.set(s, new Set());
    s.setNoDelay(true);
    s.write(`VERSION OK ${this.version}\r\n`);
    let buf = '';
    s.on('data', (d) => {
      buf += d.toString('utf8');
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, '');
        buf = buf.slice(nl + 1);
        if (line.trim()) this.onLine(s, line.trim());
      }
    });
    s.on('error', () => {});
    s.on('close', () => {
      this.clients.delete(s);
      this.subs.delete(s);
    });
  }

  private count(what: string): void {
    this.reads.set(what, (this.reads.get(what) ?? 0) + 1);
  }

  private onLine(s: Socket, line: string): void {
    if (this.silent) return;
    const sp = line.indexOf(' ');
    const cmd = (sp < 0 ? line : line.slice(0, sp)).toUpperCase();
    const rest = sp < 0 ? '' : line.slice(sp + 1);
    switch (cmd) {
      case 'XML': {
        this.count('XML');
        const doc = Buffer.from(this.xml() + '\r\n', 'utf8');
        s.write(`XML ${doc.length}\r\n`);
        s.write(doc);
        return;
      }
      case 'TALLY':
        this.count('TALLY');
        s.write(`TALLY OK ${this.tally()}\r\n`);
        return;
      case 'SUBSCRIBE': {
        this.count('SUBSCRIBE');
        const what = rest.trim().toUpperCase();
        if (what !== 'TALLY' && what !== 'ACTS') return void s.write(`SUBSCRIBE ER Unknown subscription\r\n`);
        this.subs.get(s)?.add(what);
        s.write(`SUBSCRIBE OK ${what}\r\n`);
        if (what === 'TALLY') s.write(`TALLY OK ${this.tally()}\r\n`);
        return;
      }
      case 'UNSUBSCRIBE':
        this.subs.get(s)?.delete(rest.trim().toUpperCase());
        s.write(`UNSUBSCRIBE OK ${rest.trim().toUpperCase()}\r\n`);
        return;
      case 'VERSION':
        s.write(`VERSION OK ${this.version}\r\n`);
        return;
      case 'QUIT':
        s.end();
        return;
      case 'FUNCTION': {
        const m = /^(\S+)\s*(.*)$/.exec(rest);
        if (!m) return void s.write('FUNCTION ER Function not specified\r\n');
        const params = Object.fromEntries(new URLSearchParams(m[2]!.trim()));
        const err = this.run(m[1]!, params, 'tcp');
        s.write(err ? `FUNCTION ER ${err}\r\n` : 'FUNCTION OK Completed\r\n');
        return;
      }
      default:
        s.write(`${cmd} ER Unknown command\r\n`);
    }
  }

  private push(kind: 'TALLY' | 'ACTS', line: string): void {
    for (const [s, subs] of this.subs) if (subs.has(kind)) s.write(line + '\r\n');
  }

  private acts(line: string): void {
    this.push('ACTS', `ACTS OK ${line}`);
  }

  private changed(): void {
    const t = this.tally();
    if (t !== this.lastTally) {
      this.lastTally = t;
      this.push('TALLY', `TALLY OK ${t}`);
    }
  }

  // ---- HTTP -------------------------------------------------------------------------------------

  private onHttp(req: IncomingMessage, res: ServerResponse): void {
    const url = new URL(req.url ?? '/', 'http://sim');
    const send = (code: number, body: string, type = 'text/plain') => {
      res.writeHead(code, { 'content-type': type });
      res.end(body);
    };
    if (url.pathname === '/api' || url.pathname === '/api/') {
      const fn = url.searchParams.get('Function');
      if (!fn) return send(200, this.xml(), 'text/xml');
      const params = Object.fromEntries([...url.searchParams].filter(([k]) => k !== 'Function'));
      const err = this.run(fn, params, 'http');
      return err ? send(500, err) : send(200, 'Function completed successfully.');
    }
    // Simulator controls, for trying things from a terminal.
    if (url.pathname === '/sim/inputs') {
      this.setInputs(Number(url.searchParams.get('n')) || 12);
      return send(200, `${this.inputs.length} inputs\n`);
    }
    if (url.pathname === '/sim/silent') {
      this.silent = url.searchParams.get('on') !== '0';
      return send(200, `silent ${this.silent}\n`);
    }
    if (url.pathname === '/sim/drop') {
      this.dropClients();
      return send(200, 'dropped\n');
    }
    send(404, 'not found\n');
  }

  // ---- functions --------------------------------------------------------------------------------

  private find(v: string | undefined): SimInput | undefined {
    if (v === undefined || v === '') return undefined;
    const n = Number(v);
    if (Number.isInteger(n)) return this.inputs[n - 1];
    return this.inputs.find((i) => i.key === v) ?? this.inputs.find((i) => i.title === v);
  }

  private setActive(n: number): void {
    if (n === this.active) return;
    this.acts(`Input ${this.active} 0`);
    this.active = n;
    this.acts(`Input ${n} 1`);
  }

  private setPreview(n: number): void {
    if (n === this.preview) return;
    this.acts(`InputPreview ${this.preview} 0`);
    this.preview = n;
    this.acts(`InputPreview ${n} 1`);
  }

  private swap(): void {
    const was = this.active;
    this.setActive(this.preview);
    this.setPreview(was);
  }

  private output(kind: 'recording' | 'streaming' | 'external' | 'multiCorder', on: boolean): void {
    const now = kind === 'streaming' ? this.streams.some(Boolean) : this[kind];
    if (now === on) return;
    if (kind === 'streaming') this.streams = this.streams.map((_, i) => (i === 0 ? on : false));
    else this[kind] = on;
    if (kind === 'recording' && on) this.recordingStarted = Date.now();
    const name = { recording: 'Recording', streaming: 'Streaming', external: 'External', multiCorder: 'MultiCorder' }[kind];
    this.acts(`${name} ${on ? 1 : 0}`);
  }

  private audio(i: SimInput | SimBus, muted: boolean, act: string): void {
    const a = 'audio' in i ? i.audio : i;
    if (!a || a.muted === muted) return;
    a.muted = muted;
    this.acts(`${act} ${muted ? 0 : 1}`);
  }

  /** Runs a function. Returns an error message, or '' when done. */
  run(fn: string, params: Record<string, string>, via: 'tcp' | 'http'): string {
    this.commands.push({ fn, params, via });
    const input = this.find(params.Input);
    if (params.Input !== undefined && !input) return 'Input not found';
    let m: RegExpExecArray | null;
    switch (fn) {
      case 'PreviewInput':
        if (!input) return 'Input not specified';
        this.setPreview(input.number);
        break;
      case 'ActiveInput':
        if (!input) return 'Input not specified';
        this.setActive(input.number);
        break;
      case 'Cut':
        if (input) this.setActive(input.number);
        else this.swap();
        break;
      case 'Fade':
      case 'Merge':
      case 'Transition1':
      case 'Transition2':
      case 'Transition3':
      case 'Transition4': {
        const ms = params.Duration !== undefined ? Number(params.Duration) : fn.startsWith('Transition') ? (fn === 'Transition1' ? 500 : 1000) : 500;
        const t = setTimeout(() => {
          this.fades.delete(t);
          if (input) this.setActive(input.number);
          else this.swap();
          this.changed();
        }, Math.max(0, Math.min(10_000, ms || 0)));
        this.fades.add(t);
        break;
      }
      case 'FadeToBlack':
        this.fadeToBlack = !this.fadeToBlack;
        this.acts(`FadeToBlack ${this.fadeToBlack ? 1 : 0}`);
        break;
      case 'StartRecording':
      case 'StopRecording':
      case 'StartStopRecording':
        this.output('recording', fn === 'StartRecording' || (fn === 'StartStopRecording' && !this.recording));
        break;
      case 'StartStreaming':
      case 'StopStreaming':
      case 'StartStopStreaming':
        this.output('streaming', fn === 'StartStreaming' || (fn === 'StartStopStreaming' && !this.streams.some(Boolean)));
        break;
      case 'StartExternal':
      case 'StopExternal':
        this.output('external', fn === 'StartExternal');
        break;
      case 'StartMultiCorder':
      case 'StopMultiCorder':
        this.output('multiCorder', fn === 'StartMultiCorder');
        break;
      case 'Audio':
      case 'AudioOn':
      case 'AudioOff':
        if (!input?.audio) return 'Input has no audio';
        this.audio(input, fn === 'AudioOff' || (fn === 'Audio' && !input.audio.muted), `InputAudio ${input.number}`);
        break;
      case 'MasterAudio':
      case 'MasterAudioOn':
      case 'MasterAudioOff': {
        const bus = this.buses[0]!;
        this.audio(bus, fn === 'MasterAudioOff' || (fn === 'MasterAudio' && !bus.muted), 'MasterAudio');
        break;
      }
      case 'BusXAudio':
      case 'BusXAudioOn':
      case 'BusXAudioOff': {
        const bus = this.buses.find((b) => b.name === `bus${(params.Value ?? '').toUpperCase()}`);
        if (!bus) return 'Bus not found';
        this.audio(bus, fn === 'BusXAudioOff' || (fn === 'BusXAudio' && !bus.muted), `Bus${(params.Value ?? '').toUpperCase()}Audio`);
        break;
      }
      case 'Play':
      case 'Pause':
        if (!input) return 'Input not specified';
        input.state = fn === 'Play' ? 'Running' : 'Paused';
        this.acts(`InputPlaying ${input.number} ${fn === 'Play' ? 1 : 0}`);
        break;
      default:
        if ((m = /^OverlayInput([1-4])(In|Out|Off)?$/.exec(fn))) {
          const n = Number(m[1]);
          const cur = this.overlays[n - 1] ?? null;
          const target = input?.number ?? this.preview;
          const on = m[2] === 'In' ? true : m[2] === undefined ? cur === null || cur !== target : false;
          if (on) {
            if (cur !== null) this.acts(`Overlay${n} ${cur} 0`);
            this.overlays[n - 1] = target;
            this.acts(`Overlay${n} ${target} 1`);
          } else if (cur !== null) {
            this.overlays[n - 1] = null;
            this.acts(`Overlay${n} ${cur} 0`);
          }
          break;
        }
        return 'Function not found';
    }
    this.changed();
    return '';
  }
}
