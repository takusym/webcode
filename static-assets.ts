/**
 * Compression and caching for the static files the front door sends.
 *
 *  - dist/assets/* have content-hashed names: a `.gz` sibling is written at
 *    build time (vite.config.ts) and browsers may keep them forever.
 *  - every other dist file (HTML, plugins, status.json) can be republished
 *    under the same name while we run, so browsers must revalidate it.
 *  - VS Code's versioned static files (its workbench.js alone is ~26 MB) come
 *    uncompressed from its server. They are gzipped while they stream, off the
 *    event loop, and kept in a bounded on-disk cache.
 */

import { createHash, randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { mkdir, open, readFile, readdir, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { createGzip, gzip } from "node:zlib";

const gzipP = promisify(gzip);

const COMPRESSIBLE = /^(?:text\/|image\/svg\+xml|font\/(?:ttf|otf)|application\/(?:x-)?(?:javascript|json|wasm|font-ttf|font-sfnt|manifest\+json))/i;
// Fast enough to keep ahead of a remote link; higher levels gain only a few percent.
const STREAM_LEVEL = 4;
const CACHE_LIMIT_BYTES = 256 * 1024 * 1024;

/** Does this Accept-Encoding header allow gzip? (`gzip;q=0` forbids it.) */
export function acceptsGzip(header: string | null): boolean {
  let wildcard = false;
  for (const part of (header ?? "").toLowerCase().split(",")) {
    const [name, ...params] = part.split(";").map((s) => s.trim());
    const q = params.find((s) => s.startsWith("q="));
    const allowed = !q || Number(q.slice(2)) > 0;
    if (name === "gzip" || name === "x-gzip") return allowed;
    if (name === "*") wildcard = allowed;
  }
  return wildcard;
}

/** Write a `.gz` sibling for every compressible file in `<dist>/assets`. */
export async function precompressAssets(dist: string): Promise<void> {
  const dir = path.join(dist, "assets");
  const names = await readdir(dir).catch(() => [] as string[]);
  await Promise.all(names.filter((n) => /\.(?:js|css|svg|json|wasm|ttf)$/.test(n)).map(async (name) => {
    const raw = await readFile(path.join(dir, name));
    const gz = await gzipP(raw, { level: 9 });
    if (gz.length < raw.length) await writeFile(path.join(dir, `${name}.gz`), gz);
  }));
}

/** Serve a file from dist/. `rel` is its path below dist, with a leading slash. */
export function serveDistFile(req: Request, file: string, rel: string): Response {
  const body = Bun.file(file);
  if (rel.startsWith("/assets/")) {
    const headers: Record<string, string> = { "Cache-Control": "public, max-age=31536000, immutable" };
    if (existsSync(`${file}.gz`)) {
      headers.Vary = "Accept-Encoding";
      // Byte ranges refer to the uncompressed file.
      if (acceptsGzip(req.headers.get("accept-encoding")) && !req.headers.has("range")) {
        return new Response(Bun.file(`${file}.gz`), {
          headers: { ...headers, "Content-Encoding": "gzip", "Content-Type": body.type },
        });
      }
    }
    return new Response(body, { headers });
  }
  const { size, mtimeMs } = statSync(file);
  const etag = `W/"${size.toString(36)}-${Math.trunc(mtimeMs).toString(36)}"`;
  const headers = { "Cache-Control": "no-cache", ETag: etag };
  const known = (req.headers.get("if-none-match") ?? "").split(",").map((s) => s.trim());
  if (known.includes(etag) && (req.method === "GET" || req.method === "HEAD")) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(body, { headers });
}

const isLoopback = (host: string) => /^(?:localhost|.+\.localhost|127(?:\.\d+){3}|\[::1\])$/.test(host);

/**
 * Gzip VS Code's long-lived static responses for remote browsers. Returns a
 * function that maps an upstream response to the compressed one, or null when
 * it must pass through untouched: other URLs, ranges, HEAD, 304, errors,
 * already encoded or short-lived responses, and browsers on this machine,
 * where compressing costs more time than it saves.
 */
export function vscodeStaticCompressor(cacheDir: string, limitBytes = CACHE_LIMIT_BYTES) {
  return async (req: Request, res: Response): Promise<Response | null> => {
    const url = new URL(req.url);
    if (req.method !== "GET" || res.status !== 200 || !res.body) return null;
    if (!/\/_vscode\/(?:.+\/)?static\//.test(url.pathname) || isLoopback(url.hostname)) return null;
    if (req.headers.has("range") || res.headers.has("content-encoding")) return null;
    if (!COMPRESSIBLE.test(res.headers.get("content-type") ?? "")) return null;
    // Only versioned files: VS Code marks those cacheable for a year.
    const cacheControl = res.headers.get("cache-control") ?? "";
    if (/no-store|no-cache|private/i.test(cacheControl)) return null;
    if (Number(/max-age=(\d+)/i.exec(cacheControl)?.[1] ?? 0) < 86_400) return null;

    const headers = new Headers(res.headers);
    headers.append("Vary", "Accept-Encoding");
    if (!acceptsGzip(req.headers.get("accept-encoding"))) {
      return new Response(res.body, { headers });
    }
    const length = headers.get("content-length");
    headers.delete("content-length");
    headers.delete("transfer-encoding");
    headers.delete("accept-ranges");
    headers.set("Content-Encoding", "gzip");
    // The bytes differ from upstream's, so a strong validator would be wrong.
    const etag = headers.get("etag");
    if (etag && !etag.startsWith("W/")) headers.set("ETag", `W/${etag}`);

    const key = [url.pathname + url.search, etag, headers.get("last-modified"), length].join("\n");
    const file = path.join(cacheDir, `${createHash("sha256").update(key).digest("hex")}.gz`);
    if (existsSync(file)) {
      void res.body.cancel().catch(() => {});
      const now = new Date();
      void utimes(file, now, now).catch(() => {}); // mark as recently used
      return new Response(Bun.file(file), { headers });
    }
    const chunks = gzipInto(res.body, file, length === null ? null : Number(length), limitBytes);
    return new Response(new ReadableStream<Uint8Array>({
      async pull(ctrl) {
        const { value, done } = await chunks.next();
        if (done) ctrl.close();
        else ctrl.enqueue(value);
      },
      cancel: () => void chunks.return().catch(() => {}),
    }), { headers });
  };
}

/** Yield `body` gzipped, and keep a copy at `file` once it is complete. */
async function* gzipInto(
  body: ReadableStream<Uint8Array>,
  file: string,
  length: number | null,
  limitBytes: number,
): AsyncGenerator<Uint8Array, void, void> {
  const tmp = `${file}.${randomUUID()}.tmp`;
  // The cache is optional: a full or read-only disk must not break the response.
  let copy = await mkdir(path.dirname(file), { recursive: true }).then(() => open(tmp, "w")).catch(() => null);
  const gz = createGzip({ level: STREAM_LEVEL }); // compresses on the thread pool
  const source = Readable.fromWeb(body as any);
  let read = 0;
  source.on("data", (chunk: Uint8Array) => (read += chunk.byteLength));
  source.pause();
  const piped = pipeline(source, gz);
  piped.catch(() => {}); // reported through `gz`
  let complete = false;
  try {
    for await (const chunk of gz) {
      if (copy) {
        try {
          await copy.write(chunk);
        } catch {
          await copy.close().catch(() => {});
          copy = null;
        }
      }
      yield chunk;
    }
    await piped;
    complete = length === null || read === length;
  } finally {
    source.destroy();
    gz.destroy();
    await copy?.close().catch(() => {});
    if (copy && complete) {
      await rename(tmp, file).then(() => prune(path.dirname(file), limitBytes)).catch(() => {});
    }
    await rm(tmp, { force: true }).catch(() => {});
  }
}

/** Drop the least recently used files until the cache fits `limitBytes`. */
async function prune(dir: string, limitBytes: number): Promise<void> {
  const files = await Promise.all((await readdir(dir)).filter((n) => n.endsWith(".gz")).map(async (name) => {
    const { size, mtimeMs } = await stat(path.join(dir, name));
    return { name, size, mtimeMs };
  }));
  let total = files.reduce((sum, f) => sum + f.size, 0);
  for (const f of files.sort((a, b) => a.mtimeMs - b.mtimeMs)) {
    if (total <= limitBytes) break;
    await rm(path.join(dir, f.name), { force: true });
    total -= f.size;
  }
}
