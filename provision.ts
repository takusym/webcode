/**
 * Repo provisioning for the web-code gateway.
 *
 * Maps a GitHub-style path `<owner>/<repo>/tree/<branch>` to a local
 * worktree under `~/ws/<owner>/<repo>/tree/<branch>` and ensures it
 * exists & is reasonably fresh:
 *
 *   - missing  -> `git clone --branch <branch> --single-branch
 *                  --recurse-submodules https://github.com/<owner>/<repo>`
 *                  into that dir (independent clone per branch; objects a
 *                  sibling checkout already has are copied, not downloaded)
 *   - present  -> `git fetch --prune`; then `git pull --ff-only` **only
 *                  if** the worktree is clean and fast-forwardable —
 *                  otherwise fetch-only (never clobber local work)
 *
 * After a clone, branch creation, or a pull that advanced the checkout, the
 * cross-platform `setup-repo.sh` runs via Bun Shell (`bun setup-repo.sh`):
 * it updates submodules and installs dependencies for whichever ecosystem(s)
 * the repo uses (JS via its pinned lockfile, Rust, Go, Python, Ruby). For any
 * non-`main` branch we also seed `.env.local` from the sibling `tree/main`
 * worktree (seed-once: never overwrites one already in the branch).
 *
 * All git invocations use `execFile` (argv array, no shell) and every
 * path segment is validated, so a hostile `owner`/`repo`/`branch` can't
 * inject options or escape `~/ws`.
 */

import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync, statSync, watch, type FSWatcher } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

export const WS_ROOT = path.join(os.homedir(), "ws");
const GIT_TIMEOUT_MS = 120_000;
// Dependency installs / builds can be slow; give the setup script its own
// generous budget.
const SETUP_TIMEOUT_MS = 600_000;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SETUP_SCRIPT = path.join(HERE, "setup-repo.sh");

export type RepoSpec = { owner: string; repo: string; branch: string };

export type GitStatus = {
  branch: string;
  head: string;
  ahead: number;
  behind: number;
  dirty: boolean;
  hasUpstream: boolean;
  submodules?: { path: string; changed: boolean }[];
};

/**
 * Why a provision failed, when we can tell:
 *   - "branch-not-found": repo exists on the remote but the branch does
 *     not — the shell offers a "Create branch" action for this.
 *   - "repo-not-found": the remote repo itself is missing/inaccessible.
 *   - "other": anything else (network, auth, disk, …).
 */
export type FailReason = "branch-not-found" | "repo-not-found" | "missing-git" | "other";

export type ProvisionResult = {
  ok: boolean;
  spec: RepoSpec;
  /** Absolute local worktree path (the VS Code `?folder=` target). */
  folder: string;
  existed: boolean;
  action: "cloned" | "pulled" | "fetched" | "created" | "none" | "error";
  git?: GitStatus;
  error?: string;
  reason?: FailReason;
  backup?: string;
};

/**
 * A provisioning progress update, streamed to the client while a clone or
 * setup runs. `text` is the latest output line; `percent` is set only when
 * the tool reports one (git's `Receiving objects:  45% (…)`), so the UI can
 * fall back to an indeterminate bar.
 */
export type ProvisionProgress = {
  phase: "clone" | "setup";
  text: string;
  percent?: number;
};

