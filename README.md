# Human Fall Flat web port: networking code

This repository holds the **multiplayer networking code** of a browser port of Human Fall Flat. It does **not** contain the game.
Human Fall Flat is a paid game, so its files (the build is about 5.4 GB) are not published here, and GitHub Pages could not host that size anyway.

## What is here
- `webrtc/` - the browser-to-browser transport (`peer.mjs`), the online room-code exchange (`online.mjs`), the same-network room server (`rooms.mjs`) and their tests.
- `source/` - the Unity side: `WebPortRooms.jslib` (JavaScript bridge), `NetTransportWebLocal.cs` (network transport) and `serve-web.mjs` (local web server).
- `webrtc/index.html` - a standalone page that checks whether two browsers can connect (also published on GitHub Pages).

## How multiplayer works
- Game traffic goes directly between the players' browsers over WebRTC data channels. One browser hosts the match, one guest joins.
- Only the first handshake uses the free public service ntfy.sh. Each message is compressed and encrypted with a key derived from the room code and sent under a hashed channel name.
- Players on the same network can find each other through the local server (`serve-web.mjs --lan`) instead.
- Players can see each other's IP addresses. Strict networks (some schools and offices) can block direct connections, and there is no relay fallback.

Run the tests with `node webrtc/check-peer.mjs`, `check-online.mjs` and `check-rooms.mjs`.
