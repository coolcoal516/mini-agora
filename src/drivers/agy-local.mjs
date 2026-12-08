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

let cachedAgyBin = null;

export const AGY_INSTALL_CMD = "irm https://antigravity.google/cli/install.ps1 | iex";

export function resolveAgyBinary(forceRefresh = false) {
  if (cachedAgyBin && !forceRefresh && fs.existsSync(cachedAgyBin)) {
    return cachedAgyBin;
  }

  if (process.env.AGY_BIN && fs.existsSync(process.env.AGY_BIN)) {
    cachedAgyBin = process.env.AGY_BIN;
    return cachedAgyBin;
  }

  try {
    const cmd = process.platform === "win32" ? "where.exe" : "which";
    const out = execFileSync(cmd, ["agy"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      timeout: 5000,
    }).trim();
    for (const c of out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
      if (fs.existsSync(c)) {
        cachedAgyBin = c;
        return cachedAgyBin;
      }
    }
  } catch {
    // Not in PATH
  }

  if (process.platform === "win32") {
    const home = os.homedir();
    const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    const candidates = [
      path.join(localAppData, "agy", "bin", "agy.exe"),
      path.join(localAppData, "Programs", "antigravity-cli", "agy.exe"),
      path.join(localAppData, "Antigravity", "bin", "agy.exe"),
      path.join(home, ".local", "bin", "agy.exe"),
      path.join(home, ".antigravity", "bin", "agy.exe"),
      path.join(home, ".gemini", "antigravity-cli", "bin", "agy.exe"),
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) {
        cachedAgyBin = c;
        return cachedAgyBin;
      }
    }
  }

  return null;
}

export class AgyLocalDriver extends AgentDriver {
  constructor() {
    super({ id: "agy-local", label: "Antigravity CLI (agy)", kind: "cli" });
  }

  async checkHealth() {
    const bin = resolveAgyBinary(true);
    if (!bin) {
      return {
        ok: false,
        installed: false,
        install_command: AGY_INSTALL_CMD,
        message: "本机尚未安装独立 agy CLI，请在 PowerShell 运行安装命令并执行 agy 完成登录",
      };
    }

    let version = "unknown";
    let models = [];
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
      const { stdout: mOut } = await execFileAsync(bin, ["models"], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 8000,
      });
      models = (mOut || "")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("Available") && !l.startsWith("─"));
    } catch {
      // Optional
    }

    return {
      ok: true,
      installed: true,
      binary: bin,
      version,
      available_models: models,
      install_command: AGY_INSTALL_CMD,
      message: `已就绪 (${version})`,
    };
  }

  getResumeCommand(sessionId) {
    if (!sessionId) return "";
    return `agy --conversation=${sessionId}`;
  }

  async runTurn({
    prompt,
    sessionId = "",
    cwd,
    model = "",
    effort = "",
    permissionMode = "skip-permissions",
    images = [],
    timeoutMs = 900000,
    signal,
    onEvent,
  }) {
    const bin = resolveAgyBinary();
    if (!bin) {
      throw new Error(
        `未检测到 agy CLI。请先在 PowerShell 执行：${AGY_INSTALL_CMD} ，再运行 agy 完成登录。`
      );
    }

    const workingDir = cwd && fs.existsSync(cwd) ? path.resolve(cwd) : process.cwd();
    const args = [
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--disable-slash-commands",
    ];

    if (sessionId && sessionId.trim()) {
      args.push("--conversation", sessionId.trim());
    }
    if (model) {
      args.push("--model", model);
    }
    if (effort) {
      args.push("--effort", effort);
    }

    // Permission / execution mode mapping
    // Only explicit skip-permissions / danger-full-access bypasses permission prompts.
    // workspace-write maps cleanly to agy `--mode auto` (workspace-scoped edits).
    if (
      permissionMode === "skip-permissions" ||
      permissionMode === "danger-full-access"
    ) {
      args.push("--dangerously-skip-permissions");
    } else if (permissionMode === "auto" || permissionMode === "workspace-write") {
      args.push("--mode", "auto");
    } else if (permissionMode === "accept-edits") {
      args.push("--mode", "accept-edits");
    } else if (permissionMode === "plan" || permissionMode === "read-only") {
      args.push("--mode", "plan");
    }

    // Include local image paths explicitly in the prompt so agy can inspect them with read_file
    let finalPrompt = prompt;
    const validImages = (images || []).filter((img) => img && fs.existsSync(img));
    if (validImages.length > 0) {
      const list = validImages.map((img) => `- ${path.resolve(img)}`).join("\n");
      finalPrompt += `\n\n[附带本地图片，请直接用文件读取工具查看]\n${list}`;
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
      let conversationId = sessionId || "";
      let streamedText = "";
      let finalResultText = "";
      let finalStatus = "";
      const toolEvents = [];
      const errors = [];
      let usage = {};
      let timedOut = false;
      let aborted = false;
      let settled = false;
      let resultTimer = null;

      const emit = (ev) => {
        try {
          onEvent?.(ev);
        } catch {
          // Ignore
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

        if (ev.event === "init") {
          if (ev.conversation_id) {
            conversationId = ev.conversation_id;
            emit({ type: "session", sessionId: conversationId });
          }
        } else if (ev.event === "step_update" && ev.step_update) {
          const su = ev.step_update;
          if (su.conversation_id && !conversationId) {
            conversationId = su.conversation_id;
          }
          if (su.step_type === "agent_response" && typeof su.text_delta === "string") {
            streamedText += su.text_delta;
            emit({ type: "text_delta", text: su.text_delta });
          } else if (su.step_type === "tool" && su.state === "DONE") {
            const te = {
              type: "tool",
              tool: su.tool_name || su.tool_info?.name || "tool",
              parameters: su.tool_info?.parameters,
              error: su.tool_info?.error || null,
              duration_seconds: su.duration_seconds,
            };
            toolEvents.push(te);
            emit({ type: "tool", tool: te });
          }
        } else if (ev.event === "result" && ev.result) {
          const res = ev.result;
          if (res.conversation_id) conversationId = res.conversation_id;
          finalStatus = res.status || "";
          if (typeof res.response === "string") finalResultText = res.response;
          if (res.error) errors.push(res.error);
          if (res.usage) usage = res.usage;
          if (!resultTimer) {
            resultTimer = setTimeout(() => {
              if (!settled) {
                killProcessTree(child.pid).finally(() => finish(0, null));
              }
            }, 3000);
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
        if (resultTimer) clearTimeout(resultTimer);
        if (signal) signal.removeEventListener("abort", onAbort);
        unregisterActivePid(child.pid);

        if (lineBuf.trim()) {
          processLine(lineBuf);
          lineBuf = "";
        }

        const reply = (finalResultText || streamedText).trim();
        const ok =
          !aborted &&
          !timedOut &&
          errors.length === 0 &&
          (finalStatus === "SUCCESS" || (exitCode === 0 && Boolean(reply)));

        resolve({
          ok,
          aborted,
          timedOut,
          exitCode,
          signal: sig || null,
          sessionId: conversationId || sessionId || "",
          reply: reply || (!ok ? rawStdout.trim().slice(-3000) : ""),
          thinking: "",
          toolEvents,
          usage,
          errors,
          stderr: stderrBuf.trim().slice(-4000),
          modelUsed: model || "(agy default)",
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

      const payload = JSON.stringify({
        event: "user",
        message: { content: finalPrompt },
      });
      child.stdin.write(`${payload}\n`, "utf8");
      child.stdin.end();
    });
  }
}
