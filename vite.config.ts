import { publishPlugins } from "./scripts/publish-plugins";
import { precompressAssets } from "./static-assets";
import { appBase } from "./server-base";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type PreviewServer } from "vite";
import react from "@vitejs/plugin-react";
import { WebSocketServer } from "ws";
import { Readable } from "node:stream";
import { folderFor } from "./provision";
import { createGateway } from "./gateway";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * The shell server (port 3001). It serves:
 *   - the iframe page (web-code shell)
 *   - `GET /__config`        — server home dir + ws root for the client
 *   - `GET /api/repo/<owner>/<repo>/tree/<branch>`
 *        — ensure the repo exists locally (clone if missing; fetch +
 *          pull-if-clean if present) and return its git status + the
 *          local folder path for VS Code's `?folder=`.
 *
 * `/api/`, `/__config`, VS Code, and wtx remain on one portless origin.
 */
export default defineConfig({
  base: appBase,
  // Point vite's env-file loader at a dedicated empty dir so it never picks up
  // `.env` / `.env.local` (from this lab or the repo root). The shell server is
  // an embedded dev tool — it runs purely on the system/default process env,
  // and provisioned worktrees get their own `.env.local` via provision.ts.
  envDir: path.join(HERE, "no-env"),
  // Same variable Bun's dev server inlines (bunfig.toml, dev-server.ts).
  define: { "process.env.BUN_PUBLIC_BASE_URL": JSON.stringify(appBase) },
  preview: {
    allowedHosts: [".ts.net"],
  },
  build: {
    rollupOptions: {
      input: {
        main: path.join(HERE, "index.html"),
        terminal: path.join(HERE, "terminal.html"),
      },
    },
  },
  plugins: [
    react(),
    { name: "webcode-status-plugins", apply: "build", writeBundle: options => publishPlugins(options.dir) },
    { name: "webcode-precompress", apply: "build", writeBundle: options => precompressAssets(options.dir!) },
    {
      name: "web-code-shell",
      // The preview server that serves the built shell (`start.ts`). Dev
      // runs on Bun instead (dev-server.ts), sharing gateway.ts.
      configurePreviewServer: installGateway,
    },
  ],
});

function installGateway(
  server: Pick<PreviewServer, "middlewares" | "httpServer">,
) {
  const gw = createGateway(appBase);
  const wss = new WebSocketServer({ noServer: true });
  server.httpServer?.on("upgrade", (req, socket, head) => {
    if (!gw.isWatchSocket(new URL(req.url ?? "", "http://localhost"))) return; // leave vite HMR upgrades alone
    wss.handleUpgrade(req, socket, head, (ws) => {
      const h = gw.watchSocket(ws);
      ws.on("message", (d) => void h.message(d.toString()));
      ws.on("close", () => void h.close());
      ws.on("error", () => void h.close());
    });
  });
  server.httpServer?.once("close", gw.close);

  // Node request -> Fetch Request -> gateway; unmatched requests fall
  // through to vite with the base-normalized URL.
  server.middlewares.use(async (req, res, next) => {
    try {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
      const ac = new AbortController();
      res.on("close", () => ac.abort());
      const hasBody = req.method !== "GET" && req.method !== "HEAD";
      const request = new Request(url, {
        method: req.method,
        headers: req.headers as Record<string, string>,
        body: hasBody ? (Readable.toWeb(req) as ReadableStream) : undefined,
        signal: ac.signal,
        // @ts-expect-error node streaming request bodies
        duplex: "half",
      });
      const response = await gw.fetch(request);
      if (!response) {
        const n = gw.normalizeUrl(url);
        req.url = n.pathname + n.search;
        return next();
      }
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (!response.body) return res.end();
      const reader = response.body.getReader();
      res.on("close", () => void reader.cancel().catch(() => {}));
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(value);
      }
      res.end();
    } catch (e) {
      if (!res.headersSent) res.statusCode = 500;
      res.end(String(e));
    }
  });
}

// Re-export so `folderFor` is reachable for tests/tools importing the config.
export { folderFor };
