# Agentium

> Agent-native Chromium browser & control runtime with managed permissions, accessibility snapshots, and isolated task contexts.

Agentium is a clean-slate browser runtime designed specifically for AI agents rather than human desktop browsing sessions retrofitted with automation hooks.

## Why Agentium?

Traditional agent browsers (including desktop-coupled wrappers and legacy Playwright/Puppeteer scripts) frequently fail in production due to five structural issues:

1. **Desktop App & Private IPC Coupling** — Tying browser control to a monolithic GUI application or proprietary IPC (such as private Mojo bridges) prevents headless daemon deployment, remote orchestration, and clean process supervision.
2. **Permission Prompt Deadlocks** — Unmanaged browser permission prompts (geolocation, notifications, clipboard, mic/camera) freeze page flows or require brittle UI clicking.
3. **Token-Heavy DOM Dumps & Automation Detection** — Raw HTML/DOM serialization floods agent context windows with layout noise, while naive automation flags expose `navigator.webdriver` and inconsistent fingerprints.
4. **Session Cross-Contamination & Cookie Loss** — Sharing one mutable profile across concurrent tasks causes account mix-ups ("串号") or accidental cookie wipes during cleanup.
5. **Indiscriminate Human Handoff** — Treating routine dialogs like blockers wastes human attention, while lacking a clean suspend/resume protocol when genuine CAPTCHA or 2FA gates appear.

## Core Architecture

Agentium solves these at the runtime boundary:

- **Standalone Chromium Daemon + Standard CDP/WebSocket**: Launches and supervises upstream **latest Stable Chrome / Chrome for Testing** as an independent OS daemon communicating strictly over standard Chrome DevTools Protocol (CDP) WebSockets—no desktop shell lock-in, no private Mojo IPC, and **no legacy or custom-patched Chromium source fork**.
- **Automated Native Permission Matrix**: Boots Chromium with `--deny-permission-prompts` as a hard safety floor, then enforces origin-scoped policies deterministically via CDP `Browser.grantPermissions` and `Browser.setPermission`.
- **Accessibility Tree `@ref` Snapshots + CDP Anti-Detection**: Compresses CDP `Accessibility.getFullAXTree` into deterministic, high-signal `@e1` / `@e2` interactive snapshots with minimal token overhead, paired with coherent CDP-level stealth masking.
- **Base Profile Templates + Isolated Task Contexts**: Separates read-only/versioned auth templates from ephemeral per-task `BrowserContext` instances (`Target.createBrowserContext`), preventing cross-task session leakage and accidental profile corruption.
- **Targeted Async Takeover Protocol**: Suspends execution and emits a remote takeover ticket **only** for genuine human gates (`captcha`, `2fa`, `manual_login`), preserving the live isolated context until resumed or cancelled.

See [docs/architecture.md](./docs/architecture.md) for the full design specification.

## Project Layout

```text
Agentium/
├── docs/
│   └── architecture.md        # Detailed runtime architecture & protocol design
├── src/
│   ├── index.ts               # Public runtime & SDK exports
│   ├── cli.ts                 # `agentium` CLI entrypoint
│   ├── cdp/
│   │   └── client.ts          # Multiplexed CDP over WebSocket client (zero external deps)
│   ├── daemon/
│   │   ├── types.ts           # Chrome / Chrome for Testing launch plan & CDP types
│   │   └── daemon.ts          # Persistent Chrome daemon & connection pool
│   ├── runtime/
│   │   ├── agentium.ts        # AgentiumRuntime & TaskSession orchestrator
│   │   └── page.ts            # EGO-parity AgentiumPage (AX @ref, files, mouse/kbd, eval)
│   ├── permissions/
│   │   └── policy.ts          # --deny-permission-prompts baseline + CDP permission matrix
│   ├── snapshot/
│   │   └── ax-snapshot.ts     # Accessibility tree @ref compiler & iframe subtree resolver
│   ├── stealth/
│   │   └── cdp-stealth.ts     # CDP anti-detection profile (no Runtime.enable on main world)
│   ├── context/
│   │   ├── isolation.ts       # Base templates, per-task BrowserContext & isolated downloads
│   │   ├── profile-store.ts   # Persistent profiles, EGO/Chrome discovery & EPERM guidance
│   │   └── cookie-import.ts   # macOS Keychain Cookie decryptor & CDP injection
│   ├── extensions/
│   │   └── manager.ts         # Unpacked CDP extension loader (Extensions.loadUnpacked)
│   └── takeover/
│       └── protocol.ts        # CAPTCHA / 2FA detection & async suspend/resume state machine
└── tests/
    ├── cookie-import.test.ts  # macOS Safe Storage & Chrome 130+ cookie decryption tests
    ├── e2e-chrome.test.ts     # Real local Chrome E2E suite & latency benchmark
    ├── isolation.test.ts
    ├── permissions.test.ts
    ├── profile-store.test.ts
    ├── snapshot.test.ts
    └── takeover.test.ts
```

## Quick Start

```bash
npm install
npm run typecheck
npm test

# Start persistent daemon & drive pages via CLI
node dist/src/cli.js daemon start --extension /path/to/unpacked-ext
node dist/src/cli.js open https://example.com
node dist/src/cli.js snapshot
node dist/src/cli.js ext open <extensionId> popup.html
node dist/src/cli.js daemon stop

# Discover local Chrome / EGO Lite profiles and decrypt macOS cookies on import
node dist/src/cli.js profile discover
node dist/src/cli.js profile import --from ego --name work-ego --decrypt-cookies
```

## Status

**v0.2 implemented and verified end-to-end against local Google Chrome** (`npm test`: 7 suites / 15 tests passing), adding:
- macOS Safe Storage Keychain cookie decryption (`PBKDF2-SHA1` + `AES-128-CBC` + Chrome 130+ host-hash prefix support) and CDP `Network.setCookies` / `Storage.setCookies` injection (never logging secrets or plaintext cookie values).
- `Citro Labs/ego lite` discovery, extension inventory scanning, and actionable `EPERM`/`EACCES` Full Disk Access guidance.
- Unpacked extension loading via CDP `Extensions.loadUnpacked` (with `enableInIncognito: true`), `TaskSession.openExtensionPage(id, pagePath)` for `chrome-extension://` `@ref` automation, and content script interaction.
- Stale `DevToolsActivePort` cleanup across consecutive daemon restarts on the same `userDataDir`.

### Roadmap: Remote Takeover & Live Viewport Streaming
- Expose `Page.startScreencast` / WebSocket frame relay on `TakeoverTicket.takeoverEndpoint` so operators can view and interact with suspended `awaiting_human` BrowserContexts from web/mobile UIs (or noVNC when running headful containers).
