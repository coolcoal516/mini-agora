import crypto from "node:crypto";

function safeParseJson(str, fallback) {
  if (!str) return fallback;
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

export function createStore(db) {
  // ---------------- Projects ----------------
  function listProjectsWithRooms() {
    const projects = db
      .prepare("SELECT * FROM projects ORDER BY created_at ASC")
      .all();
    const rooms = db
      .prepare("SELECT * FROM rooms ORDER BY updated_at DESC, created_at DESC")
      .all();

    const byProject = new Map();
    for (const p of projects) {
      byProject.set(p.id, { ...p, rooms: [] });
    }
    for (const r of rooms) {
      const p = byProject.get(r.project_id);
      if (p) p.rooms.push(r);
    }
    return Array.from(byProject.values());
  }

  function createProject({ name, workspace_dir = "" }) {
    const id = `proj-${crypto.randomUUID().slice(0, 8)}`;
    const now = Date.now();
    db.prepare(
      "INSERT INTO projects (id, name, workspace_dir, created_at) VALUES (?, ?, ?, ?)"
    ).run(id, name.trim(), workspace_dir.trim(), now);
    return db.prepare("SELECT * FROM projects WHERE id = ?").get(id);
  }

  function updateProject(id, { name, workspace_dir }) {
    const existing = db.prepare("SELECT * FROM projects WHERE id = ?").get(id);
    if (!existing) return null;
    db.prepare(
      "UPDATE projects SET name = ?, workspace_dir = ? WHERE id = ?"
    ).run(
      name !== undefined ? String(name).trim() : existing.name,
      workspace_dir !== undefined ? String(workspace_dir).trim() : existing.workspace_dir,
      id
    );
    return db.prepare("SELECT * FROM projects WHERE id = ?").get(id);
  }

  function deleteProject(id) {
    const res = db.prepare("DELETE FROM projects WHERE id = ?").run(id);
    return res.changes > 0;
  }

  // ---------------- Rooms ----------------
  function getRoom(roomId) {
    return db.prepare("SELECT * FROM rooms WHERE id = ?").get(roomId) || null;
  }

  function createRoom({ project_id, title, workspace_dir = "", max_relays = 4 }) {
    const project = db.prepare("SELECT * FROM projects WHERE id = ?").get(project_id);
    if (!project) throw new Error("Project not found");
    const id = `room-${crypto.randomUUID().slice(0, 8)}`;
    const now = Date.now();
    const relays = Math.max(1, Math.min(20, Number(max_relays) || 4));
    const dir = (workspace_dir || project.workspace_dir || "").trim();

    db.prepare(`
      INSERT INTO rooms (
        id, project_id, title, workspace_dir, max_relays, remaining_relays,
        status, halt_reason, active_role_id, consecutive_no_change, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'idle', '', NULL, 0, ?, ?)
    `).run(id, project_id, title.trim(), dir, relays, relays, now, now);

    return getRoom(id);
  }

  function updateRoom(roomId, patch = {}) {
    const existing = getRoom(roomId);
    if (!existing) return null;
    const next = {
      title: patch.title !== undefined ? String(patch.title).trim() : existing.title,
      workspace_dir:
        patch.workspace_dir !== undefined
          ? String(patch.workspace_dir).trim()
          : existing.workspace_dir,
      max_relays:
        patch.max_relays !== undefined
          ? Math.max(1, Math.min(20, Number(patch.max_relays) || 4))
          : existing.max_relays,
      remaining_relays:
        patch.remaining_relays !== undefined
          ? Math.max(0, Number(patch.remaining_relays) || 0)
          : existing.remaining_relays,
      status: patch.status !== undefined ? patch.status : existing.status,
      halt_reason:
        patch.halt_reason !== undefined ? String(patch.halt_reason) : existing.halt_reason,
      active_role_id:
        patch.active_role_id !== undefined ? patch.active_role_id : existing.active_role_id,
      consecutive_no_change:
        patch.consecutive_no_change !== undefined
          ? Number(patch.consecutive_no_change) || 0
          : existing.consecutive_no_change,
      updated_at: Date.now(),
    };

    db.prepare(`
      UPDATE rooms
      SET title = ?, workspace_dir = ?, max_relays = ?, remaining_relays = ?,
          status = ?, halt_reason = ?, active_role_id = ?, consecutive_no_change = ?, updated_at = ?
      WHERE id = ?
    `).run(
      next.title,
      next.workspace_dir,
      next.max_relays,
      next.remaining_relays,
      next.status,
      next.halt_reason,
      next.active_role_id,
      next.consecutive_no_change,
      next.updated_at,
      roomId
    );
    return getRoom(roomId);
  }

  function deleteRoom(roomId) {
    const res = db.prepare("DELETE FROM rooms WHERE id = ?").run(roomId);
    return res.changes > 0;
  }

  function resetStaleRunningRooms() {
    db.prepare(`
      UPDATE rooms
      SET status = 'idle', active_role_id = NULL, halt_reason = ''
      WHERE status = 'running'
    `).run();
  }

  // ---------------- Roles ----------------
  function listRoles({ onlyEnabled = false } = {}) {
    const sql = onlyEnabled
      ? "SELECT * FROM roles WHERE enabled = 1 ORDER BY sort_order ASC, created_at ASC"
      : "SELECT * FROM roles ORDER BY sort_order ASC, created_at ASC";
    return db.prepare(sql).all().map(normalizeRole);
  }

  function getRoleById(id) {
    const row = db.prepare("SELECT * FROM roles WHERE id = ?").get(id);
    return row ? normalizeRole(row) : null;
  }

  function getRoleBySlug(slug) {
    if (!slug) return null;
    const clean = String(slug).replace(/^@/, "").trim().toLowerCase();
    const row = db.prepare("SELECT * FROM roles WHERE LOWER(slug) = ?").get(clean);
    return row ? normalizeRole(row) : null;
  }

  function normalizeRole(row) {
    return {
      ...row,
      allow_auto_handoff: Boolean(row.allow_auto_handoff),
      enabled: Boolean(row.enabled),
    };
  }

  function createRole(input) {
    const slug = String(input.slug || "")
      .replace(/^@/, "")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "");
    if (!slug) throw new Error("角色 slug 不能为空（仅支持小写字母、数字、-、_）");
    if (!input.name || !String(input.name).trim()) throw new Error("角色名称不能为空");

    const id = `role-${crypto.randomUUID().slice(0, 8)}`;
    const now = Date.now();
    db.prepare(`
      INSERT INTO roles (
        id, slug, name, title, avatar_color, driver_id, model, effort,
        permission_mode, allow_auto_handoff, system_prompt, enabled, sort_order, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      slug,
      String(input.name).trim(),
      String(input.title || "").trim(),
      String(input.avatar_color || "#2563eb").trim(),
      String(input.driver_id || "codex-local").trim(),
      String(input.model || "").trim(),
      String(input.effort || "").trim(),
      String(input.permission_mode || "workspace-write").trim(),
      input.allow_auto_handoff === false ? 0 : 1,
      String(input.system_prompt || "").trim(),
      input.enabled === false ? 0 : 1,
      Number(input.sort_order ?? 100),
      now
    );
    return getRoleById(id);
  }

  function updateRole(id, patch = {}) {
    const existing = getRoleById(id);
    if (!existing) return null;
    const slug =
      patch.slug !== undefined
        ? String(patch.slug)
            .replace(/^@/, "")
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9_-]/g, "")
        : existing.slug;
    if (!slug) throw new Error("角色 slug 无效");

    const driverChanged =
      patch.driver_id !== undefined && String(patch.driver_id).trim() !== existing.driver_id;

    db.prepare(`
      UPDATE roles
      SET slug = ?, name = ?, title = ?, avatar_color = ?, driver_id = ?,
          model = ?, effort = ?, permission_mode = ?, allow_auto_handoff = ?,
          system_prompt = ?, enabled = ?, sort_order = ?
      WHERE id = ?
    `).run(
      slug,
      patch.name !== undefined ? String(patch.name).trim() : existing.name,
      patch.title !== undefined ? String(patch.title).trim() : existing.title,
      patch.avatar_color !== undefined ? String(patch.avatar_color).trim() : existing.avatar_color,
      patch.driver_id !== undefined ? String(patch.driver_id).trim() : existing.driver_id,
      patch.model !== undefined ? String(patch.model).trim() : existing.model,
      patch.effort !== undefined ? String(patch.effort).trim() : existing.effort,
      patch.permission_mode !== undefined
        ? String(patch.permission_mode).trim()
        : existing.permission_mode,
      patch.allow_auto_handoff !== undefined
        ? patch.allow_auto_handoff
          ? 1
          : 0
        : existing.allow_auto_handoff
          ? 1
          : 0,
      patch.system_prompt !== undefined ? String(patch.system_prompt).trim() : existing.system_prompt,
      patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled ? 1 : 0,
      patch.sort_order !== undefined ? Number(patch.sort_order) : existing.sort_order,
      id
    );

    if (driverChanged) {
      db.prepare("DELETE FROM room_member_sessions WHERE role_id = ?").run(id);
    }

    return getRoleById(id);
  }

  function deleteRole(id) {
    const res = db.prepare("DELETE FROM roles WHERE id = ?").run(id);
    return res.changes > 0;
  }

  // ---------------- Member Sessions (Native Thread / Conversation Cursor) ----------------
  function getMemberSession(roomId, roleId) {
    const row = db
      .prepare("SELECT * FROM room_member_sessions WHERE room_id = ? AND role_id = ?")
      .get(roomId, roleId);
    if (!row) return null;
    return {
      ...row,
      initialized: Boolean(row.initialized),
    };
  }

  function listMemberSessions(roomId) {
    return db
      .prepare("SELECT * FROM room_member_sessions WHERE room_id = ?")
      .all(roomId)
      .map((row) => ({ ...row, initialized: Boolean(row.initialized) }));
  }

  function upsertMemberSession({
    room_id,
    role_id,
    native_session_id = "",
    last_seen_message_id = 0,
    initialized = true,
  }) {
    const now = Date.now();
    db.prepare(`
      INSERT INTO room_member_sessions (
        room_id, role_id, native_session_id, last_seen_message_id, initialized, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(room_id, role_id) DO UPDATE SET
        native_session_id = CASE WHEN excluded.native_session_id != '' THEN excluded.native_session_id ELSE room_member_sessions.native_session_id END,
        last_seen_message_id = MAX(room_member_sessions.last_seen_message_id, excluded.last_seen_message_id),
        initialized = CASE WHEN excluded.initialized = 1 THEN 1 ELSE room_member_sessions.initialized END,
        updated_at = excluded.updated_at
    `).run(room_id, role_id, native_session_id, last_seen_message_id, initialized ? 1 : 0, now);
    return getMemberSession(room_id, role_id);
  }

  function clearMemberSession(roomId, roleId) {
    db.prepare("DELETE FROM room_member_sessions WHERE room_id = ? AND role_id = ?").run(
      roomId,
      roleId
    );
  }

  // ---------------- Messages ----------------
  function normalizeMessage(row) {
    if (!row) return null;
    return {
      ...row,
      tool_events: safeParseJson(row.tool_events_json, []),
      images: safeParseJson(row.images_json, []),
      changed_files: safeParseJson(row.changed_files_json, []),
      usage: safeParseJson(row.usage_json, {}),
    };
  }

  function listMessages(roomId, { afterId = 0, limit = 200, latest = false } = {}) {
    if (latest) {
      const rows = db
        .prepare(
          "SELECT * FROM messages WHERE room_id = ? AND id > ? ORDER BY id DESC LIMIT ?"
        )
        .all(roomId, afterId, limit);
      return rows.reverse().map(normalizeMessage);
    }
    const rows = db
      .prepare(
        "SELECT * FROM messages WHERE room_id = ? AND id > ? ORDER BY id ASC LIMIT ?"
      )
      .all(roomId, afterId, limit);
    return rows.map(normalizeMessage);
  }

  function getMessage(id) {
    return normalizeMessage(db.prepare("SELECT * FROM messages WHERE id = ?").get(id));
  }

  function addMessage({
    room_id,
    sender_type,
    role_id = null,
    role_slug = null,
    sender_name,
    summary_text = "",
    full_output = "",
    thinking_trace = "",
    tool_events = [],
    images = [],
    changed_files = [],
    git_diff_stat = "",
    git_diff_patch = "",
    handoff_target = null,
    handoff_status = null,
    native_session_id = "",
    resume_command = "",
    model_used = "",
    duration_ms = 0,
    usage = {},
  }) {
    const now = Date.now();
    const res = db
      .prepare(`
        INSERT INTO messages (
          room_id, sender_type, role_id, role_slug, sender_name,
          summary_text, full_output, thinking_trace, tool_events_json,
          images_json, changed_files_json, git_diff_stat, git_diff_patch,
          handoff_target, handoff_status, native_session_id, resume_command,
          model_used, duration_ms, usage_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        room_id,
        sender_type,
        role_id,
        role_slug,
        sender_name,
        summary_text,
        full_output,
        thinking_trace,
        JSON.stringify(tool_events || []),
        JSON.stringify(images || []),
        JSON.stringify(changed_files || []),
        git_diff_stat || "",
        git_diff_patch || "",
        handoff_target || null,
        handoff_status || null,
        native_session_id || "",
        resume_command || "",
        model_used || "",
        Number(duration_ms) || 0,
        JSON.stringify(usage || {}),
        now
      );

    db.prepare("UPDATE rooms SET updated_at = ? WHERE id = ?").run(now, room_id);
    return getMessage(Number(res.lastInsertRowid));
  }

  return {
    listProjectsWithRooms,
    createProject,
    updateProject,
    deleteProject,
    getRoom,
    createRoom,
    updateRoom,
    deleteRoom,
    resetStaleRunningRooms,
    listRoles,
    getRoleById,
    getRoleBySlug,
    createRole,
    updateRole,
    deleteRole,
    getMemberSession,
    listMemberSessions,
    upsertMemberSession,
    clearMemberSession,
    listMessages,
    getMessage,
    addMessage,
  };
}
