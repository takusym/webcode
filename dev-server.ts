/**
 * Dev server: `bun --hot dev-server.ts` (`bun run dev`).
 *
 * Bun bundles index.html / terminal.html on demand with browser HMR (React
 * Fast Refresh), and `--hot` swaps this file's routes in place on save. The
 * API comes from gateway.ts, shared with the production `vite preview`.
 *
 * While running it announces itself in .dev-server.json, so the front door
 * (start.ts) hands the stable URL over to it; removed again on exit.
 */

import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Server, ServerWebSocket } from "bun";
import index from "./index.html";
import terminal from "./terminal.html";
import { createGateway } from "./gateway";
import { DEV_FILE } from "./front-door";
import { appBase } from "./server-base";
import { VSCODE_PORT } from "./vscode-server";

const HERE = import.meta.dir;
// Inlined into the browser bundles (bunfig.toml); vite.config.ts defines the
// same. Bun reads it at startup, so it is set by the `dev` script.
if (process.env.BUN_PUBLIC_BASE_URL !== appBase) {
  console.error(`[webcode] set BUN_PUBLIC_BASE_URL=${appBase} (matching WEBCODE_BASE_PATH) before starting`);
  process.exit(1);
}
const PORT = Number(process.env.WEBCODE_DEV_PORT || 4391);
const WTX_PORT = Number(process.env.TERMINAL_WS_PORT || 3004);
const gw = createGateway(appBase);
const transpiler = new Bun.Transpiler({ loader: "ts" });

type Data =
  | { kind: "watch"; handler?: ReturnType<typeof gw.watchSocket> }
  | { kind: "proxy"; url: string; protocols: string[]; up?: WebSocket; queue: (string | ArrayBuffer)[] };

/** Status-bar plugins are loaded as raw modules by URL; serve them transpiled. */
async function plugin(name: string): Promise<Response> {
  const dir = path.join(HERE, "plugins");
  if (name === "status.json") return new Response(Bun.file(path.join(dir, name)));
  if (!/^[a-z0-9_-]+\.ts$/i.test(name)) return new Response("not found", { status: 404 });
  const file = Bun.file(path.join(dir, name));
  if (!(await file.exists())) return new Response("not found", { status: 404 });
  return new Response(transpiler.transformSync(await file.text()), {
    headers: { "Content-Type": "text/javascript", "Cache-Control": "no-store" },
  });
}

/** VS Code and wtx live on their own ports; the front door normally proxies them. */
function upstream(p: string): number | null {
  if (p.startsWith(`${appBase}_vscode/`)) return VSCODE_PORT;
  if (p.startsWith(`${appBase}_wtx/`)) return WTX_PORT;
  return null;
}

async function backend(req: Request, srv: Server<Data>): Promise<Response | undefined> {
  const url = gw.normalizeUrl(new URL(req.url));
  const p = url.pathname;
  const port = upstream(p);

  if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
    if (gw.isWatchSocket(url)) return srv.upgrade(req, { data: { kind: "watch" } }) ? undefined : new Response("upgrade failed", { status: 400 });
    if (port) {
      const protocols = (req.headers.get("sec-websocket-protocol") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      const ok = srv.upgrade(req, {
        data: { kind: "proxy", url: `ws://127.0.0.1:${port}${p}${url.search}`, protocols, queue: [] },
        headers: protocols[0] ? { "Sec-WebSocket-Protocol": protocols[0] } : undefined,
      });
      return ok ? undefined : new Response("upgrade failed", { status: 400 });
    }
  }

  if (port) {
    const res = await fetch(`http://127.0.0.1:${port}${p}${url.search}`, {
      method: req.method,
      headers: req.headers,
      body: req.body,
      redirect: "manual",
    }).catch((e) => new Response(`bad gateway: ${e.message}`, { status: 502 }));
    const headers = new Headers(res.headers);
    for (const h of ["content-encoding", "content-length", "transfer-encoding"]) headers.delete(h);
    return new Response(res.body, { status: res.status, headers });
  }

  if (p.startsWith(`${appBase}plugins/`)) return plugin(p.slice(`${appBase}plugins/`.length));

  const res = await gw.fetch(req);
  if (res) return res;
  return new Response("not found", { status: 404 });
}

// Paths the backend owns, under the base and (locally) at the bare root.
const prefixes = appBase === "/" ? ["/"] : [appBase, "/"];
const routes: Record<string, any> = {};
for (const pre of prefixes) {
  for (const p of ["api/*", "__config", "plugins/*", "_vscode/*", "_wtx/*", "github.com/*"]) routes[pre + p] = backend;
  routes[pre + "terminal.html"] = terminal;
}
if (appBase !== "/") routes["/gh/*"] = backend; // legacy unprefixed repo URLs -> 308
routes["/*"] = index; // every other path is the SPA shell (repo URLs, the root, …)

const server = Bun.serve<Data, any>({
  hostname: "127.0.0.1",
  port: PORT,
  idleTimeout: 0, // SSE / long-lived sockets
  development: { hmr: true, console: true },
  routes,
  websocket: {
    open(ws: ServerWebSocket<Data>) {
      const d = ws.data;
      if (d.kind === "watch") {
        d.handler = gw.watchSocket(ws);
        return;
      }
      const up = new WebSocket(d.url, d.protocols);
      up.binaryType = "arraybuffer";
      d.up = up;
      up.onopen = () => d.queue.splice(0).forEach((m) => up.send(m));
      up.onmessage = (e) => ws.send(e.data as string | ArrayBuffer);
      up.onclose = () => ws.close();
      up.onerror = () => ws.close();
    },
    message(ws: ServerWebSocket<Data>, msg) {
      const d = ws.data;
      if (d.kind === "watch") return void d.handler?.message(String(msg));
      const m = typeof msg === "string" ? msg : (msg.buffer.slice(msg.byteOffset, msg.byteOffset + msg.byteLength) as ArrayBuffer);
      if (d.up?.readyState === WebSocket.OPEN) d.up.send(m);
      else d.queue.push(m);
    },
    close(ws: ServerWebSocket<Data>) {
      const d = ws.data;
      if (d.kind === "watch") void d.handler?.close();
      else d.up?.close();
    },
  },
});

// Announce once per process; `--hot` re-runs this module on every save.
const g = globalThis as { __webcodeDevAnnounced?: boolean };
if (!g.__webcodeDevAnnounced) {
  g.__webcodeDevAnnounced = true;
  const file = path.join(HERE, DEV_FILE);
  writeFileSync(file, JSON.stringify({ port: server.port, pid: process.pid }));
  const remove = () => rmSync(file, { force: true });
  process.once("exit", remove);
  for (const sig of ["SIGINT", "SIGTERM"] as const)
    process.once(sig, () => {
      remove();
      gw.close();
      process.exit(0);
    });
  console.log(`[webcode] dev server on http://127.0.0.1:${server.port}${appBase}`);
}
