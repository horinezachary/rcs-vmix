// vMix: inputs on the Stream Deck with tally, CUT and FADE, overlays, fade to black, and what vMix is
// recording and streaming, on the panel and in the web view, for up to four vMix computers.
//
// vMix is the source of truth. Inputs, tally, overlays, outputs and audio are read from it over the TCP
// API and kept only in memory: state holds which computer the panel shows and the input page; config holds
// the computer list, Allow controls, the FADE time and how often the document is read. The TCP API has no
// login, so there are no secrets. Starting, restoring a save, resuming after a power cut and reconnecting
// only read (XML, TALLY and SUBSCRIBE). A vMix function goes out only on an operator's action, and only
// with Allow controls on.
//
// Stream Deck:
//   keys 1-9   inputs, by input number. Press: to preview. Red on program, green on preview (vMix's tally,
//              layers and overlays included). With more than 9 inputs key 9 pages, 8 inputs a page.
//   key 10     FADE TO BLACK: arms on the first press (PRESS AGAIN), acts on a second within 3 s
//   keys 11-12 overlays 1 and 2: on (with the preview input) or off. Arm like key 10
//   key 13     recording and streaming status; press for the Outputs view
//   key 14     CUT, on a 0.7 s hold        key 15  FADE (one press)
//
// On a larger deck (controller 0.21.0+) inputs fill every row but the bottom one. An XL's bottom row is
// FTB, overlays 1-4, the status key, CUT and FADE; a + XL has room for one more input there.

import { randomBytes } from 'node:crypto';
import { defineModule, type Ctx, type KeySetParams } from '@rcs/module-sdk';
import { Computer, CommandError, OUTPUTS, describe, type Command, type ComputerEntry, type ComputerView, type OutputKind } from './computer.js';
import { dbfs, type Input, type VmixState } from './vmix/model.js';

export interface State {
  /** Id of the computer the panel and keys work on. */
  computer: string;
  inputPage: number;
}

export interface Config {
  computers: ComputerEntry[];
  /** Lets the operator send functions to vMix. Off: the module only reads. */
  allowControls: boolean;
  /** FADE duration, ms. 0: vMix's own. */
  fadeMs: number;
  /** How often the whole document is read, ms. Changes in between arrive as tally and activators. */
  readMs: number;
}

type C = Ctx<State, Config>;
export type View = 'inputs' | 'outputs' | 'audio' | 'setup';
const VIEWS: View[] = ['inputs', 'outputs', 'audio', 'setup'];

export const MAX_COMPUTERS = 4;
export const CONFIRM_MS = 3000;
const HOLD_MS = 700;
/** Inputs sent to a screen. The UI message limit is 64 KB, and a show past this is rare. */
export const MAX_UI_INPUTS = 150;

export interface Grid {
  columns: number;
  rows: number;
}

/** The deck as the controller describes it. Older controllers send no size: 5 × 3. */
export function grid(ctx: { host: { deck: { columns?: number; rows?: number } } }): Grid {
  return { columns: ctx.host.deck.columns ?? 5, rows: ctx.host.deck.rows ?? 3 };
}

export interface Layout {
  keys: number;
  /** Input keys in order; the last one pages when there are more inputs than keys. */
  inputs: number[];
  ftb: number;
  /** Overlay keys, overlay 1 first. */
  overlays: number[];
  rec: number;
  cut: number;
  fade: number;
}

/** Where everything goes on a deck of this size. 5 × 3 is the layout in the header comment. */
export function layout(g: Grid): Layout {
  const keys = g.columns * g.rows;
  const bottom = (g.rows - 1) * g.columns;
  const rec = keys - 3;
  const wide = g.columns >= 8;
  const ftb = wide ? bottom : bottom - 1;
  const overlays = wide ? [bottom + 1, bottom + 2, bottom + 3, bottom + 4] : [bottom, bottom + 1];
  const inputs = Array.from({ length: wide ? bottom : bottom - 1 }, (_, i) => i);
  for (let k = overlays.at(-1)! + 1; k < rec; k++) inputs.push(k);
  return { keys, inputs, ftb, overlays, rec, cut: keys - 2, fade: keys - 1 };
}
export const KEY = layout({ columns: 5, rows: 3 });

