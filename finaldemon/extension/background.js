const DEFAULT_CONFIG = {
  relayUrl: "ws://localhost:8080",
  room: "room42",
  mode: "snapshot", // "snapshot" | "webm"
  remoteInput: true,
  fps: 2,
};

const state = {
  running: false,
  tabId: null,
  windowId: null,
  viewportWidth: 0,
  viewportHeight: 0,
  isActiveTab: false,
  ws: null,
  mode: "snapshot",
  remoteInput: true,
  debuggerAttached: false,
  peerConnected: false,
  lastPongAt: 0,
  latencyMs: null,
  snapshotTimer: null,
  snapshotInFlight: false,
  snapshotFrameCount: 0,
  heartbeatTimer: null,
  lastError: null,
};

const mediaChannel = new BroadcastChannel("tab-helper-media");
mediaChannel.onmessage = (event) => {
  if (!state.running || state.mode !== "webm") return;
  // Stop forwarding (and effectively pause) when nobody is watching.
  if (!state.peerConnected) return;
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return;
  if (state.ws.bufferedAmount > 1024 * 1024) return; // drop chunk on backpressure
  if (event.data instanceof ArrayBuffer) {
    state.ws.send(buildVideoFrame(event.data));
  }
};

// Wire formats for binary frames: one kind byte, then payload.
//   1 = JPEG snapshot  -> [1][viewportW u32be][viewportH u32be][jpeg bytes]
//   2 = WebM chunk     -> [2][chunk bytes]
const FRAME_SNAPSHOT = 1;
const FRAME_VIDEO = 2;

function dataUrlToBytes(dataUrl) {
  const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function buildSnapshotFrame(jpegBytes, width, height) {
  const frame = new Uint8Array(9 + jpegBytes.length);
  frame[0] = FRAME_SNAPSHOT;
  const dv = new DataView(frame.buffer);
  dv.setUint32(1, width | 0);
  dv.setUint32(5, height | 0);
  frame.set(jpegBytes, 9);
  return frame.buffer;
}

function buildVideoFrame(chunk) {
  const bytes = new Uint8Array(chunk);
  const frame = new Uint8Array(1 + bytes.length);
  frame[0] = FRAME_VIDEO;
  frame.set(bytes, 1);
  return frame.buffer;
}

function updateBadge() {
  if (!state.running) {
    chrome.action.setBadgeText({ text: "" });
    return;
  }
  if (state.lastError) {
    chrome.action.setBadgeText({ text: "ERR" });
    chrome.action.setBadgeBackgroundColor({ color: "#dc2626" });
    return;
  }
  if (state.ws?.readyState === WebSocket.OPEN && state.peerConnected) {
    chrome.action.setBadgeText({ text: "ON" });
    chrome.action.setBadgeBackgroundColor({ color: "#16a34a" });
  } else {
    chrome.action.setBadgeText({ text: "WAIT" });
    chrome.action.setBadgeBackgroundColor({ color: "#d97706" });
  }
}

function normalizeRelayUrl(raw) {
  let value = String(raw || "").trim();
  if (!value) return "ws://localhost:8080";

  // Accept the https URL a hosting provider gives you and turn it into wss.
  value = value
    .replace(/^https:\/\//i, "wss://")
    .replace(/^http:\/\//i, "ws://");

  if (!/^wss?:\/\//i.test(value)) {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
      throw new Error("Relay URL must use ws:// or wss:// (https:// is accepted)");
    }
    // Bare host: local targets stay plain ws, everything else is assumed TLS.
    const isLocal = /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(value);
    value = `${isLocal ? "ws" : "wss"}://${value}`;
  }

  try {
    const parsed = new URL(value);
    parsed.hash = "";
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    throw new Error("Relay URL is not a valid URL");
  }
}

function buildWsUrl(relayUrl, room) {
  const url = new URL(normalizeRelayUrl(relayUrl));
  url.searchParams.set("room", String(room || "").trim() || "room42");
  url.searchParams.set("role", "host");
  return url.toString();
}

async function ensureOffscreenDocument() {
  const existing = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
  });
  if (existing.length > 0) return;

  await chrome.offscreen.createDocument({
    url: "offscreen.html",
    reasons: ["USER_MEDIA"],
    justification: "Encode captured tab MediaStream to WebM chunks.",
  });
}

