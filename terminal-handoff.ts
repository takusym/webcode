/**
 * Hand the worktree the shell already provisioned to the terminal it embeds
 * (`?ui=both`), so the terminal page need not provision the repo a second time.
 *
 * The folder travels over the same-origin postMessage bridge, never in the
 * URL: a crafted link or a foreign framing page must not choose the directory
 * a terminal opens in.
 */

type Peer = Pick<Window, "postMessage">;
type Host = Pick<Window, "addEventListener" | "removeEventListener"> & {
  parent: Peer;
  location: { origin: string };
};

/** How long to wait for a shell that may predate this message. */
const REPLY_TIMEOUT_MS = 1000;

/**
 * Terminal side: ask the embedding shell for the folder of `rel`. Resolves
 * null when there is no such shell, or when it has not provisioned the repo
 * successfully; the caller then provisions by itself and shows any error.
 */
export function folderFromShell(
  rel: string,
  win: Host = window,
  timeoutMs = REPLY_TIMEOUT_MS,
): Promise<string | null> {
  const { parent, location } = win;
  if ((parent as unknown) === win) return Promise.resolve(null);
  try {
    // Reading a cross-origin parent throws; don't wait for an answer from one.
    if ((parent as Window).location.origin !== location.origin) return Promise.resolve(null);
  } catch {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const finish = (folder: string | null) => {
      clearTimeout(timer);
      win.removeEventListener("message", onMessage as EventListener);
      resolve(folder);
    };
    const onMessage = (ev: MessageEvent) => {
      if (ev.origin !== location.origin || ev.source !== parent) return;
      const data = ev.data as { type?: string; rel?: string; folder?: unknown } | null;
      if (data?.type !== "webcode:folder" || data.rel !== rel) return;
      finish(typeof data.folder === "string" && data.folder ? data.folder : null);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    win.addEventListener("message", onMessage as EventListener);
    parent.postMessage({ type: "webcode:folder-request" }, location.origin);
  });
}
