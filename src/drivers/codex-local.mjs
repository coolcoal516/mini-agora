import { spawn, execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { AgentDriver } from "./base.mjs";
import {
  killProcessTree,
  registerActivePid,
  unregisterActivePid,
} from "./process-tree.mjs";

const execFileAsync = promisify(execFile);

let cachedCodexBin = null;

function isDirectlyRunnableOnWin(filePath) {
  if (process.platform !== "win32") return true;
  const ext = path.extname(filePath).toLowerCase();
  return ext === ".exe" || ext === ".com";
}

export function resolveCodexBinary(forceRefresh = false) {
  if (cachedCodexBin && !forceRefresh && fs.existsSync(cachedCodexBin)) {
    return cachedCodexBin;
  }

  if (process.env.CODEX_BIN && fs.existsSync(process.env.CODEX_BIN)) {
    cachedCodexBin = process.env.CODEX_BIN;
    return cachedCodexBin;
  }

  try {
    const cmd = process.platform === "win32" ? "where.exe" : "which";
    const out = execFileSync(cmd, ["codex"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      timeout: 5000,
    }).trim();
    for (const c of out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
      if (fs.existsSync(c) && isDirectlyRunnableOnWin(c)) {
        cachedCodexBin = c;
        return cachedCodexBin;
      }
    }
  } catch {
    // Not in PATH
  }

  if (process.platform === "win32") {
    try {
      const psOut = execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "(Get-AppxPackage -Name 'OpenAI.Codex' | Sort-Object Version -Descending | Select-Object -First 1).InstallLocation",
        ],
        {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          windowsHide: true,
          timeout: 8000,
        }
      ).trim();
      if (psOut) {
        const candidate = path.join(psOut, "app", "resources", "codex.exe");
        if (fs.existsSync(candidate)) {
          cachedCodexBin = candidate;
          return cachedCodexBin;
        }
      }
    } catch {
      // Ignore PowerShell errors
    }

    const fallback = path.join(os.homedir(), ".codex", ".sandbox-bin", "codex.exe");
    if (fs.existsSync(fallback)) {
      cachedCodexBin = fallback;
      return cachedCodexBin;
    }
  }

  return null;
}

export class CodexLocalDriver extends AgentDriver {
  constructor() {
    super({ id: "codex-local", label: "Codex CLI (本机)", kind: "cli" });
  }

  async checkHealth() {
    const bin = resolveCodexBinary(true);
    if (!bin) {
      return {
        ok: false,
        installed: false,
        message: "未找到 codex.exe（请安装 Codex 桌面端或 @openai/codex，或配置 CODEX_BIN）",
      };
    }

    let version = "unknown";
    let loginStatus = "unknown";
    let loggedIn = false;

    try {
      const { stdout } = await execFileAsync(bin, ["--version"], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 5000,
      });
      version = (stdout || "").trim() || "unknown";
    } catch (err) {
      version = `error: ${err.message}`;
    }

