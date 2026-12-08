import { basename, escapeHtml, filePreviewUrl, formatDuration } from "./api.js";

function formatDiffHtml(patchText) {
  if (!patchText) return "";
  return patchText
    .split(/\r?\n/)
    .map((line) => {
      const esc = escapeHtml(line);
      if (line.startsWith("+") && !line.startsWith("+++")) {
        return `<span class="diff-add">${esc}</span>`;
      }
      if (line.startsWith("-") && !line.startsWith("---")) {
        return `<span class="diff-del">${esc}</span>`;
      }
      if (line.startsWith("@@") || line.startsWith("diff --git")) {
        return `<span class="diff-hunk">${esc}</span>`;
      }
      return esc + "\n";
    })
    .join("");
}

function formatUsageBadge(usage) {
  if (!usage || typeof usage !== "object") return "";
  const total =
    usage.total_tokens ||
    ((usage.input_tokens || 0) + (usage.output_tokens || 0)) ||
    0;
  if (!total) return "";
  return `${total.toLocaleString()} tok`;
}

function buildMessageCardHtml(msg, roleMap, roomId) {
  if (msg.sender_type === "system") {
    const cls = msg.handoff_status === "APPROVED" ? "status-approved" : "";
    return `
      <div class="msg-card msg-system ${cls}" data-msg-id="${msg.id}">
        <strong>调度提示：</strong>${escapeHtml(msg.summary_text)}
      </div>`;
  }

  const isUser = msg.sender_type === "user";
  const role = msg.role_id ? roleMap.get(msg.role_id) : null;
  const color = isUser ? "#2563eb" : role?.avatar_color || "#0f766e";
  const initial = isUser ? "你" : (msg.sender_name || "A").slice(0, 1).toUpperCase();
  const timeStr = new Date(msg.created_at).toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });

  const metaParts = [];
  if (msg.model_used) metaParts.push(escapeHtml(msg.model_used));
  if (msg.duration_ms > 0) metaParts.push(formatDuration(msg.duration_ms));
  const tokStr = formatUsageBadge(msg.usage);
  if (tokStr) metaParts.push(tokStr);
  metaParts.push(timeStr);

  // Inline image thumbnails
  const images = Array.isArray(msg.images) ? msg.images : [];
  const imagesHtml =
    images.length > 0
      ? `<div class="msg-images">${images
          .map((imgPath) => {
            const url = filePreviewUrl(roomId, imgPath);
            return `
              <div class="thumb-card" data-preview-url="${escapeHtml(url)}" data-preview-path="${escapeHtml(imgPath)}">
                <img src="${escapeHtml(url)}" loading="lazy" alt="${escapeHtml(basename(imgPath))}" />
                <div class="thumb-caption" title="${escapeHtml(imgPath)}">${escapeHtml(basename(imgPath))}</div>
              </div>`;
          })
          .join("")}</div>`
      : "";

  // Handoff status card
  let handoffHtml = "";
  if (!isUser) {
    if (msg.handoff_status === "APPROVED") {
      handoffHtml = `<div class="handoff-banner approved">✓ 验收通过 (APPROVED) · 接力结束</div>`;
    } else if (msg.handoff_status === "ERROR") {
      handoffHtml = `<div class="handoff-banner error">✕ 本轮执行出错 · 等待用户处理</div>`;
    } else if (msg.handoff_target) {
      handoffHtml = `<div class="handoff-banner">→ 交接下一棒：@${escapeHtml(msg.handoff_target)}</div>`;
    }
  } else if (msg.handoff_target) {
    handoffHtml = `<div class="handoff-banner">→ 首发唤醒：@${escapeHtml(msg.handoff_target)}</div>`;
  }

  // Fold buttons (for agent messages)
  let foldBarHtml = "";
  if (!isUser) {
    const hasFull = Boolean(
      msg.full_output || msg.thinking_trace || (msg.tool_events && msg.tool_events.length > 0)
    );
    const hasGit = Boolean(
      (msg.changed_files && msg.changed_files.length > 0) ||
        msg.git_diff_stat ||
        msg.git_diff_patch
    );
    const hasResume = Boolean(msg.resume_command);

    const btns = [];
    if (hasFull) {
      btns.push(
        `<button class="fold-btn" data-toggle-fold="full-${msg.id}">查看本轮完整输出/思考</button>`
      );
    }
    if (hasGit) {
      const count = (msg.changed_files || []).length;
      btns.push(
        `<button class="fold-btn" data-toggle-fold="git-${msg.id}">查看本轮 Git 改动${count ? ` (${count} 文件)` : ""}</button>`
      );
    }
    if (hasResume) {
      btns.push(
        `<button class="fold-btn" data-copy-cmd="${escapeHtml(msg.resume_command)}">复制终端接管命令</button>`
      );
    }

    const toolLogsHtml = (msg.tool_events || [])
      .map((t) => {
        if (t.type === "command") {
          return `<div class="tool-log-line">$ ${escapeHtml(t.command)} (exit ${t.exit_code ?? "?"})</div>`;
        }
        if (t.type === "mcp_tool_call") {
          return `<div class="tool-log-line">[MCP] ${escapeHtml(t.server || "")}.${escapeHtml(t.tool || "")} (${escapeHtml(t.status || "")})</div>`;
        }
        return `<div class="tool-log-line">[TOOL] ${escapeHtml(t.tool || t.type || "action")}</div>`;
      })
      .join("");

    const fullPanel = hasFull
      ? `<div id="fold-full-${msg.id}" class="fold-panel hidden">${
          msg.thinking_trace
            ? `<strong>[思考过程]</strong>\n${escapeHtml(msg.thinking_trace)}\n\n`
            : ""
        }${toolLogsHtml ? `<strong>[工具与命令调用]</strong>\n${toolLogsHtml}\n` : ""}<strong>[完整输出]</strong>\n${escapeHtml(msg.full_output)}</div>`
      : "";

    const gitPanel = hasGit
      ? `<div id="fold-git-${msg.id}" class="fold-panel hidden">${
          msg.changed_files?.length
            ? `<strong>[本轮改动文件]</strong>\n${escapeHtml(msg.changed_files.join("\n"))}\n\n`
            : ""
        }${msg.git_diff_stat ? `<strong>[Diff 摘要]</strong>\n${escapeHtml(msg.git_diff_stat)}\n\n` : ""}${
          msg.git_diff_patch ? `<strong>[Diff 详情]</strong>\n${formatDiffHtml(msg.git_diff_patch)}` : ""
        }</div>`
      : "";

    if (btns.length > 0) {
      foldBarHtml = `<div class="msg-fold-bar">${btns.join("")}</div>${fullPanel}${gitPanel}`;
    }
  }

  return `
    <article class="msg-card ${isUser ? "msg-user" : "msg-agent"}" data-msg-id="${msg.id}">
      <div class="msg-header">
        <div class="msg-author">
          <span class="avatar-badge" style="background:${escapeHtml(color)}">${escapeHtml(initial)}</span>
          <span class="author-name">${escapeHtml(msg.sender_name)}</span>
          ${msg.role_slug ? `<span class="author-slug">@${escapeHtml(msg.role_slug)}</span>` : ""}
        </div>
        <div class="msg-meta">${metaParts.join(" · ")}</div>
      </div>
      <div class="msg-body">${escapeHtml(msg.summary_text || msg.full_output)}</div>
      ${imagesHtml}
      ${handoffHtml}
      ${foldBarHtml}
    </article>`;
}

