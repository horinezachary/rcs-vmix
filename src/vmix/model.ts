// What the module knows about one vMix computer, read from its API document (the XML that the TCP API's
// XML command and the web API's /api both return). Everything here is read from vMix and kept in memory
// only; none of it is saved.

import { child, children, parseXml, type XmlNode } from './xml.js';

export type Tally = 'off' | 'program' | 'preview';

export interface Input {
  /** vMix's own id for the input, stable while inputs are added, removed and moved. */
  key: string;
  number: number;
  type: string;
  title: string;
  shortTitle: string;
  /** Running, Paused or Completed (clips); "Running" for live sources. */
  state: string;
  /** Clip position and length in milliseconds (0 for live sources). */
  position: number;
  duration: number;
  loop: boolean;
  /** Audio, when the input has any. */
  audio: InputAudio | null;
  /** Keys of the inputs shown as layers inside this one (multiview layers, virtual sets). */
  layers: string[];
}

export interface InputAudio {
  muted: boolean;
  /** 0-100, vMix's fader scale. */
  volume: number;
  /** Peak levels, 0-1 linear, left and right. */
  meterF1: number;
  meterF2: number;
  /** Buses this input feeds: M for master, A-G. */
  buses: string[];
  solo: boolean;
}

export interface Overlay {
  number: number;
  /** Input number on the overlay, or null when the overlay is off. */
  input: number | null;
  /** True when the overlay is on preview only (not on air). */
  preview: boolean;
}

export interface Bus {
  /** master, A-G */
  id: string;
  name: string;
  volume: number;
  muted: boolean;
  meterF1: number;
  meterF2: number;
  solo: boolean;
}

export interface Transition {
  number: number;
  effect: string;
  duration: number;
}

export interface VmixState {
  version: string;
  edition: string;
  /** The open preset (show file) path, if any. */
  preset: string;
  inputs: Input[];
  /** Overlays 1-4 (stinger channels 5+ are left out). */
  overlays: Overlay[];
  /** Input numbers on preview and program (0 when none). */
  preview: number;
  active: number;
  fadeToBlack: boolean;
  transitions: Transition[];
  recording: boolean;
  /** Seconds since the recording started, when vMix reports it. */
  recordingSeconds: number;
  streaming: boolean;
  /** Each stream channel vMix reports (newer versions report up to 5); empty on versions that report one flag. */
  streams: boolean[];
  external: boolean;
  multiCorder: boolean;
  playList: boolean;
  fullscreen: boolean;
  buses: Bus[];
}

const bool = (s: string | undefined): boolean => (s ?? '').trim().toLowerCase() === 'true';
const num = (s: string | undefined, d = 0): number => {
  const n = parseFloat(s ?? '');
  return Number.isFinite(n) ? n : d;
};
const int = (s: string | undefined, d = 0): number => {
  const n = parseInt(s ?? '', 10);
  return Number.isFinite(n) ? n : d;
};

const BUS_NAMES: Record<string, string> = { master: 'Master', busA: 'A', busB: 'B', busC: 'C', busD: 'D', busE: 'E', busF: 'F', busG: 'G' };

function parseInput(n: XmlNode): Input {
  const a = n.attrs;
  // Audio attributes only appear on inputs that carry audio.
  const audio: InputAudio | null =
    a.muted !== undefined || a.volume !== undefined
      ? {
          muted: bool(a.muted),
          volume: num(a.volume, 100),
          meterF1: num(a.meterF1),
          meterF2: num(a.meterF2),
          buses: (a.audiobusses ?? '').split(',').map((s) => s.trim()).filter(Boolean),
          solo: bool(a.solo)
        }
      : null;
  return {
    key: a.key ?? '',
    number: int(a.number),
    type: a.type ?? '',
    title: a.title ?? n.text.trim(),
    shortTitle: a.shortTitle ?? a.title ?? '',
    state: a.state ?? '',
    position: num(a.position),
    duration: num(a.duration),
    loop: bool(a.loop),
    audio,
    layers: children(n, 'overlay')
      .map((o) => o.attrs.key ?? '')
      .filter(Boolean)
  };
}

