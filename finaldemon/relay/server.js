import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, WebSocket } from "ws";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VIEWER_PATH = path.resolve(__dirname, "../viewer/index.html");

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || "0.0.0.0";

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
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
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
      res.writeHead(200, { "Content-Type": "application/json" });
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
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(html);
      });
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found");
  });

  const wss = new WebSocketServer({ server });

  wss.on("connection", (ws, req) => {
    const { roomId, role: requestedRole } = parseConnectionTarget(req.url);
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
      const peer = room[otherRole];

      if (!isBinary) {
        const text = data.toString();
        if (text.startsWith("{")) {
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
          peer.send(text);
        }
        return;
      }

      if (peer && peer.readyState === WebSocket.OPEN) {
        peer.send(data, { binary: true });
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
  server.listen(PORT, HOST, () => {
    console.log(`Tab Helper relay listening on http://${HOST}:${PORT}`);
  });
}
