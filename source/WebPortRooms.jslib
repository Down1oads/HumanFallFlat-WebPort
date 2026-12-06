mergeInto(LibraryManager.library, {
  WebRoomEditCode: function (initial) {
    var code = { text: UTF8ToString(initial), action: 0, selectAll: false, controller: new AbortController() };
    if (Module.webRoomInput) Module.webRoomInput.controller.abort();
    Module.webRoomInput = code;
    var options = { capture: true, signal: code.controller.signal };
    var consume = function (event) { event.preventDefault(); event.stopImmediatePropagation(); };
    window.addEventListener('keydown', function (event) {
      var key = event.key;
      if (event.ctrlKey || event.metaKey) {
        if (key.toLowerCase() === 'a') { code.selectAll = true; consume(event); }
        return;
      }
      // digits from the number row or the numpad, whatever the keyboard layout or input method reports in event.key
      var digit = /^[0-9]$/.test(key) ? key : ((/^(?:Digit|Numpad)([0-9])$/.exec(event.code || '') || [])[1] || null);
      if ((event.altKey || event.isComposing) && digit === null) return;
      if (digit !== null) {
        code.text = ((code.selectAll ? '' : code.text) + digit).slice(0, 6);
      } else if (key === 'Backspace' || key === 'Delete') {
        code.text = code.selectAll ? '' : code.text.slice(0, -1);
      } else if (key === 'Enter') {
        code.action = 2;
        consume(event);
        return;
      } else return;
      code.selectAll = false;
      code.action = 1;
      consume(event);
    }, options);
    window.addEventListener('paste', function (event) {
      var text = event.clipboardData && event.clipboardData.getData('text').trim().toUpperCase();
      if (!text || !/^[0-9]{1,6}$/.test(text)) return;
      code.text = text;
      code.action = 1;
      code.selectAll = false;
      consume(event);
    }, options);
  },
  WebRoomReadCode: function (destination, capacity) {
    var code = Module.webRoomInput;
    if (!code || !code.action) return 0;
    var action = code.action;
    code.action = 0;
    for (var index = 0; index < code.text.length && index + 1 < capacity; index++) {
      HEAPU8[destination + index] = code.text.charCodeAt(index);
    }
    HEAPU8[destination + index] = 0;
    return action;
  },
  WebRoomStopEditing: function () {
    if (!Module.webRoomInput) return;
    Module.webRoomInput.controller.abort();
    Module.webRoomInput = null;
  },
  WebRoomSupported: function () { return typeof RTCPeerConnection === 'function' ? 1 : 0; },
  WebRoomOpen: function (code) {
    var codeText = UTF8ToString(code);
    var queue = [];
    var cancelled = new AbortController();
    var state = { queue: queue, bytes: 0, code: codeText, controller: cancelled, link: null };
    if (Module.webRoom) return 0;
    Module.webRoom = state;
    var encoder = new TextEncoder();
    var release = function () {
      if (!state.token) return;
      var token = state.token;
      state.token = null;
      fetch('/webrtc-signaling/' + state.code, { method: 'DELETE', headers: { Authorization: 'Bearer ' + token }, keepalive: true }).catch(function () {});
    };
    state.dispose = function () {
      cancelled.abort();
      if (state.link) state.link.close();
      release();
    };
    var end = function (reason) {
      if (cancelled.signal.aborted) return;
      queue.length = 0;
      var bytes = encoder.encode(reason);
      state.bytes = bytes.length;
      queue.push({ kind: 3, bytes: bytes });
      state.dispose();
    };
    var enqueue = function (kind, bytes) {
      if (cancelled.signal.aborted) return;
      if (queue.length >= 1024 || state.bytes + bytes.length > 1024 * 1024) {
        end('The room could not keep up with incoming packets.');
        return;
      }
      state.bytes += bytes.length;
      queue.push({ kind: kind, bytes: bytes });
    };
    var request = async function (path, method, signal) {
      var headers = {};
      if (state.token) headers.Authorization = 'Bearer ' + state.token;
      if (signal !== undefined) headers['Content-Type'] = 'application/json';
      var result = await fetch('/webrtc-signaling' + path, { method: method, headers: headers,
        body: signal === undefined ? undefined : JSON.stringify({ signal: signal }), signal: cancelled.signal });
      var data;
      try { data = await result.json(); }
      catch (_) { throw new Error('Restart the game server to enable multiplayer.'); }
      if (!result.ok) throw Object.assign(new Error(data.error || 'Room request failed.'), { status: result.status });
      return data;
    };
    (async function () {
      try {
        var url = new URL('StreamingAssets/WebRooms/peer.mjs', document.baseURI).href;
        var PeerLink = (await import(url)).PeerLink;
        // add ?online=0 to the game address to keep multiplayer to this computer and network
        var online = null;
        if (new URL(document.baseURI).searchParams.get('online') !== '0') {
          online = await import(new URL('StreamingAssets/WebRooms/online.mjs', document.baseURI).href);
          if (!online.onlineSupported()) online = null;
        }
        if (cancelled.signal.aborted) return;
        var link = new PeerLink(online ? { timeout: 35000, iceServers: online.iceServers, gatherLimit: 6000 } : { timeout: 35000 });
        state.link = link;
        link.addEventListener('connected', function () { enqueue(2, new Uint8Array()); });
        link.addEventListener('closed', function (event) { end(event.detail); });
        link.addEventListener('packet', function (event) { enqueue(4, new Uint8Array(event.detail.data)); });
        if (!codeText) {
          var offerText = await link.offer();
          var room = await request('', 'POST', offerText);
          state.code = room.code;
          state.token = room.token;
          if (cancelled.signal.aborted) { release(); return; }
          enqueue(1, encoder.encode(room.code));
          // whichever way the guest arrives first wins: this computer's server, or the online service
          var race = new AbortController();
          cancelled.signal.addEventListener('abort', function () { race.abort(); }, { once: true });
          var nearby = request('/' + room.code + '/answer?wait=1', 'GET').then(function (reply) {
            if (!reply.signal) throw new Error('Restart the game server to enable multiplayer.');
            return reply.signal;
          });
          var contenders = [nearby];
          if (online) contenders.push(online.hostOnline(room.code, offerText, { signal: race.signal }).catch(function (error) {
            if (!race.signal.aborted) console.warn('Online room codes are unavailable: ' + error.message);
            return new Promise(function () {});
          }));
          var answer = await Promise.race(contenders);
          race.abort();
          nearby.catch(function () {});
          await link.accept(answer);
          release();
        } else {
          var offer = null;
          try { offer = await request('/' + codeText + '/join', 'POST'); }
          catch (error) { if (!online || error.status !== 404) throw error; }
          if (offer) {
            state.token = offer.token;
            if (cancelled.signal.aborted) { release(); return; }
            await request('/' + codeText + '/answer', 'POST', await link.answer(offer.signal));
            state.token = null;
          } else {
            // not a room on this server: ask for it online
            await online.joinOnline(codeText, function (remote) { return link.answer(remote); }, { signal: cancelled.signal });
          }
        }
      } catch (error) { end(error.message || 'Room connection failed.'); }
    })();
    return 1;
  },
  WebRoomClose: function () {
    var state = Module.webRoom;
    Module.webRoom = null;
    if (state) state.dispose();
  },
  WebRoomPeek: function () {
    var event = Module.webRoom && Module.webRoom.queue[0];
    return event ? event.kind : 0;
  },
  WebRoomSize: function () {
    var event = Module.webRoom && Module.webRoom.queue[0];
    return event ? event.bytes.length : 0;
  },
  WebRoomRead: function (destination, capacity) {
    var state = Module.webRoom;
    var event = state && state.queue.shift();
    if (!event) return;
    state.bytes -= event.bytes.length;
    HEAPU8.set(event.bytes.subarray(0, capacity), destination);
  },
  WebRoomSend: function (reliable, source, length) {
    var state = Module.webRoom;
    if (!state || !state.link || length <= 0) return 0;
    try {
      if (state.link.send(reliable ? 'reliable' : 'realtime', HEAPU8.subarray(source, source + length))) return 1;
      if (reliable) state.link.close('The room could not deliver a reliable packet.');
    } catch (error) { state.link.close(error.message); }
    return 0;
  }
});
