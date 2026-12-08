import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isImagePath } from "./handoff-parser.mjs";

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "__pycache__",
  ".venv",
  "venv",
  ".idea",
  ".vscode",
  "dist",
  "build",
]);

function runGit(cwd, args, timeout = 8000) {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      timeout,
      maxBuffer: 4 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

export function isGitRepo(cwd) {
  if (!cwd || !fs.existsSync(cwd)) return false;
  const out = runGit(cwd, ["rev-parse", "--is-inside-work-tree"], 4000);
  return Boolean(out && out.trim() === "true");
}

function fileFingerprint(absPath) {
  try {
    const stat = fs.statSync(absPath);
    if (!stat.isFile()) return null;
    if (stat.size <= 512 * 1024) {
      const hash = crypto
        .createHash("sha1")
        .update(fs.readFileSync(absPath))
        .digest("hex")
        .slice(0, 12);
      return `${stat.size}:${hash}`;
    }
    return `${stat.size}:${Math.floor(stat.mtimeMs)}`;
  } catch {
    return null;
  }
}

function scanDirectoryFingerprints(rootDir, maxFiles = 1500) {
  const map = new Map();
  if (!rootDir || !fs.existsSync(rootDir)) return map;

  const stack = [rootDir];
  while (stack.length > 0 && map.size < maxFiles) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (map.size >= maxFiles) break;
      if (ent.isDirectory()) {
        if (!IGNORED_DIRS.has(ent.name)) {
          stack.push(path.join(dir, ent.name));
        }
      } else if (ent.isFile()) {
        const abs = path.join(dir, ent.name);
        const rel = path.relative(rootDir, abs).replace(/\\/g, "/");
        try {
          const st = fs.statSync(abs);
          map.set(rel, `${st.size}:${Math.floor(st.mtimeMs)}`);
        } catch {
          // Ignore unreadable
        }
      }
    }
  }
  return map;
}

/**
 * Capture a lightweight snapshot of the workspace before or after an agent turn.
 */
export function captureWorkspaceSnapshot(cwd) {
  if (!cwd || !fs.existsSync(cwd)) {
    return { valid: false, isGit: false, head: "", files: new Map() };
  }

  const resolved = path.resolve(cwd);
  if (isGitRepo(resolved)) {
    const gitRoot = (runGit(resolved, ["rev-parse", "--show-toplevel"]) || resolved).trim();
    const head = (runGit(resolved, ["rev-parse", "HEAD"]) || "").trim();
    // Use -z (NUL-delimited) so non-ASCII/Chinese filenames are never C-quoted
    const porcelain = runGit(resolved, ["status", "--porcelain", "-z", "-uall"]) || "";
    const files = new Map();

    const tokens = porcelain.split("\0");
    for (let i = 0; i < tokens.length; i++) {
      const entry = tokens[i];
      if (!entry || entry.length < 4) continue;
      const statusCode = entry.slice(0, 2);
      const rel = entry.slice(3);
      // In -z mode, rename/copy entries are followed by an extra NUL-terminated original path
      if (statusCode.includes("R") || statusCode.includes("C")) {
        i++;
      }
      if (!rel) continue;
      const abs = path.resolve(gitRoot, rel);
      const fp = fileFingerprint(abs) || "deleted";
      files.set(rel.replace(/\\/g, "/"), `${statusCode}:${fp}`);
    }

    return { valid: true, isGit: true, cwd: resolved, gitRoot, head, files };
  }

  return {
    valid: true,
    isGit: false,
    cwd: resolved,
    head: "",
    files: scanDirectoryFingerprints(resolved),
  };
}

/**
 * Diff two snapshots to detect effective file changes during a single turn,
 * capture Git diff stat + patch for UI folding, and surface newly produced images.
 */
export function diffWorkspaceSnapshots(before, after) {
  if (!before?.valid || !after?.valid) {
    return {
      tracked: false,
      hasEffectiveChange: false,
      changedFiles: [],
      newImageFiles: [],
      diffStat: "",
      diffPatch: "",
    };
  }

  const changedFiles = [];
  const newImageFiles = [];
  const allKeys = new Set([...before.files.keys(), ...after.files.keys()]);

  const baseDir = after.isGit && after.gitRoot ? after.gitRoot : after.cwd;

  for (const key of allKeys) {
    const prev = before.files.get(key);
    const curr = after.files.get(key);
    if (prev !== curr) {
      changedFiles.push(key);
      if (curr && !curr.endsWith(":deleted") && isImagePath(key)) {
        const abs = path.resolve(baseDir, key);
        if (fs.existsSync(abs)) {
          newImageFiles.push(abs);
        }
      }
    }
  }

  const headChanged = Boolean(before.isGit && after.isGit && before.head !== after.head);
  let diffStat = "";
  let diffPatch = "";

  if (after.isGit) {
    if (headChanged && before.head) {
      const committedFiles = runGit(after.gitRoot || after.cwd, [
        "diff",
        "--name-only",
        before.head,
        after.head,
      ]);
      if (committedFiles) {
        for (const f of committedFiles.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
          if (!changedFiles.includes(f)) changedFiles.push(f);
        }
      }
    }

    const trackedChanged = changedFiles.filter((f) => {
      const val = after.files.get(f);
      return !val || !val.startsWith("??:");
    });

    if (trackedChanged.length > 0) {
      const diffBase = headChanged && before.head ? before.head : "HEAD";
      // Diff against HEAD (or pre-turn commit) scoped strictly to files modified during THIS turn
      const statArgs = before.head
        ? ["diff", "--stat", diffBase, "--", ...trackedChanged]
        : ["diff", "--stat", "--", ...trackedChanged];
      const patchArgs = before.head
        ? ["diff", diffBase, "--", ...trackedChanged]
        : ["diff", "--", ...trackedChanged];
      diffStat = (runGit(after.gitRoot || after.cwd, statArgs) || "").trim();
      diffPatch = (runGit(after.gitRoot || after.cwd, patchArgs) || "").trim();
    }

    // Include untracked / newly created files summary
    const untracked = [];
    for (const [rel, val] of after.files.entries()) {
      if (val.startsWith("??:") && before.files.get(rel) !== val) {
        untracked.push(`+ [新文件] ${rel}`);
      }
    }
    if (untracked.length > 0) {
      diffStat = diffStat ? `${diffStat}\n${untracked.join("\n")}` : untracked.join("\n");
    }
  } else if (changedFiles.length > 0) {
    diffStat = changedFiles.map((f) => `M ${f}`).join("\n");
  }

  // Cap patch size for fast UI rendering
  const MAX_PATCH_CHARS = 40000;
  if (diffPatch.length > MAX_PATCH_CHARS) {
    diffPatch = `${diffPatch.slice(0, MAX_PATCH_CHARS)}\n\n... (Git diff 已截断，完整内容请在工作区运行 git diff 查看)`;
  }

  return {
    tracked: true,
    hasEffectiveChange: changedFiles.length > 0 || headChanged,
    changedFiles: changedFiles.slice(0, 60),
    newImageFiles,
    diffStat,
    diffPatch,
  };
}
