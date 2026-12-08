import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isGitRepo } from "../engine/git-tracker.mjs";

const IMAGE_MIME = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
};

function sendJson(res, statusCode, data) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = 25 * 1024 * 1024) {
  return await new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("请求体过大（上限 25MB）"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("无效的 JSON 请求体"));
      }
    });
    req.on("error", reject);
  });
}

function isRealPathInside(targetPath, rootDir) {
  if (!targetPath || !rootDir) return false;
  try {
    const realTarget = fs.realpathSync(targetPath);
    const realRoot = fs.realpathSync(rootDir);
    const rel = path.relative(realRoot, realTarget);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  } catch {
    return false;
  }
}

function validateRoomImages(rawImages, room, uploadsDir) {
  if (!Array.isArray(rawImages)) return [];
  const allowedRoots = [uploadsDir];
  if (room?.workspace_dir && fs.existsSync(room.workspace_dir)) {
    allowedRoots.push(room.workspace_dir);
  }
  const validated = [];
  for (const entry of rawImages) {
    if (typeof entry !== "string" || !entry.trim()) {
      throw new Error("无效的图片附件路径");
    }
    const resolved = path.resolve(entry);
    const ext = path.extname(resolved).toLowerCase();
    if (!IMAGE_MIME[ext]) {
      throw new Error(`不支持的图片格式：${path.basename(resolved)}`);
    }
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      throw new Error(`图片文件不存在：${path.basename(resolved)}`);
    }
    if (!allowedRoots.some((root) => isRealPathInside(resolved, root))) {
      throw new Error("图片附件不在允许的上传目录或当前群聊工作区内");
    }
    validated.push(fs.realpathSync(resolved));
  }
  return validated;
}