/** Reads the vMix API document. Throws when it is not one. */
export function parseState(xml: string): VmixState {
  const root = parseXml(xml);
  if (root.name !== 'vmix') throw new Error(`not a vMix document (<${root.name}>)`);
  const text = (name: string) => child(root, name)?.text.trim() ?? '';
  const rec = child(root, 'recording');
  const str = child(root, 'streaming');
  const streams: boolean[] = [];
  for (let c = 1; c <= 5; c++) {
    const v = str?.attrs[`channel${c}`];
    if (v !== undefined) streams.push(bool(v));
  }
  const audio = child(root, 'audio');
  return {
    version: text('version'),
    edition: text('edition'),
    preset: text('preset'),
    inputs: children(child(root, 'inputs'), 'input').map(parseInput),
    overlays: children(child(root, 'overlays'), 'overlay')
      .map((o) => {
        const t = o.text.trim();
        return { number: int(o.attrs.number), input: t ? int(t) : null, preview: bool(o.attrs.preview) };
      })
      .filter((o) => o.number >= 1 && o.number <= 4),
    preview: int(text('preview')),
    active: int(text('active')),
    fadeToBlack: bool(text('fadeToBlack')),
    transitions: children(child(root, 'transitions'), 'transition').map((t) => ({ number: int(t.attrs.number), effect: t.attrs.effect ?? '', duration: int(t.attrs.duration) })),
    recording: bool(rec?.text),
    recordingSeconds: int(rec?.attrs.duration),
    streaming: bool(str?.text) || streams.some(Boolean),
    streams,
    external: bool(text('external')),
    multiCorder: bool(text('multiCorder')),
    playList: bool(text('playList')),
    fullscreen: bool(text('fullscreen')),
    buses: (audio?.children ?? []).map((b) => ({
      id: b.name === 'master' ? 'master' : b.name.replace(/^bus/, ''),
      name: BUS_NAMES[b.name] ?? b.name,
      volume: num(b.attrs.volume, 100),
      muted: bool(b.attrs.muted),
      meterF1: num(b.attrs.meterF1),
      meterF2: num(b.attrs.meterF2),
      solo: bool(b.attrs.solo)
    }))
  };
}

/**
 * Tally per input number, worked out from the document: program is the active input, every input shown
 * inside it as a layer (and so on down), and overlays on air; preview the same for the preview input and
 * overlays on preview. vMix's own TALLY answer says the same thing and is used when it is fresher.
 */
export function tallyFromState(s: VmixState): Tally[] {
  const byKey = new Map(s.inputs.map((i) => [i.key, i]));
  const byNum = new Map(s.inputs.map((i) => [i.number, i]));
  const out: Tally[] = s.inputs.map(() => 'off');
  const mark = (n: number, t: Tally, seen = new Set<number>()) => {
    const i = byNum.get(n);
    if (!i || seen.has(n)) return;
    seen.add(n);
    const at = s.inputs.indexOf(i);
    if (t === 'program' || out[at] === 'off') out[at] = t;
    for (const k of i.layers) {
      const l = byKey.get(k);
      if (l) mark(l.number, t, seen);
    }
  };
  mark(s.preview, 'preview');
  for (const o of s.overlays) if (o.input !== null && o.preview) mark(o.input, 'preview');
  mark(s.active, 'program');
  for (const o of s.overlays) if (o.input !== null && !o.preview) mark(o.input, 'program');
  return out;
}

/** "0121": one digit per input in number order (0 off, 1 program, 2 preview), as TALLY OK answers. */
export function parseTally(digits: string): Tally[] {
  return [...digits.trim()].map((c) => (c === '1' ? 'program' : c === '2' ? 'preview' : 'off'));
}

/** Peak level as dBFS for meters; silence is -Infinity. */
export function dbfs(level: number): number {
  return level > 0 ? 20 * Math.log10(level) : -Infinity;
}
