import { expect, test } from "bun:test";
import { folderFromShell } from "./terminal-handoff";

const origin = "https://webcode.localhost";
const rel = "owner/repo/tree/main";

/** A terminal page whose parent answers each request with `reply`. */
function embedded(reply: (send: (data: unknown, from?: Partial<MessageEvent>) => void) => void, parentOrigin = origin) {
  const target = new EventTarget();
  const sent: unknown[] = [];
  const parent = {
    location: { origin: parentOrigin },
    postMessage(data: unknown, targetOrigin: unknown) {
      sent.push([data, targetOrigin]);
      reply((data, from) => target.dispatchEvent(Object.assign(new Event("message"), { data, origin, source: parent, ...from })));
    },
  };
  const win = {
    parent,
    location: { origin },
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
  } as unknown as Window;
  return { win, sent };
}

test("takes the folder from the embedding shell", async () => {
  const { win, sent } = embedded((send) => send({ type: "webcode:folder", rel, folder: "/ws/x" }));
  expect(await folderFromShell(rel, win)).toBe("/ws/x");
  expect(sent).toEqual([[{ type: "webcode:folder-request" }, origin]]);
});

test("a shell whose provisioning failed leaves it to the terminal", async () => {
  const { win } = embedded((send) => send({ type: "webcode:folder", rel, folder: null }));
  expect(await folderFromShell(rel, win)).toBeNull();
});

test("ignores other senders and other repos", async () => {
  const { win } = embedded((send) => {
    send({ type: "webcode:folder", rel, folder: "/evil" }, { origin: "https://example.com" });
    send({ type: "webcode:folder", rel, folder: "/evil" }, { source: null });
    send({ type: "webcode:folder", rel: "owner/other/tree/main", folder: "/other" });
  });
  expect(await folderFromShell(rel, win, 10)).toBeNull();
});

test("asks nobody when standalone or framed by another origin", async () => {
  const standalone = { location: { origin } } as any;
  standalone.parent = standalone;
  expect(await folderFromShell(rel, standalone)).toBeNull();
  const { win, sent } = embedded(() => {}, "https://example.com");
  expect(await folderFromShell(rel, win)).toBeNull();
  expect(sent).toEqual([]);
});