export function createApiHandler({ store, drivers, engine, uploadsDir, onBroadcast }) {
  fs.mkdirSync(uploadsDir, { recursive: true });

  return async function handleApi(req, res, urlObj) {
    const method = req.method || "GET";
    const pathname = urlObj.pathname;

    try {
      // ---------------- Health & Bootstrap ----------------
      if (method === "GET" && pathname === "/api/health") {
        const driverHealth = await drivers.checkAllHealth();
        return sendJson(res, 200, {
          ok: true,
          drivers: driverHealth,
          running: engine.getRunningStatus(),
          platform: process.platform,
          node: process.version,
        });
      }

      if (method === "GET" && pathname === "/api/bootstrap") {
        return sendJson(res, 200, {
          projects: store.listProjectsWithRooms(),
          roles: store.listRoles(),
          drivers: drivers.list(),
          running: engine.getRunningStatus(),
        });
      }

      if (method === "GET" && pathname === "/api/check-dir") {
        const rawDir = (urlObj.searchParams.get("path") || "").trim();
        if (!rawDir) {
          return sendJson(res, 200, { exists: false, isGit: false, resolved: "" });
        }
        const resolved = path.resolve(rawDir);
        const exists = fs.existsSync(resolved) && fs.statSync(resolved).isDirectory();
        return sendJson(res, 200, {
          exists,
          isGit: exists ? isGitRepo(resolved) : false,
          resolved,
        });
      }

      // ---------------- Emergency Stop ----------------
      if (method === "POST" && pathname === "/api/stop") {
        const result = await engine.stopAll();
        return sendJson(res, 200, result);
      }

      // ---------------- Projects ----------------
      if (method === "POST" && pathname === "/api/projects") {
        const body = await readJsonBody(req);
        if (!body.name || !String(body.name).trim()) {
          return sendJson(res, 400, { error: "项目名称不能为空" });
        }
        const project = store.createProject(body);
        onBroadcast?.({ type: "projects_changed" });
        return sendJson(res, 201, { project });
      }

      const mProject = pathname.match(/^\/api\/projects\/([^/]+)$/);
      if (mProject) {
        const projectId = decodeURIComponent(mProject[1]);
        if (method === "PATCH") {
          const body = await readJsonBody(req);
          const project = store.updateProject(projectId, body);
          if (!project) return sendJson(res, 404, { error: "项目不存在" });
          onBroadcast?.({ type: "projects_changed" });
          return sendJson(res, 200, { project });
        }
        if (method === "DELETE") {
          const running = engine.getRunningStatus();
          if (running.running) {
            const activeRoom = store.getRoom(running.roomId);
            if (activeRoom?.project_id === projectId) {
              return sendJson(res, 409, {
                error: "该项目下有成员正在运行，请先点击「全部停止」后再删除",
              });
            }
          }
          const ok = store.deleteProject(projectId);
          if (!ok) return sendJson(res, 404, { error: "项目不存在" });
          onBroadcast?.({ type: "projects_changed" });
          return sendJson(res, 200, { ok: true });
        }
      }

      // ---------------- Rooms ----------------
      if (method === "POST" && pathname === "/api/rooms") {
        const body = await readJsonBody(req);
        if (!body.project_id || !body.title) {
          return sendJson(res, 400, { error: "缺少 project_id 或群聊标题" });
        }
        const room = store.createRoom(body);
        onBroadcast?.({ type: "projects_changed" });
        return sendJson(res, 201, { room });
      }

      const mRoom = pathname.match(/^\/api\/rooms\/([^/]+)$/);
      if (mRoom) {
        const roomId = decodeURIComponent(mRoom[1]);
        if (method === "PATCH") {
          const body = await readJsonBody(req);
          const room = store.updateRoom(roomId, body);
          if (!room) return sendJson(res, 404, { error: "群聊不存在" });
          onBroadcast?.({ type: "room_updated", room });
          return sendJson(res, 200, { room });
        }
        if (method === "DELETE") {
          const running = engine.getRunningStatus();
          if (running.running && running.roomId === roomId) {
            return sendJson(res, 409, {
              error: "当前群聊正在运行中，请先点击「全部停止」后再删除",
            });
          }
          const ok = store.deleteRoom(roomId);
          if (!ok) return sendJson(res, 404, { error: "群聊不存在" });
          onBroadcast?.({ type: "projects_changed" });
          return sendJson(res, 200, { ok: true });
        }
      }

      const mRoomMessages = pathname.match(/^\/api\/rooms\/([^/]+)\/messages$/);
      if (mRoomMessages) {
        const roomId = decodeURIComponent(mRoomMessages[1]);
        if (method === "GET") {
          const room = store.getRoom(roomId);
          if (!room) return sendJson(res, 404, { error: "群聊不存在" });
          const messages = store.listMessages(roomId, { limit: 300, latest: true });
          const sessions = store.listMemberSessions(roomId).map((s) => {
            const role = store.getRoleById(s.role_id);
            const drv = role ? drivers.get(role.driver_id) : null;
            return {
              ...s,
              role_slug: role?.slug || "",
              role_name: role?.name || "",
              resume_command:
                drv && s.native_session_id ? drv.getResumeCommand(s.native_session_id) : "",
            };
          });
          return sendJson(res, 200, {
            room,
            messages,
            sessions,
            is_git: room.workspace_dir ? isGitRepo(room.workspace_dir) : false,
          });
        }

        if (method === "POST") {
          const roomObj = store.getRoom(roomId);
          if (!roomObj) return sendJson(res, 404, { error: "群聊不存在" });
          const body = await readJsonBody(req);
          const validatedImages = validateRoomImages(body.images, roomObj, uploadsDir);
          const { userMessage, room, targetRole } = await engine.handleUserMessage({
            roomId,
            text: body.text || "",
            images: validatedImages,
            maxRelays: body.max_relays,
            targetRoleSlug: body.target_role_slug || "",
          });
          return sendJson(res, 202, {
            message: userMessage,
            room,
            target_role: targetRole,
          });
        }
      }

      const mRoomReset = pathname.match(/^\/api\/rooms\/([^/]+)\/reset-sessions$/);
      if (mRoomReset && method === "POST") {
        const roomId = decodeURIComponent(mRoomReset[1]);
        const running = engine.getRunningStatus();
        if (running.running && running.roomId === roomId) {
          return sendJson(res, 409, {
            error: "当前群聊正在运行中，请先点击「全部停止」后再重置记忆",
          });
        }
        const sessions = store.listMemberSessions(roomId);
        for (const s of sessions) {
          store.clearMemberSession(roomId, s.role_id);
        }
        return sendJson(res, 200, { ok: true, cleared: sessions.length });
      }

      // ---------------- Roles ----------------
      if (method === "GET" && pathname === "/api/roles") {
        return sendJson(res, 200, { roles: store.listRoles() });
      }

      if (method === "POST" && pathname === "/api/roles") {
        const body = await readJsonBody(req);
        const role = store.createRole(body);
        onBroadcast?.({ type: "roles_changed" });
        return sendJson(res, 201, { role });
      }

      const mRole = pathname.match(/^\/api\/roles\/([^/]+)$/);
      if (mRole) {
        const roleId = decodeURIComponent(mRole[1]);
        if (method === "PATCH") {
          const body = await readJsonBody(req);
          const role = store.updateRole(roleId, body);
          if (!role) return sendJson(res, 404, { error: "角色不存在" });
          onBroadcast?.({ type: "roles_changed" });
          return sendJson(res, 200, { role });
        }
        if (method === "DELETE") {
          const running = engine.getRunningStatus();
          if (running.running && running.roleId === roleId) {
            return sendJson(res, 409, {
              error: "该角色正在执行任务，请先点击「全部停止」后再删除",
            });
          }
          const ok = store.deleteRole(roleId);
          if (!ok) return sendJson(res, 404, { error: "角色不存在" });
          onBroadcast?.({ type: "roles_changed" });
          return sendJson(res, 200, { ok: true });
        }
      }

      // ---------------- Image Upload ----------------
      if (method === "POST" && pathname === "/api/upload") {
        const body = await readJsonBody(req, 25 * 1024 * 1024);
        const { roomId = "shared", filename = "image.png", dataUrl = "" } = body;
        const m = String(dataUrl).match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
        if (!m) {
          return sendJson(res, 400, { error: "仅支持 base64 图片上传" });
        }
        const mime = m[1].toLowerCase();
        const extMap = {
          "image/png": ".png",
          "image/jpeg": ".jpg",
          "image/webp": ".webp",
          "image/gif": ".gif",
          "image/bmp": ".bmp",
        };
        const ext = extMap[mime] || path.extname(filename).toLowerCase() || ".png";
        if (!IMAGE_MIME[ext]) {
          return sendJson(res, 400, { error: "不支持的图片格式" });
        }

        const safeRoom = String(roomId).replace(/[^a-zA-Z0-9_-]/g, "") || "shared";
        const baseName = path
          .basename(filename, path.extname(filename))
          .replace(/[^a-zA-Z0-9_\u4e00-\u9fa5-]/g, "_")
          .slice(0, 40);
        const destDir = path.join(uploadsDir, safeRoom);
        fs.mkdirSync(destDir, { recursive: true });
        const finalName = `${Date.now()}-${crypto.randomBytes(3).toString("hex")}-${baseName || "img"}${ext}`;
        const destPath = path.join(destDir, finalName);

        const buf = Buffer.from(m[2], "base64");
        fs.writeFileSync(destPath, buf);

        return sendJson(res, 201, {
          path: destPath,
          name: filename,
          url: `/api/files?roomId=${encodeURIComponent(roomId)}&path=${encodeURIComponent(destPath)}`,
        });
      }

      // ---------------- Safe Local Image Serving ----------------
      if (method === "GET" && pathname === "/api/files") {
        const rawPath = urlObj.searchParams.get("path") || "";
        const roomId = urlObj.searchParams.get("roomId") || "";
        if (!rawPath) {
          return sendJson(res, 400, { error: "缺少 path 参数" });
        }

        const resolved = path.resolve(rawPath);
        const ext = path.extname(resolved).toLowerCase();
        const mime = IMAGE_MIME[ext];
        if (!mime) {
          return sendJson(res, 403, { error: "仅允许预览图片文件" });
        }

        const allowedRoots = [uploadsDir];
        if (roomId) {
          const room = store.getRoom(roomId);
          if (room?.workspace_dir) {
            allowedRoots.push(room.workspace_dir);
          }
        }

        if (!fs.existsSync(resolved)) {
          return sendJson(res, 404, { error: "图片文件不存在" });
        }

        let stat;
        try {
          stat = fs.statSync(resolved);
        } catch {
          return sendJson(res, 404, { error: "图片文件不可读取" });
        }
        if (!stat.isFile()) {
          return sendJson(res, 403, { error: "目标路径不是普通文件" });
        }

        const allowed = allowedRoots.some((root) => isRealPathInside(resolved, root));
        if (!allowed) {
          return sendJson(res, 403, { error: "文件不在当前工作区或上传目录内，拒绝访问" });
        }

        const stream = fs.createReadStream(fs.realpathSync(resolved));
        stream.on("error", () => {
          if (!res.headersSent) {
            sendJson(res, 404, { error: "读取图片文件失败" });
          } else {
            res.destroy();
          }
        });
        res.writeHead(200, {
          "Content-Type": mime,
          "Content-Length": stat.size,
          "Cache-Control": "private, max-age=60",
        });
        stream.pipe(res);
        return;
      }

      return sendJson(res, 404, { error: `未知接口：${method} ${pathname}` });
    } catch (err) {
      return sendJson(res, 400, { error: err.message || String(err) });
    }
  };
}
