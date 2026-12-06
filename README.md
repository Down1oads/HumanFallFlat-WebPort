# Human Fall Flat web port

Open https://down1oads.github.io/HumanFallFlat-WebPort/ and the game loads in the browser.

## How it is hosted
- `main` branch = the GitHub Pages site: the page, the game (`Build/`), the videos, the level list.
- `data` branch = the ~1000 level files (about 5 GB). The page fetches them from `raw.githubusercontent.com`; the few files over 100 MB are stored in pieces and joined by the page.
- `tools/make-dist.py` builds both folders from the finished Unity build.

## Loading
The first visit downloads all levels (about 5.4 GB) on the loading screen and keeps them in the browser, so nothing downloads while playing and later visits start at once. A Skip button on the loading screen starts the game right away and fetches levels as they are started. If the browser has too little free storage, the preload is skipped automatically.

## Multiplayer
- Host a room, share the **6-digit room code**, the other player enters it under Multiplayer > Join.
- Game traffic goes directly between the two browsers over WebRTC. Only the first handshake goes through the free public service ntfy.sh, encrypted with a key made from the room code.
- GitHub Pages has no game server, so the page answers the room-code requests itself. With `Play-Multiplayer.cmd` (see `source/serve-web.mjs`) players on the same network use the local server instead.
- Players can see each other's IP addresses. Strict networks (some schools and offices) can block direct connections, and there is no relay fallback.
- 6 digits are easy to guess: only share the code with people you want to play with.

`source/` holds the Unity-side code (room bridge, network transport), `webrtc/` the transport code and its tests.
