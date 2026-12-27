// The Linux audio fallback, with real child processes.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const SINK = `Sink #1
\tName: alsa_output.usb-RME
\tDescription: RME Babyface
\tSample Specification: s32le 2ch 48000Hz
\tMute: no
\tVolume: front-left: 65536 / 100% / 0.00 dB
\tProperties:
\t\tdevice.bus = "usb"
`;

test(
  'a sound server that does not answer once is a failed sample, and only a lasting outage falls back to ALSA',
  { skip: process.platform !== 'linux' },
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-aud-'));
    const script = (name, body) =>
      fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(dir, 'sinks'), SINK);
    script(
      'pactl',
      `[ -e ${dir}/down ] && { echo "Connection failure: Connection refused" >&2; exit 1; }
case "$*" in "list sinks") cat ${dir}/sinks;; info) echo "Default Sink: alsa_output.usb-RME";; esac`
    );
    script('aplay', 'echo "card 1: Babyface [RME Babyface], device 0: USB Audio [USB Audio]"');
    script('arecord', 'true');
    const before = process.env.PATH;
    process.env.PATH = `${dir}:${before}`;
    try {
      // The module copies the environment when it loads.
      const { CollectAudio } = require('../dist/Modules/AudioMonitor/samplers');
      const first = await CollectAudio('linux');
      assert.equal(first.Sample.Endpoints[0].EndpointID, 'pulse:output:alsa_output.usb-RME');
      fs.writeFileSync(path.join(dir, 'down'), '');
      const held = await CollectAudio('linux');
      assert.equal(held.Ok, false, 'a moment without the sound server is a failed sample');
      assert.equal(held.Unsupported, false);
      const { PulseState, PULSE_OUTAGE_HOLD_MS } =
        require('../dist/Modules/AudioMonitor/linux')._internal;
      PulseState.LastAnswerAt -= PULSE_OUTAGE_HOLD_MS;
      const second = await CollectAudio('linux');
      assert.equal(second.Ok, true);
      assert.equal(second.Sample.Backend, 'alsa');
      assert.equal(second.Sample.Endpoints[0].EndpointID, 'alsa:output:Babyface:0');
      fs.rmSync(path.join(dir, 'down'));
      assert.equal((await CollectAudio('linux')).Ok, true);
    } finally {
      process.env.PATH = before;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
);
