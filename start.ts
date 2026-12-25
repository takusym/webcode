/**
 * Launcher for the web-code lab.
 *
 *  1. serve the built bundle (internal `vite preview`) behind a Bun front door
 *     that also proxies VS Code and wtx, and transparently hands over to a
 *     running `bun run dev` (see front-door.ts). `code serve-web` on :9999 is
 *     started lazily on demand by the gateway.
 *  2. spawn (or reuse) the wtx PTY WebSocket server
 *
 * Run with `portless webcode bun start.ts` for
 * https://webcode.localhost/gh/<owner>/<repo>/tree/<branch>.
 */

import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { appBase } from "./server-base";
import { serveMounts } from "./repo-route";
import { findTailscale } from "./find-tailscale";
import { startFrontDoor } from "./front-door";
import { VSCODE_PORT } from "./vscode-server";
import net from "node:net";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SHELL_PORT = Number(process.env.PORT || 3001);
const WTX_PORT = Number(process.env.TERMINAL_WS_PORT || 3004);
// Opt-in Tailscale Serve: publish the shell on the tailnet at
//   https://<machine>.<tailnet>.ts.net<appBase>
// mounted at appBase so nothing else on the tailnet origin is claimed. Opt-in
// (TAILSCALE_SERVE=1) because it rewrites the machine's `tailscale serve`
// config. Serve strips the mount path before proxying, so the proxy target
// carries appBase to restore it (same as the manual route in the README).
const TAILSCALE_SERVE = process.env.TAILSCALE_SERVE === "1";
const TAILSCALE_MOUNT = appBase === "/" ? "/" : appBase.slice(0, -1);

// Each long-lived child is supervised: if it dies while we're still up
// (e.g. vite gets SIGTERM'd, or VS Code's server crashes), we respawn it
// with exponential backoff instead of leaving a half-dead daemon. Before
// this, a single vite-shell death left the launcher — and so oxmgr —
// reporting "running" while the shell server was gone.
const children = new Map<string, ChildProcess>();
let shuttingDown = false;

// Supervisor backoff/guard tuning.
const BASE_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;
// A child that stayed up at least this long is treated as healthy, so its
// next death restarts the backoff from zero rather than counting as part of
// a crash loop.
const STABLE_MS = 10_000;

// On Windows, `code`/`bun`/`bunx` resolve to .cmd/.bat shims that Node's
// spawn can't exec directly — it needs a shell. Harmless on Unix.
const NEEDS_SHELL = process.platform === "win32";

function supervise(cmd: string, args: string[], label: string, detached = false): void {
  let restarts = 0;
  let startedAt = 0;

  const start = () => {
    if (shuttingDown) return;
    console.log(`[web-code] starting ${label}: ${cmd} ${args.join(" ")}`);
    // Pin cwd to this lab dir so vite resolves ./vite.config.ts (and its
    // /__config + /api/repo middleware, multi-page input, react plugin)
    // regardless of where the launcher was invoked from. Without this,
    // `bun lab/web-code/start.ts` from the repo root starts vite with the
    // repo root as its root → no config, no index.html, every route 404s.
    const child = spawn(cmd, args, {
      stdio: detached ? "ignore" : "inherit",
      shell: NEEDS_SHELL,
      cwd: HERE,
      detached,
    });
    startedAt = Date.now();
    // Detached children outlive us (live terminals survive restarts), so
    // they are not killed on shutdown.
    if (detached) child.unref();
    else children.set(label, child);
    child.on("exit", (code, signal) => {
      children.delete(label);
      if (shuttingDown) return;
      // A healthy long run clears the crash counter so a one-off death
      // respawns immediately; only rapid repeat crashes get backed off.
      if (Date.now() - startedAt >= STABLE_MS) restarts = 0;
      restarts++;
      const delay = Math.min(
        MAX_BACKOFF_MS,
        BASE_BACKOFF_MS * 2 ** (restarts - 1),
      );
      console.log(
        `[web-code] ${label} exited (${signal ?? code}); respawning #${restarts} in ${delay}ms`,
      );
      setTimeout(start, delay);
    });
  };

  start();
}


// Stamp of the inputs dist/ was last built from. Kept outside dist/ so
// `vite preview` doesn't serve it.
const BUILD_STAMP_FILE = path.join(HERE, "node_modules", ".cache", "webcode-build-stamp");

function readText(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/**
 * Hash of everything the shell bundle is built from: the base path, the
 * top-level sources, html, config and lockfile, and the WTx React component
 * from the wtx submodule. A cold start rebuilds only when this changes; a
 * rebuild takes minutes on a busy machine, long enough to trip the service
 * manager's health check.
 */
function buildStamp(): string {
  const hash = createHash("sha256").update(`base=${appBase}\n`);
  const files = (dir: string, recurse: boolean): string[] =>
    readdirSync(path.join(HERE, dir), { withFileTypes: true })
      .flatMap((e) => {
        const rel = path.join(dir, e.name);
        if (e.isDirectory()) return recurse ? files(rel, true) : [];
        return /\.(tsx?|html|css|json|lock)$/.test(e.name) ? [rel] : [];
      })
      .sort();
  for (const rel of [...files(".", false), ...files("plugins", true), ...files(path.join("lib", "wtx", "lib", "wtx-react", "src"), true)]) {
    hash.update(`${rel}\0`).update(readFileSync(path.join(HERE, rel))).update("\0");
  }
  return hash.digest("hex");
}

function tailscale(bin: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: 30_000 }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || err.message).trim()));
      else resolve(stdout);
    });
  });
}

/**
 * Register the vite shell with `tailscale serve` at TAILSCALE_MOUNT. Re-run
 * on every launch because portless hands out a fresh port each time, so a
 * static `tailscale serve` entry would go stale.
 */
