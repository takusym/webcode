/**
 * Web-terminal UI (`?ui=wtx`, and the left/default pane of `?ui=both`).
 * Mounts the wtx React xterm terminal, connected to the wtx PTY server
 * proxied at `/_wtx/`, opened in the same local worktree the gateway
 * provisioned.
 *
 * Also injects lazy VS Code controls and a running-VS-Code warning into the
 * bottom status bar, immediately to the left of the "Restart terminal" button.
 */

import { StatusPlugins } from "./status-plugins";
import { appPath } from "./app-base";

import "@xterm/xterm/css/xterm.css";
import { StrictMode, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";
import { folderFromShell } from "./terminal-handoff";
import { WTx } from "./lib/wtx/lib/wtx-react/src";
import { progressView, provisionFromLocation, type Config, type GitStatus, watchStatusLive } from "./provision-client";

interface VscodeStatusResponse {
  running: boolean;
  starting: boolean;
  managed: boolean;
  port: number;
}

interface SystemStatsResponse {
  cpu: number | null;
  ram: number | null;
  swap: number | null;
  disk: number | null;
}

interface SystemStatsSample extends SystemStatsResponse {
  t: number;
  vscodeRamMb?: number | null;
}

type ResourceKey = keyof SystemStatsResponse;

const RESOURCE_META: { key: ResourceKey; label: string; color: string }[] = [
  { key: "cpu", label: "CPU", color: "#f0a04b" },
  { key: "ram", label: "RAM", color: "#ff7b72" },
  { key: "swap", label: "Swap", color: "#d2a8ff" },
  { key: "disk", label: "Disk", color: "#ffd479" },
];

const HIGH_USAGE_THRESHOLD = 80;
// Keep up to 1 hour of 5s samples for the log-scaled "recent-ago" X axis.
const STATS_HISTORY_LIMIT = 720;
const MIN_LOG_SPAN_SEC = 60;

function ResourceSparkline({
  history,
  activeKeys,
}: {
  history: SystemStatsSample[];
  activeKeys: ResourceKey[];
}) {
  const width = 56;
  const height = 14;
  const padY = 1.5;
  const plotH = height - padY * 2;
  const yFor = (pct: number) => padY + plotH * (1 - Math.max(0, Math.min(100, pct)) / 100);
  const thresholdY = yFor(HIGH_USAGE_THRESHOLD);

  const now = history[history.length - 1]?.t ?? Date.now();
  const oldest = history[0]?.t ?? now;
  const maxAgeSec = Math.max(MIN_LOG_SPAN_SEC, (now - oldest) / 1000);
  const maxLog = Math.log1p(maxAgeSec);
  // Log-scaled recent-ago X axis: now (age=0) on the right, older compressed to the left.
  const xFor = (t: number) => {
    const ageSec = Math.max(0, (now - t) / 1000);
    return width * (1 - Math.log1p(ageSec) / maxLog);
  };

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      aria-hidden="true"
      style={{ display: "block", flexShrink: 0 }}
    >
      <line
        x1={0}
        y1={thresholdY}
        x2={width}
        y2={thresholdY}
        stroke="rgba(255, 212, 121, 0.35)"
        strokeWidth={0.75}
        strokeDasharray="2 2"
      />
      {activeKeys.map((key) => {
        const meta = RESOURCE_META.find((m) => m.key === key)!;
        const pts: string[] = [];
        for (const sample of history) {
          const val = sample[key];
          if (val == null) continue;
          pts.push(`${xFor(sample.t).toFixed(1)},${yFor(val).toFixed(1)}`);
        }
        if (pts.length === 0) return null;
        if (pts.length === 1) {
          const lastVal = history[history.length - 1][key]!;
          const y = yFor(lastVal);
          return (
            <line
              key={key}
              x1={0}
              y1={y}
              x2={width}
              y2={y}
              stroke={meta.color}
              strokeWidth={1.25}
            />
          );
        }
        return (
          <polyline
            key={key}
            fill="none"
            stroke={meta.color}
            strokeWidth={1.25}
            strokeLinecap="round"
            strokeLinejoin="round"
            points={pts.join(" ")}
          />
        );
      })}
    </svg>
  );
}

