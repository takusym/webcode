/**
 * The stable front door (the port portless / tailscale point at).
 *
 *  - `<base>_vscode/*` -> code-server, `<base>_wtx/*` -> wtx (HTTP + WebSocket)
 *  - files that exist in dist/ are served natively (see static-assets.ts)
 *  - everything else (SPA routes, /api/*, status socket) goes to the backend:
 *    the live Vite dev server when `.dev-server.json` names one (and the
 *    request has no `?prod=1`), otherwise the internal `vite preview`.
 *
 * Dev start/stop never touches this process, so the services behind it
 * (portless, tailscale serve, wtx, code-server) stay up.
 */

import { existsSync, readFileSync, statSync, watch } from "node:fs";
import path from "node:path";

import { serveDistFile, vscodeStaticCompressor } from "./static-assets";

export const DEV_FILE = ".dev-server.json";

type Upstream = { url: URL; protocols: string[] };

export function startFrontDoor(opts: {
  root: string;
  port: number;
  base: string; // "/" or "/prefix/"
  vscodePort: number;
  wtxPort: number;
  previewPort: number;
}) {
  const { root, base } = opts;
  const dist = path.join(root, "dist");
  const devFile = path.join(root, DEV_FILE);
  const compressVscodeStatic = vscodeStaticCompressor(
    path.join(root, "node_modules", ".cache", "webcode-vscode-static"),
  );

  // Dev override, kept in memory and refreshed by a file watch (no per-request IO).
  let devPort: number | null = null;
  const readDev = () => {
    try {
      const { port, pid } = JSON.parse(readFileSync(devFile, "utf8"));
      try {
        process.kill(pid, 0);
        devPort = Number(port) || null;
      } catch {
        devPort = null; // stale file: that dev process is gone
      }
    } catch {
      devPort = null;
    }
  };
  readDev();
  watch(root, (_e, name) => {
    if (name === DEV_FILE) readDev();
  });

  const local = (port: number, u: URL) => new URL(u.pathname + u.search, `http://127.0.0.1:${port}`);

  const route = (u: URL, useDev: boolean): number => {
    if (u.pathname.startsWith(`${base}_vscode/`)) return opts.vscodePort;
    if (u.pathname.startsWith(`${base}_wtx/`)) return opts.wtxPort;
    return useDev && devPort ? devPort : opts.previewPort;
  };

  const staticFile = (req: Request, u: URL): Response | null => {
    let rel = decodeURIComponent(u.pathname);
    if (base !== "/" && rel.startsWith(base)) rel = rel.slice(base.length - 1);
    const file = path.join(dist, rel);
    if (!file.startsWith(dist + path.sep) || !existsSync(file) || !statSync(file).isFile()) return null;
    return serveDistFile(req, file, file.slice(dist.length).replaceAll(path.sep, "/"));
  };

  const server = Bun.serve<Upstream>({
    hostname: "127.0.0.1",
    port: opts.port,
    idleTimeout: 0, // SSE / long-lived sockets
    async fetch(req, srv) {
      const u = new URL(req.url);
      const useDev = !u.searchParams.has("prod");
      const port = route(u, useDev);
      const target = local(port, u);

      if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
        const protocols = (req.headers.get("sec-websocket-protocol") ?? "")
          .split(",").map((s) => s.trim()).filter(Boolean);
        const ok = srv.upgrade(req, {
          data: { url: new URL(target.href.replace(/^http/, "ws")), protocols },
          headers: protocols[0] ? { "Sec-WebSocket-Protocol": protocols[0] } : undefined,
        });
        return ok ? undefined : new Response("upgrade failed", { status: 400 });
      }

      if (port === opts.previewPort) {
        const hit = staticFile(req, u);
        if (hit) return hit;
      }
      const send = async (t: URL) => {
        const reqHeaders = new Headers(req.headers);
        // Bun's dev server answers 403 to Host headers it doesn't know and has
        // no allowlist, so vouch for `tailscale serve` hosts here (the
        // counterpart of vite.config.ts `preview.allowedHosts`).
        if (port === devPort && u.hostname.endsWith(".ts.net")) reqHeaders.set("host", t.host);
        // fetch() would otherwise ask for encodings the browser didn't offer.
        if (!reqHeaders.has("accept-encoding")) reqHeaders.set("accept-encoding", "identity");
        const res = await fetch(t, {
          method: req.method,
          headers: reqHeaders,
          body: req.body,
          redirect: "manual",
          decompress: false,
          duplex: "half", // bun/undici streaming request bodies
        } as BunFetchRequestInit);
        if (port === opts.vscodePort) {
          const compressed = await compressVscodeStatic(req, res);
          if (compressed) return compressed;
        }
        // The body is forwarded as received (`decompress: false`), so its
        // content-encoding and content-length still describe it. They must
        // match the body: reverse proxies (e.g. Tailscale Serve) abort the
        // stream otherwise. Transfer-encoding is per connection; Bun sets it.
        const headers = new Headers(res.headers);
        headers.delete("transfer-encoding");
        return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
      };
      try {
        return await send(target);
      } catch (e) {
        // Dev server died without cleaning up: drop the override, serve prod.
        if (port === devPort) {
          devPort = null;
          return send(local(opts.previewPort, u)).catch(() => new Response("bad gateway", { status: 502 }));
        }
        return new Response(`bad gateway: ${(e as Error).message}`, { status: 502 });
      }
    },
    websocket: {
      open(ws) {
        const { url, protocols } = ws.data;
        const up = new WebSocket(url, protocols);
        up.binaryType = "arraybuffer";
        const queue: (string | ArrayBuffer)[] = [];
        (ws.data as any).up = up;
        (ws.data as any).queue = queue;
        up.onopen = () => queue.splice(0).forEach((m) => up.send(m));
        up.onmessage = (e) => ws.send(e.data as string | ArrayBuffer);
        up.onclose = () => ws.close();
        up.onerror = () => ws.close();
      },
      message(ws, msg) {
        const { up, queue } = ws.data as any;
        const m = typeof msg === "string" ? msg : (msg.buffer.slice(msg.byteOffset, msg.byteOffset + msg.byteLength) as ArrayBuffer);
        if (up.readyState === WebSocket.OPEN) up.send(m);
        else queue.push(m);
      },
      close(ws) {
        (ws.data as any).up?.close();
      },
    },
  });
  return server;
}