    try {
      const res = await execFileAsync(bin, ["login", "status"], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 5000,
      });
      loginStatus = `${res.stdout || ""}\n${res.stderr || ""}`.trim() || "unknown";
      loggedIn = !/not logged in/i.test(loginStatus);
    } catch (err) {
      const combined = `${err.stdout || ""}\n${err.stderr || ""}`.trim();
      loginStatus = combined || `error: ${err.message}`;
      loggedIn = false;
    }

    const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
    let availableModels = [];
    const modelsPath = path.join(codexHome, "models_cache.json");
    if (fs.existsSync(modelsPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(modelsPath, "utf8"));
        const arr = Array.isArray(parsed) ? parsed : parsed.models || [];
        availableModels = arr
          .map((m) => (typeof m === "string" ? m : m.slug || m.id || m.name))
          .filter(Boolean);
      } catch {
        // Ignore parse error
      }
    }

    return {
      ok: loggedIn,
      installed: true,
      binary: bin,
      version,
      login_status: loginStatus,
      available_models: availableModels,
      message: loggedIn ? `已就绪 (${version})` : `已安装但未登录：${loginStatus}`,
    };
  }

  getResumeCommand(sessionId) {
    if (!sessionId) return "";
    return `codex resume ${sessionId}`;
  }

  async runTurn({
    prompt,
    sessionId = "",
    cwd,
    model = "",
    effort = "",
    permissionMode = "workspace-write",
    images = [],
    timeoutMs = 900000,
    signal,
    onEvent,
  }) {
    const bin = resolveCodexBinary();
    if (!bin) {
      throw new Error("未找到 codex.exe，无法运行 codex-local 驱动");
    }

    const validSandboxes = new Set([
      "read-only",
      "workspace-write",
      "danger-full-access",
    ]);
    const sandboxMode = validSandboxes.has(permissionMode)
      ? permissionMode
      : "workspace-write";
    const workingDir = cwd && fs.existsSync(cwd) ? path.resolve(cwd) : process.cwd();
    const isResume = Boolean(sessionId && sessionId.trim());

    const args = isResume
      ? [
          "exec",
          "resume",
          "--json",
          "--skip-git-repo-check",
          "-c",
          'approval_policy="never"',
          "-c",
          "notify=[]",
          "-c",
          `sandbox_mode="${sandboxMode}"`,
        ]
      : [
          "exec",
          "--json",
          "--skip-git-repo-check",
          "-s",
          sandboxMode,
          "-c",
          'approval_policy="never"',
          "-c",
          "notify=[]",
          "-C",
          workingDir,
        ];

    if (model) {
      args.push("-m", model);
    }
    if (effort) {
      args.push("-c", `model_reasoning_effort="${effort}"`);
    }
    for (const img of images || []) {
      if (img && fs.existsSync(img)) {
        args.push("-i", path.resolve(img));
      }
    }

    if (isResume) {
      args.push(sessionId.trim(), "-");
    } else {
      args.push("-");
    }

    const startedAt = Date.now();
    return await new Promise((resolve) => {
      if (signal?.aborted) {
        resolve({
          ok: false,
          aborted: true,
          sessionId: sessionId || "",
          reply: "",
          thinking: "",
          toolEvents: [],
          usage: {},
          errors: ["Stopped before start"],
          durationMs: 0,
        });
        return;
      }

      const child = spawn(bin, args, {
        cwd: workingDir,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        env: { ...process.env },
      });

      registerActivePid(child.pid);

      let lineBuf = "";
      let rawStdout = "";
      let stderrBuf = "";
      let threadId = sessionId || "";
      const messages = [];
      const thinkingParts = [];
      const toolEvents = [];
      const errors = [];
      let usage = {};
      let timedOut = false;
      let aborted = false;
      let settled = false;
      let turnCompletedTimer = null;

      const emit = (ev) => {
        try {
          onEvent?.(ev);
        } catch {
          // Ignore callback error
        }
      };

      const processLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith("{")) return;
        let ev;
        try {
          ev = JSON.parse(trimmed);
        } catch {
          return;
        }

        if (ev.type === "thread.started" && ev.thread_id) {
          threadId = ev.thread_id;
          emit({ type: "session", sessionId: threadId });
        } else if (ev.type === "turn.completed") {
          if (ev.usage) usage = ev.usage;
          // Guard against lingering MCP child processes after turn.completed
          if (!turnCompletedTimer) {
            turnCompletedTimer = setTimeout(() => {
              if (!settled) {
                killProcessTree(child.pid).finally(() => finish(0, null));
              }
            }, 4000);
          }
        } else if (ev.type === "error" || ev.type === "turn.failed") {
          const msg = ev.message || ev.error?.message || JSON.stringify(ev);
          errors.push(msg);
          emit({ type: "error", message: msg });
        } else if (ev.type === "item.completed" && ev.item) {
          const item = ev.item;
          if (item.type === "agent_message" && typeof item.text === "string") {
            messages.push(item.text);
            emit({ type: "text", text: item.text });
          } else if (item.type === "reasoning" && typeof item.text === "string") {
            thinkingParts.push(item.text);
            emit({ type: "thinking", text: item.text });
          } else if (item.type === "command_execution") {
            const te = {
              type: "command",
              command: item.command,
              exit_code: item.exit_code,
              status: item.status,
            };
            toolEvents.push(te);
            emit({ type: "tool", tool: te });
          } else if (item.type === "file_change") {
            const te = {
              type: "file_change",
              changes: item.changes,
              status: item.status,
            };
            toolEvents.push(te);
            emit({ type: "tool", tool: te });
          } else if (item.type === "mcp_tool_call") {
            const te = {
              type: "mcp_tool_call",
              server: item.server,
              tool: item.tool,
              status: item.status,
            };
            toolEvents.push(te);
            emit({ type: "tool", tool: te });
          }
        }
      };

      const onAbort = () => {
        aborted = true;
        killProcessTree(child.pid).finally(() => {
          setTimeout(() => finish(-1, "ABORTED"), 300);
        });
      };

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      const timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child.pid).finally(() => {
          setTimeout(() => finish(-1, "TIMEOUT"), 1500);
        });
      }, timeoutMs);

      const finish = (exitCode, sig) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (turnCompletedTimer) clearTimeout(turnCompletedTimer);
        if (signal) signal.removeEventListener("abort", onAbort);
        unregisterActivePid(child.pid);

        if (lineBuf.trim()) {
          processLine(lineBuf);
          lineBuf = "";
        }

        const reply = messages.join("\n\n").trim();
        const ok =
          !aborted &&
          !timedOut &&
          (exitCode === 0 || (Boolean(reply) && errors.length === 0));

        resolve({
          ok,
          aborted,
          timedOut,
          exitCode,
          signal: sig || null,
          sessionId: threadId || sessionId || "",
          reply: reply || (!ok ? rawStdout.trim().slice(-3000) : ""),
          thinking: thinkingParts.join("\n\n").trim(),
          toolEvents,
          usage,
          errors,
          stderr: stderrBuf.trim().slice(-4000),
          modelUsed: model || "(codex default)",
          durationMs: Date.now() - startedAt,
        });
      };

      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");

      child.stdout.on("data", (text) => {
        rawStdout += text;
        lineBuf += text;
        let idx;
        while ((idx = lineBuf.indexOf("\n")) !== -1) {
          const line = lineBuf.slice(0, idx);
          lineBuf = lineBuf.slice(idx + 1);
          processLine(line);
        }
      });

      child.stderr.on("data", (text) => {
        stderrBuf += text;
      });

      child.on("error", (err) => {
        errors.push(`spawn error: ${err.message}`);
        finish(-1, "SPAWN_ERROR");
      });

      child.on("close", (code, sig) => {
        finish(code, sig);
      });

      child.stdin.write(prompt, "utf8");
      child.stdin.end();
    });
  }
}
