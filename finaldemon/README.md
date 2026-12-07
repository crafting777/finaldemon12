# Tab Helper

Two-sided tab sharing and remote input over a single persistent WebSocket relay:

- **`relay/`** — Node.js WebSocket relay (`server.js`) + `Caddyfile` for TLS (`wss://` on port 443). Also serves the viewer HTML at `/`.
- **`extension/`** — Chrome MV3 extension ("Tab Helper") for the host Mac:
  - Captures the active tab via **Snapshot mode** (`chrome.tabs.captureVisibleTab`, ~2 FPS JPEG — reliable V1) or **Video Stream mode** (`chrome.tabCapture` + `offscreen` + `MediaRecorder` WebM).
  - Injects remote mouse clicks, wheel scroll, and keyboard events via `chrome.debugger` (`Input.dispatchMouseEvent` / `Input.dispatchKeyEvent`).
  - Maps coordinates using CSS viewport dimensions so Retina/HiDPI scaling stays accurate.
- **`viewer/`** — Plain HTML viewer (`index.html`) for the friend's browser:
  - Renders incoming JPEG snapshots (`<img>`) or WebM chunks (`<video>` + `MediaSource` Extensions).
  - Scales click coordinates to the host tab's viewport and forwards keyboard/scroll events when focused.
  - Sends a 2s heartbeat (`ping`/`pong`) and displays live connection + peer status.

## Local Quick Start

1. **Install dependencies & start the relay:**
   ```bash
   npm install
   npm start
   ```
   The relay listens on `http://0.0.0.0:8080` by default (`PORT` env var overrides).

2. **Load the Chrome extension (Side A — Host):**
   - Open `chrome://extensions`
   - Enable **Developer mode**
   - Click **Load unpacked** and select the `extension/` folder
   - Navigate to any tab, click the **Tab Helper** extension icon, keep `ws://localhost:8080` and room `room42`, and click **Start Sharing Active Tab**.

3. **Open the Viewer (Side B — Friend):**
   - Open `http://localhost:8080/?room=room42` in another browser/window (or open `viewer/index.html` directly).
   - Click **Connect**.

## Share Over the Internet (no VPS, quick tunnel)

1. Start the relay in one terminal: `npm start`
2. In a second terminal start a quick Cloudflare tunnel:
   ```bash
   npm run tunnel
   # same as: cloudflared tunnel --url http://localhost:8080 --protocol http2 --no-autoupdate
   ```
   `--protocol http2` matters on networks that block outbound UDP/QUIC (many campus/guest Wi-Fi
   networks do). If `cloudflared` reports "handshake did not complete in time", it fell back to
   QUIC and the tunnel will never register — force HTTP/2 as shown above.
3. Cloudflared prints a `https://<random>.trycloudflare.com` URL. Use it for both sides:
   - Host extension: set **Relay WebSocket URL** to `wss://<random>.trycloudflare.com` and room `room42`.
   - Friend: open `https://<random>.trycloudflare.com/?room=room42`.
4. The URL changes every time the tunnel restarts, and the tunnel only lives while both
   `npm start` and `npm run tunnel` are running.

## Production Deployment (WSS on Port 443)

1. Run `node relay/server.js` on a VPS (listening on `localhost:8080`).
2. Point your domain to the VPS and run Caddy with `relay/Caddyfile`:
   ```caddyfile
   your-relay.example.com {
       reverse_proxy localhost:8080
   }
   ```
3. In the extension popup, set Relay WebSocket URL to `wss://your-relay.example.com`.
4. Your friend opens `https://your-relay.example.com/?room=room42`.

## Tests

```bash
npm test
```
