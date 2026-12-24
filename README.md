# Movie Time

Movie Time is a Chrome Extension that allows two users to watch streaming videos together with real-time playback sync, P2P video chat, and emoji reactions.

There is no central server, no account, and no tracking: audio, video, and sync messages go directly between the two browsers over WebRTC. Public STUN servers are used only for NAT traversal.

---

## Features

- Play / pause / seek sync with leader/follower model and imperceptible soft drift correction (`±3%`)
- Built-in WebRTC video chat (draggable, resizable overlay that stays visible in fullscreen)
- Emoji reactions overlaid on the video
- Compressed offer/answer signaling (`deflate-raw` + Base64URL) for shorter shareable codes
- Local connection test (NAT check using Google + Cloudflare STUN)
- Automatic call cleanup on peer disconnect (5 s keepalive timeout + ICE state checks)
- Lazy initialization: bridge, overlay, and media helpers only start when you begin a session
- Ad-break pause handling on supported platforms

## Supported Sites

Tested directly:
- **Netflix**
- **YouTube**
- **Prime Video**

Additional providers / HTML5 fallback:
- Disney+, HBO / Max, Paramount+, Crunchyroll, Hulu, and generic sites with an HTML5 `<video>` element

*(Note: on ad-supported plans, ad detection is not yet implemented for Disney+, Max, and Paramount+.)*

---

## How It Works

1. **Both users open the video page** in Chrome on the same title.
2. **Optional: Test Connection** in the popup runs a local STUN check:
   - **Green** -> Good Connection (high chance P2P will work)
   - **Yellow** -> Uncertain (may work depending on the network)
   - **Red** -> Poor connection (symmetric NAT or blocked UDP; home Wi-Fi usually works better than mobile hotspots or corporate networks)
3. **Establish the P2P connection**:
   - User A → **Create Session** → **Generate Offer** → copy and send the code.
   - User B → **Connect to Session** → paste the offer → **Generate Answer** → copy and send it back.
   - User A → paste the answer → **Connect**.
4. **Video chat and sync** happen inside the page overlay:
   - Toggle **Sync** on both sides to activate playback synchronization.
   - Toggle mic/camera (turning the camera off swaps to a blank canvas track so the webcam LED turns off).
   - Closing the overlay ends and resets the session on both sides.

---

## Tech Stack

- TypeScript + Vite (multi-target build for Chrome MV3 and Firefox MV2)
- WebRTC (`RTCPeerConnection` + `RTCDataChannel`)
- Public STUN servers (Google, Cloudflare)
- `CompressionStream` / `DecompressionStream` (`deflate-raw`) for compact SDP codes
- Provider-based page bridge (`overlayBridge.js`) using platform player APIs where available and HTML5 `<video>` as fallback

---

## Build & Local Install

```bash
npm install
npx tsc --noEmit
npm run build
```

Target-specific builds:

```bash
npm run build:chrome   # outputs to dist/chrome
npm run build:firefox  # outputs to dist/firefox
```

To load unpacked in Chrome:
1. Open `chrome://extensions/` and enable **Developer mode**.
2. Click **Load unpacked** and select `dist/chrome`.

To package for the Chrome Web Store:

```bash
cd dist/chrome && zip -r ../../movie-time-1.5.0.zip . && cd ../..
```

---

## Notes & Limitations

- **No TURN server**: connections can fail behind strict/symmetric NATs, CGNAT, corporate firewalls, or some mobile networks.
- **Manual signaling**: offer/answer strings are exchanged externally by the users.
- **Two peers only**: designed for 1-to-1 sessions.
- **Audio/subtitles stay local**: only playback state/time is synchronized.

---

## Privacy

Movie Time does not collect, store, or transmit personal data. Media and sync traffic stay between the two users over encrypted WebRTC channels.

---

## License

This project is licensed under the GPL-3.0 License.
