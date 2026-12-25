import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const undo of cleanup.splice(0).reverse()) await undo();
});

async function until<T>(check: () => T | Promise<T>): Promise<T> {
  for (let i = 0; i < 200; i++) {
    const value = await check();
    if (value) return value;
    await Bun.sleep(25);
  }
  throw new Error("timed out");
}

// Windows has no SIGTERM to handle; its service ends the whole job instead.
test.skipIf(process.platform === "win32")("stopping during startup leaves no child process behind", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "webcode-start-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  // The launcher works on its own folder: give it a copy with a stub `bunx`
  // whose `vite preview` records its pid and waits until it is told to stop.
  for (const name of await readdir(import.meta.dir)) {
    if (/\.ts$/.test(name) && !/\.test\.ts$/.test(name)) await copyFile(path.join(import.meta.dir, name), path.join(root, name));
  }
  await mkdir(path.join(root, "plugins"));
  await mkdir(path.join(root, "lib", "wtx", "lib", "wtx-react", "src"), { recursive: true });
  await mkdir(path.join(root, "bin"));
  const pidFile = path.join(root, "preview.pid");
  await writeFile(path.join(root, "bin", "bunx"), `#!/bin/sh\n[ "$2" = build ] && exit 0\necho $$ > "${pidFile}"\ntrap 'rm "${pidFile}"; exit' TERM\nwhile :; do sleep 0.1; done\n`);
  await chmod(path.join(root, "bin", "bunx"), 0o755);

  // Already listening, so the launcher reuses it instead of starting wtx.
  const wtx = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  cleanup.push(() => wtx.stop(true));
  const launcher = Bun.spawn([process.execPath, "start.ts"], {
    cwd: root,
    env: {
      ...process.env,
      PATH: `${path.join(root, "bin")}${path.delimiter}${process.env.PATH}`,
      PORT: "0", TERMINAL_WS_PORT: String(wtx.port), TAILSCALE_SERVE: "",
    },
    stdout: "ignore",
    stderr: "ignore",
  });
  cleanup.push(() => launcher.kill("SIGKILL"));

  const pid = await until(async () => Number(await readFile(pidFile, "utf8").catch(() => "")));
  cleanup.push(() => existsSync(pidFile) && process.kill(pid, "SIGKILL"));
  launcher.kill("SIGTERM");
  expect(await launcher.exited).toBe(0);
  await until(() => !existsSync(pidFile));
}, 20_000);
