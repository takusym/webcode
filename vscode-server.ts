/**
 * On-demand (lazy) VS Code serve-web lifecycle manager.
 *
 * Instead of spawning `code serve-web` eagerly on `webcode` startup (which
 * keeps VS Code, its extension hosts, file watchers, and language servers
 * running even when only the web terminal is used), the gateway starts it
 * lazily when the user clicks to show VS Code, and exposes status / stop
 * endpoints so the UI can warn whenever VS Code is running and let the user
 * shut it down.
 */

import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { appBase } from "./server-base";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const VSCODE_PORT = 9999;
export const VSCODE_BASE = `${appBase}_vscode/`;
const VSCODE_DATA_DIR = path.join(HERE, ".vscode-serve-web");
const NEEDS_SHELL = process.platform === "win32";

let managedChild: ChildProcess | null = null;
let startInFlight: Promise<VscodeActionResult> | null = null;
let cleanupRegistered = false;

export interface VscodeStatus {
  running: boolean;
  starting: boolean;
  managed: boolean;
  port: number;
}

export interface VscodeActionResult {
  ok: boolean;
  running: boolean;
  error?: string;
}

/**
 * Locate the `code-server` binary from the VS Code CLI serve-web cache.
 * VS Code 1.132+ split the serve-web binary out from the main `code` shell
 * script — it's no longer `code serve-web` but `code-server` at:
 *   ~/.vscode/cli/serve-web/<version>/bin/code-server   (macOS)
 *   ~/.codehost/vscode/<version>/code                    (legacy codehost)
 * Falls back to the legacy `code serve-web` shell command if needed.
 */
function findCodeServer(): { cmd: string; legacy: boolean } {
  const serveWebDir = path.join(os.homedir(), ".vscode", "cli", "serve-web");
  const lruPath = path.join(serveWebDir, "lru.json");
  let versions: string[] = [];
  try {
    versions = JSON.parse(readFileSync(lruPath, "utf-8"));
  } catch {
    /* ok */
  }
  for (const ver of versions) {
    const bin = path.join(serveWebDir, ver, "bin", "code-server");
    if (existsSync(bin)) return { cmd: bin, legacy: false };
  }
  const codehostDir = path.join(os.homedir(), ".codehost", "vscode");
  try {
    for (const ver of readdirSync(codehostDir)) {
      const bin = path.join(codehostDir, ver, "code");
      if (existsSync(bin)) return { cmd: bin, legacy: true };
    }
  } catch {
    /* not present */
  }
  return { cmd: "code", legacy: true };
}

/**
 * Pre-seed VS Code's User settings for the embedded serve-web instance.
 * Workspace Trust is disabled so opening a folder via `?folder=` shows the
 * file tree immediately instead of starting in restricted mode.
 */
function seedVscodeSettings(): void {
  const userDir = path.join(VSCODE_DATA_DIR, "data", "User");
  mkdirSync(userDir, { recursive: true });
  writeFileSync(
    path.join(userDir, "settings.json"),
    JSON.stringify(
      {
        "security.workspace.trust.enabled": false,
        "workbench.startupEditor": "none",
      },
      null,
      2,
    ),
  );
}

/** Fast TCP probe against 127.0.0.1:9999. */
export function isVscodePortOpen(timeoutMs = 300): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: "127.0.0.1", port: VSCODE_PORT });
    let done = false;
    const finish = (open: boolean) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

function isManagedAlive(): boolean {
  return managedChild !== null && managedChild.exitCode === null && !managedChild.killed;
}

export async function getVscodeStatus(): Promise<VscodeStatus> {
  const managed = isManagedAlive();
  const portOpen = await isVscodePortOpen();
  return {
    running: managed || portOpen,
    starting: startInFlight !== null && !portOpen,
    managed,
    port: VSCODE_PORT,
  };
}

function killProcessTree(pid: number): Promise<void> {
  if (process.platform === "win32") {
    return new Promise((resolve) => {
      execFile("taskkill", ["/pid", String(pid), "/t", "/f"], () => resolve());
    });
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      /* already exited */
    }
  }
  return Promise.resolve();
}

function killProcessTreeSync(pid: number): void {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(pid), "/t", "/f"], { stdio: "ignore" });
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      /* already exited */
    }
  }
}

function ensureCleanupRegistered(): void {
  if (cleanupRegistered) return;
  cleanupRegistered = true;
  const onExit = () => {
    const pid = managedChild?.pid;
    managedChild = null;
    if (pid) killProcessTreeSync(pid);
  };
  process.once("exit", onExit);
  process.once("SIGINT", () => {
    onExit();
    process.exit(0);
  });
  process.once("SIGTERM", () => {
    onExit();
    process.exit(0);
  });
}

/**
 * Start `code serve-web` lazily if it isn't already listening on VSCODE_PORT.
 * Deduplicates concurrent start requests and resolves once port 9999 accepts
 * connections (or fails if the process exits early / times out).
 */
export async function startVscodeServer(): Promise<VscodeActionResult> {
  if (await isVscodePortOpen()) {
    return { ok: true, running: true };
  }
  if (startInFlight) return startInFlight;

  startInFlight = (async (): Promise<VscodeActionResult> => {
    try {
      seedVscodeSettings();
      const { cmd: codeServerBin, legacy } = findCodeServer();
      const baseArgs = [
        "--host",
        "127.0.0.1",
        "--port",
        String(VSCODE_PORT),
        "--server-base-path",
        VSCODE_BASE,
        "--server-data-dir",
        VSCODE_DATA_DIR,
        "--without-connection-token",
        "--accept-server-license-terms",
      ];
      const codeServerArgs = legacy ? ["serve-web", ...baseArgs] : baseArgs;

      console.log(`[web-code] starting code serve-web lazily: ${codeServerBin} ${codeServerArgs.join(" ")}`);
      const child = spawn(codeServerBin, codeServerArgs, {
        stdio: "inherit",
        shell: NEEDS_SHELL,
        cwd: HERE,
        detached: !NEEDS_SHELL,
      });
      managedChild = child;
      ensureCleanupRegistered();

      let earlyExit: string | null = null;
      child.once("exit", (code, signal) => {
        if (managedChild === child) managedChild = null;
        earlyExit = `code serve-web exited (${signal ?? code ?? "unknown"})`;
      });
      child.once("error", (err) => {
        if (managedChild === child) managedChild = null;
        earlyExit = err.message;
      });

      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        if (await isVscodePortOpen()) {
          return { ok: true, running: true };
        }
        if (earlyExit) {
          return { ok: false, running: false, error: earlyExit };
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      return {
        ok: false,
        running: isManagedAlive(),
        error: `Timed out waiting for code serve-web on 127.0.0.1:${VSCODE_PORT}`,
      };
    } catch (e) {
      return {
        ok: false,
        running: await isVscodePortOpen(),
        error: e instanceof Error ? e.message : String(e),
      };
    } finally {
      startInFlight = null;
    }
  })();

  return startInFlight;
}

/**
 * Stop the managed `code serve-web` process tree.
 */
export async function stopVscodeServer(): Promise<VscodeActionResult> {
  const child = managedChild;
  managedChild = null;
  if (child?.pid) {
    console.log(`[web-code] stopping code serve-web (pid ${child.pid})`);
    await killProcessTree(child.pid);
  }
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    if (!(await isVscodePortOpen(150))) {
      return { ok: true, running: false };
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  const stillOpen = await isVscodePortOpen();
  return {
    ok: !stillOpen,
    running: stillOpen,
    error: stillOpen ? `VS Code is still listening on port ${VSCODE_PORT} (started outside this webcode instance)` : undefined,
  };
}