// Credential shapes that can surface in git/install output (auth'd remote
// URLs, tokens echoed by a failing install, env dumps). Everything streamed or
// returned to the browser goes through `redact` first.
const SECRET_PATTERNS: [RegExp, string][] = [
  // userinfo in URLs: https://user:token@host, https://token@host
  [/(\b[a-z][\w+.-]*:\/\/)[^\s/@]+@/gi, "$1***@"],
  // GitHub, npm, Slack, OpenAI/Anthropic-style, AWS, GitLab tokens
  [/\b(gh[pousr]_|github_pat_)[A-Za-z0-9_]{16,}/g, "$1***"],
  [/\bnpm_[A-Za-z0-9]{20,}/g, "npm_***"],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, "xox*-***"],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, "sk-***"],
  [/\b(AKIA|ASIA)[A-Z0-9]{16}\b/g, "$1***"],
  [/\bglpat-[A-Za-z0-9_-]{16,}/g, "glpat-***"],
  // JWTs
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "***.jwt"],
  // Authorization headers
  [/\b(authorization:\s*(?:bearer|basic|token)\s+)\S+/gi, "$1***"],
  [/\b(bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, "$1***"],
  // key=value / key: value where the key looks secret-ish
  [
    /\b([\w.-]*(?:token|secret|passw(?:or)?d|api[_-]?key|auth|credential|private[_-]?key)[\w.-]*\s*[=:]\s*)(["']?)[^\s"']+\2/gi,
    "$1$2***$2",
  ],
];

export function redact(s: string): string {
  for (const [re, rep] of SECRET_PATTERNS) s = s.replace(re, rep);
  return s;
}

function classifyError(msg: string): FailReason {
  if (/remote branch .* not found/i.test(msg)) return "branch-not-found";
  if (/repository .* not found|could not read from remote/i.test(msg))
    return "repo-not-found";
  return "other";
}

/** Parse `<owner>/<repo>/tree/<branch>` (branch may contain slashes). */
export function parseSpec(p: string): RepoSpec | null {
  const clean = decodeURIComponent(p).replace(/^\/+/, "").replace(/\/+$/, "");
  const m = clean.match(/^([^/]+)\/([^/]+)\/tree\/(.+)$/);
  if (!m) return null;
  const [, owner, repo, branch] = m;
  if (![owner, repo, ...branch.split("/")].every(isSafeSegment)) return null;
  return { owner, repo, branch };
}

/** A path segment that can't traverse, hide options, or inject control. */
function isSafeSegment(s: string): boolean {
  return (
    s.length > 0 &&
    s !== "." &&
    s !== ".." &&
    !s.startsWith("-") && // no option injection (e.g. branch "--upload-pack=…")
    !/[/\\\0]/.test(s) &&
    !/[\x00-\x1f]/.test(s)
  );
}

export function folderFor(spec: RepoSpec): string {
  return path.join(WS_ROOT, spec.owner, spec.repo, "tree", spec.branch);
}

async function git(
  cwd: string,
  args: string[],
): Promise<{ stdout: string; stderr: string }> {
  return execFileP("git", args, {
    cwd,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
    // Force git's error messages to stable English regardless of the daemon's
    // locale, so `classifyError`'s regexes match (a zh_TW/ja_JP daemon emits
    // e.g. "找不到遠端分支" instead of "Remote branch ... not found", which
    // would otherwise be misclassified as "other" and hide the Create-branch
    // affordance). LC_ALL=C is load-bearing here — gettext ignores LANGUAGE
    // once the locale resolves to C. `env` replaces (not merges), so spread.
    env: { ...process.env, LC_ALL: "C", LANG: "C", LANGUAGE: "C" },
  });
}

// git's in-place progress redraws, e.g. `Receiving objects:  45% (450/1000)`.
const PROGRESS_RE = /^(remote: )?[\w ]+:\s+(\d{1,3})%/;

/**
 * Like `execFile`, but streams stdout/stderr to `onLine` line by line (git's
 * `\r` progress redraws count as lines) instead of buffering until exit.
 * Resolves with the non-progress stderr; rejects like execFile
 * (`{ message, stderr, signal }`) on a non-zero exit or timeout.
 */
function runStreaming(
  cmd: string,
  args: string[],
  opts: { cwd: string; timeout: number; env?: NodeJS.ProcessEnv },
  onLine: (line: string) => void,
): Promise<{ stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const kept: string[] = []; // stderr minus progress noise, for errors
    const handle = (line: string, isErr: boolean) => {
      const t = line.trimEnd();
      if (!t) return;
      onLine(t);
      if (isErr && !PROGRESS_RE.test(t)) {
        kept.push(t);
        if (kept.length > 200) kept.shift();
      }
    };
    const feed = (stream: NodeJS.ReadableStream, isErr: boolean) => {
      let buf = "";
      stream.setEncoding("utf8");
      stream.on("data", (chunk: string) => {
        buf += chunk;
        const parts = buf.split(/\r\n|\r|\n/);
        buf = parts.pop()!;
        for (const l of parts) handle(l, isErr);
      });
      stream.on("end", () => buf && handle(buf, isErr));
    };
    feed(child.stdout!, false);
    feed(child.stderr!, true);
    const timer = setTimeout(() => child.kill(), opts.timeout);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      const stderr = kept.join("\n");
      if (code === 0) resolve({ stderr });
      else reject({ message: `${cmd} exited with ${signal ?? code}`, stderr, signal });
    });
  });
}

