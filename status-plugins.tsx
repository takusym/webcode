import { useEffect, useRef, useState } from "react";
import { appPath } from "./app-base";
import type { GitStatus } from "./provision-client";

export type StatusContext = { git?: GitStatus; rel: string };
export type StatusPlugin = (context: StatusContext) => HTMLElement | null;

async function loadPlugins(): Promise<StatusPlugin[]> {
  const root = appPath("plugins/");
  const response = await fetch(root + "status.json", { cache: "no-store" });
  if (!response.ok) throw new Error("Status plugin manifest unavailable");
  const files: string[] = await response.json();
  return Promise.all(files.map(async file => {
    if (!/^[a-z0-9_-]+\.js$/i.test(file)) throw new Error("Invalid plugin filename");
    const source = process.env.NODE_ENV !== "production" ? file.replace(/\.js$/, ".ts") : file;
    const url = root + source + "?v=" + Date.now();
    const module = await import(/* @vite-ignore */ url);
    if (typeof module.default !== "function") throw new Error("Invalid plugin " + file);
    return module.default;
  }));
}

export function StatusPlugins({ git, rel }: StatusContext) {
  const slot = useRef<HTMLSpanElement>(null);
  const channel = useRef<BroadcastChannel | null>(null);
  const [revision, setRevision] = useState(0);
  const [plugins, setPlugins] = useState<StatusPlugin[]>([]);
  const [error, setError] = useState("");

  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    const bus = new BroadcastChannel(appPath("status-plugins"));
    channel.current = bus;
    bus.onmessage = () => setRevision(n => n + 1);
    return () => { bus.close(); channel.current = null; };
  }, []);

  useEffect(() => {
    let active = true;
    loadPlugins().then(
      next => { if (active) { setPlugins(next); setError(""); } },
      err => { if (active) setError(String(err)); },
    );
    return () => { active = false; };
  }, [revision]);

  useEffect(() => {
    const nodes: HTMLElement[] = [];
    for (const render of plugins) {
      try {
        const node = render({ git, rel });
        if (node instanceof HTMLElement) nodes.push(node);
      } catch (err) {
        setError(String(err));
      }
    }
    slot.current?.replaceChildren(...nodes);
  }, [plugins, git, rel]);

  return <>
    <span ref={slot} style={{ display: "inline-flex", gap: 6 }} />
    <button type="button" aria-label="Reload status plugins"
      title={error || "Reload status plugins in all Webcode tabs"}
      style={{ background: "transparent", border: 0, padding: 0, cursor: "pointer", color: error ? "#e5ba72" : "inherit" }}
      onClick={() => { channel.current?.postMessage("reload"); setRevision(n => n + 1); }}>
      {error ? "!" : "\u21bb"}
    </button>
  </>;
}
