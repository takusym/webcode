import { afterEach, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileP = promisify(execFile);
const homes: string[] = [];

afterEach(async () => {
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

async function workspace() {
  const home = await mkdtemp(path.join(os.tmpdir(), "webcode-provision-"));
  homes.push(home);
  const folder = path.join(home, "ws", "owner", "repo", "tree", "main");
  await mkdir(path.dirname(folder), { recursive: true });
  return { home, folder };
}

async function provisionAt(home: string, recover = false) {
  // Isolate WS_ROOT from the user's actual workspace without mocking Git.
  const moduleUrl = new URL("./provision.ts", import.meta.url).href;
  const { stdout } = await execFileP(process.execPath, ["-e", `
    const { provision } = await import(${JSON.stringify(moduleUrl)});
    console.log(JSON.stringify(await provision({ owner: "owner", repo: "repo", branch: "main" }, ${recover})));
  `], { env: { ...process.env, HOME: home, USERPROFILE: home } }); // os.homedir() reads USERPROFILE on Windows
  return JSON.parse(stdout);
}

test("flags missing Git metadata and preserves files until recovery is requested", async () => {
  const { home, folder } = await workspace();
  await mkdir(folder);
  await writeFile(path.join(folder, "README.md"), "local work\n");
  expect(await provisionAt(home)).toMatchObject({
    ok: false, reason: "missing-git", action: "error", folder,
  });
  expect(await readFile(path.join(folder, "README.md"), "utf8")).toBe("local work\n");
  expect(await readdir(folder)).toEqual(["README.md"]);
});

async function localRemote(home: string, branch: string) {
  const remote = path.join(home, "remote");
  await mkdir(remote);
  const git = (args: string[]) => execFileP("git", args, { cwd: remote });
  await git(["init", "-b", branch]);
  await git(["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "Initial"]);
  await writeFile(path.join(home, ".gitconfig"),
    // Forward slashes: git config treats backslashes as escapes (Windows paths).
    `[url "${remote.replace(/\\/g, "/")}"]\n\tinsteadOf = https://github.com/owner/repo\n`);
}

test("recovery preserves the original files in a backup and clones a real checkout", async () => {
  const { home, folder } = await workspace();
  await mkdir(folder);
  await writeFile(path.join(folder, "local.txt"), "unsaved work");
  await localRemote(home, "main");
  const result = await provisionAt(home, true);
  expect(result).toMatchObject({ ok: true, action: "cloned", folder });
  expect(await readFile(path.join(result.backup, "local.txt"), "utf8")).toBe("unsaved work");
  const { stdout } = await execFileP("git", ["-C", folder, "branch", "--show-current"]);
  expect(stdout.trim()).toBe("main");
});

test("failed recovery still reports the preserved backup", async () => {
  const { home, folder } = await workspace();
  await mkdir(folder);
  await writeFile(path.join(folder, "local.txt"), "unsaved work");
  await localRemote(home, "other");
  const result = await provisionAt(home, true);
  expect(result).toMatchObject({ ok: false, reason: "branch-not-found" });
  expect(await readFile(path.join(result.backup, "local.txt"), "utf8")).toBe("unsaved work");
});

test("does not report a file at the destination as a usable workspace", async () => {
  const { home, folder } = await workspace();
  await writeFile(folder, "keep me");
  expect(await provisionAt(home)).toMatchObject({ ok: false, action: "error" });
  expect(await readFile(folder, "utf8")).toBe("keep me");
});

/** A remote with `main` and `feat`, and an existing checkout of `main`. */
async function repoWithSibling() {
  const { home, folder: main } = await workspace();
  await localRemote(home, "main");
  const remote = path.join(home, "remote");
  const git = (...args: string[]) => execFileP("git", args, { cwd: remote });
  await writeFile(path.join(remote, "data.txt"), "shared history\n");
  await git("add", "-A");
  await git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "Data");
  await git("branch", "feat");
  await execFileP("git", ["clone", remote, main]);
  return { home, remote, main, feat: path.join(path.dirname(main), "feat") };
}

/** Run provision.ts code with WS_ROOT under `home`; returns its result and the git commands it ran. */
async function traced(home: string, code: string) {
  const moduleUrl = new URL("./provision.ts", import.meta.url).href;
  const trace = path.join(home, "trace.log");
  const { stdout } = await execFileP(process.execPath, ["-e", `
    const { provision, createBranch } = await import(${JSON.stringify(moduleUrl)});
    const spec = (branch) => ({ owner: "owner", repo: "repo", branch });
    console.log(JSON.stringify(await (async () => { ${code} })()));
  `], { env: { ...process.env, HOME: home, USERPROFILE: home, GIT_TRACE: trace } });
  return { result: JSON.parse(stdout), commands: (await readFile(trace, "utf8")).split("\n") };
}

test("a new branch copies objects from an existing checkout and stays independent of it", async () => {
  for (const [code, branch] of [
    [`return provision(spec("feat"));`, "feat"],
    [`return createBranch(spec("new"));`, "new"],
  ]) {
    const { home, main } = await repoWithSibling();
    const { result, commands } = await traced(home, code);
    expect(result).toMatchObject({ ok: true, git: { branch } });
    expect(commands.filter((c) => c.includes("git clone") && c.includes("--dissociate") && c.includes(main))).not.toEqual([]);

    await rm(main, { recursive: true, force: true });
    expect(await readFile(path.join(result.folder, "data.txt"), "utf8")).toBe("shared history\n");
    await execFileP("git", ["fsck", "--connectivity-only"], { cwd: result.folder });
    expect(await readdir(path.join(result.folder, ".git", "objects", "info"))).not.toContain("alternates");
  }
}, 20_000);

test("clones without the existing checkout when that one is unusable", async () => {
  const { home, remote, main } = await repoWithSibling();
  // A partial clone lacks blobs that the remote would assume we have.
  await execFileP("git", ["config", "uploadpack.allowFilter", "true"], { cwd: remote });
  await rm(main, { recursive: true, force: true });
  await execFileP("git", ["clone", "--no-checkout", "--filter=blob:none", new URL(`file://${remote}`).href, main]);
  const { result } = await traced(home, `return provision(spec("feat"));`);
  expect(result).toMatchObject({ ok: true, action: "cloned" });
  expect(await readFile(path.join(result.folder, "data.txt"), "utf8")).toBe("shared history\n");
});

test("a submodule that cannot be cloned is reported as the cause", async () => {
  for (const code of [`return provision(spec("feat"));`, `return createBranch(spec("new"));`]) {
    const { home, remote } = await repoWithSibling();
    const missing = path.join(home, "missing-lib").replace(/\\/g, "/");
    await writeFile(path.join(remote, ".gitmodules"), `[submodule "lib"]\n\tpath = lib\n\turl = ${missing}\n`);
    const git = (...args: string[]) => execFileP("git", args, { cwd: remote });
    const { stdout: head } = await git("rev-parse", "HEAD");
    await git("add", ".gitmodules");
    await git("update-index", "--add", "--cacheinfo", `160000,${head.trim()},lib`);
    await git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "Submodule");
    await git("branch", "-f", "feat");

    const { result } = await traced(home, code);
    expect(result).toMatchObject({ ok: false, action: "error" });
    expect(result.error).toContain("missing-lib");
    expect(result.error).not.toContain("already exists and is not an empty directory");
    // Git leaves this checkout behind; it must not keep looking for alternates.
    const { stdout: config } = await execFileP("git", ["config", "--local", "--list"], { cwd: result.folder });
    expect(config).not.toContain("submodule.alternate");
  }
}, 20_000);

test("a missing branch is reported without a second clone attempt", async () => {
  const { home } = await repoWithSibling();
  const { result, commands } = await traced(home, `return provision(spec("nope"));`);
  expect(result).toMatchObject({ ok: false, reason: "branch-not-found" });
  expect(commands.filter((c) => c.includes("built-in: git clone"))).toHaveLength(1);
});

test("tabs opening the same checkout share one background fetch", async () => {
  const { home, main } = await repoWithSibling();
  // Slow enough that the second open always finds the first fetch running.
  await execFileP("git", ["config", "remote.origin.uploadpack", "sleep 1; git-upload-pack"], { cwd: main });
  const { result, commands } = await traced(home, `
    const results = [];
    for (let i = 0; i < 3; i++) results.push((await provision(spec("main"))).action);
    return results;
  `);
  expect(result).toEqual(["fetched", "fetched", "fetched"]);
  expect(commands.filter((c) => c.includes("built-in: git fetch --prune origin"))).toHaveLength(1);
});
