import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, WebSocket } from "ws";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VIEWER_PATH = path.resolve(__dirname, "../viewer/index.html");

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || "0.0.0.0";
const MAX_ROOM_LENGTH = 64;
// Snapshots are base64 JPEGs; 16 MB comfortably covers a 4K frame while still
// stopping a single client from allocating unbounded memory on the relay.
const MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;

/** @type {Map<string, { host: WebSocket | null, friend: WebSocket | null }>} */
const rooms = new Map();

function getRoom(roomId) {
  let room = rooms.get(roomId);
  if (!room) {
    room = { host: null, friend: null };
    rooms.set(roomId, room);
  }
  return room;
}

function cleanupRoom(roomId) {
  const room = rooms.get(roomId);
  if (room && !room.host && !room.friend) {
    rooms.delete(roomId);
  }
}

function sendJson(ws, payload) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(payload));
  } catch {
    // Socket closed between the readyState check and send; ignore.
  }
}

function parseConnectionTarget(reqUrl) {
  const url = new URL(reqUrl || "/", "http://localhost");
  const pathRoom = url.pathname.replace(/^\/+/, "").split("/")[0];
  const roomId = url.searchParams.get("room") || pathRoom || "room42";
  const roleParam = url.searchParams.get("role");
  const role = roleParam === "host" || roleParam === "friend" ? roleParam : null;
  return { roomId, role };
}

export function createRelayServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://localhost");

    if (url.pathname === "/health") {
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify({ ok: true, rooms: rooms.size }));
      return;
    }

    if (url.pathname === "/" || url.pathname === "/viewer" || url.pathname === "/viewer/index.html") {
      fs.readFile(VIEWER_PATH, (err, html) => {
        if (err) {
          res.writeHead(500, { "Content-Type": "text/plain" });
          res.end("Viewer page not found");
          return;
        }
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(html);
      });
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found");
  });

  const wss = new WebSocketServer({ server, maxPayload: MAX_PAYLOAD_BYTES });

  wss.on("error", (err) => {
    console.error("WebSocket server error:", err);
  });

  wss.on("connection", (ws, req) => {
    const { roomId, role: requestedRole } = parseConnectionTarget(req.url);

    if (roomId.length > MAX_ROOM_LENGTH) {
      ws.close(1008, "Room id too long");
      return;
    }

    const room = getRoom(roomId);

    // Determine role: explicit ?role=host|friend, or first=host, second=friend
    let role = requestedRole;
    if (!role) {
      if (!room.host || room.host.readyState !== WebSocket.OPEN) {
        role = "host";
      } else {
        role = "friend";
      }
    }

    // Replace existing stale/duplicate socket for this role
    if (room[role] && room[role] !== ws) {
      try {
        room[role].close(4000, "Replaced by new connection");
      } catch {
        // ignore
      }
    }
    room[role] = ws;

    const otherRole = role === "host" ? "friend" : "host";
    sendJson(ws, {
      type: "welcome",
      role,
      room: roomId,
      peerConnected: room[otherRole]?.readyState === WebSocket.OPEN,
    });
    sendJson(room[otherRole], {
      type: "peer_status",
      peer: role,
      connected: true,
    });

    ws.on("message", (data, isBinary) => {
      // Ignore messages from a socket that has already been replaced.
      if (room[role] !== ws) return;

      const peer = room[otherRole];

      if (!isBinary) {
        const text = data.toString();
        // Only small control messages need inspecting. Snapshot frames are large
        // JSON strings; JSON.parse()-ing every frame wastes relay CPU.
        if (text.length <= 512 && text.startsWith("{")) {
          try {
            const msg = JSON.parse(text);
            if (msg.type === "ping") {
              sendJson(ws, {
                type: "pong",
                ts: msg.ts || Date.now(),
                peerConnected: peer?.readyState === WebSocket.OPEN,
              });
              return;
            }
          } catch {
            // Fall through and forward raw message
          }
        }
        if (peer && peer.readyState === WebSocket.OPEN) {
          try {
            peer.send(text);
          } catch {
            // peer closed mid-send; close handler cleans up
          }
        }
        return;
      }

      if (peer && peer.readyState === WebSocket.OPEN) {
        try {
          peer.send(data, { binary: true });
        } catch {
          // peer closed mid-send; close handler cleans up
        }
      }
    });

    ws.on("close", () => {
      if (room[role] === ws) {
        room[role] = null;
        sendJson(room[otherRole], {
          type: "peer_status",
          peer: role,
          connected: false,
        });
        cleanupRoom(roomId);
      }
    });

    ws.on("error", () => {
      // close handler will clean up
    });
  });

  return { server, wss };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { server } = createRelayServer();

  server.on("error", (err) => {
    console.error("Relay server error:", err);
    process.exit(1);
  });

  server.listen(PORT, HOST, () => {
    console.log(`Tab Helper relay listening on http://${HOST}:${PORT}`);
  });

  // Hosting platforms (Render, Fly, etc.) send SIGTERM on redeploy. Close the
  // listener so in-flight deploys don't hang, then force-exit as a fallback.
  const shutdown = (signal) => {
    console.log(`Received ${signal}, shutting down`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 5000).unref();
  };
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
}
