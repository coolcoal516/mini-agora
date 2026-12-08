export function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function basename(filePath) {
  if (!filePath) return "";
  const parts = String(filePath).split(/[\\/]/);
  return parts[parts.length - 1] || filePath;
}

export function formatDuration(ms) {
  if (!ms || ms < 0) return "0.0s";
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60000);
  const s = ((ms % 60000) / 1000).toFixed(0).padStart(2, "0");
  return `${m}m${s}s`;
}

export function filePreviewUrl(roomId, absPath) {
  return `/api/files?roomId=${encodeURIComponent(roomId || "")}&path=${encodeURIComponent(absPath)}`;
}

async function req(url, options = {}) {
  const res = await fetch(url, {
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `请求失败 (${res.status})`);
  }
  return data;
}

export const api = {
  bootstrap: () => req("/api/bootstrap"),
  health: () => req("/api/health"),
  checkDir: (dirPath) => req(`/api/check-dir?path=${encodeURIComponent(dirPath || "")}`),
  stopAll: () => req("/api/stop", { method: "POST" }),

  createProject: (body) => req("/api/projects", { method: "POST", body: JSON.stringify(body) }),
  updateProject: (id, body) =>
    req(`/api/projects/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(body) }),
  deleteProject: (id) => req(`/api/projects/${encodeURIComponent(id)}`, { method: "DELETE" }),

  createRoom: (body) => req("/api/rooms", { method: "POST", body: JSON.stringify(body) }),
  updateRoom: (id, body) =>
    req(`/api/rooms/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(body) }),
  deleteRoom: (id) => req(`/api/rooms/${encodeURIComponent(id)}`, { method: "DELETE" }),

  getRoomMessages: (roomId) => req(`/api/rooms/${encodeURIComponent(roomId)}/messages`),
  sendMessage: (roomId, body) =>
    req(`/api/rooms/${encodeURIComponent(roomId)}/messages`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  resetSessions: (roomId) =>
    req(`/api/rooms/${encodeURIComponent(roomId)}/reset-sessions`, { method: "POST" }),

  listRoles: () => req("/api/roles"),
  createRole: (body) => req("/api/roles", { method: "POST", body: JSON.stringify(body) }),
  updateRole: (id, body) =>
    req(`/api/roles/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(body) }),
  deleteRole: (id) => req(`/api/roles/${encodeURIComponent(id)}`, { method: "DELETE" }),

  uploadImage: (body) => req("/api/upload", { method: "POST", body: JSON.stringify(body) }),
};

export function connectWs(onMessage) {
  let ws = null;
  let closed = false;
  let retryMs = 800;

  function open() {
    if (closed) return;
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    ws = new WebSocket(`${proto}//${location.host}/ws`);
    ws.addEventListener("open", () => {
      retryMs = 800;
    });
    ws.addEventListener("message", (ev) => {
      try {
        onMessage(JSON.parse(ev.data));
      } catch {
        // Ignore malformed
      }
    });
    ws.addEventListener("close", () => {
      if (!closed) {
        setTimeout(open, retryMs);
        retryMs = Math.min(5000, retryMs * 1.5);
      }
    });
  }

  open();
  return () => {
    closed = true;
    ws?.close();
  };
}
