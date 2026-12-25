import { copyFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url));

export async function publishPlugins(dist = path.join(root, "dist")) {
  const manifest = path.join(root, "plugins/status.json");
  const files: string[] = JSON.parse(await readFile(manifest, "utf8"));
  const outDir = path.join(dist, "plugins");
  await mkdir(outDir, { recursive: true });
  for (const file of files) {
    if (!/^[a-z0-9_-]+\.js$/i.test(file)) throw new Error("Invalid plugin filename");
    const entry = path.join(root, "plugins", file.replace(/\.js$/i, ".ts"));
    await build({
      configFile: false,
      envFile: false,
      publicDir: false,
      build: {
        outDir,
        emptyOutDir: false,
        lib: { entry, formats: ["es"], fileName: () => file },
      },
    });
  }
  await copyFile(manifest, path.join(outDir, "status.json"));
}

if (import.meta.main) await publishPlugins();