const pollTimeout = () => Number(process.env.RCS_VMIX_TIMEOUT_MS) || 3000;

// Key colours: keys have no CSS. Tally as on vMix: red program, green preview.
const PGM_BG = '#B3261E';
const PVW_BG = '#1E7A3A';
const ARMED = '#3A2A0E';
const ARMED_FG = '#FFE2B0';
const DIM_BG = '#24272D';
const FADE_BG = '#E8A317';
const ON_LIGHT = '#16181C';
const ON = '#FFFFFF';

interface Armed {
  id: string;
  computer: string;
  cmd: Command;
  what: string;
  timer: NodeJS.Timeout;
}

interface Runtime {
  computers: Map<string, Computer>;
  view: View;
  armed: Armed | null;
  busy: boolean;
  drawTimer: NodeJS.Timeout | null;
  lastFaces: string;
  lastStatus: string;
}
let rt: Runtime | null = null;

const ADDRESS_RE = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$|^\[?[0-9A-Fa-f:]+\]?$/;
export const validAddress = (a: unknown): a is string => typeof a === 'string' && a !== '' && ADDRESS_RE.test(a);

function cleanEntry(e: any): ComputerEntry | null {
  if (!e || typeof e.id !== 'string' || !validAddress(e.host)) return null;
  const port = Number.isInteger(e.port) && e.port >= 0 && e.port <= 65535 ? e.port : 0;
  return { id: e.id.slice(0, 16), host: e.host, port, label: typeof e.label === 'string' ? e.label.slice(0, 40) : '' };
}

export function cfg(ctx: C): Config {
  const c = (ctx.config ?? {}) as Partial<Config>;
  const f = Number(c.fadeMs);
  const r = Number(c.readMs);
  return {
    computers: Array.isArray(c.computers) ? c.computers.map(cleanEntry).filter((e): e is ComputerEntry => !!e).slice(0, MAX_COMPUTERS) : [],
    allowControls: c.allowControls ?? false,
    fadeMs: Number.isInteger(f) && f >= 0 && f <= 10000 ? f : 500,
    readMs: Number.isInteger(r) && r >= 250 && r <= 5000 ? r : 1000
  };
}

const quiet = (p: Promise<unknown>): void => void p.catch(() => {});
const short = (s: string | undefined, n: number): string => [...(s ?? '')].slice(0, n).join('');
const views = (): ComputerView[] => (rt ? [...rt.computers.values()].map((s) => s.view) : []);

function current(ctx: C): Computer | undefined {
  if (!rt) return undefined;
  return rt.computers.get(ctx.state.value.computer) ?? rt.computers.values().next().value;
}

function live(v: ComputerView | undefined): v is ComputerView & { state: VmixState } {
  return !!v?.reachable && !!v.state;
}