async function readModuleManifest(dir: string) {
  const file = path.join(dir, ".gitmodules");
  try {
    const info = await lstat(file);
    if (info.isFile() && info.size <= 1024 * 1024) return await readFile(file, "utf8");
  } catch {
    // Most repositories have no submodules.
  }
  return "";
}

/** Read ahead/behind/dirty for a worktree (assumes it is a git dir). */
async function readStatus(dir: string): Promise<GitStatus> {
  // Read only the small manifest for unchanged modules. Git already reports
  // changed gitlinks in the parent status, even with untracked files disabled.
  const [{ stdout }, manifest] = await Promise.all([
    git(dir, ["--no-optional-locks", "status", "--porcelain=v2", "--branch", "-uno", "-z"]),
    readModuleManifest(dir),
  ]);
  return parseGitStatus(stdout, manifest);
}

export function parseGitStatus(stdout: string, manifest: string): GitStatus {
  const modules = new Map<string, boolean>();
  for (const match of manifest.matchAll(/^[ \t]*path[ \t]*=[ \t]*(?:"([^"\r\n]+)"|([^#;\r\n]+))/gim)) {
    const name = match[1] ?? match[2].trim();
    if (name) modules.set(name, false);
  }
  let branch = "";
  let head = "";
  let ahead = 0;
  let behind = 0;
  let hasUpstream = false;
  let dirty = false;
  const records = stdout.split("\0");
  for (let i = 0; i < records.length; i++) {
    const line = records[i];
    if (line.startsWith("# branch.head ")) branch = line.slice(14).trim();
    else if (line.startsWith("# branch.oid ")) head = line.slice(13).trim();
    else if (line.startsWith("# branch.ab ")) {
      hasUpstream = true;
      const m = line.match(/\+(\d+)\s+-(\d+)/);
      if (m) {
        ahead = Number(m[1]);
        behind = Number(m[2]);
      }
    } else if (line && !line.startsWith("#") && !line.startsWith("?")) {
      dirty = true;
      // Porcelain v2 has 8 fixed fields for ordinary entries, 9 for
      // renames and 10 for conflicts. Paths can contain spaces or newlines.
      const rename = line.startsWith("2 ");
      if (line[5] === "S") {
        const fields = rename ? 9 : line.startsWith("u ") ? 10 : 8;
        modules.set(line.split(" ").slice(fields).join(" "), true);
      }
      if (rename) i++; // -z places the original path in the next record.
    }
  }
  const submodules = Array.from(modules, ([path, changed]) => ({ path, changed }));
  submodules.sort((a, b) => Number(b.changed) - Number(a.changed));
  return { branch, head: head.slice(0, 12), ahead, behind, dirty, hasUpstream, submodules };
}

/** Git status for an existing worktree, or null if it isn't provisioned. */
export async function statusOf(spec: RepoSpec): Promise<GitStatus | null> {
  const folder = folderFor(spec);
  if (!existsSync(path.join(folder, ".git"))) return null;
  try {
    return await readStatus(folder);
  } catch {
    return null;
  }
}

/**
 * One shared native watcher per worktree, fanned out to many subscribers.
 * Recursive watch over a large tree (and the `git status` it triggers) is
 * expensive, so N browser tabs on the same repo must NOT each spin one up —
 * that starves the single-threaded dev server. We keep a per-folder registry:
 * the first subscriber creates the watcher, the last to leave tears it down,
 * and every change recomputes status once and broadcasts it.
 */
/**
 * A watch notification. `activity` is true for every (debounced) filesystem
 * burst — the signal the UI uses to show a "working" spinner. `status` is
 * present only when the git status actually changed since the last burst (or
 * for the snapshot handed to a brand-new subscriber), so the wire stays quiet
 * when nothing meaningful moved.
 */
export type StatusEvent = { activity: boolean; status?: GitStatus };

type WatchEntry = {
  subscribers: Set<(e: StatusEvent) => void>;
  refresh?: () => void;
  teardown: () => Promise<void>;
};
const watches = new Map<string, WatchEntry>();

export function refreshStatus(spec: RepoSpec) {
  watches.get(folderFor(spec))?.refresh?.();
}

