# webcode

Open a GitHub repository in local browser VS Code or a web terminal:

```text
https://webcode.localhost/gh/<owner>/<repo>/tree/<branch>
https://webcode.localhost/gh/<owner>/<repo>/tree/<branch>?ui=wtx
```

webcode provisions the matching checkout under
`~/ws/<owner>/<repo>/tree/<branch>`, then opens it in VS Code Web. Existing
worktrees are fetched and only fast-forwarded when clean. Missing worktrees are
cloned with submodules and their dependencies are installed automatically.
When another branch of the repository is already checked out, its Git objects
are copied into the new clone instead of being downloaded again.
Populated folders without Git metadata offer “Back up and provision again”.
Recovery moves the original folder into a unique sibling backup directory, then
clones a fresh checkout. The backup is retained even if cloning fails.

Everything shares one HTTPS origin through
[portless](https://github.com/vercel-labs/portless). Vite serves the shell and
proxies VS Code Web and [wtx](https://github.com/snomiao/wtx), including their
WebSockets.

## Requirements

- [Bun](https://bun.sh/)
- [portless](https://github.com/vercel-labs/portless)
- VS Code's `code` CLI on `PATH`

## Run

```sh
git clone --recurse-submodules https://github.com/snomiao/webcode
cd webcode
bun install
bun run start
```

On first use, portless creates and trusts a local CA. The app is then available
at `https://webcode.localhost`.

`start` builds the shell once and serves `dist/` from a front door that also
proxies VS Code and the terminal, so editing this checkout never reloads open
tabs. When working on webcode itself, run `bun run dev` (`bun --hot dev-server.ts`, Bun HMR on :4391):
it writes `.dev-server.json`, and the front door transparently serves the dev
server on the same URL until it stops (add `?prod=1` to force the built
bundle). Nothing else restarts.

The front door sends the bundle precompressed with long-lived caching. For
browsers on other machines it also gzips VS Code's large static files, keeping
up to 256 MB of results in `node_modules/.cache/webcode-vscode-static`.

To use the shell directly without portless: `PORT=3001 bun start.ts`.

## Run at boot and CLI

`bun link` puts a `webcode` command on your PATH:

```sh
webcode service install     # register it to run at boot, start it, print the URLs
webcode service start       # start it; waits until it answers, then prints the URLs
webcode service status      # service state + live local / portless / Tailscale URLs
webcode service stop        # stop it, including vite, VS Code and the terminals
webcode service restart
webcode service logs        # follow the service log
webcode service uninstall
webcode share               # publish the running instance on your tailnet, print the link
webcode share off           # remove that tailnet route
```

(`webcode serve …` is an alias, and the service subcommands also work bare:
`webcode status`, `webcode start`, ….) `share` mounts the live shell with
`tailscale serve` at its base path (tailnet-only; it refuses while Funnel is
on, since the route would then be public). `install` runs `start.ts` on a fixed port
(4390) with `WEBCODE_BASE_PATH=/webcode` and `TAILSCALE_SERVE=1`; override with
`--port <n>`, `--terminal-ws-port <n>`, `--base <path>` or `--no-tailscale`.
Logs go to `.logs/webcode.log`. `status` reads URLs from what's actually
running, so it also works for a manual `bun run dev`.

The service is platform-specific (adapters in `service/`):

- **Linux** (`service/systemd.ts`): a systemd *user* unit,
  `~/.config/systemd/user/webcode.service`, so it runs as you and start/stop
  need no sudo. `install` enables lingering so it starts at boot without a
  login (if that needs root: `sudo loginctl enable-linger $USER`), and
  captures your current `PATH` so `bun` and the `code` CLI resolve. For the
  Tailscale route, make yourself operator once:
  `sudo tailscale set --operator=$USER`. `KillMode=control-group` makes
  `stop` end the whole tree; `Restart=always` brings it back after a crash.
- **Windows** (`service/windows.ts`): a scheduled task at boot, as you (S4U
  logon, so no stored password, one UAC click to install), via `serve.ps1`
  behind a static `portless alias`. The launcher sits in a kill-on-close job
  object, so `stop` ends the whole tree. The task doesn't start the portless
  proxy, because a proxy in the task's session would drop your desktop apps'
  routes; `webcode.localhost` works whenever your desktop's portless proxy
  runs, and the Tailscale URL needs no proxy.
  For Codex's Session 0 sandbox startup issue, see the opt-in
  [service desktop repair](docs/windows-codex-sandbox.md).
- **macOS** (`service/oxmgr.ts`): an [oxmgr](https://github.com/Vladimir-Urik/OxMgr)
  process named `webcode` (`bun add -g oxmgr`), restarted on exit and on a
  failing health check. oxmgr's daemon itself comes back at login via its
  LaunchAgent (`oxmgr service install`; `install` warns if it's missing).
  Logs are oxmgr's, under `~/Library/Application Support/oxmgr/logs/`.

## Terminal status plugins

Edit a TypeScript plugin such as `plugins/git.ts`, run `bun run plugins` from the Webcode
checkout, then click **Reload status plugins** in one terminal status bar.
Open tabs on the same origin and mount reload their plugins together.
This leaves terminal sessions running. Tabs opened before plugin support
need one page refresh. Changes to the server's Git data require a gateway
restart.

List compiled filenames such as `git.js` in `plugins/status.json`. Both the full
build and plugin-only publish compile the matching TypeScript sources.
Use the `StatusContext` type from `status-plugins.tsx`.
Each default export receives `{ git, rel }` and returns a detached HTMLElement
or null. Git can be undefined before the first snapshot. Webcode replaces
the elements on each update. Keep renderers synchronous and free of global
listeners, timers and network requests. Plugins run with the page's privileges.

The Git plugin shows the first changed submodule, or the first configured
one when all are clean. Hover over its path for the full list. An asterisk
indicates a tracked change. Untracked files are excluded. Submodule status
comes from the parent Git read, with no additional watchers.

## URL and provisioning

The canonical path is:

```text
/gh/<owner>/<repo>/tree/<branch>
```

Old `/github.com/...` and `/webcode/github.com/...` links redirect to `/gh/...`,
preserving the branch and query parameters. The legacy
`/<owner>/<repo>/tree/<branch>` shape also redirects, including beneath `/webcode`.
Branch names may contain
slashes. The configured base remains the internal asset/API mount.

The provisioning API is:

```text
GET  /api/repo/<owner>/<repo>/tree/<branch>
POST /api/repo/<owner>/<repo>/tree/<branch>?create=1
```

Local changes are never overwritten. An existing checkout is pulled only when
it is clean, has an upstream, is behind, and is not ahead; otherwise webcode
fetches and leaves integration to you.

By default (`?ui=both`) the page shows a PTY-backed web terminal on the left
and VS Code on the right, split by a draggable divider (double-click resets it;
the position is remembered per browser). Use `?ui=vscode` for VS Code only or
`?ui=wtx` for the terminal only.

## Tailscale prefix

Start Webcode with a matching base path and allow only your machine’s hostname:

```sh
export WEBCODE_BASE_PATH=/webcode
export __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS="$(tailscale status --json | bun -e 'console.log((await Bun.stdin.json()).Self.DNSName.replace(/\.$/, ""))')"
PORT=3001 bun start.ts
```

In another terminal, add the private route without replacing other apps:

```sh
tailscale serve --bg --https=443 --set-path=/webcode http://127.0.0.1:3001/webcode
tailscale serve --bg --https=443 --set-path=/gh http://127.0.0.1:3001/webcode/gh
```

Open `https://<machine>.<tailnet>.ts.net/gh/<owner>/<repo>/tree/<branch>`,
optionally followed by `?ui=wtx`. Keep the `/webcode` mount for assets, APIs,
and existing links. Each proxy target restores the prefix stripped by Serve.
`WEBCODE_BASE_PATH` defaults to `/` for local use. The Serve route persists;
keep the Webcode process running separately.

Alternatively, set `TAILSCALE_SERVE=1`: `start.ts` then allows the machine's
tailnet hostname, registers both routes on every launch, and removes them on
shutdown. Existing installations can add the short alias with `webcode share`.
