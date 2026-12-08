import { spawn } from "node:child_process";

const activePids = new Set();

export function registerActivePid(pid) {
  if (pid && Number.isInteger(pid)) {
    activePids.add(pid);
  }
}

export function unregisterActivePid(pid) {
  if (pid) {
    activePids.delete(pid);
  }
}

export function getActivePids() {
  return Array.from(activePids);
}

/**
 * Forcefully terminate a process and its entire child tree.
 * Uses `taskkill.exe /PID <pid> /T /F` on Windows.
 */
export function killProcessTree(pid) {
  if (!pid || !Number.isInteger(pid)) {
    return Promise.resolve({ killed: false, reason: "invalid_pid" });
  }
  unregisterActivePid(pid);

  return new Promise((resolve) => {
    if (process.platform === "win32") {
      try {
        const killer = spawn("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
        let stderr = "";
        killer.stderr.on("data", (d) => {
          stderr += d.toString("utf8");
        });
        killer.on("error", () => {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // Already dead
          }
          resolve({ killed: true, method: "fallback_sigkill" });
        });
        killer.on("close", (code) => {
          if (code !== 0) {
            try {
              process.kill(pid, "SIGKILL");
            } catch {
              // Already dead
            }
          }
          resolve({
            killed: true,
            method: "taskkill",
            code,
            stderr: stderr.trim(),
          });
        });
      } catch {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already dead
        }
        resolve({ killed: true, method: "catch_sigkill" });
      }
      return;
    }

    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already dead
      }
    }
    resolve({ killed: true, method: "posix_kill" });
  });
}

export async function killAllActiveProcesses() {
  const pids = getActivePids();
  await Promise.all(pids.map((pid) => killProcessTree(pid)));
  return pids.length;
}
