// Lets two players on different networks exchange the WebRTC connection details with only the room code, through the
// free public message service ntfy.sh. Each message is compressed and encrypted with a key derived from the code, and
// sent under a channel name that is a hash of it. Only the handshake goes this way; game traffic stays peer to peer.
import { readSignal } from './peer.mjs';

export const iceServers = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' }
];
const service = 'https://ntfy.sh/';
const messageLimit = 4000;
const maxAge = 60000;
const encoder = new TextEncoder(), decoder = new TextDecoder();
const unreachable = 'Could not reach the online room service.';

export function onlineSupported(scope = globalThis) {
  return !!(scope.crypto?.subtle && scope.EventSource && scope.CompressionStream && scope.DecompressionStream);
}

const hex = bytes => Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
const randomId = () => hex(crypto.getRandomValues(new Uint8Array(8)));
const toBase64 = bytes => btoa(String.fromCharCode(...bytes));
const fromBase64 = text => Uint8Array.from(atob(text), character => character.charCodeAt(0));
const through = async (bytes, stream) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());

async function channelFor(code) {
  const topic = 'hff' + hex(await crypto.subtle.digest('SHA-256', encoder.encode('hff-web-topic:' + code))).slice(0, 32);
  const base = await crypto.subtle.importKey('raw', encoder.encode('hff-web:' + code), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt: encoder.encode('hff-web-salt-v1'), iterations: 100000, hash: 'SHA-256' },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  return { topic, key };
}

async function seal(key, message) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const packed = await through(encoder.encode(JSON.stringify(message)), new CompressionStream('deflate-raw'));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, packed));
  return toBase64(new Uint8Array([...iv, ...sealed]));
}

async function unseal(key, text) {
  const bytes = fromBase64(text);
  const packed = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) }, key, bytes.slice(12)));
  return JSON.parse(decoder.decode(await through(packed, new DecompressionStream('deflate-raw'))));
}

// Joins the code's channel. Resolves once listening; `receive` gets each new message, `send` publishes one.
async function openChannel(code, receive, { signal, fetcher, Source, openTimeout = 10000 }) {
  const { topic, key } = await channelFor(code);
  const seen = new Set();
  signal.throwIfAborted();
  const source = new Source(service + topic + '/sse?since=30s');
  const stop = () => source.close();
  signal.addEventListener('abort', stop, { once: true });
  source.onmessage = async event => {
    try {
      const envelope = JSON.parse(event.data);
      if (envelope.event !== 'message') return;
      const message = await unseal(key, envelope.message);
      if (signal.aborted || !message?.id || seen.has(message.id) || Date.now() - message.sent > maxAge) return;
      seen.add(message.id);
      receive(message);
    } catch { /* someone else's or damaged message */ }
  };
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error(unreachable)), openTimeout);
    const aborted = () => finish(signal.reason);
    const finish = error => {
      clearTimeout(timer);
      signal.removeEventListener('abort', aborted);
      if (error) { stop(); reject(error); }
      else resolve();
    };
    signal.addEventListener('abort', aborted, { once: true });
    source.onopen = () => finish();
  });
  return {
    async send(message) {
      const id = randomId();
      seen.add(id);
      const body = await seal(key, { ...message, id, sent: Date.now() });
      if (body.length > messageLimit) throw new Error('The connection details are too large for the online room service.');
      let reply;
      try { reply = await fetcher(service + topic, { method: 'POST', body, signal }); }
      catch (error) { if (signal.aborted) throw error; throw new Error(unreachable); }
      if (!reply.ok) throw new Error(unreachable);
    }
  };
}

const defaults = options => ({
  fetcher: options.fetcher ?? ((...args) => globalThis.fetch(...args)),
  Source: options.Source ?? globalThis.EventSource,
  openTimeout: options.openTimeout
});

// Host: waits for a player to ask for this code, hands over the offer and resolves with that player's answer.
// Nothing is published until someone asks. A player who asked but never answered gives up the seat after `hold`.
export function hostOnline(code, offer, { signal, hold = 45000, ...options }) {
  return new Promise((resolve, reject) => {
    let channel, guest = null, since = 0;
    const done = new AbortController();
    const finish = (error, answer) => {
      done.abort();
      signal.removeEventListener('abort', aborted);
      if (error) reject(error);
      else resolve(answer);
    };
    const aborted = () => finish(signal.reason);
    if (signal.aborted) { reject(signal.reason); return; }
    signal.addEventListener('abort', aborted, { once: true });
    const receive = async message => {
      if (message.to !== 'host' || !channel) return;
      try {
        if (message.kind === 'join') {
          if (guest && guest !== message.from && Date.now() - since < hold) { await channel.send({ kind: 'full', to: message.from }); return; }
          if (guest !== message.from) since = Date.now();
          guest = message.from;
          await channel.send({ kind: 'offer', to: guest, signal: offer });
        } else if (message.kind === 'answer' && message.from === guest) {
          readSignal(message.signal, 'answer');
          finish(null, message.signal);
        }
      } catch { /* the player can ask again */ }
    };
    const early = [];
    openChannel(code, message => channel ? receive(message) : early.push(message), { signal: done.signal, ...defaults(options) })
      .then(opened => { channel = opened; early.splice(0).forEach(receive); })
      .catch(error => { if (!done.signal.aborted) finish(error); });
  });
}

// Guest: asks the host behind `code` for its offer, then sends back what `makeAnswer(offer)` produces.
export function joinOnline(code, makeAnswer, { signal, wait = 20000, repeat = 5000, ...options }) {
  return new Promise((resolve, reject) => {
    const me = randomId();
    const done = new AbortController();
    let channel, answering = false, timer, again;
    const finish = error => {
      clearTimeout(timer);
      clearInterval(again);
      done.abort();
      signal.removeEventListener('abort', aborted);
      if (error) reject(error);
      else resolve();
    };
    const aborted = () => finish(signal.reason);
    if (signal.aborted) { reject(signal.reason); return; }
    signal.addEventListener('abort', aborted, { once: true });
    const receive = async message => {
      if (message.to !== me || !channel || answering) return;
      if (message.kind === 'full') { finish(new Error('This room already has a guest.')); return; }
      if (message.kind !== 'offer') return;
      answering = true;
      clearTimeout(timer);
      clearInterval(again);
      try {
        const answer = await makeAnswer(message.signal);
        await channel.send({ kind: 'answer', to: 'host', from: me, signal: answer });
        finish();
      } catch (error) { finish(error); }
    };
    openChannel(code, receive, { signal: done.signal, ...defaults(options) }).then(async opened => {
      channel = opened;
      const ask = () => channel.send({ kind: 'join', to: 'host', from: me });
      timer = setTimeout(() => finish(new Error('Room not found. Check the code and that the host is still waiting.')), wait);
      again = setInterval(() => ask().catch(() => {}), repeat);
      await ask();
    }).catch(error => { if (!done.signal.aborted) finish(error); });
  });
}
