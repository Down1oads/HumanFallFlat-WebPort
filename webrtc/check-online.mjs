// Offline check of the online room-code exchange against an in-memory stand-in for the message service.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { hostOnline, joinOnline } from './online.mjs';

const topics = new Map(), published = [];
class Source {
  constructor(url) {
    this.topic = new URL(url).pathname.split('/')[1];
    if (!topics.has(this.topic)) topics.set(this.topic, new Set());
    topics.get(this.topic).add(this);
    setTimeout(() => this.onopen?.(), 1);
  }
  close() { topics.get(this.topic).delete(this); }
}
async function fetcher(url, { body }) {
  const topic = new URL(url).pathname.split('/')[1];
  published.push({ topic, body });
  for (const source of [...topics.get(topic) ?? []]) setTimeout(() => source.onmessage?.({ data: JSON.stringify({ event: 'message', message: body }) }), 1);
  return { ok: true };
}
const signal = (type, tag) => JSON.stringify({ version: 1, type, sdp: `v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=${tag}\r\n` });
const options = (extra = {}) => ({ signal: new AbortController().signal, fetcher, Source, ...extra });
const code = '012345ABCD';

const hosting = hostOnline(code, signal('offer', 'host'), options());
await delay(150);
assert.equal(published.length, 0, 'the host publishes nothing until somebody asks');
let offered;
await joinOnline(code, async offer => { offered = offer; return signal('answer', 'guest'); }, options());
assert.equal(offered, signal('offer', 'host'));
assert.equal(await hosting, signal('answer', 'guest'));
assert.equal([...topics.values()].reduce((count, set) => count + set.size, 0), 0, 'subscriptions are closed afterwards');
for (const { topic, body } of published) {
  assert.match(topic, /^hff[0-9a-f]{32}$/);
  assert.ok(!topic.includes(code) && !body.includes(code) && !Buffer.from(body, 'base64').toString('latin1').includes('webrtc'), 'nothing readable is published');
}

// a second player is turned away while the first still holds the seat
const stop = new AbortController();
const busy = hostOnline('AAAAAAAAAA', signal('offer', 'host'), options({ signal: stop.signal }));
let release;
const first = joinOnline('AAAAAAAAAA', () => new Promise(resolve => { release = resolve; }), options());
while (!release) await delay(10);
await assert.rejects(joinOnline('AAAAAAAAAA', async () => signal('answer', 'late'), options()), /already has a guest/);
release(signal('answer', 'first'));
await first;
assert.equal(await busy, signal('answer', 'first'));

// nobody hosting that code, a cancelled wait, and an unreachable service
await assert.rejects(joinOnline('FFFFFFFFFF', async () => signal('answer', 'x'), options({ wait: 200, repeat: 60 })), /Room not found/);
const cancel = new AbortController();
const waiting = hostOnline('BBBBBBBBBB', signal('offer', 'host'), options({ signal: cancel.signal }));
await delay(50);
cancel.abort(new Error('left'));
await assert.rejects(waiting, /left/);
class Dead { close() {} }
await assert.rejects(joinOnline(code, async () => '', options({ Source: Dead, openTimeout: 100 })), /Could not reach/);
console.log('Online room codes passed: quiet until asked, encrypted exchange, one guest, unknown code, cancellation and unreachable service.');
