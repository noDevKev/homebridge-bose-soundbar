/**
 * Quick test outside Homebridge:
 *   BOSE_EMAIL=you@x.com BOSE_PASSWORD=... node dist/cli.js 192.168.1.50 [volume|mute|unmute]
 * Add DEBUG=1 to see every WebSocket message.
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Logging } from 'homebridge';
import { BoseAuth } from './boseAuth.js';
import { BoseSpeaker } from './boseSpeaker.js';

const [host, action] = process.argv.slice(2);
const { BOSE_EMAIL, BOSE_PASSWORD, DEBUG } = process.env;
if (!host || !BOSE_EMAIL || !BOSE_PASSWORD) {
  console.error('Usage: BOSE_EMAIL=... BOSE_PASSWORD=... node dist/cli.js <soundbar-ip> [0-100|mute|unmute]');
  process.exit(1);
}

const log = Object.assign((...a: unknown[]) => console.log(...a), {
  info: (m: string) => console.log(m),
  success: (m: string) => console.log(m),
  warn: (m: string) => console.warn(`WARN ${m}`),
  error: (m: string) => console.error(`ERROR ${m}`),
  debug: (m: string) => DEBUG && console.log(`debug ${m}`),
  log: () => undefined,
  prefix: 'cli',
}) as unknown as Logging;

const speaker = new BoseSpeaker(log, 'cli', host, new BoseAuth(log, BOSE_EMAIL, BOSE_PASSWORD, join(tmpdir(), 'bose-soundbar-cli-tokens.json')));
const fail = setTimeout(() => {
  console.error('Gave up after 30s');
  process.exit(1);
}, 30_000);

speaker.once('connected', async () => {
  try {
    let v = await speaker.getVolume();
    console.log(`Current: volume ${v.value}${v.muted ? ' (muted)' : ''}`);
    if (action === 'mute' || action === 'unmute') {
      v = await speaker.setMuted(action === 'mute');
    } else if (action !== undefined) {
      v = await speaker.setVolume(Number(action));
    }
    if (action !== undefined) {
      console.log(`Now:     volume ${v.value}${v.muted ? ' (muted)' : ''}`);
    }
  } catch (e) {
    console.error((e as Error).message);
    process.exitCode = 1;
  }
  clearTimeout(fail);
  speaker.stop();
});
speaker.start();
