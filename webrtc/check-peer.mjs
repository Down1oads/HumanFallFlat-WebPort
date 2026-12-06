import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import { PeerLink } from './peer.mjs';

const sdp = 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n';
class Channel extends EventTarget {
  readyState = 'connecting';
  bufferedAmount = 0;
  maxPacketLifeTime = null;
  constructor(label, options) {
    super();
    this.label = label;
    this.ordered = options.ordered;
    this.maxRetransmits = options.maxRetransmits ?? null;
  }
  open() { this.readyState = 'open'; this.dispatchEvent(new Event('open')); }
  close() {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    this.dispatchEvent(new Event('close'));
    this.other?.close();
  }
  send(bytes) {
    const data = ArrayBuffer.isView(bytes) ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) : bytes.slice(0);
    this.other.dispatchEvent(new MessageEvent('message', { data }));
  }
}
const peers = [];
class Connection extends EventTarget {
  channels = [];
  iceGatheringState = 'complete';
  constructor(configuration) { super(); this.configuration = configuration; peers.push(this); }
  createDataChannel(label, options) { const result = new Channel(label, options); this.channels.push(result); return result; }
  async createOffer() { return { type: 'offer', sdp }; }
  async createAnswer() { return { type: 'answer', sdp }; }
  async setLocalDescription(description) { this.localDescription = description; }
  async setRemoteDescription(description) {
    if (description.type !== 'answer') return;
    const guest = peers[1];
    for (const channel of this.channels) {
      const other = guest.createDataChannel(channel.label, channel);
      channel.other = other;
      other.other = channel;
      guest.dispatchEvent(Object.assign(new Event('datachannel'), { channel: other }));
      channel.open();
      other.open();
    }
  }
  close() { this.connectionState = 'closed'; }
}

const host = new PeerLink({ PeerConnection: Connection });
const guest = new PeerLink({ PeerConnection: Connection });
assert.equal(host.send('reliable', Uint8Array.of(1)), false);
const offer = await host.offer();
assert.equal(host.state, 'waiting-answer');
await assert.rejects(guest.answer(JSON.stringify({version: 1, type: 'offer', sdp: sdp + 'm=audio 9 RTP/AVP 0\r\n'})), /data only/);
assert.equal(guest.state, 'new');
await assert.rejects(host.accept(offer), /answer code/);
const answer = await guest.answer(offer);
await host.accept(answer);
assert.equal(host.state, 'connected');
assert.equal(guest.state, 'connected');
assert.deepEqual(peers[0].channels.map(channel => [channel.label, channel.ordered, channel.maxRetransmits]), [
  ['reliable', true, null], ['realtime', false, 0]
]);
for (const [sender, receiver, label] of [[host, guest, 'reliable'], [guest, host, 'realtime']]) {
  const packet = once(receiver, 'packet');
  assert.equal(sender.send(label, Uint8Array.of(4, 8, 15, 16).subarray(1, 3)), true);
  const [event] = await packet;
  assert.equal(event.detail.label, label);
  assert.deepEqual([...new Uint8Array(event.detail.data)], [8, 15]);
}
peers[0].channels[1].bufferedAmount = 256 * 1024;
assert.equal(host.send('realtime', Uint8Array.of(1)), false);
assert.throws(() => host.send('reliable', new Uint8Array(16385)), RangeError);
const close = once(host, 'closed');
peers[0].channels[0].dispatchEvent(new MessageEvent('message', { data: 'invalid' }));
assert.match((await close)[0].detail, /invalid packet/);
assert.equal(guest.state, 'closed');

class StalledConnection extends Connection { iceGatheringState = 'gathering'; }
const stalled = new PeerLink({ PeerConnection: StalledConnection, timeout: 10 });
await assert.rejects(stalled.offer(), /address discovery timed out/);
assert.equal(stalled.state, 'closed');
const cancelled = new PeerLink({ PeerConnection: StalledConnection });
const pending = assert.rejects(cancelled.offer(), /Cancelled/);
await setImmediate();
cancelled.close('Cancelled');
await pending;
const orphan = new PeerLink({ PeerConnection: Connection, timeout: 10 });
const timeout = once(orphan, 'closed');
await orphan.answer(offer);
assert.match((await timeout)[0].detail, /connection timed out/);
console.log('WebRTC transport fixture passed: offer/answer, both data channels, bidirectional bytes, queue limits, invalid packets, timeout and cancellation.');
