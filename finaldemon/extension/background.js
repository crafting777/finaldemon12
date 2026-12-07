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
  ws: null,
  mode: "snapshot",
  remoteInput: true,
  debuggerAttached: false,
  peerConnected: false,
  lastPongAt: 0,
  latencyMs: null,
  snapshotTimer: null,
  snapshotInFlight: false,
  heartbeatTimer: null,
  lastError: null,
};

const mediaChannel = new BroadcastChannel("tab-helper-media");
mediaChannel.onmessage = (event) => {
  if (!state.running || state.mode !== "webm") return;
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return;
  if (state.ws.bufferedAmount > 1024 * 1024) return; // drop chunk on backpressure
  if (event.data instanceof ArrayBuffer) {
    state.ws.send(event.data);
  }
};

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

function buildWsUrl(relayUrl, room) {
  const cleanBase = relayUrl.trim().replace(/\/+$/, "");
  const sep = cleanBase.includes("?") ? "&" : "?";
  return `${cleanBase}${sep}room=${encodeURIComponent(room)}&role=host`;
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
    if (state.ws.bufferedAmount > 512 * 1024) return;

    state.snapshotInFlight = true;
    try {
      const tab = await chrome.tabs.get(state.tabId);
      if (!tab.active) return; // captureVisibleTab captures the active tab in windowId
      state.viewportWidth = tab.width || state.viewportWidth;
      state.viewportHeight = tab.height || state.viewportHeight;

      const dataUrl = await chrome.tabs.captureVisibleTab(state.windowId, {
        format: "jpeg",
        quality: 65,
      });

      if (state.ws?.readyState === WebSocket.OPEN) {
        state.ws.send(
          JSON.stringify({
            type: "frame",
            data: dataUrl,
            viewportWidth: state.viewportWidth,
            viewportHeight: state.viewportHeight,
            ts: Date.now(),
          })
        );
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

async function startSharing(overrides = {}) {
  if (state.running) {
    await stopSharing();
  }

  const stored = await chrome.storage.local.get(DEFAULT_CONFIG);
  const config = { ...DEFAULT_CONFIG, ...stored, ...overrides };

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || tab.id === undefined) {
    throw new Error("No active tab found");
  }

  state.running = true;
  state.tabId = tab.id;
  state.windowId = tab.windowId;
  state.viewportWidth = tab.width || 0;
  state.viewportHeight = tab.height || 0;
  state.mode = config.mode === "webm" ? "webm" : "snapshot";
  state.remoteInput = Boolean(config.remoteInput);
  state.peerConnected = false;
  state.lastError = null;
  state.latencyMs = null;

  if (state.remoteInput) {
    try {
      await attachDebugger(state.tabId);
    } catch (err) {
      state.lastError = `Debugger attach failed: ${err.message}`;
    }
  }

  const wsUrl = buildWsUrl(config.relayUrl, config.room);
  const ws = new WebSocket(wsUrl);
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
      try {
        await startWebmCapture();
      } catch (err) {
        state.lastError = `WebM capture failed: ${err.message}`;
        updateBadge();
      }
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
        updateBadge();
      } else if (msg.type === "peer_status") {
        state.peerConnected = Boolean(msg.connected);
        if (state.peerConnected) {
          await sendViewportMeta();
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
