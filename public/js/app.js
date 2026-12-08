import { api, connectWs, escapeHtml, filePreviewUrl, formatDuration } from "./api.js";
import { createLightbox } from "./lightbox.js";
import { renderProjectTree, renderRoleList } from "./sidebar.js";
import { renderChatFeed } from "./chat.js";

const state = {
  projects: [],
  roles: [],
  drivers: [],
  health: null,
  activeRoomId: null,
  activeRoom: null,
  activeRoomIsGit: false,
  messages: [],
  sessions: [],
  selectedTargetSlug: "",
  pendingImagesByRoom: new Map(), // roomId -> [{ path, url, name }]
  running: { running: false },
  streaming: null, // { roomId, role, startedAt, text, tools }
  selectedRoleId: null,
  entityModalMode: null, // 'new-project' | 'edit-project' | 'new-room' | 'edit-room'
  entityModalRefId: null,
};

const els = {
  projectTree: document.getElementById("project-tree"),
  roleCount: document.getElementById("role-count"),
  roomTitle: document.getElementById("room-title"),
  roomWorkspace: document.getElementById("room-workspace"),
  gitBadge: document.getElementById("git-badge"),
  sessionsBar: document.getElementById("sessions-bar"),
  runStatusPill: document.getElementById("run-status-pill"),
  runStatusText: document.getElementById("run-status-text"),
  relayCounterVal: document.getElementById("relay-counter-val"),
  chatFeed: document.getElementById("chat-feed"),
  mentionBar: document.getElementById("mention-bar"),
  pendingImages: document.getElementById("pending-images"),
  composerWrap: document.getElementById("composer-wrap"),
  textarea: document.getElementById("composer-textarea"),
  maxRelaysInput: document.getElementById("input-max-relays"),
  fileInput: document.getElementById("file-input"),
  btnSend: document.getElementById("btn-send"),
  btnStopAll: document.getElementById("btn-stop-all"),
  btnHealth: document.getElementById("btn-health"),
  healthBanner: document.getElementById("health-banner"),
  healthModal: document.getElementById("health-modal"),
  healthModalBody: document.getElementById("health-modal-body"),
  rolesModal: document.getElementById("roles-modal"),
  rolesList: document.getElementById("roles-list"),
  roleForm: document.getElementById("role-form"),
  entityModal: document.getElementById("entity-modal"),
  entityModalTitle: document.getElementById("entity-modal-title"),
  entityForm: document.getElementById("entity-form"),
  toast: document.getElementById("toast"),
};

let toastTimer = null;
function showToast(msg) {
  els.toast.textContent = msg;
  els.toast.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.add("hidden"), 2800);
}

async function copyText(text, successMsg = "已复制到剪贴板") {
  try {
    await navigator.clipboard.writeText(text);
    showToast(successMsg);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
    showToast(successMsg);
  }
}

const lightbox = createLightbox({ onToast: showToast });

// ---------------- Renderers ----------------
function renderAll() {
  els.roleCount.textContent = String(state.roles.length);
  renderProjectTree({
    container: els.projectTree,
    projects: state.projects,
    activeRoomId: state.activeRoomId,
    onSelectRoom: (id) => selectRoom(id),
    onNewRoom: (projId) => openEntityModal("new-room", projId),
    onEditProject: (projId) => openEntityModal("edit-project", projId),
    onDeleteRoom: (roomId) => deleteRoom(roomId),
  });
  renderTopbar();
  renderSessionsBar();
  renderMentionBar();
  renderPendingImages();
  renderChatFeed({
    container: els.chatFeed,
    messages: state.messages,
    roles: state.roles,
    roomId: state.activeRoomId,
    streamingState: state.streaming,
    onPreviewImage: (url, rawPath) => lightbox.open(url, rawPath),
    onCopyCommand: (cmd) => copyText(cmd, `已复制终端接管命令：${cmd}`),
  });
}

