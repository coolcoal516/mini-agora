import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { initDatabase } from "./db/database.mjs";
import { createStore } from "./db/queries.mjs";
import { createDriverRegistry } from "./drivers/registry.mjs";
import { createRelayEngine } from "./engine/relay-engine.mjs";
import { createApiHandler } from "./routes/api.mjs";
import { killAllActiveProcesses } from "./drivers/process-tree.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const PUBLIC_DIR = path.join(ROOT_DIR, "public");
const DATA_DIR = path.join(ROOT_DIR, "data");
const DB_PATH = path.join(DATA_DIR, "mini-agora.db");
const UPLOADS_DIR = path.join(DATA_DIR, "uploads");

const STATIC_MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function isTrustedLocalOrigin(originHeader) {
  if (!originHeader) return true;
  try {
    const u = new URL(originHeader);
    return (
      (u.protocol === "http:" || u.protocol === "https:") &&
      (u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "::1")
    );
  } catch {
    return false;
  }
}

export function createMiniAgoraServer({
  dbPath = DB_PATH,
  uploadsDir = UPLOADS_DIR,
  publicDir = PUBLIC_DIR,
  customDrivers = null,
} = {}) {
  const db = initDatabase(dbPath);
  const store = createStore(db);
  store.resetStaleRunningRooms();

  const drivers = createDriverRegistry(customDrivers);
  const wsClients = new Set();

  function broadcast(payload) {
    const raw = JSON.stringify(payload);
    for (const client of wsClients) {
      if (client.readyState === 1) {
        try {
          client.send(raw);
        } catch {
          // Ignore broken socket
        }
      }
    }
  }

  const engine = createRelayEngine({
    store,
    drivers,
    uploadsDir,
    onBroadcast: broadcast,
  });

  const handleApi = createApiHandler({
    store,
    drivers,
    engine,
    uploadsDir,
    onBroadcast: broadcast,
  });

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

    if (urlObj.pathname.startsWith("/api/")) {
      if (!isTrustedLocalOrigin(req.headers.origin)) {
        res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "拒绝非本机来源的 API 访问" }));
        return;
      }
      await handleApi(req, res, urlObj);
      return;
    }

    // Serve static frontend files with strict directory boundary check
    let rel = urlObj.pathname === "/" ? "/index.html" : urlObj.pathname;
    try {
      rel = decodeURIComponent(rel);
    } catch {
      res.writeHead(400);
      res.end("Bad Request");
      return;
    }

    const publicRoot = path.resolve(publicDir);
    const resolved = path.resolve(publicRoot, "." + rel);
    const relCheck = path.relative(publicRoot, resolved);
    if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }

    const filePath = fs.existsSync(resolved) && fs.statSync(resolved).isFile()
      ? resolved
      : path.join(publicDir, "index.html");

    if (!fs.existsSync(filePath)) {
      res.writeHead(404);
      res.end("Frontend not found");
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      "Content-Type": STATIC_MIME[ext] || "application/octet-stream",
      "Cache-Control": "no-cache",
    });
    fs.createReadStream(filePath).pipe(res);
  });

  const wss = new WebSocketServer({
    server,
    path: "/ws",
    verifyClient: ({ origin }) => isTrustedLocalOrigin(origin),
  });
  wss.on("connection", (ws) => {
    wsClients.add(ws);
    ws.send(
      JSON.stringify({
        type: "hello",
        running: engine.getRunningStatus(),
        ts: Date.now(),
      })
    );
    ws.on("close", () => wsClients.delete(ws));
    ws.on("error", () => wsClients.delete(ws));
  });

  async function close() {
    await killAllActiveProcesses();
    for (const c of wsClients) {
      try {
        c.close();
      } catch {
        // Ignore
      }
    }
    await new Promise((resolve) => wss.close(() => resolve()));
    await new Promise((resolve) => server.close(() => resolve()));
    db.close();
  }

  return { server, wss, db, store, drivers, engine, close };
}

// Start directly when executed as main entry
const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const PORT = Number(process.env.PORT || 3443);
  const HOST = process.env.HOST || "127.0.0.1";
  const app = createMiniAgoraServer();

  app.server.listen(PORT, HOST, () => {
    console.log(`\n  Mini-Agora 已启动 -> http://${HOST}:${PORT}\n`);
  });

  const shutdown = async () => {
    console.log("\n正在清理子进程并关闭 Mini-Agora...");
    await app.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
