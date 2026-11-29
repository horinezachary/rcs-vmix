// The XML reader, the document model, and the TCP client against the simulator.
import { createServer, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { Computer, toFunction } from '../src/computer.js';
import { SimVmix } from '../src/sim/vmix.js';
import { parseState, parseTally, tallyFromState } from '../src/vmix/model.js';
import { Connection, functionLine } from '../src/vmix/tcp.js';
import { parseXml, XmlError } from '../src/vmix/xml.js';

let sim: SimVmix | null = null;
const closers: (() => void)[] = [];
afterEach(async () => {
  for (const c of closers.splice(0)) c();
  await sim?.close();
  sim = null;
});

async function until(check: () => boolean, ms = 3000): Promise<void> {
  const end = performance.now() + ms;
  while (!check()) {
    if (performance.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('xml', () => {
  it('reads elements, attributes, text and entities', () => {
    const n = parseXml('<?xml version="1.0"?>\n<a x="1 &amp; 2" y=\'q\'><!-- c --><b>caf&#233; &lt;3&gt;</b><c/><b k="v"/></a>');
    expect(n.name).toBe('a');
    expect(n.attrs).toEqual({ x: '1 & 2', y: 'q' });
    expect(n.children.map((c) => c.name)).toEqual(['b', 'c', 'b']);
    expect(n.children[0]!.text).toBe('café <3>');
    expect(n.children[2]!.attrs.k).toBe('v');
  });

  it('refuses broken documents', () => {
    for (const bad of ['<a><b></a>', '<a>', 'text', '<a></a><b/>', '']) expect(() => parseXml(bad), bad).toThrow(XmlError);
  });
});

describe('model', () => {
  it('reads the simulated document', () => {
    const s = parseState(new SimVmix().xml());
    expect(s.version).toBe('27.0.0.49');
    expect(s.edition).toBe('4K');
    expect(s.inputs).toHaveLength(12);
    expect(s.inputs[0]).toMatchObject({ number: 1, type: 'Capture', title: 'Camera 1 - Wide' });
    expect(s.inputs[0]!.audio).toMatchObject({ muted: false, volume: 100, buses: ['M', 'A'] });
    expect(s.inputs[2]!.audio).toBeNull();
    expect(s.inputs[4]).toMatchObject({ type: 'Video', state: 'Running', duration: 90000, loop: true });
    expect(s.inputs[10]!.layers).toHaveLength(2);
    expect(s.overlays).toHaveLength(4);
    expect(s.overlays[0]).toEqual({ number: 1, input: 8, preview: false });
    expect(s).toMatchObject({ preview: 2, active: 1, fadeToBlack: false, recording: false, streaming: false, streams: [false, false, false] });
    expect(s.buses.map((b) => b.name)).toEqual(['Master', 'A', 'B']);
    expect(s.buses[2]!.muted).toBe(true);
  });

  it('works out tally like vMix, layers and overlays included', () => {
    const v = new SimVmix();
    v.preview = 11; // the two-box shows inputs 2 and 10 as layers
    const s = parseState(v.xml());
    const t = tallyFromState(s);
    expect(t[0]).toBe('program');
    expect(t[7]).toBe('program'); // overlay 1 on air
    expect(t[10]).toBe('preview');
    expect(t[1]).toBe('preview');
    expect(t[9]).toBe('preview');
    expect(t.map((x) => (x === 'program' ? '1' : x === 'preview' ? '2' : '0')).join('')).toBe(v.tally());
    expect(parseTally('0120')).toEqual(['off', 'program', 'preview', 'off']);
  });

  it('reads older documents with a single streaming flag and no recording time', () => {
    const s = parseState('<vmix><version>23.0.0.31</version><edition>HD</edition><inputs/><overlays><overlay number="1"/></overlays><preview>1</preview><active>1</active><fadeToBlack>False</fadeToBlack><recording>True</recording><streaming>True</streaming><external>False</external><audio><master volume="100" muted="False" meterF1="0" meterF2="0"/></audio></vmix>');
    expect(s).toMatchObject({ recording: true, recordingSeconds: 0, streaming: true, streams: [] });
  });
});

describe('functions', () => {
  it('turns commands into vMix functions', () => {
    const s = parseState(new SimVmix().xml());
    const key = s.inputs[3]!.key;
    expect(toFunction({ action: 'preview', input: key }, s, 500)).toEqual({ name: 'PreviewInput', params: { Input: key } });
    expect(toFunction({ action: 'fade' }, s, 800)).toEqual({ name: 'Fade', params: { Duration: 800 } });
    expect(toFunction({ action: 'fade' }, s, 0)).toEqual({ name: 'Fade', params: {} });
    expect(toFunction({ action: 'overlay', n: 2, on: true }, s, 0)).toEqual({ name: 'OverlayInput2In', params: { Input: s.inputs[1]!.key } });
    expect(toFunction({ action: 'overlay', n: 1, on: false }, s, 0).name).toBe('OverlayInput1Out');
    expect(toFunction({ action: 'output', what: 'streaming', on: false }, s, 0).name).toBe('StopStreaming');
    expect(toFunction({ action: 'mute', target: 'master', muted: true }, s, 0).name).toBe('MasterAudioOff');
    expect(toFunction({ action: 'mute', target: 'B', muted: false }, s, 0)).toEqual({ name: 'BusXAudioOn', params: { Value: 'B' } });
    expect(functionLine('PreviewInput', { Input: 'a b&c' })).toBe('FUNCTION PreviewInput Input=a%20b%26c');
    expect(() => functionLine('Cut\r\nFUNCTION Fade')).toThrow();
  });
});

describe('tcp', () => {
  it('reads the document, tally and pushes, and runs functions', async () => {
    sim = new SimVmix();
    const { tcp } = await sim.listen(0, null);
    const c = new Connection('127.0.0.1', tcp);
    closers.push(() => c.close());
    const tallies: string[] = [];
    const acts: string[][] = [];
    c.on('tally', (t) => tallies.push(t));
    c.on('acts', (a) => acts.push(a));
    c.connect();
    await until(() => c.open && c.version !== '');
    expect(c.version).toBe('27.0.0.49');
    expect(parseState(await c.xml()).inputs).toHaveLength(12);
    expect(await c.tally()).toBe(sim.tally());
    c.subscribe('TALLY');
    c.subscribe('ACTS');
    await until(() => tallies.length > 0);
    await c.run('PreviewInput', { Input: 4 });
    await until(() => acts.some((a) => a[0] === 'InputPreview' && a[1] === '4' && a[2] === '1'));
    await until(() => tallies.at(-1)![3] === '2');
    await expect(c.run('NoSuchFunction')).rejects.toThrow(/not found/);
    expect(sim.commands.map((x) => x.fn)).toEqual(['PreviewInput', 'NoSuchFunction']);
  });

  it('reads an XML answer split across packets and joined to the next line', async () => {
    const doc = Buffer.from(new SimVmix().xml().replace('Camera 1 - Wide', 'Caméra 1 – Wide') + '\r\n', 'utf8');
    const srv = createServer((s: Socket) => {
      s.write('VERSION OK 27.0.0.1\r\n');
      s.on('data', () => {
        const all = Buffer.concat([Buffer.from(`XML ${doc.length}\r\n`), doc, Buffer.from('TALLY OK 12\r\n')]);
        let at = 0;
        const step = () => {
          if (at >= all.length) return;
          s.write(all.subarray(at, at + 333));
          at += 333;
          setTimeout(step, 1);
        };
        step();
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    closers.push(() => srv.close());
    const c = new Connection('127.0.0.1', (srv.address() as AddressInfo).port);
    closers.push(() => c.close());
    const tallies: string[] = [];
    c.on('tally', (t) => tallies.push(t));
    c.connect();
    await until(() => c.open);
    const s = parseState(await c.xml());
    expect(s.inputs[0]!.title).toBe('Caméra 1 – Wide');
    await until(() => tallies.length === 1);
    expect(tallies).toEqual(['12']);
  });

  it('times out a silent vMix and reconnects when it comes back', async () => {
    sim = new SimVmix();
    const { tcp } = await sim.listen(0, null);
    const comp = new Computer({ id: 'a', host: '127.0.0.1', port: tcp, label: 'Main' }, 50, 300);
    closers.push(() => comp.stop());
    comp.start();
    await until(() => comp.view.read);
    expect(comp.view).toMatchObject({ reachable: true, name: 'Main' });
    sim.silent = true;
    await until(() => !comp.view.reachable, 3000);
    expect(comp.view.lastError).toMatch(/Lost vMix/);
    sim.silent = false;
    await until(() => comp.view.read, 5000);
    expect(sim.commands).toEqual([]);
  });
});