function renderTopbar() {
  const room = state.activeRoom;
  if (!room) {
    els.roomTitle.textContent = "请选择或新建群聊";
    els.roomWorkspace.textContent = "未绑定";
    els.gitBadge.classList.add("hidden");
    els.relayCounterVal.textContent = "0/0";
  } else {
    els.roomTitle.textContent = room.title;
    els.roomWorkspace.textContent =
      room.workspace_dir || "未绑定（点击“设置目录”绑定项目文件夹）";
    els.relayCounterVal.textContent = `${room.remaining_relays}/${room.max_relays}`;
    if (document.activeElement !== els.maxRelaysInput) {
      els.maxRelaysInput.value = String(room.max_relays || 4);
    }

    if (room.workspace_dir) {
      els.gitBadge.classList.remove("hidden");
      if (state.activeRoomIsGit) {
        els.gitBadge.className = "badge badge-ok";
        els.gitBadge.textContent = "Git 追踪已就绪";
      } else {
        els.gitBadge.className = "badge badge-warn";
        els.gitBadge.textContent = "普通目录（建议 git init 兜底）";
      }
    } else {
      els.gitBadge.classList.add("hidden");
    }
  }

  updateRunningTicker();
}

function updateRunningTicker() {
  const pill = els.runStatusPill;
  const txt = els.runStatusText;

  if (state.running?.running) {
    const elapsed = formatDuration(Date.now() - state.running.startedAt);
    pill.className = "status-pill status-running";
    txt.textContent = `${state.running.roleName || state.running.roleSlug} 运行中 · ${elapsed}`;
    const streamElapsed = document.getElementById("streaming-elapsed");
    if (streamElapsed && state.streaming) {
      streamElapsed.textContent = formatDuration(Date.now() - state.streaming.startedAt);
    }
  } else if (state.activeRoom?.status === "halted" && state.activeRoom?.halt_reason) {
    pill.className = "status-pill status-halted";
    txt.textContent = `已熔断暂停`;
  } else {
    pill.className = "status-pill status-idle";
    txt.textContent = "待命 · 0 消耗";
  }
}

function renderSessionsBar() {
  const valid = (state.sessions || []).filter((s) => s.resume_command);
  if (valid.length === 0) {
    els.sessionsBar.classList.add("hidden");
    return;
  }
  els.sessionsBar.classList.remove("hidden");
  els.sessionsBar.innerHTML =
    `<span>原生会话记忆（点击复制终端接管）：</span>` +
    valid
      .map(
        (s) => `
      <span class="session-chip">
        <span>@${escapeHtml(s.role_slug)}</span>
        <button data-copy-session="${escapeHtml(s.resume_command)}" title="${escapeHtml(s.resume_command)}">复制接管</button>
      </span>`
      )
      .join("");

  els.sessionsBar.querySelectorAll("[data-copy-session]").forEach((btn) => {
    btn.addEventListener("click", () =>
      copyText(btn.dataset.copySession, `已复制：${btn.dataset.copySession}`)
    );
  });
}

function renderMentionBar() {
  const enabled = state.roles.filter((r) => r.enabled);
  const autoChip = `
    <button class="mention-chip ${!state.selectedTargetSlug ? "selected" : ""}" data-mention-slug="">
      自动默认
    </button>`;
  const roleChips = enabled
    .map((r) => {
      const selected = state.selectedTargetSlug === r.slug;
      const lock = r.allow_auto_handoff ? "" : " 🔒";
      return `
        <button class="mention-chip ${selected ? "selected" : ""}" data-mention-slug="${escapeHtml(r.slug)}" title="${escapeHtml(r.model || "默认模型")} / ${escapeHtml(r.effort || "默认")} · ${r.allow_auto_handoff ? "可自动接力" : "仅手动点名"}">
          <span class="mention-dot" style="background:${escapeHtml(r.avatar_color)}"></span>
          @${escapeHtml(r.slug)}${lock}
        </button>`;
    })
    .join("");
  els.mentionBar.innerHTML = autoChip + roleChips;

  els.mentionBar.querySelectorAll("[data-mention-slug]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.selectedTargetSlug = btn.dataset.mentionSlug;
      renderMentionBar();
      els.textarea.focus();
    });
  });
}

let roomLoadSeq = 0;

function getCurrentPendingImages() {
  if (!state.activeRoomId) return [];
  return state.pendingImagesByRoom.get(state.activeRoomId) || [];
}

