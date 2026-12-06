import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { createRoomHandler } from './rooms.mjs';

let now = 0;
const handle = createRoomHandler({ ttl: 5000, capacity: 1, now: () => now });
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  return handle(req, res, url.pathname, url.searchParams);
});
await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolve);
});
const base = `http://127.0.0.1:${server.address().port}/webrtc-signaling`;
const signal = type => JSON.stringify({ version: 1, type, sdp: 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n' });
async function request(path, method, { data, token, origin, host, abort } = {}) {
  const headers = {};
  if (data !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  if (origin) headers.Origin = origin;
  if (host) headers.Host = host;
  const response = await fetch(base + path, { method, headers, body: data === undefined ? undefined : JSON.stringify(data), signal: abort });
  assert.equal(response.headers.get('cache-control'), 'no-store');
  return { status: response.status, ...(await response.json()) };
}

try {
  const create = options => request('', 'POST', { data: { signal: signal('offer') }, ...options });
  assert.equal((await create({ origin: 'https://other.invalid' })).status, 403);
  assert.equal((await create({ origin: 'http://other.invalid', host: 'other.invalid' })).status, 403);
  assert.equal((await create({ data: { signal: 'x'.repeat(70001) } })).status, 400);
  const room = await create();
  assert.equal(room.status, 201);
  assert.match(room.code, /^[A-F0-9]{10}$/);
  assert.equal((await create()).status, 503);
  const path = '/' + room.code;
  const calls = await Promise.all([request(path + '/join', 'POST'), request(path + '/join', 'POST')]);
  assert.deepEqual(calls.map(call => call.status).sort(), [200, 409]);
  const guest = calls.find(call => call.status === 200);
  assert.equal(guest.signal, signal('offer'));
  assert.notEqual(guest.token, room.token);
  assert.equal((await request(path + '/answer', 'GET', { token: guest.token })).status, 403);
  assert.equal((await request(path + '/answer', 'GET', { token: room.token })).signal, null);
  assert.equal((await request(path, 'DELETE', { token: guest.token })).closed, true);
  const nextGuest = await request(path + '/join', 'POST');
  assert.notEqual(nextGuest.token, guest.token);
  const data = { signal: signal('answer') };
  assert.equal((await request(path + '/answer', 'POST', { token: guest.token, data })).status, 403);
  const pathWait = path + '/answer?wait=1';
  const waiting = request(pathWait, 'GET', { token: room.token });
  assert.equal((await request(pathWait, 'GET', { token: room.token })).status, 409);
  assert.equal((await request(path + '/answer', 'POST', { token: nextGuest.token, data })).accepted, true);
  assert.equal((await waiting).signal, data.signal);
  assert.equal((await request(path + '/answer', 'GET', { token: room.token })).signal, data.signal);
  assert.equal((await request(path, 'DELETE', { token: room.token })).closed, true);
  assert.equal((await request(path + '/join', 'POST')).status, 404);
  const expired = await create();
  now += 5001;
  assert.equal((await request(`/${expired.code}/join`, 'POST')).status, 404);
  const replacement = await create();
  assert.equal(replacement.status, 201);
  const replacementPath = '/' + replacement.code;
  const controller = new AbortController();
  const cancelled = assert.rejects(request(replacementPath + '/answer?wait=1', 'GET', { token: replacement.token, abort: controller.signal }), { name: 'AbortError' });
  controller.abort();
  await cancelled;
  // The client sees the abort before the server sees the closed connection. Let the server
  // release the abandoned waiter before opening the next one, then let that one register.
  await delay(75);
  const closingWait = request(replacementPath + '/answer?wait=1', 'GET', { token: replacement.token });
  await delay(75);
  assert.equal((await request(replacementPath + '/answer?wait=1', 'GET', { token: replacement.token })).status, 409);
  assert.equal((await request(replacementPath, 'DELETE', { token: replacement.token })).closed, true);
  assert.equal((await closingWait).status, 404);
  console.log('Room signaling passed: create, simultaneous join, role tokens, guest reset, waiting for the answer, cancellation, cleanup, expiry and request limits.');
} finally {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
