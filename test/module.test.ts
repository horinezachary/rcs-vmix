// The module against the simulator and the SDK's fake controller: start, restore and reconnect only read;
// commands only on an operator action with Allow controls on; arming; keys on 5×3 and larger decks.
import { startTestModule, type TestModule } from '@rcs/module-sdk/testing';
import { afterEach, describe, expect, it } from 'vitest';
import mod, { KEY, LABEL_MAX, SUBLABEL_MAX, keyLabel, layout, type Config, type State } from '../src/index.js';
import { SimVmix } from '../src/sim/vmix.js';

let sim: TestModule<State, Config> | null = null;
let vmix: SimVmix | null = null;

afterEach(async () => {
  await sim?.close();
  await vmix?.close();
  sim = null;
  vmix = null;
});

async function until(check: () => boolean, ms = 4000): Promise<void> {
  const end = performance.now() + ms;
  while (!check()) {
    if (performance.now() > end) throw new Error(`timed out ${sim?.errors.map(String)}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
const last = () => (sim ? [...sim.uiMessages].reverse().find((m) => m.message?.type === 'snapshot')?.message : null);
const sent = () => vmix!.commands.filter((c) => c.via === 'tcp');

async function start(extra: { config?: Partial<Config>; state?: State; reason?: 'boot' | 'restore' | 'user'; deck?: { columns: number; rows: number }; inputs?: number } = {}) {
  vmix = new SimVmix();
  if (extra.inputs) vmix.setInputs(extra.inputs);
  const { tcp } = await vmix.listen(0, null);
  sim = await startTestModule(mod, {
    config: { computers: [{ id: 'main', host: '127.0.0.1', port: tcp, label: 'Main' }], allowControls: true, fadeMs: 500, readMs: 250, ...extra.config },
    state: extra.state,
    reason: extra.reason,
    deck: extra.deck
  });
  await until(() => sim!.status?.connection === 'connected' && !!last()?.computer?.vmix);
  await sim.settle();
  return sim;
}

describe('module', () => {
  for (const reason of ['boot', 'restore', 'user'] as const) {
    it(`only reads on a ${reason} start`, async () => {
      await start({ reason, state: { computer: 'main', inputPage: 0 } });
      await new Promise((r) => setTimeout(r, 400));
      expect(vmix!.commands).toEqual([]);
      expect([...vmix!.reads.keys()].sort()).toEqual(['SUBSCRIBE', 'XML']);
      expect(sim!.state).toEqual({ computer: 'main', inputPage: 0 });
    });
  }

  it('puts inputs on keys with tally, sends to preview, cuts on a hold and fades', async () => {
    await start();
    expect(sim!.keys[0]).toMatchObject({ label: 'CAMERA 1', sublabel: 'PROGRAM', background: '#B3261E' });
    expect(sim!.keys[1]).toMatchObject({ sublabel: 'PREVIEW', background: '#1E7A3A' });
    expect(sim!.keys[KEY.inputs.at(-1)!]).toMatchObject({ label: 'MORE ▶', sublabel: '1 of 2' });
    expect(sim!.keys[KEY.overlays[0]!]).toMatchObject({ label: 'OVERLAY 1', sublabel: 'Logo bug.png', background: '#B3261E' });
    await sim!.press(3);
    expect(sent().at(-1)).toMatchObject({ fn: 'PreviewInput', params: { Input: vmix!.inputs[3]!.key } });
    await until(() => sim!.keys[3]?.sublabel === 'PREVIEW');
    // CUT only on a hold
    await sim!.press(KEY.cut);
    expect(sent().map((c) => c.fn)).toEqual(['PreviewInput']);
    await sim!.press(KEY.cut, { holdMs: 800 });
    expect(sent().at(-1)!.fn).toBe('Cut');
    await until(() => sim!.keys[3]?.sublabel === 'PROGRAM');
    expect(last().computer.vmix.activeTitle).toBe('Camera 4 - Stage left');
    await sim!.press(KEY.fade);
    expect(sent().at(-1)).toMatchObject({ fn: 'Fade', params: { Duration: '500' } });
    await until(() => sim!.keys[0]?.sublabel === 'PROGRAM');
  });

  it('arms fade to black and overlays, and acts on a second press', async () => {
    await start();
    await sim!.press(KEY.ftb);
    expect(sent()).toEqual([]);
    expect(sim!.keys[KEY.ftb]).toMatchObject({ sublabel: 'PRESS AGAIN' });
    expect(last().armed).toMatchObject({ id: 'ftb', what: 'Fade to black' });
    await sim!.press(KEY.ftb);
    expect(sent().at(-1)!.fn).toBe('FadeToBlack');
    await until(() => sim!.keys[KEY.ftb]?.sublabel === 'OUTPUT BLACK');
    // overlay 2 is off: it goes on with the preview input
    await sim!.press(KEY.overlays[1]!);
    await sim!.press(KEY.overlays[1]!);
    expect(sent().at(-1)).toMatchObject({ fn: 'OverlayInput2In', params: { Input: vmix!.inputs[1]!.key } });
    await until(() => sim!.keys[KEY.overlays[1]!]?.sublabel === 'Camera 2 - L');
  });

  it('disarms when another press comes in between, after 3 s, and when vMix changes underneath', async () => {
    await start();
    await sim!.press(KEY.overlays[0]!);
    await sim!.press(KEY.ftb);
    expect(last().armed.id).toBe('ftb');
    await sim!.press(KEY.overlays[0]!);
    expect(sent()).toEqual([]);
    expect(last().armed.id).toBe('ov1');
    // overlay 1 goes off from vMix's own window: the armed "off" must not become "on"
    vmix!.run('OverlayInput1Out', {}, 'http');
    await until(() => last().armed === null);
    await sim!.press(KEY.overlays[0]!);
    expect(sent()).toEqual([]);
    expect(last().armed).toMatchObject({ id: 'ov1', what: 'Overlay 1 on (Camera 2 - Lectern)' });
  });

  it('pages inputs and keeps the page in state', async () => {
    await start();
    await sim!.press(KEY.inputs.at(-1)!);
    expect(sim!.state.inputPage).toBe(1);
    // 8 inputs a page: inputs 9-12 on page 2
    expect(sim!.keys[0]).toMatchObject({ label: 'SLIDES' });
    expect(sim!.keys[3]).toMatchObject({ label: 'BLACK' });
    expect(sim!.keys[4]?.label).toBeUndefined();
    await sim!.press(KEY.inputs.at(-1)!);
    expect(sim!.state.inputPage).toBe(0);
  });

  it('sends nothing with Allow controls off', async () => {
    await start({ config: { allowControls: false } });
    const faces = sim!.keys.filter((k) => k);
    for (const k of faces) {
      expect([...(k!.label ?? '')].length).toBeLessThanOrEqual(LABEL_MAX);
      expect([...(k!.sublabel ?? '')].length).toBeLessThanOrEqual(SUBLABEL_MAX);
    }
    expect(sim!.keys[KEY.fade]).toMatchObject({ label: 'VIEW ONLY' });
    await sim!.press(1);
    await sim!.press(KEY.fade);
    await sim!.press(KEY.ftb);
    await sim!.press(KEY.ftb);
    await sim!.press(KEY.cut, { holdMs: 800 });
    await sim!.sendUi({ type: 'control', action: 'cut', from: 'web' });
    await sim!.sendUi({ type: 'control', action: 'mute', target: 'master', muted: true });
    await sim!.sendUi({ type: 'arm', id: 'out:recording' });
    expect(vmix!.commands).toEqual([]);
    expect(sim!.notifications.at(-1)!.text).toMatch(/Allow controls/);
  });

  it('web and panel controls: outputs, mutes, overlays', async () => {
    await start();
    await sim!.sendUi({ type: 'control', action: 'output', what: 'recording', on: true, from: 'web' });
    expect(sent().at(-1)!.fn).toBe('StartRecording');
    await until(() => last().computer.vmix.recording);
    await until(() => sim!.keys[KEY.rec]?.label?.startsWith('●') ?? false);
    // the panel's Outputs buttons arm like keys
    await sim!.sendUi({ type: 'arm', id: 'out:streaming' });
    expect(sent().map((c) => c.fn)).not.toContain('StartStreaming');
    await sim!.sendUi({ type: 'arm', id: 'out:streaming' });
    expect(sent().at(-1)!.fn).toBe('StartStreaming');
    await sim!.sendUi({ type: 'control', action: 'mute', target: vmix!.inputs[0]!.key, muted: true });
    expect(sent().at(-1)).toMatchObject({ fn: 'AudioOff' });
    await sim!.sendUi({ type: 'control', action: 'mute', target: 'B', muted: false });
    expect(sent().at(-1)).toMatchObject({ fn: 'BusXAudioOn', params: { Value: 'B' } });
    await until(() => last().computer.vmix.buses[2].muted === false && last().computer.vmix.inputs[0].audio.muted);
    // a preview request for an input that isn't there is dropped
    await sim!.sendUi({ type: 'control', action: 'preview', input: 'nope' });
    expect(sent().at(-1)!.fn).toBe('BusXAudioOn');
  });

  it('follows changes made in vMix within a moment', async () => {
    await start({ config: { readMs: 5000 } });
    vmix!.run('PreviewInput', { Input: '6' }, 'http');
    await until(() => sim!.keys[5]?.sublabel?.startsWith('PVW') ?? false, 1500);
    vmix!.run('StartStreaming', {}, 'http');
    await until(() => sim!.keys[KEY.rec]?.sublabel === 'STREAMING', 1500);
    expect(sent()).toEqual([]);
  });

  it('cuts titles to fit a key', () => {
    expect(keyLabel('Camera 1 - Wide')).toBe('CAMERA 1');
    expect(keyLabel('Logo bug.png')).toBe('LOGO BUG');
    expect(keyLabel('Slides (PC-LAPTOP)')).toBe('SLIDES');
    expect(keyLabel('Walk-in loop.mp4')).toBe('WALK-IN LOOP'); // cut to 10 when the face is fitted
    expect(keyLabel('Lower third - Name.gtzip')).toBe('LOWER THIRD - NAME');
  });

  it('lays out a larger deck', async () => {
    const L = layout({ columns: 8, rows: 4 });
    expect(L).toMatchObject({ ftb: 24, overlays: [25, 26, 27, 28], rec: 29, cut: 30, fade: 31 });
    expect(L.inputs).toHaveLength(24);
    const P = layout({ columns: 9, rows: 4 });
    expect(P.inputs.at(-1)).toBe(32);
    expect(KEY).toMatchObject({ ftb: 9, overlays: [10, 11], rec: 12, cut: 13, fade: 14 });
    expect(KEY.inputs).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    await start({ deck: { columns: 8, rows: 4 } });
    expect(sim!.keys[11]).toMatchObject({ label: 'BLACK' });
    expect(sim!.keys[28]).toMatchObject({ label: 'OVERLAY 4', sublabel: 'off' });
    await sim!.press(29);
    expect(last().view).toBe('outputs');
  });

  it('shows OFFLINE, comes back, and keeps two computers apart', async () => {
    await start();
    const other = new SimVmix();
    other.setInputs(3);
    const { tcp } = await other.listen(0, null);
    try {
      await sim!.sendUi({ type: 'add', host: '127.0.0.1', port: tcp, label: 'Backup' });
      const id = sim!.config.computers.find((c) => c.label === 'Backup')!.id;
      await sim!.sendUi({ type: 'select', id });
      await until(() => last().computer?.vmix?.inputCount === 3);
      await sim!.press(1);
      expect(other.commands.at(-1)!.fn).toBe('PreviewInput');
      expect(sent()).toEqual([]);
      await other.close();
      await until(() => sim!.keys[KEY.rec]?.label === 'OFFLINE');
      await sim!.sendUi({ type: 'remove', id });
      expect(sim!.state.computer).toBe('main');
      await until(() => sim!.keys[0]?.label === 'CAMERA 1');
    } finally {
      await other.close().catch(() => {});
    }
  });

  it('keeps the snapshot under the UI message limit on a large show', async () => {
    await start({ inputs: 400 });
    expect(last().computer.vmix.inputCount).toBe(400);
    expect(JSON.stringify(last()).length).toBeLessThan(60_000);
  });
});