export function renderChatFeed({
  container,
  messages,
  roles,
  roomId,
  streamingState,
  onPreviewImage,
  onCopyCommand,
}) {
  const roleMap = new Map(roles.map((r) => [r.id, r]));

  if ((!messages || messages.length === 0) && !streamingState) {
    container.innerHTML = `
      <div class="empty-state">
        <div class="empty-title">群聊已就绪</div>
        <p>可直接输入需求（默认唤醒首发角色）或使用 <code>@角色</code> 指定发言人；支持拖拽/粘贴参考图与自动接力。</p>
      </div>`;
    return;
  }

  let html = messages.map((m) => buildMessageCardHtml(m, roleMap, roomId)).join("");

  if (streamingState && streamingState.roomId === roomId) {
    const r = streamingState.role;
    const color = r?.avatar_color || "#2563eb";
    const elapsed = formatDuration(Date.now() - streamingState.startedAt);
    const toolsHtml = (streamingState.tools || [])
      .slice(-4)
      .map((t) => `<div class="tool-log-line">▸ ${escapeHtml(t)}</div>`)
      .join("");
    html += `
      <article class="msg-card msg-streaming" id="streaming-card">
        <div class="msg-header">
          <div class="msg-author">
            <span class="avatar-badge" style="background:${escapeHtml(color)}">${escapeHtml((r?.name || "A").slice(0, 1))}</span>
            <span class="author-name">${escapeHtml(r?.name || "运行中")}</span>
            <span class="author-slug">@${escapeHtml(r?.slug || "")}</span>
            <span class="badge badge-warn">执行中...</span>
          </div>
          <div class="msg-meta" id="streaming-elapsed">${elapsed}</div>
        </div>
        ${toolsHtml}
        <div class="msg-body" id="streaming-text">${escapeHtml(streamingState.text || "正在思考并操作工作区，请稍候...")}</div>
      </article>`;
  }

  container.innerHTML = html;

  container.querySelectorAll("[data-preview-url]").forEach((card) => {
    card.addEventListener("click", () => {
      onPreviewImage(card.dataset.previewUrl, card.dataset.previewPath);
    });
  });

  container.querySelectorAll("[data-toggle-fold]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const targetId = `fold-${btn.dataset.toggleFold}`;
      const panel = document.getElementById(targetId);
      if (!panel) return;
      const opening = panel.classList.contains("hidden");
      panel.classList.toggle("hidden", !opening);
      btn.classList.toggle("active", opening);
    });
  });

  container.querySelectorAll("[data-copy-cmd]").forEach((btn) => {
    btn.addEventListener("click", () => onCopyCommand(btn.dataset.copyCmd));
  });

  container.scrollTop = container.scrollHeight;
}
