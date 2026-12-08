import { escapeHtml } from "./api.js";

export function renderProjectTree({
  container,
  projects,
  activeRoomId,
  onSelectRoom,
  onNewRoom,
  onEditProject,
  onDeleteRoom,
}) {
  if (!projects || projects.length === 0) {
    container.innerHTML = `<div class="hint-line" style="padding:12px;">暂无项目，请先点击“+ 新建项目”</div>`;
    return;
  }

  container.innerHTML = projects
    .map((proj) => {
      const roomsHtml = (proj.rooms || [])
        .map((room) => {
          const isActive = room.id === activeRoomId;
          const dotClass =
            room.status === "running"
              ? "running"
              : room.status === "halted"
                ? "halted"
                : "";
          return `
            <div class="room-item ${isActive ? "active" : ""}" data-room-id="${escapeHtml(room.id)}">
              <div class="room-item-left">
                <span class="room-dot ${dotClass}"></span>
                <span class="room-item-title" title="${escapeHtml(room.title)}">${escapeHtml(room.title)}</span>
              </div>
              <button class="room-del-btn" data-del-room="${escapeHtml(room.id)}" title="删除群聊">×</button>
            </div>`;
        })
        .join("");

      return `
        <div class="project-group" data-project-id="${escapeHtml(proj.id)}">
          <div class="project-header">
            <span class="project-name" title="${escapeHtml(proj.workspace_dir || proj.name)}">${escapeHtml(proj.name)}</span>
            <div class="project-actions">
              <button class="btn-ghost-sm" data-add-room="${escapeHtml(proj.id)}" title="在此项目下新建群聊">+</button>
              <button class="btn-ghost-sm" data-edit-proj="${escapeHtml(proj.id)}" title="编辑项目">✎</button>
            </div>
          </div>
          <div class="room-list">${roomsHtml || `<div class="hint-line" style="padding:4px 8px;">暂无群聊</div>`}</div>
        </div>`;
    })
    .join("");

  container.querySelectorAll("[data-room-id]").forEach((node) => {
    node.addEventListener("click", (e) => {
      if (e.target.closest("[data-del-room]")) return;
      onSelectRoom(node.dataset.roomId);
    });
  });

  container.querySelectorAll("[data-del-room]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      onDeleteRoom(btn.dataset.delRoom);
    });
  });

  container.querySelectorAll("[data-add-room]").forEach((btn) => {
    btn.addEventListener("click", () => onNewRoom(btn.dataset.addRoom));
  });

  container.querySelectorAll("[data-edit-proj]").forEach((btn) => {
    btn.addEventListener("click", () => onEditProject(btn.dataset.editProj));
  });
}

export function renderRoleList({ container, roles, selectedRoleId, onSelect }) {
  container.innerHTML = roles
    .map((r) => {
      const lockTag = r.allow_auto_handoff ? "" : " 🔒";
      const offTag = r.enabled ? "" : " (停用)";
      return `
        <div class="role-list-item ${r.id === selectedRoleId ? "active" : ""}" data-role-id="${escapeHtml(r.id)}">
          <div class="role-list-name">
            <span class="mention-dot" style="background:${escapeHtml(r.avatar_color)}"></span>
            <span>${escapeHtml(r.name)}${lockTag}${offTag}</span>
          </div>
          <div class="role-list-sub">@${escapeHtml(r.slug)} · ${escapeHtml(r.driver_id)} · ${escapeHtml(r.model || "默认模型")}${r.effort ? `/${escapeHtml(r.effort)}` : ""}</div>
        </div>`;
    })
    .join("");

  container.querySelectorAll("[data-role-id]").forEach((el) => {
    el.addEventListener("click", () => onSelect(el.dataset.roleId));
  });
}
