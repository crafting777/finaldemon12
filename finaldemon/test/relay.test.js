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

test("relay replaces a stale socket for the same role", async (t) => {
  const { server, wss } = createRelayServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseWs = `ws://127.0.0.1:${port}`;

  t.after(() => {
    for (const client of wss.clients) client.terminate();
    wss.close();
    server.close();
    server.closeAllConnections?.();
  });

  const host1 = await connectWs(`${baseWs}/?room=dup&role=host`);
  await host1.nextMessage(); // welcome

  const closed = new Promise((resolve) => host1.once("close", resolve));
  const host2 = await connectWs(`${baseWs}/?room=dup&role=host`);
  const welcome = JSON.parse((await host2.nextMessage()).data.toString());
  assert.equal(welcome.role, "host");

  assert.equal(await closed, 4000);
  host2.close();
});

test("relay rejects room ids longer than 64 characters", async (t) => {
  const { server, wss } = createRelayServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  t.after(() => {
    for (const client of wss.clients) client.terminate();
    wss.close();
    server.close();
    server.closeAllConnections?.();
  });

  const code = await new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/?room=${"x".repeat(65)}&role=host`);
    ws.once("close", resolve);
    ws.once("error", reject);
  });

  assert.equal(code, 1008);
});

test("relay forwards malformed JSON-looking text verbatim", async (t) => {
  const { server, wss } = createRelayServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseWs = `ws://127.0.0.1:${port}`;

  t.after(() => {
    for (const client of wss.clients) client.terminate();
    wss.close();
    server.close();
    server.closeAllConnections?.();
  });

  const host = await connectWs(`${baseWs}/?room=malformed&role=host`);
  await host.nextMessage();
  const friend = await connectWs(`${baseWs}/?room=malformed&role=friend`);
  await friend.nextMessage();
  await host.nextMessage(); // peer_status

  friend.send("{this is not json");
  const forwarded = await host.nextMessage();
  assert.equal(forwarded.data.toString(), "{this is not json");

  host.close();
  friend.close();
});

test("relay forwards large snapshot frames intact", async (t) => {
  const { server, wss } = createRelayServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseWs = `ws://127.0.0.1:${port}`;

  t.after(() => {
    for (const client of wss.clients) client.terminate();
    wss.close();
    server.close();
    server.closeAllConnections?.();
  });

  const host = await connectWs(`${baseWs}/?room=large&role=host`);
  await host.nextMessage();
  const friend = await connectWs(`${baseWs}/?room=large&role=friend`);
  await friend.nextMessage();
  await host.nextMessage(); // peer_status

  const big = "x".repeat(300 * 1024);
  host.send(JSON.stringify({ type: "frame", data: big }));
  const received = await friend.nextMessage();
  assert.equal(JSON.parse(received.data.toString()).data.length, big.length);

  host.close();
  friend.close();
});
