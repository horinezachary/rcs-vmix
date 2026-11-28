# vMix

A [Rack Control Surface](https://github.horinetech.com/rcs-releases/) module for vMix. It puts vMix's
inputs on the Stream Deck with vMix's own tally: press one to put it on preview, then FADE or hold CUT.
The screen shows every input with its tally and clip time, what each output is doing (recording, streaming,
external, MultiCorder, the four overlays, fade to black) and the audio meters, for up to four vMix computers.

- **Inputs**: a tile per input with its number, type and title. Red is on program, green on preview, as vMix
  counts tally (inputs shown as layers inside another input and overlays count too). Clips show a progress bar
  and the time left; a muted input says MUTE. Tap to put an input on preview. FTB, CUT and FADE in the header.
- **Outputs**: recording (with its running time), streaming (each stream channel vMix reports), external
  output, MultiCorder, overlays 1-4 with the input on each, and fade to black, each with Start/Stop or On/Off.
- **Audio**: master, buses A-G and every input with audio: levels, volume, the buses it feeds, and a mute
  button.
- **Setup**: the vMix computers (address, TCP port, a name in the web view), Allow controls, the FADE time and
  how often everything is read.

On a taller touchscreen (1920×1080) Inputs shows up to eight rows of inputs, as many as the show needs, with
the outputs and overlays under them. The 1920×440 bar is unchanged.

The web view has the same pages. The Inputs page is a full table with clip times and audio, and a Preview
button on each input. FADE, CUT, fade to black and every Start, Stop, On and Off ask first there.

## Stream Deck

| Key | Does |
| --- | --- |
| 1-9 | Inputs, by number. Press: to preview. Red on program, green on preview. With more than 9 inputs key 9 pages, 8 inputs a page |
| 10 | Fade to black. Press twice (the first press arms it: PRESS AGAIN, for 3 seconds) |
| 11, 12 | Overlays 1 and 2. Off: two presses put the preview input on. On: two presses take it off |
| 13 | Recording and streaming: the recording time, STREAMING. Press for the Outputs view |
| 14 | CUT: hold for 0.7 s |
| 15 | FADE, with the FADE time from Setup |

On a larger deck (an XL, 8×4, or a Stream Deck + XL, 9×4) inputs fill every row but the bottom one. The
bottom row is fade to black, overlays 1-4, the recording key, CUT and FADE (a + XL has one more input there).
An XL shows 24 inputs a page. This needs controller 0.21.0 or later; older controllers show the 15-key layout.

With Allow controls off every key still shows vMix's state, and FADE says VIEW ONLY.

## vMix is the source of truth

Everything shown is read from vMix and kept only in memory. State holds which computer the panel shows and
the input page; config holds the computer list, the Allow controls switch (off by default), the FADE time and
the read interval, so named saves carry exactly those. vMix's TCP API has no login, so the module keeps no
secrets. Starting, restoring a save, resuming after a power cut and reconnecting only read. A vMix function
goes out only when someone presses a key or taps a button, and only with Allow controls on.

## What it reads and sends

vMix's TCP API, port 8099 (on whenever vMix runs; vMix Settings › Web Controller). One connection per computer.

| | Requests |
| --- | --- |
| On connect | `SUBSCRIBE TALLY`, `SUBSCRIBE ACTS` (vMix then pushes tally and changes) |
| Every second (Setup: 0.25 to 5 s) | `XML`: the whole API document |
| After a change vMix pushes | `XML` again, so keys follow within a moment |
| Input key, Preview | `FUNCTION PreviewInput Input=<input key>` |
| FADE / CUT | `FUNCTION Fade Duration=<ms>` (no Duration with 0) / `FUNCTION Cut` |
| Fade to black | `FUNCTION FadeToBlack` |
| Overlay on / off | `FUNCTION OverlayInput<n>In Input=<preview input>` / `FUNCTION OverlayInput<n>Out` |
| Outputs | `StartRecording`, `StopRecording`, `StartStreaming`, `StopStreaming` (all streams), `StartExternal`, `StopExternal`, `StartMultiCorder`, `StopMultiCorder` |
| Mutes | `AudioOn`/`AudioOff Input=<key>`, `MasterAudioOn`/`Off`, `BusXAudioOn`/`Off Value=<A-G>` |

Inputs are named by vMix's input key, which stays the same when inputs are added or moved. Reading the
whole document many times a second loads vMix on a large show (Companion reads it every 250 ms by default);
this module reads it once a second and leans on the pushed tally and changes instead. Slow it down in Setup
if vMix gets busy.

Not in the API, so not in the module: pictures of the inputs. **Commands have only been tried against the
simulator.** Ask before pointing a development build with Allow controls on at a show computer. Anyone on
the network can already control vMix through port 8099; the module adds nothing to that.

## Develop

Node.js 22 or later, and a checkout of the main `rack-control-surface` repo, which holds the SDK until it is
published to npm.

```sh
# next to this folder: git clone …/rack-control-surface && cd rack-control-surface && npm install && npm run build
npm install            # links the SDK from ../rack-control-surface when it is there
npm run link-sdk -- C:\src\rack-control-surface    # or point at a checkout somewhere else (or set RCS_REPO)
npm test               # XML, client and module tests against the simulator and the SDK's fake controller
npm run sim            # a simulated vMix: TCP API on 127.0.0.1:8099, web API on :8088, 12 inputs
npm run dev            # the rack simulator at http://127.0.0.1:5173/sim, web view at http://127.0.0.1:5174
```

Add `127.0.0.1` in the module's Setup and turn on Allow controls. The simulator's web API stands for another
operator: `curl 'http://127.0.0.1:8088/api?Function=Cut'`, `'…/api?Function=PreviewInput&Input=4'`,
`'…/api?Function=StartRecording'`. `curl 'http://127.0.0.1:8088/sim/inputs?n=40'` makes a larger show,
`'…/sim/silent?on=1'` stops it answering and `'…/sim/drop'` drops every client. `npm run sim -- --inputs 40`
starts with 40.

## Releasing

Every merge to `master` (the default branch) is a release (`.github/workflows/release.yml`), versioned from the
PR title: `feat:` is a minor bump, `!:` or `BREAKING CHANGE` a major one, anything else a patch;
`[skip release]` skips it. The workflow tests, stamps the version into `module.json`, packs, signs and
publishes `vmix-<version>.zip` and its `.sig` as a GitHub release here, where units find it through the module
index in [horinezachary/rcs-releases](https://github.com/horinezachary/rcs-releases).

It needs two Actions secrets:

- `RCS_SIGNING_KEY`: the module's private signing key, made with
  `node node_modules/@rcs/module-sdk/dist/pack-cli.js keygen`. Its public key is this module's entry in
  `index.json` in rcs-releases.
- `RCS_SOURCE_TOKEN`: a fine-grained token with Contents read-only on `rack-control-surface`, so the
  workflows can link the SDK from it. CI uses the tag in `package.json` `rcs.sdkRef`.

## Icon

`assets/icon.svg` is a plain glyph (preview and program monitors over a T-bar), not the vMix logo, which is a
wordmark and turns to noise at icon size. vMix is a trademark of StudioCoast Pty Ltd. This module is not made or
endorsed by StudioCoast.

## Layout

| Path | What |
| --- | --- |
| `src/index.ts` | The module backend: keys, arming, views, config and the messages its UIs send |
| `src/computer.ts` | One vMix computer: connects, subscribes, reads, works out tally, turns commands into functions |
| `src/vmix/tcp.ts` | The TCP API connection: requests, answers and the XML framing |
| `src/vmix/model.ts`, `src/vmix/xml.ts` | The API document and a small XML reader |
| `src/sim/vmix.ts`, `src/sim-cli.ts` | The simulated vMix |
| `ui/index.html` | The panel UI: Inputs, Outputs, Audio, Setup |
| `web/index.html` | The web view's pages |
| `scripts/link-sdk.mjs` | Links `@rcs/*` from a main repo checkout |