// Share shallow watches across tabs. Never enumerate the worktree or Git objects.
export async function watchStatus(
  spec: RepoSpec,
  onChange: (e: StatusEvent) => void,
): Promise<() => Promise<void>> {
  const folder = folderFor(spec);
  let entry = watches.get(folder);

  if (!entry) {
    const subscribers = new Set<(e: StatusEvent) => void>();
    entry = { subscribers, teardown: async () => {} };
    watches.set(folder, entry);

    let timer: ReturnType<typeof setTimeout> | null = null;
    let reading = false;
    let queued = false;
    let lastKey = "";
    let pendingWorkingTree = false; // did a non-.git file change this burst?
    const schedule = (workingTree: boolean) => {
      if (workingTree) pendingWorkingTree = true;
      if (reading) {
        queued = true;
        return;
      }
      // .git-only events (VS Code git polling) must not extend the debounce
      // window if a timer is already running — otherwise the timer never
      // settles and the spinner never fires. Working-tree events always
      // restart the window; .git-only events only start a fresh one.
      if (workingTree || !timer) {
        if (timer) clearTimeout(timer);
        timer = setTimeout(async () => {
          timer = null;
          reading = true;
          const activity = pendingWorkingTree;
          pendingWorkingTree = false;
          try {
            const status = await readStatus(folder);
            const key = JSON.stringify(status);
            const changed = key !== lastKey;
            if (changed) lastKey = key;
            // Stay silent when neither the working tree nor the status moved.
            if (!activity && !changed) return;
            for (const cb of subscribers)
              cb({ activity, status: changed ? status : undefined });
          } catch {
            // worktree vanished mid-watch, or a transient git lock — ignore
          } finally {
            reading = false;
            if (queued && subscribers.size) {
              queued = false;
              schedule(false);
            }
          }
        }, 300);
      }
    };
    entry.refresh = () => schedule(false);
    const handles: FSWatcher[] = [];
    const observe = (dir: string, changed: (name: string | null) => void) => {
      try {
        const handle = watch(dir, { recursive: false }, (_, name) => changed(name));
        handle.on("error", () => handle.close());
        handles.push(handle);
      } catch {
        // Missing metadata or exhausted watch handles: explicit refresh still works.
      }
    };
    observe(folder, name => {
      if (name !== ".git" && name !== "node_modules") schedule(true);
    });
    try {
      const dotGit = path.join(folder, ".git");
      const dir = statSync(dotGit).isDirectory() ? dotGit
        : path.resolve(folder, readFileSync(dotGit, "utf8").replace(/^gitdir: /, "").trim());
      observe(dir, name => {
        if (!name || ["index", "HEAD", "FETCH_HEAD", "packed-refs", "config"].includes(name))
          schedule(false);
      });
      observe(path.join(dir, "logs"), name => {
        if (!name || name === "HEAD") schedule(false);
      });
    } catch {
      // Worktree disappeared during subscription.
    }
    entry.teardown = async () => {
      if (timer) clearTimeout(timer);
      for (const handle of handles) handle.close();
    };
  }

  entry.subscribers.add(onChange);
  // Both transports already sent a fresh snapshot before subscribing.

  return async () => {
    const e = watches.get(folder);
    if (!e) return;
    e.subscribers.delete(onChange);
    if (e.subscribers.size === 0) {
      watches.delete(folder);
      await e.teardown();
    }
  };
}

/**
 * Run the cross-platform repo setup script (`setup-repo.sh`) in a worktree
 * via Bun Shell — `bun <script>` interprets the `.sh` with Bun's own shell,
 * so it works identically on Windows. The script updates submodules and
 * installs dependencies for whichever ecosystem(s) the repo uses (JS via the
 * pinned package manager, Rust, Go, Python, Ruby). Best-effort: a failed or
 * slow install must not fail provisioning — the editor still opens and the
 * user can re-run setup from the integrated terminal.
 */
async function runRepoSetup(
  dir: string,
  onLine: (line: string) => void = () => {},
): Promise<void> {
  try {
    await runStreaming(
      "bun",
      [SETUP_SCRIPT],
      { cwd: dir, timeout: SETUP_TIMEOUT_MS },
      onLine,
    );
  } catch {
    // best-effort
  }
}

// Running refreshes by worktree folder, so several tabs opening the same repo
// share one fetch.
const refreshes = new Map<string, Promise<void>>();

function refreshInBackground(folder: string): Promise<void> {
  let running = refreshes.get(folder);
  if (!running) {
    running = refresh(folder).finally(() => refreshes.delete(folder));
    refreshes.set(folder, running);
  }
  return running;
}