/** "1:23" or "1:02:03". */
export function clock(ms: number): string {
  const t = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = String(t % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

// ---- what the screens get ----------------------------------------------------------------------

function inputView(i: Input, tally: string) {
  return {
    key: i.key,
    number: i.number,
    type: i.type,
    title: i.title,
    state: i.state,
    position: Math.round(i.position),
    duration: Math.round(i.duration),
    loop: i.loop,
    tally,
    audio: i.audio ? { muted: i.audio.muted, volume: Math.round(i.audio.volume), f1: round(dbfs(i.audio.meterF1)), f2: round(dbfs(i.audio.meterF2)), buses: i.audio.buses, solo: i.audio.solo } : null
  };
}

const round = (db: number): number | null => (Number.isFinite(db) ? Math.round(db * 10) / 10 : null);

function computerSnapshot(v: ComputerView) {
  const s = v.state;
  const title = (n: number | null) => (n === null ? '' : (s?.inputs.find((i) => i.number === n)?.title ?? `Input ${n}`));
  return {
    id: v.id,
    name: v.name,
    host: v.host,
    port: v.port,
    reachable: v.reachable,
    read: v.read,
    lastError: v.lastError,
    vmix: s
      ? {
          version: s.version,
          edition: s.edition,
          preset: s.preset,
          preview: s.preview,
          active: s.active,
          previewTitle: title(s.preview),
          activeTitle: title(s.active),
          fadeToBlack: s.fadeToBlack,
          recording: s.recording,
          recordingSeconds: s.recordingSeconds,
          streaming: s.streaming,
          streams: s.streams,
          external: s.external,
          multiCorder: s.multiCorder,
          fullscreen: s.fullscreen,
          playList: s.playList,
          overlays: s.overlays.map((o) => ({ ...o, title: title(o.input) })),
          transitions: s.transitions,
          inputCount: s.inputs.length,
          inputs: s.inputs.slice(0, MAX_UI_INPUTS).map((i, n) => inputView(i, v.tally[n] ?? 'off')),
          buses: s.buses.map((b) => ({ id: b.id, name: b.name, volume: Math.round(b.volume), muted: b.muted, solo: b.solo, f1: round(dbfs(b.meterF1)), f2: round(dbfs(b.meterF2)) }))
        }
      : null
  };
}

export function snapshot(ctx: C) {
  const c = cfg(ctx);
  const cur = current(ctx)?.view;
  return {
    type: 'snapshot',
    view: rt?.view ?? 'inputs',
    config: c,
    computers: views().map((v) => ({
      id: v.id,
      name: v.name,
      host: v.host,
      port: v.port,
      reachable: v.reachable,
      lastError: v.lastError,
      version: v.state?.version ?? '',
      edition: v.state?.edition ?? '',
      inputs: v.state?.inputs.length ?? 0,
      recording: v.state?.recording ?? false,
      streaming: v.state?.streaming ?? false
    })),
    current: cur?.id ?? '',
    computer: cur ? computerSnapshot(cur) : null,
    inputPage: ctx.state.value.inputPage,
    perPage: paging(cur?.state?.inputs.length ?? 0, layout(grid(ctx)).inputs.length).perPage,
    armed: rt?.armed && rt.armed.computer === cur?.id ? { id: rt.armed.id, what: rt.armed.what } : null,
    busy: rt?.busy ?? false
  };
}

// ---- keys --------------------------------------------------------------------------------------

export function paging(n: number, slots: number): { perPage: number; pages: number } {
  const perPage = n > slots ? slots - 1 : slots;
  return { perPage, pages: Math.max(1, Math.ceil(n / perPage)) };
}

function page(ctx: C): number {
  const n = current(ctx)?.view.state?.inputs.length ?? 0;
  const { pages } = paging(n, layout(grid(ctx)).inputs.length);
  return Math.min(Math.max(0, ctx.state.value.inputPage | 0), pages - 1);
}

function inputOnKey(ctx: C, index: number): Input | undefined {
  const s = current(ctx)?.view.state;
  if (!s) return undefined;
  const L = layout(grid(ctx));
  const { perPage } = paging(s.inputs.length, L.inputs.length);
  const slot = L.inputs.indexOf(index);
  if (slot < 0 || slot >= perPage) return undefined;
  return s.inputs[page(ctx) * perPage + slot];
}

const TYPE: Record<string, string> = { Capture: 'CAMERA', Video: 'VIDEO', VideoList: 'LIST', Image: 'IMAGE', Photos: 'PHOTOS', GT: 'TITLE', Xaml: 'TITLE', Colour: 'COLOUR', NDI: 'NDI', SRT: 'SRT', Stream: 'STREAM', VideoCall: 'CALL', Virtual: 'SET', Replay: 'REPLAY', AudioFile: 'AUDIO', Audio: 'AUDIO', Blank: 'BLANK', Browser: 'WEB', PowerPoint: 'SLIDES', Mix: 'MIX' };

function inputSub(i: Input, tally: string): string {
  const clip = i.duration > 0 ? (i.state === 'Running' ? `-${clock(i.duration - i.position)}` : `❚❚ ${clock(i.position)}`) : '';
  if (tally === 'program') return clip ? `PGM ${clip}` : 'PROGRAM';
  if (tally === 'preview') return clip ? `PVW ${clip}` : 'PREVIEW';
  return clip || `${i.number} ${TYPE[i.type] ?? i.type.toUpperCase()}`;
}

/** The controller refuses a whole keys.setMany over these limits, so every face is cut to fit. */
export const LABEL_MAX = 10;
export const SUBLABEL_MAX = 12;

function fit(f: KeySetParams): KeySetParams {
  return { ...f, ...(f.label !== undefined ? { label: short(f.label, LABEL_MAX) } : {}), ...(f.sublabel !== undefined ? { sublabel: short(f.sublabel, SUBLABEL_MAX) } : {}) };
}

/**
 * A title cut to fit a key: the file extension goes, and a long title keeps the part before " - " or "(",
 * so "Camera 1 - Wide" shows CAMERA 1 and "Logo bug.png" LOGO BUG.
 */
export function keyLabel(title: string): string {
  let t = title.replace(/\.(mp4|mov|mxf|avi|mkv|wmv|m4v|mpg|mpeg|png|jpe?g|gif|bmp|tga|gtzip|gtxml|xaml|mp3|wav|m4a|aac|vmix)$/i, '').trim();
  if ([...t].length > LABEL_MAX) {
    const head = t.split(/\s+[-–—|:]\s+|\s*\(/)[0]!.trim();
    if (head && [...head].length <= LABEL_MAX) t = head;
  }
  return t.toUpperCase();
}

const armedFace = { sublabel: 'PRESS AGAIN', background: ARMED, color: ARMED_FG };

function keyFaces(ctx: C): KeySetParams[] {
  const c = cfg(ctx);
  const v = current(ctx)?.view;
  const L = layout(grid(ctx));
  const faces: KeySetParams[] = [];
  const armed = rt?.armed && rt.armed.computer === v?.id ? rt.armed.id : '';

  if (!live(v)) {
    for (let k = 0; k < L.keys; k++) faces.push({ index: k });
    const at = faces.find((f) => f.index === L.rec)!;
    Object.assign(at, v ? { label: 'OFFLINE', sublabel: short(v.host, 12), background: '#3A1E1C' } : { label: 'NO VMIX', sublabel: 'see Setup' });
    return faces.map(fit);
  }
  const s = v.state;

  const { perPage, pages } = paging(s.inputs.length, L.inputs.length);
  const pg = page(ctx);
  for (const [n, k] of L.inputs.entries()) {
    if (n === L.inputs.length - 1 && pages > 1) {
      faces.push({ index: k, label: 'MORE ▶', sublabel: `${pg + 1} of ${pages}` });
      continue;
    }
    const at = pg * perPage + n;
    const i = s.inputs[at];
    if (!i) {
      faces.push({ index: k });
      continue;
    }
    const tally = v.tally[at] ?? 'off';
    faces.push({
      index: k,
      label: keyLabel(i.shortTitle || i.title),
      sublabel: inputSub(i, tally),
      ...(tally === 'program' ? { background: PGM_BG, color: ON } : tally === 'preview' ? { background: PVW_BG, color: ON } : {})
    });
  }

  faces.push({
    index: L.ftb,
    label: 'FTB',
    sublabel: s.fadeToBlack ? 'OUTPUT BLACK' : 'to black',
    ...(s.fadeToBlack ? { background: PGM_BG, color: ON } : {}),
    ...(armed === 'ftb' ? armedFace : {})
  });
  for (const [n, k] of L.overlays.entries()) {
    const o = s.overlays.find((x) => x.number === n + 1);
    const on = o?.input != null;
    const title = on ? (s.inputs.find((i) => i.number === o!.input)?.title ?? `Input ${o!.input}`) : '';
    faces.push({
      index: k,
      label: `OVERLAY ${n + 1}`,
      sublabel: on ? title : 'off',
      ...(on ? (o!.preview ? { background: PVW_BG, color: ON } : { background: PGM_BG, color: ON }) : {}),
      ...(armed === `ov${n + 1}` ? armedFace : {})
    });
  }
  const rec = s.recording ? `● ${clock(s.recordingSeconds * 1000)}` : 'NOT REC';
  faces.push({ index: L.rec, label: rec, sublabel: s.streaming ? 'STREAMING' : 'no stream', ...(s.recording || s.streaming ? { background: PGM_BG, color: ON } : {}) });

  if (!c.allowControls) {
    faces.push({ index: L.cut, label: 'CUT', sublabel: 'controls off', background: DIM_BG });
    faces.push({ index: L.fade, label: 'VIEW ONLY', sublabel: 'see Setup', background: DIM_BG });
  } else {
    faces.push({ index: L.cut, label: 'CUT', sublabel: 'hold', background: '#2A2F38', color: ON });
    faces.push(rt?.busy ? { index: L.fade, label: 'FADE', sublabel: 'sending…', background: DIM_BG } : { index: L.fade, label: 'FADE', sublabel: c.fadeMs ? `${c.fadeMs} ms` : 'vMix time', background: FADE_BG, color: ON_LIGHT });
  }
  return faces.map(fit);
}

export async function draw(ctx: C, clientId?: string): Promise<void> {
  if (!clientId && rt) {
    if (rt.drawTimer) clearTimeout(rt.drawTimer);
    rt.drawTimer = null;
    quiet(reportStatus(ctx));
    const faces = keyFaces(ctx);
    const json = JSON.stringify(faces);
    // The document is read every second; keys are only sent again when a face changed.
    if (json !== rt.lastFaces) {
      rt.lastFaces = json;
      await ctx.keys.setMany(faces).catch((e) => {
        if (rt) rt.lastFaces = '';
        throw e;
      });
    }
  }
  await ctx.ui.send(snapshot(ctx), clientId);
}

function soon(ctx: C): void {
  if (!rt || rt.drawTimer) return;
  rt.drawTimer = setTimeout(() => {
    if (!rt) return;
    rt.drawTimer = null;
    rearmCheck();
    quiet(draw(ctx));
  }, 50);
}

async function reportStatus(ctx: C): Promise<void> {
  const [connection, text] = statusOf();
  if (!rt || rt.lastStatus === connection + text) return;
  rt.lastStatus = connection + text;
  await ctx.status(connection, text);
}

function statusOf(): ['connected' | 'connecting' | 'disconnected', string] {
  const list = views();
  if (!list.length) return ['disconnected', 'Add a vMix computer in Setup'];
  const up = list.filter((v) => v.reachable).length;
  if (up === list.length) {
    const v = list[0]!;
    return ['connected', list.length === 1 ? `vMix ${v.state?.edition ?? ''} ${v.state?.version ?? ''}`.replace(/\s+/g, ' ').trim() : `${up} vMix computers`];
  }
  return [up ? 'connecting' : 'disconnected', list.length === 1 ? list[0]!.lastError || 'Connecting' : `${up} of ${list.length} vMix computers answering`];
}

// ---- the module's own state and config: nothing sent to vMix ------------------------------------

async function setView(ctx: C, v: unknown): Promise<void> {
  if (!rt || !VIEWS.includes(v as View)) return;
  rt.view = v as View;
  quiet(ctx.strip.select(rt.view));
  await draw(ctx);
}

async function selectComputer(ctx: C, id: unknown): Promise<void> {
  if (!rt || typeof id !== 'string' || !rt.computers.has(id)) return;
  if (id !== ctx.state.value.computer) {
    disarm();
    await ctx.state.patch({ computer: id, inputPage: 0 });
  }
  await draw(ctx);
}

async function setPage(ctx: C, p: unknown): Promise<void> {
  const n = current(ctx)?.view.state?.inputs.length ?? 0;
  const { pages } = paging(n, layout(grid(ctx)).inputs.length);
  const next = Math.max(0, Math.min(pages - 1, Number(p) | 0));
  if (next !== ctx.state.value.inputPage) await ctx.state.patch({ inputPage: next });
  await draw(ctx);
}

function newComputer(ctx: C, e: ComputerEntry): Computer {
  const s = new Computer(e, cfg(ctx).readMs, pollTimeout());
  s.on('change', () => {
    if (rt?.computers.get(e.id) === s) soon(ctx);
  });
  return s;
}

/** Brings the running connections in line with the config. Reads only. */
function sync(ctx: C): void {
  if (!rt) return;
  const c = cfg(ctx);
  const next = new Map<string, Computer>();
  for (const e of c.computers) {
    const old = rt.computers.get(e.id);
    if (old && old.entry.host === e.host && old.entry.port === e.port && old.entry.label === e.label) {
      old.setReadMs(c.readMs);
      next.set(e.id, old);
    } else {
      old?.stop();
      const s = newComputer(ctx, e);
      next.set(e.id, s);
      s.start();
    }
  }
  for (const [id, s] of rt.computers) if (!next.has(id)) s.stop();
  rt.computers = next;
  quiet(reportStatus(ctx));
}

async function addComputer(ctx: C, m: any): Promise<void> {
  const host = typeof m.host === 'string' ? m.host.trim() : '';
  if (!validAddress(host)) return ctx.notify('That is not an IP address or host name', 'warning');
  const port = m.port === undefined || m.port === '' || m.port === null ? 0 : Number(m.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) return ctx.notify('Port must be 1 to 65535, or empty for 8099', 'warning');
  const c = cfg(ctx);
  if (c.computers.some((s) => s.host === host && (s.port || 8099) === (port || 8099))) return ctx.notify(`${host} is already in the list`);
  if (c.computers.length >= MAX_COMPUTERS) return ctx.notify(`Up to ${MAX_COMPUTERS} vMix computers`, 'warning');
  const id = randomBytes(4).toString('hex');
  const label = typeof m.label === 'string' ? m.label.trim().slice(0, 40) : '';
  await ctx.setConfig({ ...c, computers: [...c.computers, { id, host, port, label }] });
  await ctx.log('info', `Added vMix ${host}${port ? `:${port}` : ''}`);
  sync(ctx);
  if (!rt?.computers.has(ctx.state.value.computer) || c.computers.length === 0) await ctx.state.patch({ computer: id, inputPage: 0 });
  await draw(ctx);
}

async function editComputer(ctx: C, m: any): Promise<void> {
  const c = cfg(ctx);
  const e = c.computers.find((s) => s.id === m.id);
  if (!e || typeof m.label !== 'string') return;
  await ctx.setConfig({ ...c, computers: c.computers.map((s) => (s.id === e.id ? { ...s, label: m.label.trim().slice(0, 40) } : s)) });
  sync(ctx);
  await draw(ctx);
}

async function removeComputer(ctx: C, id: unknown): Promise<void> {
  const c = cfg(ctx);
  const e = c.computers.find((s) => s.id === id);
  if (!e) return;
  await ctx.setConfig({ ...c, computers: c.computers.filter((s) => s.id !== e.id) });
  if (rt?.armed?.computer === e.id) disarm();
  await ctx.log('info', `Removed vMix ${e.host}`);
  sync(ctx);
  if (ctx.state.value.computer === e.id) await ctx.state.patch({ computer: cfg(ctx).computers[0]?.id ?? '', inputPage: 0 });
  await draw(ctx);
}

async function setAllow(ctx: C, on: unknown): Promise<void> {
  await ctx.setConfig({ ...cfg(ctx), allowControls: !!on });
  if (!on) disarm();
  await ctx.log('info', on ? 'Controls allowed' : 'Controls turned off: the module only reads');
  await draw(ctx);
}

async function setNumber(ctx: C, key: 'fadeMs' | 'readMs', ms: unknown): Promise<void> {
  const n = Number(ms);
  const [lo, hi] = key === 'fadeMs' ? [0, 10000] : [250, 5000];
  if (!Number.isInteger(n) || n < lo || n > hi) {
    await ctx.notify(key === 'fadeMs' ? 'FADE time is 0 to 10000 ms (0: vMix’s own)' : 'Read every 250 to 5000 ms', 'warning');
    return draw(ctx);
  }
  await ctx.setConfig({ ...cfg(ctx), [key]: n });
  if (key === 'readMs') sync(ctx);
  await draw(ctx);
}

// ---- operator actions: the only things that change vMix -----------------------------------------

function disarm(): void {
  if (!rt?.armed) return;
  clearTimeout(rt.armed.timer);
  rt.armed = null;
}

/** The command an arming key stands for right now: overlays and outputs flip with vMix's own state. */
function armedCommand(id: string, s: VmixState): Command | null {
  if (id === 'ftb') return { action: 'ftb' };
  const ov = /^ov([1-4])$/.exec(id);
  if (ov) {
    const n = Number(ov[1]);
    return { action: 'overlay', n, on: s.overlays.find((o) => o.number === n)?.input == null };
  }
  const out = /^out:(\w+)$/.exec(id);
  if (out && OUTPUTS.includes(out[1] as OutputKind)) {
    const what = out[1] as OutputKind;
    const on = what === 'recording' ? s.recording : what === 'streaming' ? s.streaming : what === 'external' ? s.external : s.multiCorder;
    return { action: 'output', what, on: !on };
  }
  return null;
}

/** Something changed in vMix since a key armed (an overlay went off elsewhere): the second press must not do the opposite. */
function rearmCheck(): void {
  const a = rt?.armed;
  if (!a || !rt) return;
  const s = rt.computers.get(a.computer)?.view.state;
  const now = s ? armedCommand(a.id, s) : null;
  if (!now || JSON.stringify(now) !== JSON.stringify(a.cmd)) disarm();
}

async function mayControl(ctx: C): Promise<boolean> {
  if (!cfg(ctx).allowControls) {
    disarm();
    await ctx.notify('This module only reads. Turn on Allow controls in Setup to send commands.', 'warning');
    return false;
  }
  return true;
}

async function send(ctx: C, id: string, cmd: Command, who: string): Promise<boolean> {
  if (!rt) return false;
  const comp = rt.computers.get(id);
  if (!comp) return false;
  if (!(await mayControl(ctx))) return false;
  if (rt.busy) return false;
  rt.busy = true;
  try {
    const done = await comp.send(cmd, cfg(ctx).fadeMs);
    await ctx.log('info', `${comp.view.name}: ${done} (${who})`);
    return true;
  } catch (e) {
    await ctx.notify(e instanceof CommandError ? e.message : `Not sent: ${(e as Error).message}`, 'error');
    return false;
  } finally {
    if (rt) rt.busy = false;
    await draw(ctx);
  }
}

/** FTB, overlays and outputs: the first press arms, a second press within CONFIRM_MS sends. */
async function pressArming(ctx: C, id: string, who: string): Promise<void> {
  if (!rt) return;
  const comp = current(ctx);
  const s = comp?.view.state;
  if (!comp || !live(comp.view) || !s) return;
  if (!(await mayControl(ctx))) return;
  const cmd = armedCommand(id, s);
  if (!cmd) return;
  const a = rt.armed;
  if (a && a.id === id && a.computer === comp.view.id && JSON.stringify(a.cmd) === JSON.stringify(cmd)) {
    disarm();
    await send(ctx, comp.view.id, cmd, who);
    return;
  }
  disarm();
  const r = rt;
  r.armed = {
    id,
    computer: comp.view.id,
    cmd,
    what: describe(cmd, s),
    timer: setTimeout(() => {
      if (rt !== r || r.armed?.id !== id) return;
      r.armed = null;
      quiet(draw(ctx));
    }, CONFIRM_MS)
  };
  await draw(ctx); // the key and the screen say "press again"; nothing is sent yet
}

/** A command from a UI. The web view asks in a dialog before sending; the panel arms the same keys do. */
function commandOf(m: any, s: VmixState): Command | null {
  switch (m?.action) {
    case 'preview':
      return typeof m.input === 'string' && s.inputs.some((i) => i.key === m.input) ? { action: 'preview', input: m.input } : null;
    case 'cut':
    case 'fade':
    case 'ftb':
      return { action: m.action };
    case 'overlay':
      return Number.isInteger(m.n) && m.n >= 1 && m.n <= 4 ? { action: 'overlay', n: m.n, on: !!m.on } : null;
    case 'output':
      return OUTPUTS.includes(m.what) ? { action: 'output', what: m.what, on: !!m.on } : null;
    case 'mute':
      return typeof m.target === 'string' ? { action: 'mute', target: m.target, muted: !!m.muted } : null;
  }
  return null;
}

export default defineModule<State, Config>({
  // The panel UI fills a taller screen too (1824×1080 on a 16:9 one). Controllers before 0.22.0 ignore it.
  fullPanel: true,
  holdMs: HOLD_MS,
  // Every key of a larger deck: more inputs per page. Older controllers ignore this and send 15 keys.
  fullDeck: true,

  // The deck changed size: an armed key may have moved and the pages changed.
  async deck(ctx) {
    if (!rt) return;
    disarm();
    await ctx.state.patch({ inputPage: 0 });
    rt.lastFaces = '';
    await ctx.keys.clear();
    await draw(ctx);
  },

  async start(ctx) {
    if (rt) for (const s of rt.computers.values()) s.stop();
    rt = { computers: new Map(), view: 'inputs', armed: null, busy: false, drawTimer: null, lastFaces: '', lastStatus: '' };
    await ctx.state.init({ computer: '', inputPage: 0 });
    await ctx.strip.set([
      { id: 'inputs', label: 'Inputs', icon: 'assets/inputs.svg' },
      { id: 'outputs', label: 'Outputs', icon: 'assets/outputs.svg' },
      { id: 'audio', label: 'Audio', icon: 'assets/audio.svg' },
      { id: 'setup', label: 'Setup', icon: 'assets/setup.svg' }
    ]);
    sync(ctx); // reads only: nothing is sent on start, whatever the reason
    const first = cfg(ctx).computers[0];
    if (!rt.computers.has(ctx.state.value.computer) && first) await ctx.state.patch({ computer: first.id });
    await reportStatus(ctx);
    await draw(ctx);
  },

  stop() {
    if (!rt) return;
    if (rt.drawTimer) clearTimeout(rt.drawTimer);
    disarm();
    for (const s of rt.computers.values()) s.stop();
    rt = null;
  },

  async keysOwned(ctx, owned) {
    if (!rt) return;
    if (!owned) disarm();
    rt.lastFaces = '';
    if (owned) await draw(ctx);
  },

  async key(ctx, { index, action }) {
    if (action !== 'down' || !rt) return;
    const L = layout(grid(ctx));
    if (L.inputs.includes(index)) {
      const n = current(ctx)?.view.state?.inputs.length ?? 0;
      const { pages } = paging(n, L.inputs.length);
      if (index === L.inputs.at(-1) && pages > 1) {
        disarm();
        return setPage(ctx, (page(ctx) + 1) % pages);
      }
      const i = inputOnKey(ctx, index);
      const comp = current(ctx);
      if (i && comp && live(comp.view)) {
        disarm();
        await send(ctx, comp.view.id, { action: 'preview', input: i.key }, 'the panel keys');
      }
      return;
    }
    if (index === L.ftb) return pressArming(ctx, 'ftb', 'the panel keys');
    const ov = L.overlays.indexOf(index);
    if (ov >= 0) return pressArming(ctx, `ov${ov + 1}`, 'the panel keys');
    if (index === L.rec) return setView(ctx, 'outputs');
    if (index === L.fade) {
      disarm();
      const comp = current(ctx);
      if (comp && live(comp.view)) await send(ctx, comp.view.id, { action: 'fade' }, 'the panel keys');
    }
  },

  async hold(ctx, index) {
    if (!rt || index !== layout(grid(ctx)).cut) return;
    disarm();
    const comp = current(ctx);
    if (comp && live(comp.view)) await send(ctx, comp.view.id, { action: 'cut' }, 'the panel keys');
  },

  async strip(ctx, id) {
    await setView(ctx, id);
  },

  async client(ctx, { clientId, action }) {
    if (action === 'connect') await draw(ctx, clientId);
  },

  async ui(ctx, { message: m, clientId }) {
    if (!rt || typeof m !== 'object' || m === null) return;
    switch (m.type) {
      case 'hello':
        return draw(ctx, clientId);
      case 'view':
        return setView(ctx, m.view);
      case 'select':
        return selectComputer(ctx, m.id);
      case 'page':
        disarm();
        return setPage(ctx, m.page);
      case 'arm':
        // Panel buttons for FTB, overlays and outputs: the same two presses as the keys.
        if (typeof m.id === 'string') await pressArming(ctx, m.id, 'the panel');
        return;
      case 'control': {
        // Preview, CUT, FADE and mutes from the panel; anything from the web view after its dialog.
        const comp = typeof m.id === 'string' ? rt.computers.get(m.id) : current(ctx);
        const s = comp?.view.state;
        if (!comp || !s) return;
        const cmd = commandOf(m, s);
        if (!cmd) return;
        disarm();
        await send(ctx, comp.view.id, cmd, m.from === 'web' ? 'the web view' : 'the panel');
        return;
      }
      case 'add':
        return addComputer(ctx, m);
      case 'edit':
        return editComputer(ctx, m);
      case 'remove':
        return removeComputer(ctx, m.id);
      case 'allow':
        return setAllow(ctx, m.on);
      case 'fade':
        return setNumber(ctx, 'fadeMs', m.ms);
      case 'read':
        return setNumber(ctx, 'readMs', m.ms);
      case 'reconnect':
        for (const s of rt.computers.values()) {
          s.stop();
          s.start();
        }
        return;
    }
  }
});