async function closeOffscreenDocument() {
  try {
    await chrome.runtime.sendMessage({ target: "offscreen", type: "stop-capture" });
  } catch {
    // ignore if offscreen is not open
  }
  try {
    const existing = await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
    });
    if (existing.length > 0) {
      await chrome.offscreen.closeDocument();
    }
  } catch {
    // ignore
  }
}

async function attachDebugger(tabId) {
  if (state.debuggerAttached) return;
  await chrome.debugger.attach({ tabId }, "1.3");
  state.debuggerAttached = true;
}

async function detachDebugger() {
  if (!state.debuggerAttached || state.tabId === null) return;
  try {
    await chrome.debugger.detach({ tabId: state.tabId });
  } catch {
    // already detached
  } finally {
    state.debuggerAttached = false;
  }
}

chrome.debugger.onDetach.addListener((source) => {
  if (source.tabId === state.tabId) {
    state.debuggerAttached = false;
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (state.running && tabId === state.tabId) {
    stopSharing();
  }
});

chrome.tabs.onActivated.addListener(({ tabId }) => {
  if (state.running) {
    state.isActiveTab = tabId === state.tabId;
  }
});

chrome.windows.onFocusChanged.addListener((windowId) => {
  if (state.running) {
    state.isActiveTab =
      windowId !== chrome.windows.WINDOW_ID_NONE && windowId === state.windowId;
  }
});

function getModifiersMask(msg) {
  let mask = 0;
  if (msg.altKey) mask |= 1;
  if (msg.ctrlKey) mask |= 2;
  if (msg.metaKey) mask |= 4;
  if (msg.shiftKey) mask |= 8;
  return mask;
}

const SPECIAL_KEY_CODES = {
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  Shift: 16,
  Control: 17,
  Alt: 18,
  Escape: 27,
  Space: 32,
  " ": 32,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Delete: 46,
};

async function handleControlMessage(msg) {
  if (!state.running || !state.remoteInput || !state.debuggerAttached || state.tabId === null) {
    return;
  }

  const target = { tabId: state.tabId };

  if (msg.type === "click") {
    const x = Number(msg.x) || 0;
    const y = Number(msg.y) || 0;
    const button = msg.button === "right" ? "right" : msg.button === "middle" ? "middle" : "left";
    const clickCount = Number(msg.clickCount) || 1;
    const modifiers = getModifiersMask(msg);

    await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x,
      y,
      modifiers,
    });
    await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button,
      clickCount,
      modifiers,
    });
    await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button,
      clickCount,
      modifiers,
    });
    return;
  }

  if (msg.type === "wheel") {
    await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: Number(msg.x) || 0,
      y: Number(msg.y) || 0,
      deltaX: Number(msg.deltaX) || 0,
      deltaY: Number(msg.deltaY) || 0,
    });
    return;
  }

  if (msg.type === "key") {
    const key = String(msg.key || "");
    if (!key) return;

    const modifiers = getModifiersMask(msg);
    const isPrintable = key.length === 1 && !msg.ctrlKey && !msg.metaKey && !msg.altKey;
    const vk = SPECIAL_KEY_CODES[key] ?? (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);

    const basePayload = {
      key,
      code: msg.code || undefined,
      windowsVirtualKeyCode: vk || undefined,
      nativeVirtualKeyCode: vk || undefined,
      modifiers,
    };

    await chrome.debugger.sendCommand(target, "Input.dispatchKeyEvent", {
      ...basePayload,
      type: isPrintable ? "keyDown" : "rawKeyDown",
      ...(isPrintable ? { text: key, unmodifiedText: key } : {}),
    });

    if (key === "Enter") {
      await chrome.debugger.sendCommand(target, "Input.dispatchKeyEvent", {
        ...basePayload,
        type: "char",
        text: "\r",
        unmodifiedText: "\r",
      });
    }

    await chrome.debugger.sendCommand(target, "Input.dispatchKeyEvent", {
      ...basePayload,
      type: "keyUp",
    });
  }
}