function renderPendingImages() {
  const list = getCurrentPendingImages();
  if (list.length === 0) {
    els.pendingImages.classList.add("hidden");
    return;
  }
  els.pendingImages.classList.remove("hidden");
  els.pendingImages.innerHTML = list
    .map(
      (img, idx) => `
      <div class="pending-img-item">
        <img src="${escapeHtml(img.url)}" alt="${escapeHtml(img.name)}" />
        <button class="pending-img-rm" data-rm-img="${idx}" title="移除">×</button>
      </div>`
    )
    .join("");
  els.pendingImages.querySelectorAll("[data-rm-img]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const current = getCurrentPendingImages();
      current.splice(Number(btn.dataset.rmImg), 1);
      renderPendingImages();
    });
  });
}

// ---------------- Data Loading ----------------
async function loadBootstrap(keepRoom = true) {
  const data = await api.bootstrap();
  state.projects = data.projects || [];
  state.roles = data.roles || [];
  state.drivers = data.drivers || [];
  state.running = data.running || { running: false };

  let targetRoomId = keepRoom ? state.activeRoomId : null;
  const allRooms = state.projects.flatMap((p) => p.rooms || []);
  if (!targetRoomId || !allRooms.some((r) => r.id === targetRoomId)) {
    targetRoomId = allRooms[0]?.id || null;
  }

  if (targetRoomId) {
    await selectRoom(targetRoomId);
  } else {
    state.activeRoomId = null;
    state.activeRoom = null;
    state.messages = [];
    state.sessions = [];
    renderAll();
  }
}

async function selectRoom(roomId) {
  const seq = ++roomLoadSeq;
  const data = await api.getRoomMessages(roomId);
  // Discard superseded responses from rapid room switches
  if (seq !== roomLoadSeq) return;
  state.activeRoomId = roomId;
  state.activeRoom = data.room;
  state.activeRoomIsGit = Boolean(data.is_git);
  state.messages = data.messages || [];
  state.sessions = data.sessions || [];
  renderAll();
}

async function checkHealth(openModal = false) {
  try {
    const h = await api.health();
    state.health = h;
    const drivers = h.drivers || {};
    const allOk = Object.values(drivers).every((d) => d.ok);
    els.btnHealth.className = `icon-pill ${allOk ? "ok" : "warn"}`;
    els.btnHealth.textContent = allOk ? "驱动就绪" : "驱动待配置";

    const agy = drivers["agy-local"];
    if (agy && !agy.installed) {
      els.healthBanner.classList.remove("hidden");
      els.healthBanner.innerHTML = `
        <div><strong>提示：</strong>Codex ${drivers["codex-local"]?.ok ? "已就绪" : "待检查"}；<code>agy</code> CLI 尚未安装。</div>
        <button class="btn-ghost-sm" id="btn-copy-agy-install">复制 agy 安装命令</button>
      `;
      document.getElementById("btn-copy-agy-install")?.addEventListener("click", () => {
        copyText(agy.install_command, "已复制 agy 安装命令，请在 PowerShell 运行并执行 agy 登录");
      });
    } else {
      els.healthBanner.classList.add("hidden");
    }

    if (openModal) {
      renderHealthModal(drivers);
      els.healthModal.classList.remove("hidden");
    }
  } catch (err) {
    showToast(`驱动检测失败：${err.message}`);
  }
}

function renderHealthModal(drivers) {
  els.healthModalBody.innerHTML = Object.entries(drivers)
    .map(([id, info]) => {
      const badge = info.ok
        ? `<span class="badge badge-ok">已就绪</span>`
        : `<span class="badge badge-warn">未就绪</span>`;
      const installBox =
        !info.installed && info.install_command
          ? `<div class="code-copy-box">
               <span>${escapeHtml(info.install_command)}</span>
               <button class="btn-ghost-sm" data-copy-install="${escapeHtml(info.install_command)}">复制命令</button>
             </div>`
          : "";
      return `
        <div class="health-item">
          <div class="health-item-head">
            <span>${escapeHtml(id)}</span>
            ${badge}
          </div>
          <div class="hint-line">${escapeHtml(info.message || "")}</div>
          ${info.binary ? `<div class="hint-line">路径：<code>${escapeHtml(info.binary)}</code></div>` : ""}
          ${info.login_status ? `<div class="hint-line">登录状态：${escapeHtml(info.login_status)}</div>` : ""}
          ${installBox}
        </div>`;
    })
    .join("");

  els.healthModalBody.querySelectorAll("[data-copy-install]").forEach((btn) => {
    btn.addEventListener("click", () => copyText(btn.dataset.copyInstall, "已复制安装命令"));
  });
}

