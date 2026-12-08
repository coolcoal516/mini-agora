import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { killProcessTree } from "../src/drivers/process-tree.mjs";

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("killProcessTree terminates both parent and spawned grandchild process on Windows", async () => {
  // Spawn a parent node process that spawns a sleeping grandchild and prints both PIDs
  const script = `
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
    console.log(JSON.stringify({ parent: process.pid, child: child.pid }));
    setTimeout(() => {}, 60000);
  `;

  const parent = spawn(process.execPath, ["-e", script], {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  const pids = await new Promise((resolve, reject) => {
    let out = "";
    const t = setTimeout(() => reject(new Error("Timed out waiting for child PIDs")), 5000);
    parent.stdout.on("data", (chunk) => {
      out += chunk.toString("utf8");
      const line = out.trim().split(/\r?\n/)[0];
      if (line && line.startsWith("{")) {
        clearTimeout(t);
        resolve(JSON.parse(line));
      }
    });
    parent.on("error", (err) => {
      clearTimeout(t);
      reject(err);
    });
  });

  assert.equal(isPidAlive(pids.parent), true, "Parent should be alive before kill");
  assert.equal(isPidAlive(pids.child), true, "Grandchild should be alive before kill");

  await killProcessTree(pids.parent);

  // Give OS a tiny moment to reap handles
  await new Promise((r) => setTimeout(r, 400));

  assert.equal(isPidAlive(pids.parent), false, "Parent must be terminated");
  assert.equal(isPidAlive(pids.child), false, "Grandchild must also be terminated by /T /F");
});
