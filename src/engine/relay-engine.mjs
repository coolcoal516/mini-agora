import { buildIncrementalPrompt } from "./delta-builder.mjs";
import { extractUserMention, parseAgentHandoff } from "./handoff-parser.mjs";
import { captureWorkspaceSnapshot, diffWorkspaceSnapshots } from "./git-tracker.mjs";
import { killAllActiveProcesses } from "../drivers/process-tree.mjs";

export function createRelayEngine({ store, drivers, uploadsDir = "", onBroadcast = () => {} }) {
  // Global serial write lock: strictly 1 agent executing at any moment
  let currentRun = null; // { roomId, roleId, roleSlug, roleName, startedAt, abortController }
  let activeLoopPromise = null;
  let stopRequested = false;
  let transitionChain = Promise.resolve();

  function broadcast(type, payload) {
    try {
      onBroadcast({ type, ...payload, ts: Date.now() });
    } catch {
      // Ignore broadcast errors
    }
  }

  function getRunningStatus() {
    if (!currentRun) {
      return { running: false };
    }
    return {
      running: true,
      roomId: currentRun.roomId,
      roleId: currentRun.roleId,
      roleSlug: currentRun.roleSlug,
      roleName: currentRun.roleName,
      startedAt: currentRun.startedAt,
      elapsedMs: Date.now() - currentRun.startedAt,
    };
  }

  function resolveInitialTargetRole(text, explicitSlug, roles) {
    const enabled = roles.filter((r) => r.enabled);
    if (explicitSlug) {
      const clean = String(explicitSlug).replace(/^@/, "").toLowerCase();
      const found = enabled.find((r) => r.slug.toLowerCase() === clean);
      if (found) return { role: found, isExplicitUserCall: true };
    }

    const mentioned = extractUserMention(text, enabled);
    if (mentioned) {
      return { role: mentioned, isExplicitUserCall: true };
    }

    // Default to first auto-handoff enabled role; never auto-pick a manual-only rare role
    const fallback = enabled.find((r) => r.allow_auto_handoff) || null;
    return { role: fallback, isExplicitUserCall: false };
  }

  function emitSystemMessage(roomId, text, status = "HALTED") {
    const msg = store.addMessage({
      room_id: roomId,
      sender_type: "system",
      sender_name: "调度台",
      summary_text: text,
      full_output: text,
      handoff_status: status,
    });
    broadcast("message_created", { roomId, message: msg });
    return msg;
  }

  /**
   * Emergency brake: kill active process tree immediately, clear relay queue, reset status.
   */
  async function stopAll(reason = "用户点击「全部停止」，已强杀子进程树并清空接力队列") {
    stopRequested = true;
    const active = currentRun;
    if (active) {
      try {
        active.abortController.abort();
      } catch {
        // Ignore
      }
    }

    await killAllActiveProcesses();

    if (active) {
      // Wait briefly for loop teardown
      try {
        if (activeLoopPromise) {
          await Promise.race([
            activeLoopPromise,
            new Promise((r) => setTimeout(r, 1500)),
          ]);
        }
      } catch {
        // Ignore
      }
      const room = store.updateRoom(active.roomId, {
        status: "stopped",
        active_role_id: null,
        halt_reason: reason,
      });
      broadcast("room_updated", { room });
      broadcast("run_stopped", { roomId: active.roomId, reason });
    } else {
      broadcast("run_stopped", { roomId: null, reason });
    }

    return { stopped: true };
  }

  /**
   * Entry point when user submits a message in a room.
   * Serializes transitions through transitionChain so concurrent interjections
   * can NEVER spawn overlapping turns.
   */
  async function handleUserMessage(params) {
    let release;
    const prev = transitionChain;
    transitionChain = new Promise((r) => {
      release = r;
    });
    await prev;
    try {
      return await handleUserMessageLocked(params);
    } finally {
      release();
    }
  }

  async function handleUserMessageLocked({
    roomId,
    text,
    images = [],
    maxRelays,
    targetRoleSlug = "",
  }) {
    const room = store.getRoom(roomId);
    if (!room) throw new Error("群聊会话不存在");

    const trimmed = String(text || "").trim();
    if (!trimmed && (!images || images.length === 0)) {
      throw new Error("消息内容和图片不能同时为空");
    }

    // Serial lock check: allow live interjection in the SAME room, block concurrent different room
    if (currentRun && currentRun.roomId !== roomId) {
      const busyRoom = store.getRoom(currentRun.roomId);
      throw new Error(
        `当前群聊「${busyRoom?.title || currentRun.roomId}」正在运行 @${currentRun.roleSlug}，全局串行写锁生效中。请先点击「全部停止」或等待其完成。`
      );
    }

    if (currentRun && currentRun.roomId === roomId) {
      await stopAll("用户插话，中断上一棒并切换至新指令");
    }

    const roles = store.listRoles({ onlyEnabled: true });
    const { role: firstRole } = resolveInitialTargetRole(trimmed, targetRoleSlug, roles);
    if (!firstRole) {
      throw new Error("没有允许自动唤醒的启用角色，请显式使用 @角色 点名或在角色管理中启用常规角色");
    }

    const effectiveMaxRelays = Math.max(
      1,
      Math.min(20, Number(maxRelays || room.max_relays || 4))
    );

    const updatedRoom = store.updateRoom(roomId, {
      max_relays: effectiveMaxRelays,
      remaining_relays: effectiveMaxRelays,
      consecutive_no_change: 0,
      halt_reason: "",
    });
    broadcast("room_updated", { room: updatedRoom });

    const userMsg = store.addMessage({
      room_id: roomId,
      sender_type: "user",
      sender_name: "你",
      summary_text: trimmed || "[仅发送图片]",
      full_output: trimmed,
      images,
      handoff_target: firstRole.slug,
      handoff_status: "CONTINUE",
    });
    broadcast("message_created", { roomId, message: userMsg });

    // Start relay loop in background (return promise handle on engine for tests)
    stopRequested = false;
    const loopPromise = runRelayLoop({
      roomId,
      initialRole: firstRole,
    });

    return {
      userMessage: userMsg,
      room: updatedRoom,
      targetRole: firstRole,
      done: loopPromise,
    };
  }

  async function runRelayLoop({ roomId, initialRole }) {
    let nextRole = initialRole;
    let isAutoHandoff = false;
    let lastRoleSlug = null;

    const runPromise = (async () => {
      try {
        while (nextRole && !stopRequested) {
          const room = store.getRoom(roomId);
          if (!room) break;

          // Guardrail #4: Hard relay limit
          if (room.remaining_relays <= 0) {
            const reason = `已达到最大自动接力轮数上限（${room.max_relays} 轮），已暂停等待用户确认`;
            const haltedRoom = store.updateRoom(roomId, {
              status: "halted",
              active_role_id: null,
              halt_reason: reason,
            });
            broadcast("room_updated", { room: haltedRoom });
            emitSystemMessage(roomId, reason, "HALTED");
            break;
          }

          // Guardrail #5: Rare-quota role lock (blocks auto-handoff, allows explicit user @)
          if (isAutoHandoff && !nextRole.allow_auto_handoff) {
            const reason = `角色 @${nextRole.slug}（${nextRole.name}）已锁定为「禁止自动接力」（保护稀缺额度），如需调用请手动 @${nextRole.slug} 点名`;
            const haltedRoom = store.updateRoom(roomId, {
              status: "halted",
              active_role_id: null,
              halt_reason: reason,
            });
            broadcast("room_updated", { room: haltedRoom });
            emitSystemMessage(roomId, reason, "HALTED");
            break;
          }

          // Self-handoff guard
          if (isAutoHandoff && lastRoleSlug && nextRole.slug === lastRoleSlug) {
            const reason = `@${nextRole.slug} 尝试连续交接给自己，已熔断等待用户确认`;
            const haltedRoom = store.updateRoom(roomId, {
              status: "halted",
              active_role_id: null,
              halt_reason: reason,
            });
            broadcast("room_updated", { room: haltedRoom });
            emitSystemMessage(roomId, reason, "HALTED");
            break;
          }

          const driver = drivers.get(nextRole.driver_id);
          if (!driver) {
            const reason = `未找到驱动 ${nextRole.driver_id}（角色 @${nextRole.slug}）`;
            const haltedRoom = store.updateRoom(roomId, {
              status: "halted",
              active_role_id: null,
              halt_reason: reason,
            });
            broadcast("room_updated", { room: haltedRoom });
            emitSystemMessage(roomId, reason, "ERROR");
            break;
          }

          const abortController = new AbortController();
          const startedAt = Date.now();
          currentRun = {
            roomId,
            roleId: nextRole.id,
            roleSlug: nextRole.slug,
            roleName: nextRole.name,
            startedAt,
            abortController,
          };

          const remainingAfterStart = Math.max(0, room.remaining_relays - 1);
          const runningRoom = store.updateRoom(roomId, {
            status: "running",
            active_role_id: nextRole.id,
            remaining_relays: remainingAfterStart,
            halt_reason: "",
          });
          broadcast("room_updated", { room: runningRoom });
          broadcast("turn_started", {
            roomId,
            role: nextRole,
            remainingRelays: remainingAfterStart,
            maxRelays: runningRoom.max_relays,
            startedAt,
          });

          // Build strict incremental prompt (Guardrail #2)
          // Fetch latest unread messages so the triggering message is never dropped
          const allRoles = store.listRoles({ onlyEnabled: true });
          const memberSession = store.getMemberSession(roomId, nextRole.id);
          const unreadMessages = store.listMessages(roomId, {
            afterId: memberSession ? memberSession.last_seen_message_id : 0,
            limit: 200,
            latest: true,
          });

          const { prompt, images: deltaImages } = buildIncrementalPrompt({
            room: runningRoom,
            role: nextRole,
            roles: allRoles,
            session: memberSession,
            unreadMessages,
          });

          const beforeSnap = captureWorkspaceSnapshot(runningRoom.workspace_dir);

          let result;
          try {
            result = await driver.runTurn({
              prompt,
              sessionId: memberSession?.native_session_id || "",
              cwd: runningRoom.workspace_dir || process.cwd(),
              model: nextRole.model,
              effort: nextRole.effort,
              permissionMode: nextRole.permission_mode,
              images: deltaImages,
              signal: abortController.signal,
              onEvent: (ev) => {
                broadcast("stream_event", {
                  roomId,
                  roleId: nextRole.id,
                  roleSlug: nextRole.slug,
                  event: ev,
                });
              },
            });
          } catch (err) {
            result = {
              ok: false,
              aborted: false,
              sessionId: memberSession?.native_session_id || "",
              reply: "",
              thinking: "",
              toolEvents: [],
              usage: {},
              errors: [err.message || String(err)],
              stderr: "",
              modelUsed: nextRole.model || "",
              durationMs: Date.now() - startedAt,
            };
          }

          const afterSnap = captureWorkspaceSnapshot(runningRoom.workspace_dir);
          const diffInfo = diffWorkspaceSnapshots(beforeSnap, afterSnap);

          if (result.aborted || stopRequested) {
            const stoppedRoom = store.updateRoom(roomId, {
              status: "stopped",
              active_role_id: null,
              halt_reason: "已手动停止",
            });
            broadcast("room_updated", { room: stoppedRoom });
            broadcast("turn_finished", { roomId, roleId: nextRole.id, aborted: true });
            break;
          }

          const parsed = parseAgentHandoff(result.reply, {
            workspaceDir: runningRoom.workspace_dir,
            allowedRoots: uploadsDir ? [uploadsDir] : [],
          });

          // Merge images mentioned in reply + newly rendered images detected in workspace
          const mergedImages = [];
          const seenImg = new Set();
          for (const img of [...parsed.mentionedImages, ...diffInfo.newImageFiles]) {
            const k = img.toLowerCase();
            if (!seenImg.has(k)) {
              seenImg.add(k);
              mergedImages.push(img);
            }
          }

          const nativeSessionId = result.sessionId || memberSession?.native_session_id || "";
          const resumeCmd = driver.getResumeCommand(nativeSessionId);

          const summaryText = result.ok
            ? parsed.summary || "(本轮无文本输出)"
            : `执行失败：${(result.errors || []).join("; ") || result.stderr || "未知错误"}`;

          // Guard against room deleted mid-turn
          if (!store.getRoom(roomId)) break;

          const agentMsg = store.addMessage({
            room_id: roomId,
            sender_type: "agent",
            role_id: nextRole.id,
            role_slug: nextRole.slug,
            sender_name: nextRole.name,
            summary_text: summaryText,
            full_output: result.reply || result.stderr || "",
            thinking_trace: result.thinking || "",
            tool_events: result.toolEvents || [],
            images: mergedImages,
            changed_files: diffInfo.changedFiles,
            git_diff_stat: diffInfo.diffStat,
            git_diff_patch: diffInfo.diffPatch,
            handoff_target: result.ok ? parsed.handoffTarget : null,
            handoff_status: result.ok ? parsed.status : "ERROR",
            native_session_id: nativeSessionId,
            resume_command: resumeCmd,
            model_used: result.modelUsed || nextRole.model || "",
            duration_ms: result.durationMs || Date.now() - startedAt,
            usage: result.usage || {},
          });

          // Only advance member's read cursor when the turn actually succeeded;
          // failed runs preserve unread user input for seamless retry!
          if (result.ok && store.getRoleById(nextRole.id)) {
            store.upsertMemberSession({
              room_id: roomId,
              role_id: nextRole.id,
              native_session_id: nativeSessionId,
              last_seen_message_id: agentMsg.id,
              initialized: true,
            });
          }

          broadcast("message_created", { roomId, message: agentMsg });
          broadcast("turn_finished", { roomId, roleId: nextRole.id, messageId: agentMsg.id });

          lastRoleSlug = nextRole.slug;

          if (!result.ok) {
            const errReason = `@${nextRole.slug} 执行失败，已暂停等待用户处理`;
            const haltedRoom = store.updateRoom(roomId, {
              status: "halted",
              active_role_id: null,
              halt_reason: errReason,
            });
            broadcast("room_updated", { room: haltedRoom });
            break;
          }

          // Circuit breaker: APPROVED
          if (parsed.status === "APPROVED") {
            const doneRoom = store.updateRoom(roomId, {
              status: "idle",
              active_role_id: null,
              consecutive_no_change: 0,
              halt_reason: "评审已通过 (APPROVED)",
            });
            broadcast("room_updated", { room: doneRoom });
            emitSystemMessage(roomId, `验收通过（@${nextRole.slug} 回复 APPROVED），接力完成。`, "APPROVED");
            break;
          }

          // Circuit breaker: No handoff / NEEDS_USER
          if (parsed.status === "NEEDS_USER" || !parsed.handoffTarget) {
            const idleRoom = store.updateRoom(roomId, {
              status: "idle",
              active_role_id: null,
              halt_reason: "",
            });
            broadcast("room_updated", { room: idleRoom });
            break;
          }

          // Circuit breaker: Consecutive 2 turns with 0 effective file changes (when workspace is bound)
          if (diffInfo.tracked) {
            const nextNoChange = diffInfo.hasEffectiveChange
              ? 0
              : (runningRoom.consecutive_no_change || 0) + 1;
            store.updateRoom(roomId, { consecutive_no_change: nextNoChange });
            if (nextNoChange >= 2) {
              const reason = "连续 2 轮无有效文件改动，已触发防空转熔断，等待用户确认";
              const haltedRoom = store.updateRoom(roomId, {
                status: "halted",
                active_role_id: null,
                halt_reason: reason,
              });
              broadcast("room_updated", { room: haltedRoom });
              emitSystemMessage(roomId, reason, "HALTED");
              break;
            }
          }

          // Circuit breaker: Remaining relays exhausted before waking next agent
          const latestRoom = store.getRoom(roomId);
          if (latestRoom.remaining_relays <= 0) {
            const reason = `已达到最大自动接力轮数上限（${latestRoom.max_relays} 轮），下一棒 @${parsed.handoffTarget} 已挂起等待用户确认`;
            const haltedRoom = store.updateRoom(roomId, {
              status: "halted",
              active_role_id: null,
              halt_reason: reason,
            });
            broadcast("room_updated", { room: haltedRoom });
            emitSystemMessage(roomId, reason, "HALTED");
            break;
          }

          // Resolve next role
          const targetRole = store.getRoleBySlug(parsed.handoffTarget);
          if (!targetRole || !targetRole.enabled) {
            const reason = `交接目标 @${parsed.handoffTarget} 不存在或未启用，已暂停等待用户介入`;
            const haltedRoom = store.updateRoom(roomId, {
              status: "halted",
              active_role_id: null,
              halt_reason: reason,
            });
            broadcast("room_updated", { room: haltedRoom });
            emitSystemMessage(roomId, reason, "HALTED");
            break;
          }

          nextRole = targetRole;
          isAutoHandoff = true;
        }
      } finally {
        if (currentRun && currentRun.roomId === roomId) {
          currentRun = null;
        }
        activeLoopPromise = null;
        const finalRoom = store.getRoom(roomId);
        if (finalRoom && finalRoom.status === "running") {
          const cleaned = store.updateRoom(roomId, {
            status: "idle",
            active_role_id: null,
          });
          broadcast("room_updated", { room: cleaned });
        }
      }
    })();

    activeLoopPromise = runPromise;
    return runPromise;
  }

  return {
    handleUserMessage,
    stopAll,
    getRunningStatus,
  };
}