// ---------------- Image Upload ----------------
async function uploadFiles(fileList) {
  const targetRoomId = state.activeRoomId;
  if (!targetRoomId) {
    showToast("请先选择一个群聊会话");
    return;
  }
  const files = Array.from(fileList || []).filter((f) => f.type.startsWith("image/"));
  if (files.length === 0) return;

  for (const file of files) {
    try {
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });
      const res = await api.uploadImage({
        roomId: targetRoomId,
        filename: file.name || "paste.png",
        dataUrl,
      });
      const list = state.pendingImagesByRoom.get(targetRoomId) || [];
      list.push(res);
      state.pendingImagesByRoom.set(targetRoomId, list);
      if (state.activeRoomId === targetRoomId) {
        renderPendingImages();
      }
    } catch (err) {
      showToast(`上传图片失败：${err.message}`);
    }
  }
}

// ---------------- Sending & Stopping ----------------
async function sendMessage() {
  const roomId = state.activeRoomId;
  if (!roomId) {
    showToast("请先选择一个群聊");
    return;
  }
  const text = els.textarea.value.trim();
  const roomPending = state.pendingImagesByRoom.get(roomId) || [];
  const images = roomPending.map((i) => i.path);
  if (!text && images.length === 0) return;

  const maxRelays = Math.max(1, Math.min(20, Number(els.maxRelaysInput.value) || 4));
  els.btnSend.disabled = true;
  try {
    await api.sendMessage(roomId, {
      text,
      images,
      max_relays: maxRelays,
      target_role_slug: state.selectedTargetSlug,
    });
    els.textarea.value = "";
    state.pendingImagesByRoom.set(roomId, []);
    if (state.activeRoomId === roomId) {
      renderPendingImages();
    }
  } catch (err) {
    showToast(err.message);
  } finally {
    els.btnSend.disabled = false;
  }
}

async function stopAll() {
  try {
    await api.stopAll();
    state.running = { running: false };
    state.streaming = null;
    showToast("已强杀子进程树并清空接力队列");
    if (state.activeRoomId) await selectRoom(state.activeRoomId);
  } catch (err) {
    showToast(`停止失败：${err.message}`);
  }
}

// ---------------- Project / Room Modal ----------------
function openEntityModal(mode, refId = null) {
  state.entityModalMode = mode;
  state.entityModalRefId = refId;

  const nameInput = document.getElementById("ef-name");
  const wsInput = document.getElementById("ef-workspace");
  const relaysWrap = document.getElementById("ef-relays-wrap");
  const relaysInput = document.getElementById("ef-relays");
  const nameLabel = document.getElementById("ef-name-label");
  document.getElementById("ef-dir-check").textContent = "";

  if (mode === "new-project") {
    els.entityModalTitle.textContent = "新建项目分组";
    nameLabel.textContent = "项目名称";
    nameInput.value = "";
    wsInput.value = "";
    relaysWrap.classList.add("hidden");
  } else if (mode === "edit-project") {
    const p = state.projects.find((x) => x.id === refId);
    if (!p) return;
    els.entityModalTitle.textContent = "编辑项目分组";
    nameLabel.textContent = "项目名称";
    nameInput.value = p.name;
    wsInput.value = p.workspace_dir || "";
    relaysWrap.classList.add("hidden");
  } else if (mode === "new-room") {
    const p = state.projects.find((x) => x.id === refId);
    els.entityModalTitle.textContent = `新建群聊（${p?.name || ""}）`;
    nameLabel.textContent = "群聊标题（例如：现代高层塔楼 A）";
    nameInput.value = "";
    wsInput.value = p?.workspace_dir || "";
    relaysInput.value = "4";
    relaysWrap.classList.remove("hidden");
  } else if (mode === "edit-room") {
    const r = state.activeRoom;
    if (!r) return;
    els.entityModalTitle.textContent = "群聊设置与工作目录";
    nameLabel.textContent = "群聊标题";
    nameInput.value = r.title;
    wsInput.value = r.workspace_dir || "";
    relaysInput.value = String(r.max_relays || 4);
    relaysWrap.classList.remove("hidden");
  }

  els.entityModal.classList.remove("hidden");
  nameInput.focus();
}