/**
 * Fire-and-forget remote refresh for an existing worktree: `git fetch`, then
 * `git pull --ff-only` if it's safe (clean, behind, not ahead), then re-run
 * setup if the checkout actually advanced. Runs detached from the request so a
 * slow fetch never blocks the editor opening; the file watcher broadcasts any
 * resulting status change to the live UI. Best-effort — errors are swallowed.
 */
async function refresh(folder: string): Promise<void> {
  try {
    await git(folder, ["fetch", "--prune", "origin"]);
    const st = await readStatus(folder);
    if (st.hasUpstream && !st.dirty && st.behind > 0 && st.ahead === 0) {
      const before = st.head;
      await git(folder, ["pull", "--ff-only"]);
      const after = await readStatus(folder);
      if (after.head !== before) await runRepoSetup(folder);
    }
  } catch {
    // network/auth/lock hiccup — leave the worktree as-is
  }
}

/**
 * Seed a non-`main` branch worktree's `.env.local` from the sibling
 * `tree/main` worktree, so feature checkouts inherit the local (gitignored)
 * env without re-entry. Seed-once: skips if the branch already has one, so
 * per-branch edits are never clobbered. Always reads `tree/main` directly
 * (not `../main`) so branches containing `/` resolve correctly.
 */
async function seedEnvLocal(spec: RepoSpec, folder: string): Promise<void> {
  if (spec.branch === "main") return;
  const src = path.join(
    WS_ROOT,
    spec.owner,
    spec.repo,
    "tree",
    "main",
    ".env.local",
  );
  const dest = path.join(folder, ".env.local");
  if (!existsSync(src) || existsSync(dest)) return;
  try {
    await copyFile(src, dest);
  } catch {
    // best-effort — a locked/disappearing source must not fail provisioning
  }
}

type ProvisionJob = {
  promise: Promise<ProvisionResult>;
  listeners: Set<(p: ProvisionProgress) => void>;
  last?: ProvisionProgress;
};
// In-flight provisions by worktree folder: a second tab opening the same repo
// mid-clone joins the running job (and its progress) instead of racing a
// second clone into the same directory.
const jobs = new Map<string, ProvisionJob>();
const PROGRESS_THROTTLE_MS = 150;

/**
 * Ensure the worktree for `spec` exists and is fresh. Never throws —
 * failures are returned as `{ ok:false, action:"error", error }`.
 * `recover` backs up a populated folder that lacks `.git` before cloning.
 * `onProgress` receives clone/setup output while a fresh clone runs.
 */
export function provision(
  spec: RepoSpec,
  recover = false,
  onProgress?: (p: ProvisionProgress) => void,
): Promise<ProvisionResult> {
  const folder = folderFor(spec);
  const job = jobs.get(folder);
  if (job) {
    if (onProgress && job.last) onProgress(job.last);
  } else {
    const j: ProvisionJob = {
      promise: undefined as unknown as Promise<ProvisionResult>,
      listeners: new Set(),
    };
    // git redraws progress many times a second; forward at most one update
    // per PROGRESS_THROTTLE_MS (always the latest), but phase changes at once.
    let pending: ProvisionProgress | undefined;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const flush = () => {
      timer = null;
      if (!pending) return;
      j.last = pending;
      pending = undefined;
      for (const l of j.listeners) l(j.last);
    };
    const emit = (raw: ProvisionProgress) => {
      const p = { ...raw, text: redact(raw.text).slice(0, 300) };
      const phaseChanged = (pending ?? j.last)?.phase !== p.phase;
      pending = p;
      if (phaseChanged) {
        if (timer) clearTimeout(timer);
        flush();
      } else if (!timer) timer = setTimeout(flush, PROGRESS_THROTTLE_MS);
    };
    // Register before starting so no early update is missed.
    if (onProgress) j.listeners.add(onProgress);
    j.promise = doProvision(spec, folder, recover, emit).finally(() => {
      if (timer) clearTimeout(timer);
      jobs.delete(folder);
    });
    jobs.set(folder, j);
    return j.promise;
  }
  if (onProgress) {
    const { listeners } = job;
    listeners.add(onProgress);
    void job.promise.finally(() => listeners.delete(onProgress));
  }
  return job.promise;
}

/**
 * An existing checkout of the same repo to copy objects from, or null.
 * Prefers the usual default branches, which share the most history.
 */
