import { DatabaseSync } from "node:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const DEFAULT_ROLES = [
  {
    id: "role-codex",
    slug: "codex",
    name: "Codex 建模工程师",
    title: "Blender 脚本与常规实现",
    avatar_color: "#0f766e",
    driver_id: "codex-local",
    model: "gpt-6.2-sol",
    effort: "medium",
    permission_mode: "workspace-write",
    allow_auto_handoff: 1,
    sort_order: 10,
    system_prompt:
      "你是《都市：天际线2》3D建筑资产与工程开发主力，擅长编写和运行 Blender Python 脚本、生成多视角预览图、修复 UV/LOD/几何拓扑与常规代码开发。工作时直接修改目标工作区文件并运行验证，详细代码和长日志落盘在工作区文件里，群聊里只发精简结论、验收结果与关键产出图片路径。",
  },
  {
    id: "role-codex-pro",
    slug: "codex-pro",
    name: "Codex 攻坚专家",
    title: "复杂几何与疑难调试",
    avatar_color: "#0369a1",
    driver_id: "codex-local",
    model: "gpt-6.2-astra",
    effort: "high",
    permission_mode: "workspace-write",
    allow_auto_handoff: 1,
    sort_order: 20,
    system_prompt:
      "你是高难度几何建模、复杂算法与底层疑难排障专家。仅在复杂曲面、疑难着色器、性能瓶颈或常规建模卡壳时出手。请直接定位根因、修改工作区文件并验证，回复只给出简洁结论与验证证据。",
  },
  {
    id: "role-antigravity",
    slug: "antigravity",
    name: "Antigravity 审图总监",
    title: "视觉审图、验收与规划",
    avatar_color: "#4f46e5",
    driver_id: "agy-local",
    model: "gemini-4-neon-high",
    effort: "",
    permission_mode: "skip-permissions",
    allow_auto_handoff: 1,
    sort_order: 30,
    system_prompt:
      "你是《都市：天际线2》资产视觉审图与架构总监。收到渲染四视图、游戏截图或代码改动后，请结合参考图与工作区文件，给出目标导向的缺陷清单与验收标准；若存在明显缺陷则打回返工并交接给对应工程师；若已达标请明确输出 STATUS: APPROVED 与 HANDOFF: NONE。",
  },
  {
    id: "role-claude-review",
    slug: "claude-review",
    name: "Claude 稀缺终审",
    title: "仅手动 @ 点名触发",
    avatar_color: "#b45309",
    driver_id: "agy-local",
    model: "claude-opus-5-5-high",
    effort: "",
    permission_mode: "auto",
    allow_auto_handoff: 0,
    sort_order: 40,
    system_prompt:
      "你是稀缺高阶终审专家（默认禁止自动接力唤醒，仅在用户手动 @ 时介入）。请做严格的质量与视觉架构把关，输出简洁明确的结论与改进项，除非用户明确要求，否则结束后交还用户确认（HANDOFF: NONE）。",
  },
];

export function initDatabase(dbPath) {
  const resolved = dbPath === ":memory:" ? ":memory:" : path.resolve(dbPath);
  if (resolved !== ":memory:") {
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
  }

  const db = new DatabaseSync(resolved);
  if (resolved !== ":memory:") {
    db.exec("PRAGMA journal_mode = WAL;");
  }
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");

  db.exec(`
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      workspace_dir TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS rooms (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      workspace_dir TEXT NOT NULL DEFAULT '',
      max_relays INTEGER NOT NULL DEFAULT 4,
      remaining_relays INTEGER NOT NULL DEFAULT 4,
      status TEXT NOT NULL DEFAULT 'idle',
      halt_reason TEXT NOT NULL DEFAULT '',
      active_role_id TEXT DEFAULT NULL,
      consecutive_no_change INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS roles (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      avatar_color TEXT NOT NULL DEFAULT '#2563eb',
      driver_id TEXT NOT NULL,
      model TEXT NOT NULL DEFAULT '',
      effort TEXT NOT NULL DEFAULT '',
      permission_mode TEXT NOT NULL DEFAULT 'workspace-write',
      allow_auto_handoff INTEGER NOT NULL DEFAULT 1,
      system_prompt TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS room_member_sessions (
      room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      role_id TEXT NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
      native_session_id TEXT NOT NULL DEFAULT '',
      last_seen_message_id INTEGER NOT NULL DEFAULT 0,
      initialized INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (room_id, role_id)
    );

    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      sender_type TEXT NOT NULL,
      role_id TEXT DEFAULT NULL,
      role_slug TEXT DEFAULT NULL,
      sender_name TEXT NOT NULL,
      summary_text TEXT NOT NULL DEFAULT '',
      full_output TEXT NOT NULL DEFAULT '',
      thinking_trace TEXT NOT NULL DEFAULT '',
      tool_events_json TEXT NOT NULL DEFAULT '[]',
      images_json TEXT NOT NULL DEFAULT '[]',
      changed_files_json TEXT NOT NULL DEFAULT '[]',
      git_diff_stat TEXT NOT NULL DEFAULT '',
      git_diff_patch TEXT NOT NULL DEFAULT '',
      handoff_target TEXT DEFAULT NULL,
      handoff_status TEXT DEFAULT NULL,
      native_session_id TEXT NOT NULL DEFAULT '',
      resume_command TEXT NOT NULL DEFAULT '',
      model_used TEXT NOT NULL DEFAULT '',
      duration_ms INTEGER NOT NULL DEFAULT 0,
      usage_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_rooms_project ON rooms(project_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_messages_room ON messages(room_id, id ASC);
  `);

  seedDefaults(db);
  return db;
}

function seedDefaults(db) {
  const now = Date.now();
  const roleCount = db.prepare("SELECT COUNT(*) AS cnt FROM roles").get().cnt;
  if (roleCount === 0) {
    const stmt = db.prepare(`
      INSERT INTO roles (
        id, slug, name, title, avatar_color, driver_id, model, effort,
        permission_mode, allow_auto_handoff, system_prompt, enabled, sort_order, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
    `);
    for (const r of DEFAULT_ROLES) {
      stmt.run(
        r.id,
        r.slug,
        r.name,
        r.title,
        r.avatar_color,
        r.driver_id,
        r.model,
        r.effort,
        r.permission_mode,
        r.allow_auto_handoff,
        r.system_prompt,
        r.sort_order,
        now
      );
    }
  }

  const projectCount = db.prepare("SELECT COUNT(*) AS cnt FROM projects").get().cnt;
  if (projectCount === 0) {
    const projectId = `proj-${crypto.randomUUID().slice(0, 8)}`;
    const roomId = `room-${crypto.randomUUID().slice(0, 8)}`;
    db.prepare(
      "INSERT INTO projects (id, name, workspace_dir, created_at) VALUES (?, ?, ?, ?)"
    ).run(projectId, "天际线2资产制作", "", now);

    db.prepare(`
      INSERT INTO rooms (
        id, project_id, title, workspace_dir, max_relays, remaining_relays,
        status, halt_reason, active_role_id, consecutive_no_change, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 4, 4, 'idle', '', NULL, 0, ?, ?)
    `).run(roomId, projectId, "示例建筑 · 协作群聊", "", now, now);
  }
}
