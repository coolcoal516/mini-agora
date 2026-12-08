import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { extractUserMention, parseAgentHandoff } from "../src/engine/handoff-parser.mjs";

test("parseAgentHandoff extracts SUMMARY, STATUS, HANDOFF, and workspace images", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mini-agora-hp-"));
  const renderDir = path.join(tmpDir, "renders");
  fs.mkdirSync(renderDir, { recursive: true });
  const imgPath = path.join(renderDir, "front.png");
  fs.writeFileSync(imgPath, Buffer.from([137, 80, 78, 71]));

  try {
    const reply = `
已完成主塔楼 Blender 脚本并渲染四视图。
\`\`\`python
print("huge code block should not leak into summary")
\`\`\`
SUMMARY: 已完成 18 层玻璃幕墙塔楼初版建模与四视图渲染，请审图检查窗墙比和屋顶女儿墙细节。
FILES: renders/front.png, scripts/build_tower.py
**STATUS:** CONTINUE
**HANDOFF:** \`@antigravity\`
`;
    const parsed = parseAgentHandoff(reply, { workspaceDir: tmpDir });
    assert.equal(parsed.handoffTarget, "antigravity");
    assert.equal(parsed.status, "CONTINUE");
    assert.match(parsed.summary, /18 层玻璃幕墙塔楼/);
    assert.equal(parsed.mentionedImages.length, 1);
    assert.equal(path.resolve(parsed.mentionedImages[0]), path.resolve(imgPath));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("parseAgentHandoff recognizes APPROVED and clears handoffTarget", () => {
  const reply = `
四视图比例、UV 和女儿墙均符合天际线2规范。
SUMMARY: 视觉与拓扑全部达标，通过验收。
STATUS: APPROVED
HANDOFF: @codex
`;
  const parsed = parseAgentHandoff(reply);
  assert.equal(parsed.status, "APPROVED");
  assert.equal(parsed.handoffTarget, null);
});

test("parseAgentHandoff strips code blocks when building fallback summary", () => {
  const reply = `
已更新脚本：
\`\`\`python
for i in range(1000):
    pass
\`\`\`
HANDOFF: NONE
`;
  const parsed = parseAgentHandoff(reply);
  assert.equal(parsed.handoffTarget, null);
  assert.equal(parsed.status, "NEEDS_USER");
  assert.ok(!parsed.summary.includes("for i in range"));
});

test("parseAgentHandoff does NOT treat STATUS: NOT APPROVED as approved", () => {
  const reply = `
屋顶女儿墙高度有误，请返工。
SUMMARY: 女儿墙高度偏低，需返工。
STATUS: NOT APPROVED
HANDOFF: @codex
`;
  const parsed = parseAgentHandoff(reply);
  assert.notEqual(parsed.status, "APPROVED");
  assert.equal(parsed.handoffTarget, "codex");
});

test("extractUserMention matches explicit @role slug", () => {
  const roles = [
    { slug: "codex", enabled: true },
    { slug: "claude-review", enabled: true },
    { slug: "disabled-one", enabled: false },
  ];
  assert.equal(extractUserMention("@claude-review 帮我终审一下", roles)?.slug, "claude-review");
  assert.equal(extractUserMention("请 @codex 修复贴图", roles)?.slug, "codex");
  assert.equal(extractUserMention("@disabled-one test", roles), null);
});