async function sendViewportMeta() {
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN || state.tabId === null) return;
  try {
    const tab = await chrome.tabs.get(state.tabId);
    if (tab.width && tab.height) {
      state.viewportWidth = tab.width;
      state.viewportHeight = tab.height;
      state.ws.send(
        JSON.stringify({
          type: "meta",
          mode: state.mode,
          viewportWidth: tab.width,
          viewportHeight: tab.height,
        })
      );
    }
  } catch {
    // ignore
  }
}

function startSnapshotLoop(fps) {
  const intervalMs = Math.max(200, Math.round(1000 / Math.max(1, fps || 2)));
  state.snapshotTimer = setInterval(async () => {
    if (!state.running || state.snapshotInFlight) return;
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return;
    if (!state.peerConnected) return; // don't encode while nobody is watching
    if (!state.isActiveTab) return; // captureVisibleTab only captures the active tab
    if (state.ws.bufferedAmount > 512 * 1024) return; // backpressure

    state.snapshotInFlight = true;
    try {
      const dataUrl = await chrome.tabs.captureVisibleTab(state.windowId, {
        format: "jpeg",
        quality: 65,
      });

      // Refresh viewport dimensions occasionally (window may have been resized).
      if (++state.snapshotFrameCount % 30 === 0) {
        const tab = await chrome.tabs.get(state.tabId);
        if (tab.width && tab.height) {
          state.viewportWidth = tab.width;
          state.viewportHeight = tab.height;
        }
      }

      if (
        state.ws?.readyState === WebSocket.OPEN &&
        state.peerConnected &&
        state.isActiveTab
      ) {
        const jpeg = dataUrlToBytes(dataUrl);
        state.ws.send(buildSnapshotFrame(jpeg, state.viewportWidth, state.viewportHeight));
      }
    } catch (err) {
      // Transient errors can happen during tab navigation
      console.debug("Snapshot error:", err?.message || err);
    } finally {
      state.snapshotInFlight = false;
    }
  }, intervalMs);
}

async function startWebmCapture() {
  await ensureOffscreenDocument();
  const streamId = await chrome.tabCapture.getMediaStreamId({
    targetTabId: state.tabId,
  });
  await chrome.runtime.sendMessage({
    target: "offscreen",
    type: "start-capture",
    streamId,
  });
  await sendViewportMeta();
}

async function startWebmCaptureSafely() {
  try {
    await startWebmCapture();
  } catch (err) {
    state.lastError = `WebM capture failed: ${err.message}`;
    updateBadge();
  }
}

async function pauseWebmCapture() {
  try {
    await chrome.runtime.sendMessage({ target: "offscreen", type: "stop-capture" });
  } catch {
    // offscreen document may already be closed
  }
}

