import test from "node:test";
import assert from "node:assert/strict";
import { WebSocket } from "ws";
import { createRelayServer } from "../relay/server.js";

function connectWs(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const queue = [];
    const waiters = [];

    ws.on("message", (data, isBinary) => {
      const item = { data, isBinary };
      if (waiters.length > 0) {
        waiters.shift()(item);
      } else {
        queue.push(item);
      }
    });

    ws.nextMessage = () => {
      if (queue.length > 0) {
        return Promise.resolve(queue.shift());
      }
      return new Promise((res) => waiters.push(res));
    };

    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

test("relay pairs host and friend, forwards binary + JSON, and handles ping/pong", async (t) => {
  const { server, wss } = createRelayServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseHttp = `http://127.0.0.1:${port}`;
  const baseWs = `ws://127.0.0.1:${port}`;

  t.after(() => {
    for (const client of wss.clients) {
      client.terminate();
    }
    wss.close();
    server.close();
    server.closeAllConnections?.();
  });

  // 1. Health & viewer HTML endpoints
  const healthRes = await fetch(`${baseHttp}/health`);
  assert.equal(healthRes.status, 200);
  const healthJson = await healthRes.json();
  assert.equal(healthJson.ok, true);

  const viewerRes = await fetch(`${baseHttp}/`);
  assert.equal(viewerRes.status, 200);
  const viewerHtml = await viewerRes.text();
  assert.match(viewerHtml, /Tab Helper Viewer/);

  // 2. Host connects first
  const host = await connectWs(`${baseWs}/?room=testroom&role=host`);
  const hostWelcome = JSON.parse((await host.nextMessage()).data.toString());
  assert.equal(hostWelcome.type, "welcome");
  assert.equal(hostWelcome.role, "host");
  assert.equal(hostWelcome.peerConnected, false);

  // 3. Friend connects second
  const friend = await connectWs(`${baseWs}/?room=testroom&role=friend`);
  const friendWelcome = JSON.parse((await friend.nextMessage()).data.toString());
  assert.equal(friendWelcome.type, "welcome");
  assert.equal(friendWelcome.role, "friend");
  assert.equal(friendWelcome.peerConnected, true);

  const notice = JSON.parse((await host.nextMessage()).data.toString());
  assert.equal(notice.type, "peer_status");
  assert.equal(notice.peer, "friend");
  assert.equal(notice.connected, true);

  // 4. Host -> Friend binary chunk
  const payload = Buffer.from([1, 2, 3, 4, 5]);
  host.send(payload);
  const binMsg = await friend.nextMessage();
  assert.equal(binMsg.isBinary, true);
  assert.deepEqual(Buffer.from(binMsg.data), payload);

  // 5. Friend -> Host control JSON
  friend.send(JSON.stringify({ type: "click", x: 420, y: 300 }));
  const ctrlMsg = JSON.parse((await host.nextMessage()).data.toString());
  assert.deepEqual(ctrlMsg, { type: "click", x: 420, y: 300 });

  // 6. Heartbeat ping -> pong
  friend.send(JSON.stringify({ type: "ping", ts: 12345 }));
  const pongMsg = JSON.parse((await friend.nextMessage()).data.toString());
  assert.equal(pongMsg.type, "pong");
  assert.equal(pongMsg.ts, 12345);
  assert.equal(pongMsg.peerConnected, true);

  // 7. Room isolation
  const other = await connectWs(`${baseWs}/otherroom`);
  const otherWelcome = JSON.parse((await other.nextMessage()).data.toString());
  assert.equal(otherWelcome.role, "host");
  assert.equal(otherWelcome.peerConnected, false);

  host.close();
  friend.close();
  other.close();
});