async function tailscaleServeUp(bin: string): Promise<void> {
  for (const { mount, target } of serveMounts(appBase, SHELL_PORT)) {
    await tailscale(bin, ["serve", "--bg", "--set-path", mount, target]);
  }
}

/** This machine's MagicDNS name (`<machine>.<tailnet>.ts.net`), or null. */
async function tailscaleHost(bin: string): Promise<string | null> {
  try {
    const status = JSON.parse(await tailscale(bin, ["status", "--json"]));
    return String(status?.Self?.DNSName || "").replace(/\.$/, "") || null;
  } catch {
    return null;
  }
}

async function tailscaleServeDown(bin: string): Promise<void> {
  for (const { mount } of serveMounts(appBase, SHELL_PORT)) {
    await tailscale(bin, ["serve", "--set-path", mount, "off"]).catch(() => {});
  }
}

function isListening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect(port, "127.0.0.1");
    sock.once("connect", () => (sock.destroy(), resolve(true)));
    sock.once("error", () => resolve(false));
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
    srv.once("error", reject);
  });
}

async function main() {
  // VS Code (`code serve-web`) is NOT started eagerly here — the vite gateway
  // spawns it lazily on demand via POST /api/vscode/start when the user clicks
  // to show VS Code.

  // Vite only answers Host headers it allows. Behind Tailscale Serve requests
  // carry this machine's tailnet name, so allow exactly that one (unless the
  // caller already set it; see the README's manual Tailscale setup).
  const tailscaleBin = TAILSCALE_SERVE ? findTailscale() : null;
  const tsHost = tailscaleBin ? await tailscaleHost(tailscaleBin) : null;
  if (tsHost) process.env.__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS ??= tsHost;

  // 2. production bundle: build if stale, serve it with an internal
  // `vite preview` (static + /api gateway) behind the front door below.
  {
    const stamp = buildStamp();
    if (existsSync(path.join(HERE, "dist", "index.html")) && readText(BUILD_STAMP_FILE) === stamp) {
      console.log("[web-code] shell bundle is up to date; skipping vite build");
    } else {
      console.log("[web-code] building shell (vite build)…");
      const built = spawnSync("bunx", ["vite", "build"], {
        stdio: "inherit",
        shell: NEEDS_SHELL,
        cwd: HERE,
      });
      if (built.status !== 0) {
        console.error(`[web-code] vite build failed (${built.status}); exiting`);
        process.exit(1);
      }
      mkdirSync(path.dirname(BUILD_STAMP_FILE), { recursive: true });
      writeFileSync(BUILD_STAMP_FILE, stamp);
    }
  }

  // Clean up on exit. Registered before the first child starts (a signal any
  // earlier just ends us), so that stopping during startup leaves none behind.
  let serving: Promise<boolean> | null = null; // did our tailscale mounts go up?
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true; // stop supervisors from respawning during teardown
    console.log("\n[web-code] shutting down…");
    for (const c of children.values()) c.kill();
    // Drop our tailscale mounts so the tailnet URL doesn't dangle at a dead port.
    const done = Promise.resolve(serving).then((served) =>
      tailscaleBin && served ? tailscaleServeDown(tailscaleBin) : undefined,
    );
    done.finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  const previewPort = await freePort();
  supervise("bunx", ["vite", "preview", "--host", "127.0.0.1", "--port", String(previewPort), "--strictPort"], "vite shell");

  // 3. wtx PTY WebSocket server (web terminal backend, ?ui=wtx). Reuse one
  // that is already listening; spawn detached so it survives our restarts.
  if (await isListening(WTX_PORT)) {
    console.log(`[web-code] reusing wtx already listening on :${WTX_PORT}`);
  } else {
    supervise("bun", [path.join(HERE, "lib", "wtx", "wtx.mjs")], "wtx terminal", true);
  }

  // 4. front door: dist/ + /_vscode + /_wtx, live-overridden by `bun run dev`
  // (.dev-server.json) without restarting anything.
  startFrontDoor({
    root: HERE,
    port: SHELL_PORT,
    base: appBase,
    vscodePort: VSCODE_PORT,
    wtxPort: WTX_PORT,
    previewPort,
  });

  // Give the child services a moment to start before printing the URL.
  await new Promise((r) => setTimeout(r, 1500));

  const origin = process.env.PORTLESS_URL || `http://localhost:${SHELL_PORT}`;
  // The base path is only needed on the Tailscale mount; locally the shell
  // also answers at the root (see installGateway in vite.config.ts).
  const base = `${origin}/`;
  console.log(
    "[webcode] ready.\n" +
      `  VS Code : ${base}gh/<owner>/<repo>/tree/<branch>\n` +
      `  Terminal: ${base}gh/<owner>/<repo>/tree/<branch>?ui=wtx`,
  );

  // 5. optional: expose the same shell on the tailnet via Tailscale Serve.
  if (TAILSCALE_SERVE && !shuttingDown) {
    if (!tailscaleBin) {
      console.warn("[web-code] TAILSCALE_SERVE=1 but the tailscale CLI was not found; skipping");
    } else {
      try {
        const up = tailscaleServeUp(tailscaleBin);
        serving = up.then(() => true, () => false);
        await up;
        const tsOrigin = `https://${tsHost ?? "<machine>.<tailnet>.ts.net"}`;
        console.log(
          `[webcode] tailscale serve ${TAILSCALE_MOUNT} -> http://127.0.0.1:${SHELL_PORT}${appBase}\n` +
            `  ${tsOrigin}/gh/<owner>/<repo>/tree/<branch>`,
        );
      } catch (e) {
        console.warn(`[web-code] tailscale serve failed: ${(e as Error).message}`);
      }
    }
  }
}

main();