async function deleteRoom(roomId) {
  if (!confirm("确定删除该群聊及聊天记录吗？")) return;
  try {
    await api.deleteRoom(roomId);
    await loadBootstrap(true);
    showToast("群聊已删除");
  } catch (err) {
    showToast(err.message);
  }
}

// ---------------- Role Manager Modal ----------------
function openRolesModal() {
  els.rolesModal.classList.remove("hidden");
  const firstId = state.selectedRoleId || state.roles[0]?.id || null;
  selectRoleForEdit(firstId);
}

function selectRoleForEdit(roleId) {
  state.selectedRoleId = roleId;
  renderRoleList({
    container: els.rolesList,
    roles: state.roles,
    selectedRoleId: roleId,
    onSelect: selectRoleForEdit,
  });

  const role = state.roles.find((r) => r.id === roleId);
  const delBtn = document.getElementById("btn-delete-role");
  if (!role) {
    document.getElementById("rf-id").value = "";
    document.getElementById("rf-name").value = "";
    document.getElementById("rf-slug").value = "";
    document.getElementById("rf-title").value = "";
    document.getElementById("rf-color").value = "#0f766e";
    document.getElementById("rf-driver").value = "codex-local";
    document.getElementById("rf-model").value = "";
    document.getElementById("rf-effort").value = "medium";
    document.getElementById("rf-permission").value = "workspace-write";
    document.getElementById("rf-auto-handoff").checked = true;
    document.getElementById("rf-enabled").checked = true;
    document.getElementById("rf-prompt").value = "";
    delBtn.classList.add("hidden");
    return;
  }

  document.getElementById("rf-id").value = role.id;
  document.getElementById("rf-name").value = role.name;
  document.getElementById("rf-slug").value = role.slug;
  document.getElementById("rf-title").value = role.title || "";
  document.getElementById("rf-color").value = role.avatar_color || "#0f766e";
  document.getElementById("rf-driver").value = role.driver_id;
  document.getElementById("rf-model").value = role.model || "";
  document.getElementById("rf-effort").value = role.effort || "";
  document.getElementById("rf-permission").value = role.permission_mode || "workspace-write";
  document.getElementById("rf-auto-handoff").checked = Boolean(role.allow_auto_handoff);
  document.getElementById("rf-enabled").checked = Boolean(role.enabled);
  document.getElementById("rf-prompt").value = role.system_prompt || "";
  delBtn.classList.remove("hidden");
}

