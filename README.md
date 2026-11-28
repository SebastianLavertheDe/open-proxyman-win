# OpenProxyman

**English** | [简体中文](README.zh-CN.md)

An open-source, Proxyman-style HTTP/HTTPS debugging proxy for Windows, built with Electron, React, and a Node.js proxy engine.

All features are free to use, with no paywalls, subscriptions, trial periods, or license activation.

![platform](https://img.shields.io/badge/platform-Windows%2010%2B-blue)
![license](https://img.shields.io/badge/license-MIT-green)

## Features

- HTTP/1.x proxying with absolute request URIs and CONNECT tunnels.
- HTTPS interception with a local root CA, SNI detection, and dynamically issued host certificates. SSL Proxying rules control decryption; unmatched tunnels pass through.
- WebSocket interception and frame inspection for `ws://` requests and `wss://` upgrades inside tunnels.
- Map Local, Map Remote, Block/Allow, and No Caching.
- Request/response breakpoints and scripting with `onBeforeRequest` / `onBeforeResponse` hooks.
- DNS Override, Network Conditions (latency, bandwidth limits, and jitter), reverse proxies, and HTTP/HTTPS/SOCKS5 upstream proxies.
- Local process attribution in the Client column.
- System proxy setup and restoration. Root certificates are installed in the current user's Root store through `certutil`, without administrator privileges.
- A configurable traffic table, filter tabs, and Apps / Domains sidebar views.
- Request/response details including headers, query parameters, raw or formatted JSON bodies, and connection logs.
- HAR import/export, session saving/opening, CSV export, response diffs, Compose / Repeat, and Copy as cURL.
- Highlights, comments, pinned requests, and saved requests.

## Build and run

Requirements: Windows 10 or later, Node.js 24 (matching CI), and Python 3.8 or later for the optional loopback tests, which use only the standard library.

```powershell
npm install
npm run dev            # Development mode with Electron and Vite
npm run build          # Production build in out/
npm start              # Run the production build
npm run typecheck      # Check the main/preload and renderer TypeScript projects
npm run dist           # Build NSIS and portable Windows packages in dist/

py Scripts/test_loopback.py --full --proxy http://127.0.0.1:9090
```

## Tests and performance

`npm test` first builds the app through the `pretest` hook, then runs unit tests and the automatically discovered E2E suites.

| Command | Purpose |
| --- | --- |
| `npm run test:unit` | Vitest tests in `tests/unit/`, loading TypeScript source directly. The output reports the current test count. |
| `npm run test:network` | An independent TCP loopback probe followed by the network regression tests. Add `-- --check` to run the probe alone. |
| `npm run test:coverage` | Vitest with V8 coverage reporting. |
| `npm run test:e2e` | Runs all `Scripts/test_*.mjs` suites sequentially through `Scripts/run_all_tests.mjs`, including engine network fixtures and isolated Electron UI checks. No manually started app is required. |
| `npm run test:perf` | Quick performance checks: 1,500-transaction soak with memory checkpoints, 8/4 MiB slow-client backpressure tests, and a 400-request throughput run. |
| `npm run test:perf:ui` | Isolated Electron component regression checks for large JSON limits, Blob URL cleanup, subscriptions, detail fetching/throttling, and mounting 16 rule editors. Uses an isolated profile and leaves the system proxy untouched. |
| `npm run test:perf:full` | Full performance checks: 8,000 transactions, a 50 MiB slow-client test, and 2,000 + 200 requests for throughput. |
| `npm run test:loopback` | Loopback tests through a running app listening on port 9090; see below. |

The E2E runner discovers `Scripts/test_*.mjs` and summarizes assertions and timings. Individual suites can also run directly, for example `node Scripts/test_mitm_ws.mjs`.

For additional CI coverage, combine `npm test` with the quick `npm run test:perf` checks. These performance scripts are **regression checks rather than rigorous benchmarks**. Their limits allow for GC and machine-load variation: soak checks accept adjacent RSS growth below 30% or 150 MiB, whichever is larger; slow-client tests allow peak RSS growth below 250 MiB. Throughput has no default threshold; use `--threshold-min-rps <n>` to enforce one.

### Loopback tests with a running app

`npm run test:loopback` runs the basic suite using `py Scripts/test_loopback.py`. The script starts its own fixture HTTP server, by default at `127.0.0.1:18080`, and sends requests through the proxy.

```powershell
py Scripts/test_loopback.py                    # Five basic proxy tests
py Scripts/test_loopback.py --full             # Basic tests + 20-thread concurrency + direct control
py Scripts/test_loopback.py --concurrency      # Add concurrency tests
py Scripts/test_loopback.py --direct           # Add a direct-connection control
py Scripts/test_loopback.py --fixture-port 18080 --proxy http://127.0.0.1:9090
```

The script exits with code 0 when all tests pass and code 1 if any fail. If it cannot connect to the proxy, it asks you to start the app's listener first.

For an automated smoke run, build the app first, then use an isolated profile in PowerShell to start its listener without taking over the system proxy:

```powershell
$env:OPENPROXYMAN_AUTOSTART = '1'
$env:OPENPROXYMAN_NO_SYSTEM_PROXY = '1'
$profilePath = Join-Path $env:TEMP ('openproxyman-smoke-' + [guid]::NewGuid())
npx electron . --user-data-dir $profilePath
```

## Usage

- To decrypt HTTPS traffic, install and trust the local root CA through **Certificate → Install Certificate**. `certutil` installs it in the current user's Root store without administrator privileges. SSL Proxying enables all domains by default. Existing configurations receive this wildcard setting on their first migration; later manual changes are preserved. Exclusion rules continue to apply.
- The default listener is `127.0.0.1:9090`.
- Local capture and export require no account.
- Starting the listener takes over the system proxy by default; this can be disabled in Settings. Stopping the listener or quitting restores the proxy settings. Browsers and most clients need no manual proxy configuration.
- Plain HTTP requests use absolute URIs. The loopback script above exercises this proxy path.

## Architecture

```text
src/
  main/      # Electron windows, IPC, system proxy, certificates, process lookup, engine host
  engine/    # utilityProcess proxy engine: servers, HTTP relay, MITM, rules, capture storage
  preload/   # Controlled renderer IPC API exposed through contextBridge
  renderer/  # React traffic table, sidebar, filters, details, toolbar, and status bar
  shared/    # Shared Transaction / Rules / EngineStatus types, commands, and events
Scripts/     # Automation bridges, tests, performance checks, and build helpers
```

Data flow: `renderer ↔ preload contextBridge / IPC ↔ main (EngineHost) ↔ utilityProcess MessagePort ↔ engine (ProxyServer)`. The engine sends traffic rows (`engine:rows`), status (`engine:status`), and pending breakpoints to the main process, which forwards them to the renderer. Detail queries, rule updates, and breakpoint actions travel in the opposite direction.

Plain HTTP uses absolute request URIs. For CONNECT, the engine replies with `200 Connection Established` and creates a tunnel. When SSL Proxying rules match, it pauses the client stream, reads SNI from the ClientHello, and intercepts TLS with a dynamically issued certificate. Otherwise, bytes pass through unchanged.

## Known limitations

- WebSocket over HTTP/2 (RFC 8441) is not supported. `ws://` and `wss://` use HTTP/1.1 Upgrade.
- Captured bodies use disk storage by default, with limits of 100,000 transactions, a 256 KiB in-memory preview per direction, and a 4 GiB session body budget. These are configurable. Quota, write, or decompression failures mark bodies as incomplete and prevent partial exports from being presented as complete. Repeats and exports read full captured bodies on demand. Disabling disk storage restores the existing memory budgets.
- HTTP/1 and HTTP/2 share an on-demand buffering policy. Body modification tools allow 32 MiB per request and 128 MiB of aggregate request buffering. Buffered responses and decompression output are limited to 32 MiB; oversized content is rejected explicitly. Ordinary streaming forwarding is not subject to these modification limits.
- Large JSON bodies initially show an unhighlighted 128 KiB preview to limit DOM creation. Full JSON tools can be enabled manually; copying and saving retain the full captured body. Video and multipart image previews release Blob URLs when switched or unmounted.
- Fragmented WebSocket capture uses a 256 KiB message budget. Script rewriting allows up to 16 MiB per frame, reassembled message, or decompression output. Script scopes are released when connections close. Upstream pools are invalidated by configuration changes, idle cleanup, or engine shutdown.
- jq and session JSON/CHLZ conversion run in separate workers with a 10-second timeout. jq limits ranges and output counts and reports failures. Session saves atomically replace the target through a temporary file.
- Engine-side filters such as `body contains` search at most the first 1 MiB of decoded response text.
- Builds are not code-signed; Windows SmartScreen may show a warning on first launch.
- Process attribution uses the local TCP connection table. Very short connections may initially lack attribution, which the engine fills in asynchronously when available.
- Transparent capture is not supported; traffic must be directed through the proxy, normally through system proxy setup.
- General upstream TLS trust retains the existing debugging policy. A separate policy rejects known compromised eMudhra CA keys.
- GUI and CLI support native `.proxymanlogv2` / `.proxymansessionv2` ZIP files and HAR. Bidirectional interoperability with the original Proxyman app still requires verification.
- Chinese UI translations use the Proxyman Chinese locale mapping for major menus, detail tabs, and filters. Some deeper panels still contain English text.

## Third-party notices

The scripting sandbox bundles the following official npm distribution files in `src/engine/scripting-libs/`. The app writes them to `scripting-modules/@libs/` at runtime. Their licenses are listed below.

| Library | Version | License | Distribution file |
| --- | --- | --- | --- |
| pako | 2.1.0 | MIT AND Zlib | `dist/pako.min.js` |
| crypto-js | 4.2.0 | MIT | `crypto-js.js` |
| lodash | 4.17.21 | MIT | `lodash.min.js` |

- pako — Copyright © 2013–2023 [Nodeca](https://github.com/nodeca/pako), MIT; some zlib-derived code uses the Zlib license.
- crypto-js — Copyright © 2009–2013 Jeff Mott; © 2013–2023 Evan Vosberg and contributors ([source](https://github.com/brix/crypto-js)), MIT.
- lodash — Copyright [OpenJS Foundation and other contributors](https://lodash.com/), MIT.

Full license texts are available in the libraries' npm packages.

## Implementation and verification notes

Implementation details and verification status for MCP/headless mode, GraphQL matching, scripting contracts, native files, specialized previews, code generation, terminal setup, and device setup are recorded in [Functional implementation](docs/FUNCTIONAL_IMPLEMENTATION.md) (Chinese). See [Local data and privacy](docs/WORKSPACE_AND_PRIVACY.md) (Chinese) for data handling and retired account features.