async function siblingCheckout(spec: RepoSpec): Promise<string | null> {
  const tree = path.join(WS_ROOT, spec.owner, spec.repo, "tree");
  const names = await readdir(tree).catch(() => [] as string[]);
  const candidates = [...new Set(["main", "master", ...names])].map((name) => path.join(tree, name));
  return candidates.find((dir) => dir !== folderFor(spec) && existsSync(path.join(dir, ".git"))) ?? null;
}

/**
 * Run `clone` with options that reuse a sibling checkout's objects, so only
 * missing ones are downloaded. `--dissociate` copies what is needed: the new
 * clone never depends on the sibling afterwards.
 */
async function cloneReusingSibling(
  spec: RepoSpec,
  clone: (options: string[]) => Promise<unknown>,
): Promise<void> {
  const sibling = await siblingCheckout(spec);
  if (!sibling) return void (await clone([]));
  const folder = folderFor(spec);
  try {
    await clone(["--reference-if-able", sibling, "--dissociate"]);
  } catch (e) {
    // Git keeps the checkout when only a late step fails, such as cloning a
    // submodule. That isn't the sibling's fault, and a second clone would only
    // hide the cause behind "destination path already exists".
    if (existsSync(path.join(folder, ".git"))) throw e;
    // An unusable sibling (damaged, or a partial clone) fails a clone that
    // would work without it. Timeouts and errors about the remote itself would
    // only repeat.
    const { stderr, message, signal } = e as { stderr?: string; message?: string; signal?: string | null };
    if (signal || classifyError(stderr || message || "") !== "other") throw e;
    await clone([]);
  } finally {
    // With submodules, git also makes later submodule clones look for
    // alternates in this checkout, which has none any more.
    if (existsSync(path.join(folder, ".gitmodules")))
      for (const key of ["alternateLocation", "alternateErrorStrategy"])
        await git(folder, ["config", "--local", "--unset-all", `submodule.${key}`]).catch(() => {});
  }
}

async function doProvision(
  spec: RepoSpec,
  folder: string,
  recover: boolean,
  emit: (p: ProvisionProgress) => void,
): Promise<ProvisionResult> {
  const base: Omit<ProvisionResult, "action"> & {
    action: ProvisionResult["action"];
  } = {
    ok: false,
    spec,
    folder,
    existed: existsSync(path.join(folder, ".git")),
    action: "none",
  };

  try {
    if (!base.existed) {
      // Files alone don't mean provisioning succeeded. Preserve them before
      // retrying, and only move them on an explicit recovery request.
      const entries = await readdir(folder).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
      if (entries.length > 0) {
        if (!recover) {
          return {
            ...base, ok: false, action: "error", reason: "missing-git",
            error: "This folder contains files but has no .git metadata. Back up the folder and provision again to restore a Git checkout.",
          };
        }
        const backupDir = await mkdtemp(`${folder}.backup-`);
        const backup = path.join(backupDir, "workspace");
        await rename(folder, backup);
        base.backup = backup;
      }

      // Clone this branch independently into the worktree path.
      await mkdir(path.dirname(folder), { recursive: true });
      const url = `https://github.com/${spec.owner}/${spec.repo}`;
      emit({ phase: "clone", text: `git clone ${url}` });
      await cloneReusingSibling(spec, (options) => runStreaming(
        "git",
        [
          "clone",
          ...options,
          "--progress", // stderr isn't a TTY; force the progress lines
          "--branch",
          spec.branch,
          "--single-branch",
          "--recurse-submodules",
          "--",
          url,
          folder,
        ],
        // LC_ALL=C: see git() — classifyError matches English messages.
        {
          cwd: WS_ROOT,
          timeout: GIT_TIMEOUT_MS,
          env: { ...process.env, LC_ALL: "C", LANG: "C", LANGUAGE: "C" },
        },
        (text) => {
          const m = PROGRESS_RE.exec(text);
          emit({ phase: "clone", text, percent: m ? Number(m[2]) : undefined });
        },
      ));
      await seedEnvLocal(spec, folder);
      emit({ phase: "setup", text: "running setup-repo.sh" });
      await runRepoSetup(folder, (text) => emit({ phase: "setup", text }));
      const git2 = await readStatus(folder);
      return { ...base, ok: true, action: "cloned", git: git2 };
    }

    // Present: return the current local status immediately, then refresh from
    // the remote in the BACKGROUND. A `git fetch` on a large, actively-pushed
    // repo can be slow, and blocking the response on it stalls the editor
    // opening (and trips the proxy's upstream timeout → 502). The watcher
    // pushes any pull-induced changes live, so the UI still converges.
    await seedEnvLocal(spec, folder);
    const current = await readStatus(folder);
    void refreshInBackground(folder);
    return { ...base, ok: true, action: "fetched", git: current };
  } catch (e: unknown) {
    const err = e as { stderr?: string; message?: string };
    const error = redact((err.stderr || err.message || String(e)).trim()).slice(0, 600);
    return {
      ...base,
      ok: false,
      action: "error",
      error,
      reason: classifyError(error),
    };
  }
}