// ---------------- WebSocket Real-time Sync ----------------
function handleWsEvent(ev) {
  if (ev.type === "hello") {
    state.running = ev.running || { running: false };
    updateRunningTicker();
    if (state.activeRoomId) {
      selectRoom(state.activeRoomId).catch(() => {});
    }
    return;
  }

  if (ev.type === "projects_changed" || ev.type === "roles_changed") {
    loadBootstrap(true);
    return;
  }

  if (ev.type === "room_updated" && ev.room) {
    for (const p of state.projects) {
      const idx = (p.rooms || []).findIndex((r) => r.id === ev.room.id);
      if (idx !== -1) p.rooms[idx] = ev.room;
    }
    if (ev.room.id === state.activeRoomId) {
      state.activeRoom = ev.room;
    }
    if (ev.room.status !== "running" && state.running.roomId === ev.room.id) {
      state.running = { running: false };
      state.streaming = null;
    }
    renderProjectTree({
      container: els.projectTree,
      projects: state.projects,
      activeRoomId: state.activeRoomId,
      onSelectRoom: (id) => selectRoom(id),
      onNewRoom: (projId) => openEntityModal("new-room", projId),
      onEditProject: (projId) => openEntityModal("edit-project", projId),
      onDeleteRoom: (roomId) => deleteRoom(roomId),
    });
    renderTopbar();
    return;
  }

  if (ev.type === "turn_started") {
    state.running = {
      running: true,
      roomId: ev.roomId,
      roleId: ev.role.id,
      roleSlug: ev.role.slug,
      roleName: ev.role.name,
      startedAt: ev.startedAt || Date.now(),
    };
    state.streaming = {
      roomId: ev.roomId,
      role: ev.role,
      startedAt: ev.startedAt || Date.now(),
      text: "",
      tools: [],
    };
    renderTopbar();
    if (ev.roomId === state.activeRoomId) {
      renderChatFeed({
        container: els.chatFeed,
        messages: state.messages,
        roles: state.roles,
        roomId: state.activeRoomId,
        streamingState: state.streaming,
        onPreviewImage: (url, rawPath) => lightbox.open(url, rawPath),
        onCopyCommand: (cmd) => copyText(cmd, `已复制终端接管命令：${cmd}`),
      });
    }
    return;
  }

  if (ev.type === "stream_event" && state.streaming && ev.roomId === state.streaming.roomId) {
    const inner = ev.event;
    if (inner?.type === "text_delta" && inner.text) {
      state.streaming.text += inner.text;
    } else if (inner?.type === "text" && inner.text) {
      state.streaming.text = state.streaming.text
        ? `${state.streaming.text}\n\n${inner.text}`
        : inner.text;
    } else if (inner?.type === "tool" && inner.tool) {
      const label =
        inner.tool.command || inner.tool.tool || inner.tool.type || "执行操作";
      state.streaming.tools.push(label);
    }

    if (ev.roomId === state.activeRoomId) {
      const textEl = document.getElementById("streaming-text");
      if (textEl) {
        textEl.textContent = state.streaming.text || "正在操作工作区...";
        els.chatFeed.scrollTop = els.chatFeed.scrollHeight;
      } else {
        renderAll();
      }
    }
    return;
  }

  if (ev.type === "message_created" && ev.roomId === state.activeRoomId && ev.message) {
    if (!state.messages.some((m) => m.id === ev.message.id)) {
      state.messages.push(ev.message);
    }
    if (ev.message.sender_type === "agent") {
      state.streaming = null;
      // Refresh sessions bar when an agent finishes
      api.getRoomMessages(state.activeRoomId).then((d) => {
        state.sessions = d.sessions || [];
        renderSessionsBar();
      });
    }
    renderAll();
    return;
  }

  if (ev.type === "turn_finished" || ev.type === "run_stopped") {
    state.streaming = null;
    if (ev.type === "run_stopped") {
      state.running = { running: false };
    }
    renderAll();
  }
}

