const channels = {
  reliable: { ordered: true },
  realtime: { ordered: false, maxRetransmits: 0 }
};
const maxMessage = 16 * 1024;
const maxQueued = 256 * 1024;

export function readSignal(text, type) {
  if (typeof text !== 'string' || text.length > 65536) throw new Error('Invalid connection code.');
  let signal;
  try { signal = JSON.parse(text); }
  catch { throw new Error('Paste the complete connection code.'); }
  if (signal?.version !== 1 || signal.type !== type || typeof signal.sdp !== 'string' || !signal.sdp.startsWith('v=0')) {
    throw new Error(`Expected a WebRTC ${type} code.`);
  }
  // This transport only accepts the data-channel media section.
  const media = signal.sdp.match(/^m=.*$/gm) ?? [];
  if (media.length !== 1 || !media[0].startsWith('m=application ')) {
    throw new Error('This connection supports data only.');
  }
  return { type, sdp: signal.sdp };
}

// Takes the candidate lines out of a session description, in the form addIceCandidate accepts.
export function splitAddresses(sdp) {
  const kept = [], held = [];
  let section = -1;
  for (const line of sdp.split(/\r?\n/)) {
    if (line.startsWith('m=')) section++;
    if (line.startsWith('a=candidate:')) held.push({ candidate: line.slice(2), sdpMLineIndex: Math.max(section, 0) });
    else if (line !== 'a=end-of-candidates') kept.push(line);
  }
  return { sdp: kept.join('\r\n'), held };
}

export class PeerLink extends EventTarget {
  #connection;
  #channels = new Map();
  #stage = 'new';
  #timer;
  #lifetime = new AbortController();
  #timeout;
  #gatherLimit;
  #usesServers;

