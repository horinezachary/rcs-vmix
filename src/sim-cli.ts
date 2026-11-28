#!/usr/bin/env node
// npm run sim -- [--port 8099] [--http 8088] [--host 127.0.0.1] [--inputs 12]
// Starts a simulated vMix. Add 127.0.0.1 in the module's Setup (port 8099, the default).

import { parseArgs } from 'node:util';
import { SimVmix } from './sim/vmix.js';

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: '8099' },
    http: { type: 'string', default: '8088' },
    host: { type: 'string', default: '127.0.0.1' },
    inputs: { type: 'string', default: '12' }
  }
});

const sim = new SimVmix();
sim.setInputs(Number(values.inputs) || 12);
const ports = await sim.listen(Number(values.port), Number(values.http), values.host);
const web = `http://${values.host}:${ports.http}`;
console.log(`Simulated vMix ${sim.version} (${sim.edition}): TCP API on ${values.host}:${ports.tcp}, web API on ${web}/api, ${sim.inputs.length} inputs.`);
console.log(`Another operator: curl '${web}/api?Function=Cut'   '${web}/api?Function=PreviewInput&Input=4'   '${web}/api?Function=StartRecording'`);
console.log(`More inputs: curl '${web}/sim/inputs?n=40'   Stop answering: curl '${web}/sim/silent?on=1'   Drop clients: curl '${web}/sim/drop'`);
let last = 0;
setInterval(() => {
  const n = sim.commands.length;
  if (n !== last) {
    const c = sim.commands.at(-1)!;
    console.log(`${n} function(s) received; last: ${c.fn} ${new URLSearchParams(c.params)} (${c.via})`);
  }
  last = n;
}, 500);
