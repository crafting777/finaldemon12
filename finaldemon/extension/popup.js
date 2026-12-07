const DEFAULT_CONFIG = {
  relayUrl: "ws://localhost:8080",
  room: "room42",
  mode: "snapshot",
  remoteInput: true,
};

const relayUrlInput = document.getElementById("relayUrl");
const roomInput = document.getElementById("room");
const modeSelect = document.getElementById("mode");
const remoteInputCheckbox = document.getElementById("remoteInput");
const toggleBtn = document.getElementById("toggleBtn");
const copyLinkBtn = document.getElementById("copyLinkBtn");
const statusPill = document.getElementById("status-pill");
const metaEl = document.getElementById("meta");
const errorEl = document.getElementById("error");

function renderStatus(status) {
  if (!status || !status.running) {
    statusPill.textContent = "Idle";
    statusPill.className = "pill";
    toggleBtn.textContent = "Start Sharing Active Tab";
    toggleBtn.className = "";
    metaEl.textContent = "Click Start on the tab you want to share.";
    errorEl.textContent = status?.lastError || "";
    return;
  }

  toggleBtn.textContent = "Stop Sharing";
  toggleBtn.className = "stop";

  if (status.lastError) {
    statusPill.textContent = "Error";
    statusPill.className = "pill err";
  } else if (status.wsConnected && status.peerConnected) {
    statusPill.textContent = "Live";
    statusPill.className = "pill on";
  } else {
    statusPill.textContent = "Waiting";
    statusPill.className = "pill wait";
  }

  const parts = [
    `Mode: ${status.mode}`,
    `Relay: ${status.wsConnected ? "connected" : "connecting"}`,
    `Friend: ${status.peerConnected ? "connected" : "not connected"}`,
  ];
  if (typeof status.latencyMs === "number") {
    parts.push(`Ping: ${status.latencyMs}ms`);
  }
  metaEl.textContent = parts.join(" · ");
  errorEl.textContent = status.lastError || "";
}

async function loadInitial() {
  const config = await chrome.storage.local.get(DEFAULT_CONFIG);
  relayUrlInput.value = config.relayUrl;
  roomInput.value = config.room;
  modeSelect.value = config.mode;
  remoteInputCheckbox.checked = Boolean(config.remoteInput);

  const status = await chrome.runtime.sendMessage({ type: "get-status" });
  renderStatus(status);
}

async function saveConfig() {
  const config = {
    relayUrl: relayUrlInput.value.trim() || DEFAULT_CONFIG.relayUrl,
    room: roomInput.value.trim() || DEFAULT_CONFIG.room,
    mode: modeSelect.value,
    remoteInput: remoteInputCheckbox.checked,
  };
  await chrome.storage.local.set(config);
  return config;
}

toggleBtn.addEventListener("click", async () => {
  const current = await chrome.runtime.sendMessage({ type: "get-status" });
  if (current?.running) {
    const res = await chrome.runtime.sendMessage({ type: "stop-sharing" });
    renderStatus(res?.status);
    return;
  }

  const config = await saveConfig();
  const res = await chrome.runtime.sendMessage({ type: "start-sharing", config });
  if (!res?.ok) {
    errorEl.textContent = res?.error || "Failed to start sharing";
    return;
  }
  renderStatus(res.status);
});

copyLinkBtn.addEventListener("click", async () => {
  const config = await saveConfig();
  let link;
  try {
    const url = new URL(
      config.relayUrl.replace(/^ws:/i, "http:").replace(/^wss:/i, "https:")
    );
    url.searchParams.set("room", config.room);
    link = url.toString();
  } catch {
    link = `${config.relayUrl.replace(/\/+$/, "")}/?room=${encodeURIComponent(config.room)}`;
  }
  try {
    await navigator.clipboard.writeText(link);
    copyLinkBtn.textContent = "Copied!";
    setTimeout(() => {
      copyLinkBtn.textContent = "Copy viewer link";
    }, 1500);
  } catch {
    copyLinkBtn.textContent = "Copy failed";
    setTimeout(() => {
      copyLinkBtn.textContent = "Copy viewer link";
    }, 1500);
  }
});

setInterval(async () => {
  try {
    const status = await chrome.runtime.sendMessage({ type: "get-status" });
    renderStatus(status);
  } catch {
    // ignore
  }
}, 1000);

loadInitial();
