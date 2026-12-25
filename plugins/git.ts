import type { StatusContext } from "../status-plugins";

// Trusted browser plugin. Return a detached element on each status update.
export default function gitStatus({ git }: StatusContext): HTMLElement | null {
  if (!git) return null;
  const branch = git.branch === "(detached)" ? git.head.slice(0, 8) : git.branch;
  const modules = git.submodules ?? [];
  const bar = document.createElement("span");
  bar.dataset.testid = "git-status";
  bar.style.cssText = "display:inline-flex;gap:4px;white-space:nowrap";
  if (git.dirty) bar.style.color = "#e5ba72";
  bar.title = [branch, git.head, git.dirty ? "Tracked changes" : "Tracked files clean",
    git.hasUpstream ? git.ahead + " ahead, " + git.behind + " behind" : "No upstream"].join(" \u00b7 ");

  function label(text: string) {
    const span = document.createElement("span");
    span.style.cssText = "max-width:14vw;overflow:hidden;text-overflow:ellipsis";
    span.textContent = text;
    bar.append(span);
    return span;
  }
  label("\u2387 " + branch);
  if (git.dirty) bar.append("*");
  if (git.ahead) bar.append("\u2191" + git.ahead);
  if (git.behind) bar.append("\u2193" + git.behind);

  if (modules.length) {
    const first = modules[0];
    const sub = label("\u2514 " + first.path);
    sub.dataset.testid = "git-submodules";
    sub.title = modules.map(m => m.path + (m.changed ? " (changed)" : " (unchanged)")).join("\n");
    if (!first.changed) sub.style.color = "#aaa";
    if (first.changed) bar.append("*");
    if (modules.length > 1) bar.append("+" + (modules.length - 1));
  }
  return bar;
}