// ---------------- Event Bindings ----------------
function bindEvents() {
  els.btnSend.addEventListener("click", sendMessage);
  els.btnStopAll.addEventListener("click", stopAll);
  els.btnHealth.addEventListener("click", () => checkHealth(true));
  document.getElementById("btn-recheck-health").addEventListener("click", () => checkHealth(true));
  document.getElementById("btn-new-project").addEventListener("click", () => openEntityModal("new-project"));
  document.getElementById("btn-edit-room").addEventListener("click", () => openEntityModal("edit-room"));
  document.getElementById("btn-open-roles").addEventListener("click", openRolesModal);
  document.getElementById("btn-new-role").addEventListener("click", () => selectRoleForEdit(null));

  document.getElementById("btn-reset-sessions").addEventListener("click", async () => {
    if (!state.activeRoomId) return;
    if (!confirm("重置后，本群各成员下次发言将开启全新的原生会话（不再保留此前上下文记忆）。确认重置？")) {
      return;
    }
    await api.resetSessions(state.activeRoomId);
    await selectRoom(state.activeRoomId);
    showToast("已重置本群成员原生会话记忆");
  });

  els.textarea.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      sendMessage();
    }
  });

  // Paste & drag-drop image upload
  els.textarea.addEventListener("paste", (e) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files = [];
    for (const item of items) {
      if (item.kind === "file" && item.type.startsWith("image/")) {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length > 0) uploadFiles(files);
  });

  els.fileInput.addEventListener("change", (e) => {
    uploadFiles(e.target.files);
    e.target.value = "";
  });

  ["dragenter", "dragover"].forEach((evName) => {
    els.composerWrap.addEventListener(evName, (e) => {
      e.preventDefault();
      els.composerWrap.classList.add("drag-over");
    });
  });
  ["dragleave", "drop"].forEach((evName) => {
    els.composerWrap.addEventListener(evName, (e) => {
      e.preventDefault();
      els.composerWrap.classList.remove("drag-over");
    });
  });
  els.composerWrap.addEventListener("drop", (e) => {
    uploadFiles(e.dataTransfer?.files);
  });

  // Close modal buttons
  document.querySelectorAll("[data-close-modal]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.getElementById(btn.dataset.closeModal)?.classList.add("hidden");
    });
  });

  // Directory check live feedback in entity modal
  let dirTimer = null;
  document.getElementById("ef-workspace").addEventListener("input", (e) => {
    clearTimeout(dirTimer);
    const val = e.target.value.trim();
    const hint = document.getElementById("ef-dir-check");
    if (!val) {
      hint.textContent = "";
      return;
    }
    dirTimer = setTimeout(async () => {
      try {
        const res = await api.checkDir(val);
        if (!res.exists) {
          hint.textContent = "目录不存在（请确认本地路径拼写）";
        } else if (res.isGit) {
          hint.textContent = "✓ 目录存在且已初始化 Git，支持改动追踪与回滚兜底";
        } else {
          hint.textContent = "✓ 目录存在（非 Git 仓库，建议执行 git init 以支持 Diff 展示与回滚）";
        }
      } catch {
        hint.textContent = "";
      }
    }, 300);
  });

  // Save Project / Room modal
  els.entityForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = document.getElementById("ef-name").value.trim();
    const workspace_dir = document.getElementById("ef-workspace").value.trim();
    const max_relays = Number(document.getElementById("ef-relays").value) || 4;
    if (!name) return;

    try {
      if (state.entityModalMode === "new-project") {
        const { project } = await api.createProject({ name, workspace_dir });
        const { room } = await api.createRoom({
          project_id: project.id,
          title: "默认群聊",
          workspace_dir,
        });
        state.activeRoomId = room.id;
      } else if (state.entityModalMode === "edit-project") {
        await api.updateProject(state.entityModalRefId, { name, workspace_dir });
      } else if (state.entityModalMode === "new-room") {
        const { room } = await api.createRoom({
          project_id: state.entityModalRefId,
          title: name,
          workspace_dir,
          max_relays,
        });
        state.activeRoomId = room.id;
      } else if (state.entityModalMode === "edit-room") {
        await api.updateRoom(state.activeRoomId, {
          title: name,
          workspace_dir,
          max_relays,
        });
      }
      els.entityModal.classList.add("hidden");
      await loadBootstrap(true);
      showToast("已保存");
    } catch (err) {
      showToast(err.message);
    }
  });

  // Save Role
  els.roleForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const id = document.getElementById("rf-id").value;
    const payload = {
      name: document.getElementById("rf-name").value.trim(),
      slug: document.getElementById("rf-slug").value.trim(),
      title: document.getElementById("rf-title").value.trim(),
      avatar_color: document.getElementById("rf-color").value,
      driver_id: document.getElementById("rf-driver").value,
      model: document.getElementById("rf-model").value.trim(),
      effort: document.getElementById("rf-effort").value,
      permission_mode: document.getElementById("rf-permission").value,
      allow_auto_handoff: document.getElementById("rf-auto-handoff").checked,
      enabled: document.getElementById("rf-enabled").checked,
      system_prompt: document.getElementById("rf-prompt").value.trim(),
    };

    try {
      let saved;
      if (id) {
        saved = (await api.updateRole(id, payload)).role;
      } else {
        saved = (await api.createRole(payload)).role;
      }
      const { roles } = await api.listRoles();
      state.roles = roles;
      selectRoleForEdit(saved.id);
      renderMentionBar();
      els.roleCount.textContent = String(state.roles.length);
      showToast("角色模板已保存");
    } catch (err) {
      showToast(err.message);
    }
  });

  document.getElementById("btn-delete-role").addEventListener("click", async () => {
    const id = document.getElementById("rf-id").value;
    if (!id || !confirm("确定删除该角色模板吗？")) return;
    try {
      await api.deleteRole(id);
      const { roles } = await api.listRoles();
      state.roles = roles;
      selectRoleForEdit(roles[0]?.id || null);
      renderMentionBar();
      els.roleCount.textContent = String(state.roles.length);
      showToast("角色已删除");
    } catch (err) {
      showToast(err.message);
    }
  });
}

// ---------------- Boot ----------------
bindEvents();
connectWs(handleWsEvent);
loadBootstrap(false).then(() => checkHealth(false));
setInterval(updateRunningTicker, 250);
