import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { startFrontDoor } from "./front-door";
import { acceptsGzip, precompressAssets, vscodeStaticCompressor } from "./static-assets";

const YEAR = "public, max-age=31536000";
const script = `export const x = "${"front door ".repeat(5000)}";\n`;
// Barely compressible, so the response spans many chunks.
const large = randomBytes(1_500_000).toString("hex");
let root: string;
let cache: string;
let port: number;
const servers: { stop(force?: boolean): unknown }[] = [];
const seen: Record<string, string | null> = {};

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "webcode-front-door-"));
  cache = path.join(root, "node_modules", ".cache", "webcode-vscode-static");
  await mkdir(path.join(root, "dist", "assets"), { recursive: true });
  await mkdir(path.join(root, "dist", "plugins"), { recursive: true });
  await writeFile(path.join(root, "dist", "assets", "main-abc12345.js"), script);
  await writeFile(path.join(root, "dist", "plugins", "git.js"), "export default 1;\n");
  await precompressAssets(path.join(root, "dist"));

  const vscode = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const { pathname } = new URL(req.url);
      const type = { "Content-Type": "text/javascript", "Cache-Control": YEAR };
      if (pathname.endsWith("/missing.js")) return new Response("Not found", { status: 404, headers: type });
      if (pathname.endsWith("/private.js")) return new Response(script, { headers: { ...type, "Cache-Control": "no-store" } });
      if (pathname.endsWith("/large.js")) return new Response(large, { headers: type });
      if (pathname.endsWith("/broken.js")) {
        let sent = 0;
        return new Response(new ReadableStream({
          pull: (c) => (sent++ < 20 ? c.enqueue(randomBytes(65536)) : c.error(new Error("gone"))),
        }), { headers: type });
      }
      if (req.headers.get("if-none-match")) return new Response(null, { status: 304 });
      return new Response(script, { headers: type });
    },
  });
  const preview = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      seen.encoding = req.headers.get("accept-encoding");
      return acceptsGzip(seen.encoding)
        ? new Response(gzipSync(script), { headers: { "Content-Encoding": "gzip" } })
        : new Response(script);
    },
  });
  const front = startFrontDoor({
    root, port: 0, base: "/", vscodePort: vscode.port!, wtxPort: 1, previewPort: preview.port!,
  });
  servers.push(vscode, preview, front);
  port = front.port!;
});

afterAll(async () => {
  for (const s of servers) s.stop(true);
  await rm(root, { recursive: true, force: true });
});

