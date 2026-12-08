/**
 * Incremental delta prompt builder (Quota Guardrail #2 & #3).
 *
 * - First turn for a role in a room: injects role instructions, compact roster,
 *   concise handoff protocol, and unread message summaries.
 * - Subsequent turns (when native_session_id exists): NEVER re-feeds full chat
 *   history or role boilerplate; ONLY sends compact delta since last_seen_message_id
 *   (100~300 char summaries + newly changed file list + new image paths).
 */

function trimForDelta(text, maxChars = 340) {
  const clean = String(text || "")
    .replace(/```[\s\S]*?```/g, "[代码已落盘，请直接读工作区文件]")
    .replace(/\s+\n/g, "\n")
    .trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars - 3).trim()}...`;
}

export function buildIncrementalPrompt({
  room,
  role,
  roles,
  session,
  unreadMessages,
}) {
  const isFirstTurn = !session || !session.initialized || !session.native_session_id;
  const collectedImages = [];
  const seenImg = new Set();

  const addImages = (arr) => {
    for (const img of arr || []) {
      if (!img) continue;
      const key = img.toLowerCase();
      if (!seenImg.has(key)) {
        seenImg.add(key);
        collectedImages.push(img);
      }
    }
  };

  const deltaBlocks = [];
  for (const msg of unreadMessages) {
    if (msg.sender_type === "system") continue;
    const isUser = msg.sender_type === "user";
    const who = isUser ? "用户" : `${msg.sender_name} (@${msg.role_slug || "agent"})`;
    // Keep user's direct instruction intact (up to 12000 chars with explicit truncation note);
    // keep agent handoffs compact (~340 chars)
    let body;
    if (isUser) {
      const rawUser = String(msg.summary_text || msg.full_output || "").trim();
      body =
        rawUser.length > 12000
          ? `${rawUser.slice(0, 11970).trim()}\n... [用户长文已截断至 12000 字符]`
          : rawUser;
    } else {
      body = trimForDelta(msg.summary_text || msg.full_output || "", 340);
    }

    const lines = [`- [${who}] ${body}`];
    if (Array.isArray(msg.changed_files) && msg.changed_files.length > 0) {
      lines.push(`  改动文件: ${msg.changed_files.slice(0, 20).join(", ")}`);
    }
    if (Array.isArray(msg.images) && msg.images.length > 0) {
      addImages(msg.images);
      lines.push(`  附带图片: ${msg.images.join(", ")}`);
    }
    deltaBlocks.push(lines.join("\n"));
  }

  const deltaSection =
    deltaBlocks.length > 0
      ? deltaBlocks.join("\n")
      : "- [用户] 请按当前任务继续推进。";

  if (!isFirstTurn) {
    // STRICT INCREMENTAL MODE: no history replay, no system prompt bloat
    const prompt = [
      "【Mini-Agora 增量交接（仅含自你上次发言后的最新变化）】",
      room.workspace_dir ? `工作目录: ${room.workspace_dir}` : "",
      deltaSection,
      "",
      "请直接基于你已有上下文与工作区文件开展工作。完整代码/报告落盘工作区，回复保持精简，并在末尾附标准交接尾标：",
      "SUMMARY: <100~260字结论与验收要点>",
      "FILES: <本次新增或修改的关键文件/图片路径，无则写 NONE>",
      "STATUS: CONTINUE | APPROVED | NEEDS_USER",
      "HANDOFF: @下一棒角色slug 或 NONE",
    ]
      .filter(Boolean)
      .join("\n");

    return { prompt, images: collectedImages, isFirstTurn: false };
  }

  // FIRST TURN INITIALIZATION
  const roster = roles
    .filter((r) => r.enabled)
    .map(
      (r) =>
        `@${r.slug}（${r.name}${r.title ? ` / ${r.title}` : ""}${
          r.allow_auto_handoff ? "" : " · 仅限用户手动点名，禁止自动 HANDOFF"
        }）`
    )
    .join("；");

  const prompt = [
    "【Mini-Agora 多智能体协作群聊 · 角色初始化】",
    `你的身份: ${role.name} (@${role.slug})`,
    role.system_prompt ? `你的职责: ${role.system_prompt}` : "",
    room.workspace_dir ? `目标工作目录: ${room.workspace_dir}` : "目标工作目录: 未绑定",
    `群内成员: ${roster}`,
    "",
    "【协作与省额度铁律】",
    "1. 你拥有目标工作目录实权，直接改文件、跑脚本、用原生工具/MCP 自检验证。",
    "2. 详细代码、长终端输出、完整报告请落盘到工作区文件，不要在群聊里贴大段代码或冗长日志。",
    "3. 交接采用目标导向（目标、验收清单、缺陷清单），不要微操拆碎。",
    "4. 回复末尾必须严格包含以下 4 行交接尾标（系统自动解析唤醒下一棒）：",
    "SUMMARY: <100~260字精简结论>",
    "FILES: <本次改动文件或产出渲染图路径，逗号分隔，无则写 NONE>",
    "STATUS: CONTINUE | APPROVED | NEEDS_USER",
    "HANDOFF: @目标角色slug 或 NONE",
    "",
    "【当前任务输入】",
    deltaSection,
  ]
    .filter(Boolean)
    .join("\n");

  return { prompt, images: collectedImages, isFirstTurn: true };
}
