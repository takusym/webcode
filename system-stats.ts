/**
 * Lightweight host resource usage collector (CPU, RAM, Swap, Disk).
 *
 * Used by `GET /api/system/stats` so the bottom status bar can surface a
 * warning badge whenever any of CPU, RAM, swap, or disk exceeds 80%.
 * Results are cached briefly so multiple open tabs share one measurement.
 */

import { execFile } from "node:child_process";
import { readFile, statfs } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface SystemStats {
  cpu: number | null;
  ram: number | null;
  swap: number | null;
  disk: number | null;
  vscodeRamMb?: number | null;
}

interface CpuTotals {
  idle: number;
  total: number;
}

const CACHE_TTL_MS = 4_000;
const SWAP_CACHE_TTL_MS = 10_000;

let prevCpu: CpuTotals | null = null;
let cachedStats: { at: number; value: SystemStats } | null = null;
let inFlight: Promise<SystemStats> | null = null;
let cachedSwap: { at: number; value: number | null } | null = null;

function readCpuTotals(): CpuTotals {
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    const t = cpu.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

async function sampleCpuPct(): Promise<number | null> {
  if (!prevCpu) {
    prevCpu = readCpuTotals();
    await new Promise((r) => setTimeout(r, 150));
  }
  const now = readCpuTotals();
  const totalDelta = now.total - prevCpu.total;
  const idleDelta = now.idle - prevCpu.idle;
  prevCpu = now;
  if (totalDelta <= 0) return null;
  const busy = Math.max(0, Math.min(1, (totalDelta - idleDelta) / totalDelta));
  return Math.round(busy * 100);
}

async function sampleRamPct(): Promise<number | null> {
  const total = os.totalmem();
  if (!total) return null;
  if (process.platform === "darwin") {
    const out = await execText("vm_stat", []);
    if (out) {
      const pageSizeMatch = /page size of (\d+) bytes/i.exec(out);
      const pageSize = pageSizeMatch ? Number(pageSizeMatch[1]) : 16384;
      const pages = (label: string) => {
        const m = new RegExp(`^${label}:\\s+(\\d+)\\.`, "m").exec(out);
        return m ? Number(m[1]) : 0;
      };
      const usedBytes =
        (pages("Pages active") + pages("Pages wired down") + pages("Pages occupied by compressor")) *
        pageSize;
      if (usedBytes > 0) {
        return Math.round(Math.max(0, Math.min(1, usedBytes / total)) * 100);
      }
    }
  }
  const used = total - os.freemem();
  return Math.round(Math.max(0, Math.min(1, used / total)) * 100);
}

async function sampleVscodeRamMb(): Promise<number | null> {
  if (process.platform === "win32") return null;
  const out = await execText("ps", ["-eo", "rss,args"]);
  if (!out) return null;
  let rssKb = 0;
  for (const line of out.split("\n")) {
    if (!line.includes("serve-web") && !line.includes("code-server")) continue;
    const m = /^\s*(\d+)\s+/.exec(line);
    if (m) rssKb += Number(m[1]);
  }
  return rssKb > 0 ? Math.round(rssKb / 1024) : null;
}

async function sampleDiskPct(): Promise<number | null> {
  const target = path.join(os.homedir(), "ws");
  for (const candidate of [target, os.homedir()]) {
    try {
      const s = await statfs(candidate);
      const total = Number(s.blocks) * Number(s.bsize);
      if (!total) continue;
      const avail = Number(s.bavail) * Number(s.bsize);
      const used = total - avail;
      return Math.round(Math.max(0, Math.min(1, used / total)) * 100);
    } catch {
      /* try fallback path */
    }
  }
  return null;
}

function execText(cmd: string, args: string[], timeout = 4_000): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, windowsHide: true }, (err, stdout) => {
      if (err) resolve(null);
      else resolve(stdout.trim());
    });
  });
}

async function sampleSwapPct(): Promise<number | null> {
  const now = Date.now();
  if (cachedSwap && now - cachedSwap.at < SWAP_CACHE_TTL_MS) {
    return cachedSwap.value;
  }
  let value: number | null = null;
  try {
    if (process.platform === "linux") {
      const text = await readFile("/proc/meminfo", "utf8");
      const total = Number(/SwapTotal:\s+(\d+)/.exec(text)?.[1] ?? 0);
      const free = Number(/SwapFree:\s+(\d+)/.exec(text)?.[1] ?? 0);
      if (total > 0) value = Math.round(((total - free) / total) * 100);
    } else if (process.platform === "win32") {
      const out = await execText("powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "$p = Get-CimInstance Win32_PageFileUsage; if ($p) { $a = ($p | Measure-Object AllocatedBaseSize -Sum).Sum; $u = ($p | Measure-Object CurrentUsage -Sum).Sum; if ($a -gt 0) { [math]::Round(($u / $a) * 100) } }",
      ]);
      if (out && /^\d+$/.test(out)) value = Number(out);
    } else if (process.platform === "darwin") {
      const out = await execText("sysctl", ["-n", "vm.swapusage"]);
      if (out) {
        const parseMb = (m: RegExpExecArray | null) => {
          if (!m) return 0;
          const n = Number(m[1]);
          const unit = m[2]?.toUpperCase();
          if (unit === "G") return n * 1024;
          if (unit === "K") return n / 1024;
          return n;
        };
        const total = parseMb(/total\s*=\s*([\d.]+)([KMG])/i.exec(out));
        const used = parseMb(/used\s*=\s*([\d.]+)([KMG])/i.exec(out));
        if (total > 0) value = Math.round((used / total) * 100);
      }
    }
  } catch {
    value = null;
  }
  if (value !== null) value = Math.max(0, Math.min(100, value));
  cachedSwap = { at: Date.now(), value };
  return value;
}

export async function getSystemStats(): Promise<SystemStats> {
  const now = Date.now();
  if (cachedStats && now - cachedStats.at < CACHE_TTL_MS) {
    return cachedStats.value;
  }
  if (inFlight) return inFlight;

  inFlight = (async () => {
    const [cpu, ram, disk, swap, vscodeRamMb] = await Promise.all([
      sampleCpuPct(),
      sampleRamPct(),
      sampleDiskPct(),
      sampleSwapPct(),
      sampleVscodeRamMb(),
    ]);
    const value: SystemStats = {
      cpu,
      ram,
      swap,
      disk,
      vscodeRamMb,
    };
    cachedStats = { at: Date.now(), value };
    return value;
  })().finally(() => {
    inFlight = null;
  });

  return inFlight;
}