async function startSharing(overrides = {}) {
  if (state.running) {
    await stopSharing();
  }

  const stored = await chrome.storage.local.get(DEFAULT_CONFIG);
  const config = { ...DEFAULT_CONFIG, ...stored, ...overrides };

  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab || tab.id === undefined) {
    throw new Error("No active tab found");
  }

  // Build/validate before mutating state so a bad URL can't leave us "running".
  const wsUrl = buildWsUrl(config.relayUrl, config.room);

  state.running = true;
  state.tabId = tab.id;
  state.windowId = tab.windowId;
  state.viewportWidth = tab.width || 0;
  state.viewportHeight = tab.height || 0;
  state.isActiveTab = true;
  state.mode = config.mode === "webm" ? "webm" : "snapshot";
  state.remoteInput = Boolean(config.remoteInput);
  state.peerConnected = false;
  state.lastError = null;
  state.latencyMs = null;
  state.snapshotFrameCount = 0;

  if (state.remoteInput) {
    try {
      await attachDebugger(state.tabId);
    } catch (err) {
      state.lastError = `Debugger attach failed: ${err.message}`;
    }
  }

  let ws;
  try {
    ws = new WebSocket(wsUrl);
  } catch (err) {
    state.running = false;
    state.ws = null;
    if (state.remoteInput) await detachDebugger();
    state.tabId = null;
    state.windowId = null;
    throw new Error(`Could not open WebSocket: ${err.message}`);
  }
  state.ws = ws;
  ws.onopen = async () => {
    state.lastError = null;
    updateBadge();
    await sendViewportMeta();

    state.heartbeatTimer = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "ping", ts: Date.now() }));
      }
    }, 2000);

    if (state.mode === "webm") {
      // Start WebM only once a peer is connected (see welcome/peer_status).
      // If the friend is already waiting, welcome arrives right after open.
    } else {
      startSnapshotLoop(config.fps);
    }
  };

  ws.onmessage = async (event) => {
    if (typeof event.data !== "string") return;
    try {
      const msg = JSON.parse(event.data);
      if (msg.type === "welcome") {
        state.peerConnected = Boolean(msg.peerConnected);
        if (state.peerConnected && state.mode === "webm") {
          await startWebmCaptureSafely();
        }
        updateBadge();
      } else if (msg.type === "peer_status") {
        const wasConnected = state.peerConnected;
        state.peerConnected = Boolean(msg.connected);
        if (state.peerConnected) {
          await sendViewportMeta();
          if (state.mode === "webm") {
            await startWebmCaptureSafely();
          }
        } else if (wasConnected && state.mode === "webm") {
          // Pause encoding while nobody is watching.
          await pauseWebmCapture();
        }
        updateBadge();
      } else if (msg.type === "pong") {
        state.lastPongAt = Date.now();
        if (typeof msg.ts === "number") {
          state.latencyMs = Math.max(0, Date.now() - msg.ts);
        }
        if (typeof msg.peerConnected === "boolean") {
          state.peerConnected = msg.peerConnected;
        }
        updateBadge();
      } else {
        await handleControlMessage(msg);
      }
    } catch (err) {
      console.debug("Control message error:", err?.message || err);
    }
  };

  ws.onerror = () => {
    state.lastError = "WebSocket error";
    updateBadge();
  };

  ws.onclose = () => {
    if (state.ws === ws && state.running) {
      stopSharing();
    }
  };

  updateBadge();
  return getStatus();
}

async function stopSharing() {
  state.running = false;
  if (state.snapshotTimer) {
    clearInterval(state.snapshotTimer);
    state.snapshotTimer = null;
  }
  if (state.heartbeatTimer) {
    clearInterval(state.heartbeatTimer);
    state.heartbeatTimer = null;
  }
  if (state.ws) {
    try {
      state.ws.close();
    } catch {
      // ignore
    }
    state.ws = null;
  }
  await closeOffscreenDocument();
  await detachDebugger();
  state.tabId = null;
  state.windowId = null;
  state.isActiveTab = false;
  state.peerConnected = false;
  updateBadge();
  return getStatus();
}

function getStatus() {
  return {
    running: state.running,
    tabId: state.tabId,
    mode: state.mode,
    remoteInput: state.remoteInput,
    debuggerAttached: state.debuggerAttached,
    wsConnected: state.ws?.readyState === WebSocket.OPEN,
    peerConnected: state.peerConnected,
    latencyMs: state.latencyMs,
    lastError: state.lastError,
  };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target === "offscreen") return false;

  if (msg?.type === "get-status") {
    sendResponse(getStatus());
    return false;
  }

  if (msg?.type === "start-sharing") {
    startSharing(msg.config)
      .then((status) => sendResponse({ ok: true, status }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg?.type === "stop-sharing") {
    stopSharing()
      .then((status) => sendResponse({ ok: true, status }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  return false;
});
