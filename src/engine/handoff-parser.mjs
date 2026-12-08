import fs from "node:fs";
import path from "node:path";

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"]);

export function isImagePath(p) {
  if (!p || typeof p !== "string") return false;
  return IMAGE_EXTS.has(path.extname(p).toLowerCase());
}

/**
 * Extract explicit `@slug` mention from user text.
 * Matches longest/first enabled role slug.
 */
export function extractUserMention(text, roles = []) {
  if (!text || typeof text !== "string") return null;
  const slugMap = new Map();
  for (const r of roles) {
    if (r.enabled !== false) {
      slugMap.set(r.slug.toLowerCase(), r);
    }
  }
  const regex = /(?:^|[\s，。,:;(\[])@([a-zA-Z0-9_-]+)/g;
  let match;
  while ((match = regex.exec(text)) !== null) {
    const candidate = match[1].toLowerCase();
    if (slugMap.has(candidate)) {
      return slugMap.get(candidate);
    }
  }
  return null;
}

/**
 * Parse structured handoff footer from an agent reply.
 * Supports:
 *   SUMMARY: ...
 *   STATUS: CONTINUE | APPROVED | NEEDS_USER
 *   HANDOFF: @slug | NONE
 *   FILES: path1, path2
 */
export function parseAgentHandoff(rawReply, { workspaceDir = "", allowedRoots = [] } = {}) {
  const text = String(rawReply || "").trim();
  if (!text) {
    return {
      summary: "",
      handoffTarget: null,
      status: "NEEDS_USER",
      mentionedFiles: [],
      mentionedImages: [],
    };
  }

  let handoffTarget = null;
  let explicitHandoffNone = false;
  let status = null;
  let explicitSummary = "";
  const mentionedFiles = [];

  // Match lines even if wrapped in markdown bold/backticks, e.g. **HANDOFF:** `@codex`
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const cleanLine = lines[i]
      .trim()
      .replace(/^[-*>\s]+/, "")
      .replace(/\*\*/g, "")
      .replace(/`/g, "")
      .trim();

    const mHandoff = cleanLine.match(/^HANDOFF\s*[:：]\s*(.+)$/i);
    if (mHandoff) {
      const val = mHandoff[1].trim();
      if (/^(none|null|stop|done|user|无|结束|停止)\b/i.test(val)) {
        handoffTarget = null;
        explicitHandoffNone = true;
      } else {
        const mSlug = val.match(/@?([a-zA-Z0-9_-]+)/);
        if (mSlug) {
          handoffTarget = mSlug[1].toLowerCase();
          explicitHandoffNone = false;
        }
      }
      continue;
    }

    const mStatus = cleanLine.match(/^STATUS\s*[:：]\s*(.+)$/i);
    if (mStatus) {
      const val = mStatus[1].trim().toUpperCase().replace(/[^A-Z_\s]/g, "").trim();
      if (/^APPROVED$/.test(val) || /^PASS(ED)?$/.test(val)) {
        status = "APPROVED";
      } else if (
        /^(NOT\s+APPROVED|REJECTED|NEEDS_USER|WAIT|BLOCKED)$/.test(val)
      ) {
        status = "NEEDS_USER";
      } else if (/^CONTINUE$/.test(val)) {
        status = "CONTINUE";
      }
      continue;
    }

    const mSummary = cleanLine.match(/^SUMMARY\s*[:：]\s*(.+)$/i);
    if (mSummary) {
      explicitSummary = mSummary[1].trim();
      continue;
    }

    const mFiles = cleanLine.match(/^FILES\s*[:：]\s*(.+)$/i);
    if (mFiles) {
      const parts = mFiles[1]
        .split(/[,，;；]/)
        .map((s) => s.trim())
        .filter(Boolean);
      for (const p of parts) {
        if (!/^(none|无|-)$/i.test(p)) mentionedFiles.push(p);
      }
    }
  }

  // Fallback check: only match an exact standalone "APPROVED" line near the tail
  if (!status) {
    const tailLines = lines
      .slice(-6)
      .map((l) => l.trim().replace(/\*\*/g, "").replace(/`/g, "").trim());
    if (tailLines.some((l) => /^APPROVED$/i.test(l))) {
      status = "APPROVED";
    }
  }

  if (status === "APPROVED") {
    handoffTarget = null;
  } else if (!status) {
    status = handoffTarget && !explicitHandoffNone ? "CONTINUE" : "NEEDS_USER";
  }

  // Build concise summary if agent omitted explicit SUMMARY:
  let summary = explicitSummary;
  if (!summary) {
    const stripped = text
      .replace(/```[\s\S]*?```/g, "[代码已外置/折叠]")
      .replace(/^\s*(?:[-*>\s]*)?(?:\*\*)?(?:HANDOFF|STATUS|SUMMARY|FILES)\s*[:：].*$/gim, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    summary = stripped.length > 360 ? `${stripped.slice(0, 357).trim()}...` : stripped;
  }

  // Discover existing local image files referenced in FILES: or anywhere in reply
  const mentionedImages = extractExistingImagePaths(text, mentionedFiles, {
    workspaceDir,
    allowedRoots,
  });

  return {
    summary,
    handoffTarget,
    status,
    mentionedFiles,
    mentionedImages,
  };
}

function isInsideAnyRoot(absPath, roots) {
  const normTarget = path.resolve(absPath).toLowerCase();
  for (const r of roots) {
    if (!r) continue;
    const normRoot = path.resolve(r).toLowerCase();
    if (
      normTarget === normRoot ||
      normTarget.startsWith(normRoot + path.sep) ||
      normTarget.startsWith(normRoot + "/")
    ) {
      return true;
    }
  }
  return false;
}

export function extractExistingImagePaths(
  text,
  explicitFiles = [],
  { workspaceDir = "", allowedRoots = [] } = {}
) {
  const roots = [workspaceDir, ...allowedRoots].filter((r) => r && fs.existsSync(r));
  const candidates = new Set();

  for (const f of explicitFiles) {
    if (isImagePath(f)) candidates.add(f);
  }

  // Windows absolute paths (e.g. D:\proj\renders\front.png or D:/proj/a.jpg)
  const winAbsRegex = /[a-zA-Z]:[\\/][^\s"'`<>|)\]]+\.(?:png|jpe?g|webp|gif|bmp)/gi;
  let m;
  while ((m = winAbsRegex.exec(text)) !== null) {
    candidates.add(m[0]);
  }

  // Markdown / backtick / relative paths (e.g. renders/front.png, ./out/view.jpg)
  const relRegex = /(?:\.{0,2}[\\/])?[a-zA-Z0-9_\u4e00-\u9fa5.-]+(?:[\\/][a-zA-Z0-9_\u4e00-\u9fa5 ._-]+)*\.(?:png|jpe?g|webp|gif|bmp)/gi;
  while ((m = relRegex.exec(text)) !== null) {
    candidates.add(m[0]);
  }

  const found = [];
  const seen = new Set();

  for (const raw of candidates) {
    const cleaned = raw.replace(/^['"`(\[]+|['"`.,;)\]]+$/g, "");
    if (!cleaned || !isImagePath(cleaned)) continue;

    let resolved = "";
    if (path.isAbsolute(cleaned)) {
      if (fs.existsSync(cleaned) && (roots.length === 0 || isInsideAnyRoot(cleaned, roots))) {
        resolved = path.resolve(cleaned);
      }
    } else if (workspaceDir && fs.existsSync(workspaceDir)) {
      const joined = path.resolve(workspaceDir, cleaned);
      if (fs.existsSync(joined) && isInsideAnyRoot(joined, roots)) {
        resolved = joined;
      }
    }

    if (resolved) {
      const key = resolved.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        found.push(resolved);
      }
    }
  }

  return found;
}
