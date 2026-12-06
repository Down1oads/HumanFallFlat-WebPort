import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const assets = new URL('../../UnityProject/Assets/', import.meta.url);
const source = await readFile(new URL('WebPort/Plugins/WebPortRooms.jslib', assets), 'utf8');
const description = 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n';
const roomCode = '012345ABCD';
const token = { host: 'host-fixture-token', guest: 'guest-fixture-token' };
const connections = [];

class DataChannel extends EventTarget {
  readyState = 'connecting';
  bufferedAmount = 0;
  maxPacketLifeTime = null;

  constructor(label, { ordered, maxRetransmits = null }) {
    super();
    this.label = label;
    this.ordered = ordered;
    this.maxRetransmits = maxRetransmits;
  }

  open() {
    this.readyState = 'open';
    this.dispatchEvent(new Event('open'));
  }

  send(bytes) {
    const data = Uint8Array.from(bytes).buffer;
    this.remote.dispatchEvent(new MessageEvent('message', { data }));
  }

  close() {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    this.dispatchEvent(new Event('close'));
    this.remote?.close();
  }
}

class PeerConnection extends EventTarget {
  channels = [];
  iceGatheringState = 'complete';

  constructor({ iceServers }) {
    super();
    assert.deepEqual(iceServers, []);
    connections.push(this);
  }

  createDataChannel(label, options) {
    const channel = new DataChannel(label, options);
    this.channels.push(channel);
    return channel;
  }

  async createOffer() { return { type: 'offer', sdp: description }; }
  async createAnswer() { return { type: 'answer', sdp: description }; }
  async setLocalDescription(local) { this.localDescription = local; }
  async setRemoteDescription(remote) {
    if (remote.type !== 'answer') return;
    for (const local of this.channels) {
      const peer = connections[1].createDataChannel(local.label, local);
      local.remote = peer;
      peer.remote = local;
      connections[1].dispatchEvent(Object.assign(new Event('datachannel'), { channel: peer }));
    }
    for (const channel of [...this.channels, ...connections[1].channels]) channel.open();
  }

  close() {}
}

globalThis.RTCPeerConnection = PeerConnection;
let offer;
let answerRoom;
let roomReleased = false;
const roomPath = '/webrtc-signaling/' + roomCode;
const reply = (data, status = 200) => Response.json(data, { status });
async function fetchRoom(path, { method, headers, body }) {
  if (method === 'POST' && path === '/webrtc-signaling') {
    offer = JSON.parse(body).signal;
    return reply({ code: roomCode, token: token.host }, 201);
  }
  if (method === 'POST' && path === `${roomPath}/join`) return reply({ signal: offer, token: token.guest });
  if (method === 'GET' && path === `${roomPath}/answer?wait=1`) {
    assert.equal(headers.Authorization, `Bearer ${token.host}`);
    return new Promise(resolve => { answerRoom = signal => resolve(reply({ signal })); });
  }
  if (method === 'POST' && path === `${roomPath}/answer`) {
    assert.equal(headers.Authorization, `Bearer ${token.guest}`);
    answerRoom(JSON.parse(body).signal);
    return reply({ accepted: true });
  }
  if (method === 'DELETE' && path === roomPath) {
    assert.equal(headers.Authorization, `Bearer ${token.host}`);
    roomReleased = true;
    return reply({ closed: true });
  }
  return reply({ error: 'Room not found.' }, 404);
}

const register = new Function('mergeInto', 'LibraryManager', 'Module', 'HEAPU8', 'UTF8ToString', 'document', 'fetch', 'window', source);
function makeBridge() {
  const library = {};
  const memory = new Uint8Array(4096);
  const window = new EventTarget();
  const decode = bytes => new TextDecoder().decode(bytes);
  register(Object.assign, { library }, {}, memory, offset => decode(memory.subarray(offset, memory.indexOf(0, offset))), { baseURI: assets.href + '?online=0' }, fetchRoom, window);
  const writeCode = code => {
    memory.fill(0, 32, 43);
    new TextEncoder().encodeInto(code, memory.subarray(32, 42));
  };
  return {
    library,
    window,
    edit(code) {
      writeCode(code);
      library.WebRoomEditCode(32);
    },
    readEdit() {
      const action = library.WebRoomReadCode(64, 11);
      return action ? [action, decode(memory.subarray(64, memory.indexOf(0, 64)))] : [0];
    },
    open(code) {
      writeCode(code);
      return library.WebRoomOpen(32);
    },
    async read(kind) {
      for (let attempt = 0; !library.WebRoomPeek() && attempt < 100; attempt++) await delay(5);
      assert.equal(library.WebRoomPeek(), kind);
      const size = library.WebRoomSize();
      library.WebRoomRead(64, size);
      return memory.slice(64, 64 + size);
    },
    send(reliable, packet) {
      memory.set(packet, 96);
      assert.equal(library.WebRoomSend(reliable, 96, packet.length), 1);
    }
  };
}

const host = makeBridge(), guest = makeBridge();
const decode = bytes => new TextDecoder().decode(bytes);
const dispatch = (name, data) => guest.window.dispatchEvent(Object.assign(new Event(name, { cancelable: true }), data));
const press = (key, data = {}) => dispatch('keydown', { key, ...data });
const paste = text => dispatch('paste', { clipboardData: { getData: () => text } });
guest.edit('');
assert.equal(press('0'), false);
assert.equal(press('f'), false);
assert.equal(press('z'), true);
assert.deepEqual(guest.readEdit(), [1, '0F']);
assert.deepEqual(guest.readEdit(), [0]);
press('a', { ctrlKey: true });
press('8');
press('Backspace');
assert.deepEqual(guest.readEdit(), [1, '']);
assert.equal(paste(' http://example.invalid '), true);
assert.equal(paste(` ${roomCode.toLowerCase()} `), false);
assert.equal(press('f'), false);
assert.equal(press('Enter'), false);
assert.deepEqual(guest.readEdit(), [2, roomCode]);
guest.library.WebRoomStopEditing();
assert.equal(press('1'), true);
assert.deepEqual(guest.readEdit(), [0]);
assert.equal(host.library.WebRoomSupported(), 1);
assert.equal(host.open(''), 1);
assert.equal(host.open(''), 0);
assert.equal(decode(await host.read(1)), roomCode);
assert.equal(guest.open(roomCode), 1);
await Promise.all([host.read(2), guest.read(2)]);
assert.equal(roomReleased, true);
host.send(1, Uint8Array.of(7, 0, 9));
assert.deepEqual(await guest.read(4), Uint8Array.of(7, 0, 9));
guest.send(0, Uint8Array.of(5, 6));
assert.deepEqual(await host.read(4), Uint8Array.of(5, 6));
host.library.WebRoomClose();
assert.match(decode(await guest.read(3)), /closed/);
guest.library.WebRoomClose();
assert.equal(guest.open('FFFFFFFFFF'), 1);
assert.equal(decode(await guest.read(3)), 'Room not found.');
guest.library.WebRoomClose();
console.log('Game room bridge passed: keyboard editing and paste, same-origin setup, queue reads, reliable and realtime sends, room cleanup, disconnect, and invalid codes.');