const STATUS_BTN_STYLE = {
  flexShrink: 0,
  height: 18,
  padding: "0 8px",
  font: "inherit",
  color: "inherit",
  background: "transparent",
  border: "1px solid rgba(128, 128, 128, 0.5)",
  borderRadius: 3,
  cursor: "pointer",
} as const;

function TerminalApp({ cwd, rel }: { cwd: string; rel: string }) {
  const [git, setGit] = useState<GitStatus>();
  useEffect(() => {
    if (!rel) return;
    // Embedded terminals receive the shell's subscription via postMessage.
    const stop = window.parent === window
      ? watchStatusLive(rel, event => { if (event.status) setGit(event.status); })
      : undefined;
    // Catch edits below the shallow watch after commands and on return.
    const refresh = () => {
      void fetch(appPath("api/watch/" + rel + "?refresh"), { method: "POST" }).catch(() => {});
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Enter" && !event.repeat) refresh();
    };
    window.addEventListener("focus", refresh);
    window.addEventListener("keydown", onKey, true);
    return () => {
      stop?.();
      window.removeEventListener("focus", refresh);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [rel]);
  const hostRef = useRef<HTMLDivElement>(null);
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  const [vscodeRunning, setVscodeRunning] = useState(false);
  const [vscodeStarting, setVscodeStarting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState<string | null>(null);
  const [inSplitShell, setInSplitShell] = useState(false);
  const [panelVisible, setPanelVisible] = useState(false);
  const [panelStarting, setPanelStarting] = useState(false);
  const [statsHistory, setStatsHistory] = useState<SystemStatsSample[]>([]);

  const refreshVscodeStatus = useCallback(async () => {
    try {
      const res = await fetch(appPath("api/vscode/status"), { cache: "no-store" });
      if (!res.ok) return;
      const data = (await res.json()) as VscodeStatusResponse;
      setVscodeRunning(Boolean(data.running));
      setVscodeStarting(Boolean(data.starting));
      if (!data.running) setStopError(null);
    } catch {
      /* ignore transient fetch errors */
    }
  }, []);

  const refreshSystemStats = useCallback(async () => {
    try {
      const res = await fetch(appPath("api/system/stats"), { cache: "no-store" });
      if (!res.ok) return;
      const data = (await res.json()) as SystemStatsResponse;
      setStatsHistory((prev) => [...prev.slice(-(STATS_HISTORY_LIMIT - 1)), { ...data, t: Date.now() }]);
    } catch {
      /* ignore transient fetch errors */
    }
  }, []);

  // Mount a flex slot inside WTx's bottom status bar, right before the
  // "Restart terminal" button, without modifying the lib/wtx submodule.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const bar = host.querySelector<HTMLElement>('[data-testid="wtx-status-bar"]');
    if (!bar) return;
    const container = document.createElement("div");
    container.dataset.testid = "vscode-status-controls";
    container.style.marginLeft = "auto";
    container.style.display = "flex";
    container.style.alignItems = "center";
    container.style.gap = "6px";
    container.style.flexShrink = "0";
    const restartBtn = bar.querySelector('[data-testid="wtx-restart"]');
    if (restartBtn) bar.insertBefore(container, restartBtn);
    else bar.appendChild(container);
    setSlot(container);
    return () => {
      container.remove();
      setSlot(null);
    };
  }, []);

  // Bridge with parent shell.ts when embedded in split mode (?ui=both).
  useEffect(() => {
    if (window.parent === window) return;
    const onMessage = (ev: MessageEvent) => {
      if (ev.origin !== location.origin) return;
      const data = ev.data as {
        type?: string;
        visible?: boolean;
        starting?: boolean;
        split?: boolean;
        git?: GitStatus;
      } | null;
      if (!data || typeof data.type !== "string") return;
      if (data.type === "webcode:git" && ev.source === window.parent && data.git) {
        setGit(data.git);
      } else if (data.type === "webcode:vscode-panel") {
        setInSplitShell(Boolean(data.split));
        setPanelVisible(Boolean(data.visible));
        setPanelStarting(Boolean(data.starting));
      } else if (data.type === "webcode:vscode-status-refresh") {
        void refreshVscodeStatus();
      }
    };
    window.addEventListener("message", onMessage);
    window.parent.postMessage({ type: "webcode:term-ready" }, location.origin);
    return () => window.removeEventListener("message", onMessage);
  }, [refreshVscodeStatus]);

  // Poll VS Code running status and host resource stats so the status bar
  // always warns if VS Code is running or if CPU/RAM/Swap/Disk exceeds 80%.
  useEffect(() => {
    void refreshVscodeStatus();
    void refreshSystemStats();
    const interval = window.setInterval(() => {
      if (!document.hidden) {
        void refreshVscodeStatus();
        void refreshSystemStats();
      }
    }, 5_000);
    const onVis = () => {
      if (!document.hidden) {
        void refreshVscodeStatus();
        void refreshSystemStats();
      }
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [refreshVscodeStatus, refreshSystemStats]);

  const handleTogglePanel = () => {
    if (window.parent === window) return;
    window.parent.postMessage(
      { type: panelVisible ? "webcode:vscode-hide" : "webcode:vscode-show" },
      location.origin,
    );
  };

  const handleStopVscode = async () => {
    if (stopping) return;
    setStopping(true);
    setStopError(null);
    try {
      const res = await fetch(appPath("api/vscode/stop"), { method: "POST" });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        running?: boolean;
        error?: string;
      };
      setVscodeRunning(Boolean(data.running));
      if (!data.running) {
        if (window.parent !== window) {
          window.parent.postMessage({ type: "webcode:vscode-stopped" }, location.origin);
        }
      } else if (data.error) {
        setStopError(data.error);
      }
    } catch (e) {
      setStopError(e instanceof Error ? e.message : String(e));
    } finally {
      setStopping(false);
      void refreshVscodeStatus();
    }
  };

  const busyStarting = panelStarting || vscodeStarting;
  const latestStats = statsHistory[statsHistory.length - 1] ?? null;
  const highResources = latestStats
    ? RESOURCE_META.filter((m) => {
        const v = latestStats[m.key];
        return v !== null && v > HIGH_USAGE_THRESHOLD;
      })
    : [];
  const criticalResource = highResources.some((m) => (latestStats?.[m.key] ?? 0) >= 90);
  const statsTooltip = latestStats
    ? `${RESOURCE_META.map((m) => `${m.label}: ${latestStats[m.key] != null ? `${latestStats[m.key]}%` : "n/a"}`).join(" · ")} (log-scaled recent-ago)`
    : "";

  return (
    <div ref={hostRef} style={{ display: "flex", flexDirection: "column", width: "100%", height: "100%" }}>
      <div style={{ flex: 1, minHeight: 0 }}>
        <WTx wsUrl={appPath("_wtx/")} cwd={cwd} />
      </div>
      <div
        data-wtx-status-bar
        style={{
          flex: "0 0 auto",
          display: "flex",
          alignItems: "center",
          gap: 8,
          padding: "2px 8px",
          background: "#181818",
          borderTop: "1px solid #2b2b2b",
          font: '12px/18px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
          color: "#ccc",
        }}
      >
        {rel && <StatusPlugins git={git} rel={rel} />}
        {latestStats && (
          <span
            data-testid="system-usage-status"
            title={statsTooltip}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              height: 18,
              padding: "0 6px",
              borderRadius: 3,
                  background: criticalResource
                    ? "#5c1b1b"
                    : highResources.length > 0
                      ? "#5a4200"
                      : "rgba(128, 128, 128, 0.15)",
                  color: criticalResource
                    ? "#ffb3b3"
                    : highResources.length > 0
                      ? "#ffd479"
                      : "inherit",
                  border: `1px solid ${
                    criticalResource
                      ? "#b53c3c"
                      : highResources.length > 0
                        ? "#9e7500"
                        : "rgba(128, 128, 128, 0.35)"
                  }`,
                  fontWeight: highResources.length > 0 ? 500 : 400,
                }}
              >
                <ResourceSparkline
                  history={statsHistory}
                  activeKeys={RESOURCE_META.map((m) => m.key)}
                />
                <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                  {RESOURCE_META.map((m) => {
                    const v = latestStats[m.key];
                    if (v === null) return null;
                    const high = v > HIGH_USAGE_THRESHOLD;
                    return (
                      <span
                        key={m.key}
                        style={{
                          color: high ? m.color : undefined,
                          opacity: high ? 1 : 0.8,
                          fontWeight: high ? 600 : 400,
                        }}
                      >
                        {m.label} {v}%
                      </span>
                    );
                  })}
                </span>
              </span>
            )}
            {vscodeRunning && (
              <span
                data-testid="vscode-running-warning"
                title={
                  stopError ??
                  "VS Code server (code serve-web) is running in the background"
                }
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  height: 18,
                  padding: "0 6px",
                  borderRadius: 3,
                  background: "#5a4200",
                  color: "#ffd479",
                  border: "1px solid #9e7500",
                  fontWeight: 500,
                }}
              >
                ⚠ VS Code running
              </span>
            )}
            {vscodeRunning && (
              <button
                type="button"
                data-testid="vscode-stop"
                disabled={stopping}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => void handleStopVscode()}
                title={stopError ?? "Stop the background VS Code server"}
                style={{
                  ...STATUS_BTN_STYLE,
                  borderColor: "#9e7500",
                  color: "#ffd479",
                  cursor: stopping ? "default" : "pointer",
                }}
              >
                {stopping ? "Stopping…" : "Stop VS Code"}
              </button>
            )}
            {inSplitShell && (
              <button
                type="button"
                data-testid="vscode-toggle"
                disabled={busyStarting}
                onMouseDown={(e) => e.preventDefault()}
                onClick={handleTogglePanel}
                style={{
                  ...STATUS_BTN_STYLE,
                  cursor: busyStarting ? "default" : "pointer",
                }}
              >
                {busyStarting
                  ? "Starting VS Code…"
                  : panelVisible
                    ? `Hide VS Code${latestStats?.vscodeRamMb != null ? ` (${latestStats.vscodeRamMb}MB)` : ""}`
                    : `Show VS Code${latestStats?.vscodeRamMb != null ? ` (${latestStats.vscodeRamMb}MB)` : ""}`}
              </button>
            )}
      </div>
    </div>
  );
}

async function main() {
  const root = createRoot(document.getElementById("root")!);
  const status = document.getElementById("status")!;

  // Repo path arrives as `?repo=<owner>/<repo>/tree/<branch>` (the shell
  // hands off here so terminal.html is served at a clean URL).
  const rel = new URLSearchParams(location.search).get("repo") ?? "";
  let cwd = await folderFromShell(rel);
  if (!cwd && !rel) {
    try {
      const cfg: Config = await (await fetch(appPath("__config"))).json();
      cwd = cfg.wsRoot;
    } catch (e) {
      status.textContent = `Could not load /__config: ${e}`;
      return;
    }
  } else if (!cwd) {
    const view = progressView(status, rel);
    const res = await provisionFromLocation(rel, false, view.update);
    view.stop();
    if (!res.ok) {
      status.textContent = `Could not provision ${rel}: ${res.error ?? "error"}`;
      return;
    }
    cwd = res.folder;
  }

  status.hidden = true;
  root.render(
    <StrictMode>
      <TerminalApp cwd={cwd} rel={rel} />
    </StrictMode>,
  );
}

main();