type Raw = { status: number; headers: http.IncomingHttpHeaders; body: Buffer };
/** A request that shows the bytes on the wire; fetch() would decompress them. */
function get(url: string, headers: Record<string, string> = {}, method = "GET"): Promise<Raw> {
  return new Promise((resolve, reject) => {
    http.request({ host: "127.0.0.1", port, path: url, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("error", reject);
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on("error", reject).end();
  });
}
const gzip = { "accept-encoding": "gzip, br" };
const remote = { ...gzip, host: "machine.example.ts.net" };
const cached = () => readdir(cache).catch(() => [] as string[]);

test("negotiates gzip", () => {
  expect(["gzip", "br, gzip;q=0.5", "*", "*;q=0, gzip"].map(acceptsGzip)).toEqual([true, true, true, true]);
  expect([null, "", "br", "gzip;q=0", "gzip;q=0.0, *", "*;q=0"].map(acceptsGzip)).toEqual(Array(6).fill(false));
});

test("hashed assets are compressed and cached for good", async () => {
  const r = await get("/assets/main-abc12345.js", gzip);
  expect(r.headers).toMatchObject({
    "content-encoding": "gzip", vary: "Accept-Encoding", "cache-control": `${YEAR}, immutable`,
    "content-length": String(r.body.length),
  });
  expect(r.headers["content-type"]).toStartWith("text/javascript");
  expect(r.body.length).toBeLessThan(script.length / 10);
  expect(gunzipSync(r.body).toString()).toBe(script);

  const plain = await get("/assets/main-abc12345.js");
  expect(plain.headers["content-encoding"]).toBeUndefined();
  expect(plain.headers.vary).toBe("Accept-Encoding");
  expect(plain.body.toString()).toBe(script);
});

test("republished files are revalidated, never kept", async () => {
  const first = await get("/plugins/git.js?v=1", gzip);
  expect(first.headers["cache-control"]).toBe("no-cache");
  const same = await get("/plugins/git.js", { "if-none-match": first.headers.etag! });
  expect([same.status, same.body.length]).toEqual([304, 0]);

  await writeFile(path.join(root, "dist", "plugins", "git.js"), "export default 'changed';\n");
  const changed = await get("/plugins/git.js", { "if-none-match": first.headers.etag! });
  expect([changed.status, changed.body.toString()]).toEqual([200, "export default 'changed';\n"]);
});

test("forwards the backend's encoding unchanged", async () => {
  const r = await get("/gh/owner/repo/tree/main", gzip);
  expect(r.headers["content-encoding"]).toBe("gzip");
  expect(gunzipSync(r.body).toString()).toBe(script);
  // A browser that offers no encoding must not get one.
  const plain = await get("/gh/owner/repo/tree/main");
  expect(seen.encoding).toBe("identity");
  expect(plain.headers["content-encoding"]).toBeUndefined();
  expect(plain.body.toString()).toBe(script);
});

test("compresses VS Code's static files for remote browsers and reuses the result", async () => {
  const url = "/_vscode/stable-1/static/out/large.js";
  const first = await get(url, remote);
  expect(first.headers).toMatchObject({ "content-encoding": "gzip", vary: "Accept-Encoding", "cache-control": YEAR });
  expect(first.headers["content-length"]).toBeUndefined();
  expect(gunzipSync(first.body).toString() === large).toBe(true);
  expect(await cached()).toHaveLength(1);

  const second = await get(url, remote);
  expect(second.headers).toMatchObject({ "content-encoding": "gzip", "content-length": String(first.body.length) });
  expect(second.body.equals(first.body)).toBe(true);

  await get("/_vscode/stable-2/static/out/large.js", remote);
  expect(await cached()).toHaveLength(2); // another version is another file
});

test("passes other VS Code responses through", async () => {
  const before = await cached();
  const file = "/_vscode/stable-1/static/app.js";
  const cases: [string, Record<string, string>, string?][] = [
    [file, gzip], // this machine
    [file, { host: remote.host }],
    [file, { ...remote, range: "bytes=0-9" }],
    [file, remote, "HEAD"],
    [file, { ...remote, "if-none-match": '"x"' }],
    ["/_vscode/stable-1/static/missing.js", remote],
    ["/_vscode/stable-1/static/private.js", remote],
    ["/_vscode/stable-1/app.js", remote],
  ];
  const got: number[] = [];
  for (const [url, headers, method] of cases) {
    const r = await get(url, headers, method);
    expect(r.headers["content-encoding"]).toBeUndefined();
    if (r.status === 200 && method !== "HEAD") expect(r.body.toString()).toBe(script);
    got.push(r.status);
  }
  expect(got).toEqual([200, 200, 200, 200, 304, 404, 200, 200]);
  expect(await cached()).toEqual(before);
});

test("does not keep a file whose download broke off or was abandoned", async () => {
  const before = await cached();
  const broken = await get("/_vscode/stable-1/static/broken.js", remote).then((r) => gunzipSync(r.body)).catch((e) => e);
  expect(broken).toBeInstanceOf(Error);
  await new Promise<void>((resolve) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/_vscode/stable-3/static/large.js", headers: remote }, (res) => {
      res.once("data", () => { req.destroy(); resolve(); });
      res.on("error", () => {});
    });
    req.on("error", () => {});
  });
  for (let i = 0; i < 100 && (await cached()).some((n) => n.endsWith(".tmp")); i++) await Bun.sleep(20);
  expect((await cached()).sort()).toEqual(before.sort());
});

test("bounds the cache, dropping the least recently used file", async () => {
  const dir = path.join(root, "small-cache");
  const compress = vscodeStaticCompressor(dir, 25_000);
  const fetchOnce = async (name: string) => {
    const req = new Request(`http://machine.example.ts.net/_vscode/v1/static/${name}`, { headers: gzip });
    const body = Buffer.alloc(7_500, name).toString() + randomBytes(5_000).toString("hex");
    const res = await compress(req, new Response(body, { headers: { "Content-Type": "text/css", "Cache-Control": YEAR, "Content-Length": String(body.length), ETag: name } }));
    const out = await res!.bytes();
    await Bun.sleep(15);
    return out.length;
  };
  const size = await fetchOnce("a");
  const [a] = await readdir(dir);
  const fits = Math.floor(25_000 / size);
  expect(fits).toBeGreaterThanOrEqual(3);
  await fetchOnce("b");
  const b = (await readdir(dir)).find((n) => n !== a)!;
  for (const name of "cdefgh".slice(0, fits - 2)) await fetchOnce(name);
  await fetchOnce("a"); // now the most recently used
  await fetchOnce("z");
  const left = await readdir(dir);
  expect(left).toHaveLength(fits);
  expect([left.includes(a), left.includes(b)]).toEqual([true, false]);
});