  constructor({ iceServers = [], timeout = 20000, gatherLimit = 0, PeerConnection = globalThis.RTCPeerConnection } = {}) {
    super();
    if (!PeerConnection) throw new Error('This browser does not support WebRTC data channels.');
    if (!Number.isFinite(timeout) || timeout <= 0) throw new Error('A positive connection timeout is required.');
    this.#timeout = timeout;
    this.#gatherLimit = gatherLimit;
    this.#usesServers = iceServers.length > 0;
    this.#connection = new PeerConnection({ iceServers });
    this.#connection.addEventListener('datachannel', event => this.#attach(event.channel));
    this.#connection.addEventListener('connectionstatechange', () => {
      if (this.#connection.connectionState === 'failed') this.close('Peer connection failed.');
    });
  }

  get state() { return this.#stage; }

  async offer() {
    this.#begin('offering');
    try {
      for (const [label, options] of Object.entries(channels)) this.#attach(this.#connection.createDataChannel(label, options));
      const description = await this.#connection.createOffer();
      const code = await this.#publish(description);
      this.#stage = 'waiting-answer';
      return code;
    } catch (error) { this.close(error.message); throw error; }
  }

  async answer(code) {
    const description = readSignal(code, 'offer');
    this.#begin('answering');
    try {
      // Given the other side's addresses straight away, Chromium can stop looking for this side's before a STUN
      // server has told it the public one. So with STUN in use, hold them back until ours are collected.
      const { sdp, held } = this.#usesServers ? splitAddresses(description.sdp) : { sdp: description.sdp, held: [] };
      await this.#connection.setRemoteDescription({ type: description.type, sdp });
      const answer = await this.#connection.createAnswer();
      const reply = await this.#publish(answer);
      for (const candidate of held) await this.#connection.addIceCandidate(candidate).catch(() => {});
      if (this.#stage !== 'connected') this.#waitForChannels();
      return reply;
    } catch (error) { this.close(error.message); throw error; }
  }

  async accept(code) {
    if (this.#stage !== 'waiting-answer') throw new Error('Create an offer first.');
    const description = readSignal(code, 'answer');
    this.#waitForChannels();
    try { await this.#connection.setRemoteDescription(description); }
    catch (error) { this.close(error.message); throw error; }
  }

  send(label, data) {
    if (!(data instanceof ArrayBuffer) && !ArrayBuffer.isView(data)) throw new TypeError('Expected binary data.');
    if (data.byteLength > maxMessage) throw new RangeError(`Messages are limited to ${maxMessage} bytes.`);
    const channel = this.#channels.get(label);
    if (!channel || this.#stage !== 'connected' || channel.readyState !== 'open') return false;
    if (channel.bufferedAmount + data.byteLength > maxQueued) return false;
    channel.send(data);
    return true;
  }

  close(reason = 'Connection closed.') {
    if (this.#stage === 'closed') return;
    this.#stage = 'closed';
    this.#lifetime.abort(new Error(reason));
    clearTimeout(this.#timer);
    for (const channel of this.#channels.values()) channel.close();
    this.#channels.clear();
    this.#connection.close();
    this.dispatchEvent(new CustomEvent('closed', { detail: reason }));
  }

  #begin(stage) {
    if (this.#stage !== 'new') throw new Error('Close this session before creating another.');
    this.#stage = stage;
  }

  #waitForChannels() {
    this.#stage = 'connecting';
    this.#timer = setTimeout(() => this.close('The peer connection timed out.'), this.#timeout);
  }

  async #publish(description) {
    const signal = this.#lifetime.signal;
    signal.throwIfAborted();
    await this.#connection.setLocalDescription(description);
    signal.throwIfAborted();
    if (this.#connection.iceGatheringState !== 'complete') {
      await new Promise((resolve, reject) => {
        // with a gather limit, go on with the addresses found so far instead of waiting for a server that never answers
        const timer = this.#gatherLimit > 0 ? setTimeout(() => finish(), this.#gatherLimit)
          : setTimeout(() => finish(new Error('WebRTC address discovery timed out.')), this.#timeout);
        const changed = () => { if (this.#connection.iceGatheringState === 'complete') finish(); };
        const aborted = () => finish(signal.reason);
        const finish = error => {
          clearTimeout(timer);
          this.#connection.removeEventListener('icegatheringstatechange', changed);
          signal.removeEventListener('abort', aborted);
          if (error) reject(error);
          else resolve();
        };
        signal.addEventListener('abort', aborted, { once: true });
        this.#connection.addEventListener('icegatheringstatechange', changed);
      });
    }
    signal.throwIfAborted();
    const { type, sdp } = this.#connection.localDescription;
    return JSON.stringify({ version: 1, type, sdp });
  }

  #attach(channel) {
    const label = channel.label;
    const options = Object.hasOwn(channels, label) ? channels[label] : null;
    if (!options || this.#stage === 'closed' || this.#channels.has(label) ||
      channel.ordered !== options.ordered || channel.maxRetransmits !== (options.maxRetransmits ?? null) ||
      channel.maxPacketLifeTime !== null) {
      channel.close();
      return;
    }
    channel.binaryType = 'arraybuffer';
    this.#channels.set(label, channel);
    const opened = () => {
      if (this.#stage === 'connected' || this.#stage === 'closed') return;
      if (!Object.keys(channels).every(name => this.#channels.get(name)?.readyState === 'open')) return;
      this.#stage = 'connected';
      clearTimeout(this.#timer);
      this.dispatchEvent(new Event('connected'));
    };
    channel.addEventListener('open', opened);
    channel.addEventListener('close', () => this.close(`${label} channel closed.`));
    channel.addEventListener('error', () => this.close(`${label} channel failed.`));
    channel.addEventListener('message', event => {
      if (this.#stage === 'closed') return;
      if (!(event.data instanceof ArrayBuffer) || event.data.byteLength > maxMessage) {
        this.close('The peer sent an invalid packet.');
        return;
      }
      this.dispatchEvent(new CustomEvent('packet', { detail: { label, data: event.data } }));
    });
    opened();
  }
}