/**
 * Create `spec.branch` locally (no push) for a repo whose remote branch
 * doesn't exist yet. Clones the repo's default branch into the worktree
 * path, then `git switch -c <branch>`. Refuses if the worktree already
 * exists (use the normal provision path for that). Never throws.
 */
export async function createBranch(spec: RepoSpec): Promise<ProvisionResult> {
  const folder = folderFor(spec);
  const base = {
    ok: false as boolean,
    spec,
    folder,
    existed: existsSync(path.join(folder, ".git")),
    action: "none" as ProvisionResult["action"],
  };
  if (base.existed) {
    return {
      ...base,
      ok: false,
      action: "error",
      error: "worktree already exists",
    };
  }
  try {
    await mkdir(path.dirname(folder), { recursive: true });
    const url = `https://github.com/${spec.owner}/${spec.repo}`;
    // Clone the default branch (no --branch), then branch off it locally.
    await cloneReusingSibling(spec, (options) =>
      git(WS_ROOT, ["clone", ...options, "--recurse-submodules", "--", url, folder]));
    await git(folder, ["switch", "-c", spec.branch]);
    await seedEnvLocal(spec, folder);
    await runRepoSetup(folder);
    const status = await readStatus(folder);
    return { ...base, ok: true, action: "created", git: status };
  } catch (e: unknown) {
    const err = e as { stderr?: string; message?: string };
    const error = redact((err.stderr || err.message || String(e)).trim()).slice(0, 600);
    return {
      ...base,
      ok: false,
      action: "error",
      error,
      reason: classifyError(error),
    };
  }
}

/**
 * Create `owner/repo` on GitHub as a private repo (`gh repo create
 * --private`) for a provision that failed with reason "repo-not-found", then
 * set up the worktree as a fresh local repo on `spec.branch` with `origin`
 * pointing at it. A clone wouldn't work: the new repo is empty, so
 * `clone --branch` has nothing to check out. The first push publishes the
 * branch (and makes it the default). Never throws.
 */
export async function createRepo(spec: RepoSpec): Promise<ProvisionResult> {
  const folder = folderFor(spec);
  const base = {
    ok: false as boolean,
    spec,
    folder,
    existed: existsSync(path.join(folder, ".git")),
    action: "none" as ProvisionResult["action"],
  };
  if (base.existed) {
    return { ...base, action: "error", error: "worktree already exists" };
  }
  try {
    const entries = await readdir(folder).catch(() => []);
    if (entries.length > 0) {
      return {
        ...base, action: "error", reason: "missing-git",
        error: "This folder contains files but has no .git metadata; not creating a repo over it.",
      };
    }
    await execFileP(
      "gh",
      ["repo", "create", `${spec.owner}/${spec.repo}`, "--private"],
      { cwd: WS_ROOT, timeout: GIT_TIMEOUT_MS },
    );
    await mkdir(folder, { recursive: true });
    await git(folder, ["init", "-b", spec.branch]);
    await git(folder, [
      "remote", "add", "origin",
      `https://github.com/${spec.owner}/${spec.repo}`,
    ]);
    await seedEnvLocal(spec, folder);
    const status = await readStatus(folder);
    return { ...base, ok: true, action: "created", git: status };
  } catch (e: unknown) {
    const err = e as { stderr?: string; message?: string; code?: string };
    const error = err.code === "ENOENT"
      ? "GitHub CLI (gh) not found on the webcode host. Install it and run `gh auth login`."
      : redact((err.stderr || err.message || String(e)).trim()).slice(0, 600);
    return { ...base, action: "error", error };
  }
}
