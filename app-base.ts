/// <reference types="vite/client" />

/** Absolute app path, including the configured mount prefix. */
export function appPath(path = ""): string {
  return process.env.BUN_PUBLIC_BASE_URL! + path.replace(/^\/+/, "");
}

export function appRelativePath(pathname: string): string {
  const base = process.env.BUN_PUBLIC_BASE_URL!;
  return pathname.startsWith(base) ? pathname.slice(base.length) : pathname.replace(/^\/+/, "");
}
