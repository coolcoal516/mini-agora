import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { initDatabase } from "../src/db/database.mjs";
import { createStore } from "../src/db/queries.mjs";
import { createDriverRegistry } from "../src/drivers/registry.mjs";
import { createRelayEngine } from "../src/engine/relay-engine.mjs";
import { AgentDriver } from "../src/drivers/base.mjs";

class MockDriver extends AgentDriver {
  constructor(id, handler) {
    super({ id, label: id, kind: "mock" });
    this.handler = handler;
    this.calls = [];
  }
  getResumeCommand(sid) {
    return sid ? `${this.id} resume ${sid}` : "";
  }
  async runTurn(ctx) {
    this.calls.push(ctx);
    return await this.handler(ctx, this.calls.length);
  }
}

function setupTestEnv(codexHandler, agyHandler) {
  const db = initDatabase(":memory:");
  const store = createStore(db);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mini-agora-eng-"));
  const projects = store.listProjectsWithRooms();
  const room = store.updateRoom(projects[0].rooms[0].id, {
    workspace_dir: tmpDir,
    max_relays: 4,
  });

  const codexDriver = new MockDriver("codex-local", codexHandler);
  const agyDriver = new MockDriver("agy-local", agyHandler);
  const drivers = createDriverRegistry([codexDriver, agyDriver]);
  const events = [];
  const engine = createRelayEngine({
    store,
    drivers,
    onBroadcast: (ev) => events.push(ev),
  });

  return {
    db,
    store,
    room,
    tmpDir,
    codexDriver,
    agyDriver,
    engine,
    events,
    cleanup() {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

test("Relay loop reuses native session and feeds strict incremental delta (no full history replay)", async () => {
  const env = setupTestEnv(
    async (ctx, callIdx) => {
      fs.writeFileSync(path.join(ctx.cwd, `mesh_v${callIdx}.py`), `# version ${callIdx}\n`);
      return {
        ok: true,
        sessionId: "codex-thread-001",
        reply:
          callIdx === 1
            ? "SECRET_OLD_BOILERPLATE_CODE_12345\nSUMMARY: 已生成初版建筑网格 mesh_v1.py\nSTATUS: CONTINUE\nHANDOFF: @antigravity"
            : "SUMMARY: 已根据审图意见修复窗框比例 mesh_v2.py\nSTATUS: CONTINUE\nHANDOFF: @antigravity",
        toolEvents: [],
        usage: { total_tokens: 120 },
        durationMs: 10,
      };
    },
    async (_ctx, callIdx) => {
      return {
        ok: true,
        sessionId: "agy-conv-001",
        reply:
          callIdx === 1
            ? "SUMMARY: 窗框略宽，请收窄 15% 并重跑渲染\nSTATUS: CONTINUE\nHANDOFF: @codex"
            : "SUMMARY: 比例协调，验收通过\nSTATUS: APPROVED\nHANDOFF: NONE",
        toolEvents: [],
        usage: { total_tokens: 90 },
        durationMs: 10,
      };
    }
  );

  try {
    const res = await env.engine.handleUserMessage({
      roomId: env.room.id,
      text: "请用 Blender 建一栋 12 层现代住宅楼",
      maxRelays: 4,
    });
    await res.done;

    assert.equal(env.codexDriver.calls.length, 2);
    assert.equal(env.agyDriver.calls.length, 2);

    // 2nd call to Codex must reuse native sessionId and ONLY include incremental delta
    const codexCall2 = env.codexDriver.calls[1];
    assert.equal(codexCall2.sessionId, "codex-thread-001");
    assert.match(codexCall2.prompt, /增量交接/);
    assert.match(codexCall2.prompt, /窗框略宽/);
    assert.ok(
      !codexCall2.prompt.includes("SECRET_OLD_BOILERPLATE_CODE_12345"),
      "Must never re-feed old full output"
    );
    assert.ok(
      !codexCall2.prompt.includes("角色初始化"),
      "Must not repeat role initialization boilerplate on resume"
    );

    const finalRoom = env.store.getRoom(env.room.id);
    assert.equal(finalRoom.status, "idle");
    assert.match(finalRoom.halt_reason, /APPROVED/);
  } finally {
    env.cleanup();
  }
});

test("Circuit breaker halts after 2 consecutive turns with 0 effective file changes", async () => {
  const env = setupTestEnv(
    async () => ({
      ok: true,
      sessionId: "c-1",
      reply: "SUMMARY: 我觉得没问题，没改文件\nSTATUS: CONTINUE\nHANDOFF: @antigravity",
      durationMs: 5,
    }),
    async () => ({
      ok: true,
      sessionId: "a-1",
      reply: "SUMMARY: 再看看吧，我也没改文件\nSTATUS: CONTINUE\nHANDOFF: @codex",
      durationMs: 5,
    })
  );

  try {
    const res = await env.engine.handleUserMessage({
      roomId: env.room.id,
      text: "检查一下建筑",
      maxRelays: 6,
    });
    await res.done;

    // Exactly 2 turns ran (Codex no-change=1, Agy no-change=2 -> circuit breaker triggers!)
    assert.equal(env.codexDriver.calls.length, 1);
    assert.equal(env.agyDriver.calls.length, 1);

    const finalRoom = env.store.getRoom(env.room.id);
    assert.equal(finalRoom.status, "halted");
    assert.match(finalRoom.halt_reason, /连续 2 轮无有效文件改动/);
  } finally {
    env.cleanup();
  }
});

test("Hard relay limit halts at maxRelays", async () => {
  let step = 0;
  const env = setupTestEnv(
    async (ctx) => {
      step++;
      fs.writeFileSync(path.join(ctx.cwd, `f${step}.txt`), `v${step}`);
      return {
        ok: true,
        sessionId: "c-lim",
        reply: "SUMMARY: 改了一版\nSTATUS: CONTINUE\nHANDOFF: @antigravity",
        durationMs: 5,
      };
    },
    async (ctx) => {
      step++;
      fs.writeFileSync(path.join(ctx.cwd, `f${step}.txt`), `v${step}`);
      return {
        ok: true,
        sessionId: "a-lim",
        reply: "SUMMARY: 再改一版\nSTATUS: CONTINUE\nHANDOFF: @codex",
        durationMs: 5,
      };
    }
  );

  try {
    const res = await env.engine.handleUserMessage({
      roomId: env.room.id,
      text: "持续迭代",
      maxRelays: 2,
    });
    await res.done;

    assert.equal(env.codexDriver.calls.length, 1);
    assert.equal(env.agyDriver.calls.length, 1);
    const finalRoom = env.store.getRoom(env.room.id);
    assert.equal(finalRoom.status, "halted");
    assert.equal(finalRoom.remaining_relays, 0);
    assert.match(finalRoom.halt_reason, /最大自动接力轮数上限/);
  } finally {
    env.cleanup();
  }
});

test("Rare-quota role (@claude-review) blocks auto-handoff but allows explicit user @mention", async () => {
  const env = setupTestEnv(
    async (ctx) => {
      fs.writeFileSync(path.join(ctx.cwd, "a.txt"), "1");
      return {
        ok: true,
        sessionId: "c-rare",
        reply: "SUMMARY: 请终审\nSTATUS: CONTINUE\nHANDOFF: @claude-review",
        durationMs: 5,
      };
    },
    async () => ({
      ok: true,
      sessionId: "claude-1",
      reply: "SUMMARY: 手动终审完成\nSTATUS: APPROVED\nHANDOFF: NONE",
      durationMs: 5,
    })
  );

  try {
    // 1. Auto-handoff from @codex to @claude-review must be blocked
    const r1 = await env.engine.handleUserMessage({
      roomId: env.room.id,
      text: "@codex 做完交给终审",
      maxRelays: 4,
    });
    await r1.done;
    assert.equal(env.agyDriver.calls.length, 0, "Auto handoff to locked role must NOT run");
    assert.match(env.store.getRoom(env.room.id).halt_reason, /禁止自动接力/);

    // 2. Explicit user @claude-review must succeed
    const r2 = await env.engine.handleUserMessage({
      roomId: env.room.id,
      text: "@claude-review 请你亲自做一次终审",
      maxRelays: 2,
    });
    await r2.done;
    assert.equal(env.agyDriver.calls.length, 1, "Explicit user @mention must wake locked role");
  } finally {
    env.cleanup();
  }
});

test("Failed turn does NOT advance member read cursor so retry sees original request", async () => {
  let attempt = 0;
  const env = setupTestEnv(
    async (ctx) => {
      attempt++;
      if (attempt === 1) {
        return {
          ok: false,
          errors: ["transient CLI failure"],
          reply: "",
          durationMs: 5,
        };
      }
      return {
        ok: true,
        sessionId: "codex-retry-ok",
        reply: "SUMMARY: 重试成功\nSTATUS: APPROVED\nHANDOFF: NONE",
        durationMs: 5,
      };
    },
    async () => ({ ok: true, reply: "ok" })
  );

  try {
    const r1 = await env.engine.handleUserMessage({
      roomId: env.room.id,
      text: "CRITICAL_REQUIREMENT_XYZ_999",
      maxRelays: 2,
    });
    await r1.done;

    const r2 = await env.engine.handleUserMessage({
      roomId: env.room.id,
      text: "请重试",
      maxRelays: 2,
    });
    await r2.done;

    assert.equal(env.codexDriver.calls.length, 2);
    assert.ok(
      env.codexDriver.calls[1].prompt.includes("CRITICAL_REQUIREMENT_XYZ_999"),
      "Retry must still include the original request that failed on attempt 1"
    );
  } finally {
    env.cleanup();
  }
});

test("Concurrent same-room interjections are serialized without parallel driver overlap", async () => {
  let activeCount = 0;
  let maxConcurrent = 0;
  const env = setupTestEnv(
    async (ctx) => {
      activeCount++;
      maxConcurrent = Math.max(maxConcurrent, activeCount);
      try {
        await new Promise((resolve) => {
          const t = setTimeout(resolve, 120);
          ctx.signal.addEventListener(
            "abort",
            () => {
              clearTimeout(t);
              resolve();
            },
            { once: true }
          );
        });
        if (ctx.signal.aborted) {
          return { ok: false, aborted: true, reply: "", durationMs: 5 };
        }
        return {
          ok: true,
          sessionId: "c-ser",
          reply: "SUMMARY: 完成\nSTATUS: APPROVED\nHANDOFF: NONE",
          durationMs: 5,
        };
      } finally {
        activeCount--;
      }
    },
    async () => ({ ok: true, reply: "ok" })
  );

  try {
    const first = await env.engine.handleUserMessage({
      roomId: env.room.id,
      text: "指令 A",
      maxRelays: 2,
    });
    await new Promise((r) => setTimeout(r, 20));

    // Fire two overlapping interjections at once
    const [p2, p3] = await Promise.all([
      env.engine.handleUserMessage({ roomId: env.room.id, text: "插话 B", maxRelays: 2 }),
      env.engine.handleUserMessage({ roomId: env.room.id, text: "插话 C", maxRelays: 2 }),
    ]);

    await Promise.all([first.done, p2.done, p3.done]);
    assert.equal(maxConcurrent, 1, "Must NEVER run two turns concurrently");
  } finally {
    env.cleanup();
  }
});

test("Serial lock blocks concurrent different room and stopAll aborts active run immediately", async () => {
  let resolveSlow;
  const env = setupTestEnv(
    async (ctx) => {
      return await new Promise((resolve) => {
        resolveSlow = resolve;
        ctx.signal.addEventListener(
          "abort",
          () => {
            resolve({ ok: false, aborted: true, reply: "", durationMs: 5 });
          },
          { once: true }
        );
      });
    },
    async () => ({ ok: true, reply: "ok" })
  );

  try {
    const projectId = env.store.listProjectsWithRooms()[0].id;
    const room2 = env.store.createRoom({
      project_id: projectId,
      title: "另一个群聊",
      workspace_dir: env.tmpDir,
    });

    const r1 = await env.engine.handleUserMessage({
      roomId: env.room.id,
      text: "耗时任务",
      maxRelays: 4,
    });

    // Wait one tick for turn to start
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(env.engine.getRunningStatus().running, true);

    // Concurrent send in a DIFFERENT room must be blocked by serial write lock
    await assert.rejects(
      () =>
        env.engine.handleUserMessage({
          roomId: room2.id,
          text: "并发任务",
        }),
      /全局串行写锁/
    );

    // Emergency stopAll aborts active turn immediately
    await env.engine.stopAll();
    await r1.done;

    assert.equal(env.engine.getRunningStatus().running, false);
    assert.equal(env.store.getRoom(env.room.id).status, "stopped");
  } finally {
    if (resolveSlow) resolveSlow({ ok: false, aborted: true, reply: "" });
    env.cleanup();
  }
});
