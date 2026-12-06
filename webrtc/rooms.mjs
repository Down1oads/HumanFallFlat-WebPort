import { randomBytes, randomInt } from 'node:crypto';
import { readSignal } from './peer.mjs';

const prefix = '/webrtc-signaling';
const responseHeaders = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };

const localHostName = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;
// literal private IPv4 addresses only: a public name pointed at this machine must not be accepted
const privateHostName = /^(?:10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2})(?::\d+)?$/;

export function createRoomHandler({ ttl = 600000, capacity = 32, now = Date.now, lan = false } = {}) {
  const rooms = new Map();
  const token = () => randomBytes(24).toString('hex');

  function respond(res, status, value) {
    res.writeHead(status, responseHeaders).end(JSON.stringify(value));
  }

  function closeRoom(code, room, message) {
    rooms.delete(code);
    room.waiter?.(404, { error: message });
  }

  function waitForAnswer(res, code, room) {
    const finish = (status, data) => {
      clearTimeout(expire);
      delete room.waiter;
      res.removeListener('close', abandon);
      if (!res.destroyed) respond(res, status, data);
    };
    const abandon = () => {
      clearTimeout(expire);
      delete room.waiter;
    };
    const expire = setTimeout(() => closeRoom(code, room, 'Room expired.'), room.expires - now());
    room.waiter = finish;
    res.once('close', abandon);
  }

  async function body(req) {
    if (req.headers['content-type'] !== 'application/json') throw new Error('Expected JSON.');
    const chunks = [];
    let length = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      length += chunk.length;
      if (length > 70000) { req.resume(); throw new Error('Connection code is too large.'); }
      chunks.push(chunk);
    }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { throw new Error('Invalid JSON.'); }
  }

  return async function handleRoomRequest(req, res, pathname, query = new URLSearchParams()) {
    if (pathname !== prefix && !pathname.startsWith(prefix + '/')) return false;
    const send = (status, data) => respond(res, status, data);
    const error = (status, message) => send(status, { error: message });
    const host = req.headers.host ?? '';
    const origin = req.headers.origin;
    const allowed = localHostName.test(host) || (lan && privateHostName.test(host));
    if (!allowed || req.headers['sec-fetch-site'] === 'cross-site' || (origin && origin !== `http://${host}`)) {
      error(403, 'Open the connection check from this server.');
      return true;
    }
    try {
      for (const [code, room] of rooms) if (room.expires <= now()) closeRoom(code, room, 'Room expired.');
      if (pathname === prefix && req.method === 'POST') {
        const signal = (await body(req))?.signal;
        readSignal(signal, 'offer');
        if (rooms.size >= capacity) { error(503, 'All test rooms are busy. Try again shortly.'); return true; }
        let code;
        do { code = String(randomInt(0, 1000000)).padStart(6, '0'); } while (rooms.has(code));
        const room = { offer: signal, host: token(), expires: now() + ttl };
        rooms.set(code, room);
        send(201, { code, token: room.host });
        return true;
      }

      const match = /^\/webrtc-signaling\/([0-9]{6})(?:\/(join|answer))?$/.exec(pathname);
      if (!match) { error(404, 'Room not found.'); return true; }
      const [, code, action] = match;
      const room = rooms.get(code);
      if (!room || room.expires <= now()) { error(404, 'Room not found or expired.'); return true; }
      const authorization = req.headers.authorization;

      if (action === 'join' && req.method === 'POST') {
        if (room.guest) { error(409, 'This room already has a guest.'); return true; }
        room.guest = token();
        send(200, { signal: room.offer, token: room.guest });
      } else if (action === 'answer' && req.method === 'POST') {
        if (!room.guest || authorization !== `Bearer ${room.guest}`) { error(403, 'Guest session required.'); return true; }
        const signal = (await body(req))?.signal;
        readSignal(signal, 'answer');
        if (rooms.get(code) !== room || room.expires <= now()) { error(404, 'Room expired.'); return true; }
        if (authorization !== `Bearer ${room.guest}`) { error(403, 'Guest session ended.'); return true; }
        if (room.answer && room.answer !== signal) { error(409, 'An answer was already submitted.'); return true; }
        room.answer = signal;
        send(200, { accepted: true });
        room.waiter?.(200, { signal });
      } else if (action === 'answer' && req.method === 'GET') {
        if (authorization !== `Bearer ${room.host}`) { error(403, 'Host session required.'); return true; }
        if (room.answer || query.get('wait') !== '1') send(200, { signal: room.answer ?? null });
        else if (room.waiter) error(409, 'The host is already waiting for an answer.');
        else waitForAnswer(res, code, room);
      } else if (!action && req.method === 'DELETE') {
        if (authorization === `Bearer ${room.host}`) closeRoom(code, room, 'The host closed the room.');
        else if (room.guest && authorization === `Bearer ${room.guest}` && !room.answer) delete room.guest;
        else { error(403, 'Room session required.'); return true; }
        send(200, { closed: true });
      } else error(405, 'Unsupported room action.');
    } catch (failure) {
      if (!res.destroyed) error(400, failure.message);
    }
    return true;
  };
}
