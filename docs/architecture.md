# Agentium Architecture Specification

## 1. Design Principles

Agentium is built around five foundational decisions derived from diagnosing desktop-coupled agent browser failures:

1. **Process Decoupling**: The browser is an independent Chromium daemon managed via OS process lifecycle + standard CDP/WebSocket, never coupled to a desktop Electron/CEF UI or private Mojo IPC.
2. **Zero Prompt Deadlocks**: Native permission prompts are suppressed at Chromium startup (`--deny-permission-prompts`) and resolved declaratively via CDP `Browser.grantPermissions` / `Browser.setPermission`.
3. **Semantic Compression over Raw DOM**: Agents observe pages through a pruned accessibility tree indexed by short `@ref` handles (`@e1`, `@e2`, ...), minimizing token burn while mapping directly to CDP `backendDOMNodeId`.
4. **Strict Multi-Task State Isolation**: Base login profiles act as immutable templates; every task acquires an isolated `BrowserContext` seeded only with authorized state and disposed cleanly on completion.
5. **Minimal, Structured Human Intervention**: Routine popups are absorbed autonomously; only true human verification gates (`captcha`, `2fa`, `manual_login`) suspend the task and yield a remote takeover ticket.

---

## 2. Standalone Chromium Daemon & CDP/WebSocket Plane

```text
+-------------------+        CDP / WebSocket         +-----------------------------+
|  Agent / Orchestr | <============================> |   Agentium Runtime Core     |
|  (CLI / SDK / MCP)|     JSON-RPC + Events          |  - PermissionPolicyEngine   |
+-------------------+                                |  - AccessibilitySnapshotter |
                                                     |  - ContextIsolationManager  |
                                                     |  - TakeoverProtocol         |
                                                     +--------------+--------------+
                                                                    |
                                                     Standard CDP (ws://127.0.0.1)
                                                                    |
                                                     +--------------v--------------+
                                                     |  Standalone Chromium Daemon |
                                                     |  (--deny-permission-prompts)|
                                                     +-----------------------------+
```

- **No Desktop Shell Lock-in**: Runs cleanly in headless Linux containers, macOS worker nodes, or remote servers.
- **Latest Upstream Chrome / Chrome for Testing Baseline**: Targets the latest Stable **Google Chrome / Chrome for Testing (CfT)** channel (`last-known-good-versions-with-downloads.json`, milestone `>= 130`) and standard upstream CDP. Agentium deliberately avoids maintaining or compiling legacy/custom-forked Chromium binaries.
- **Standard CDP Transport**: Uses `Target`, `Browser`, `Page`, `Accessibility`, `Storage`, `DOM`, and `Input` CDP domains directly over WebSocket.
- **Deterministic Flag Baseline**: Startup arguments enforce modern upstream Chromium daemon behavior (`--headless=new`, `--deny-permission-prompts`, `--no-first-run`, `--no-default-browser-check`, `--disable-background-timer-throttling`).

---

## 3. Automated Native Permission Matrix

Chromium permission UI bubbles (`Allow notifications?`, `Know your location?`) are fatal to unattended agents when left to default prompts.

### Two-Layer Defense

1. **Hard Process Floor**: Every daemon instance launches with `--deny-permission-prompts`, guaranteeing no native permission dialog can ever block navigation or input.
2. **Declarative Policy Matrix (`PermissionPolicyEngine`)**:
   - Evaluates `(origin, permissionName)` against ordered rules:
     1. Exact origin override (e.g., `https://maps.example.com` -> `geolocation: granted`).
     2. Wildcard / scheme policy (e.g., `https://*.internal.local` -> `clipboardReadWrite: granted`).
     3. Global baseline defaults (e.g., `notifications: denied`, `geolocation: denied`, `midi: denied`).
   - Compiles rules directly into CDP commands:
     - `Browser.grantPermissions` for allowlisted origins within a specific `browserContextId`.
     - `Browser.setPermission` for fine-grained `granted` / `denied` / `prompt` descriptors across origins.

---

## 4. Accessibility Tree `@ref` Snapshots & CDP Anti-Detection

### `@ref` Semantic Snapshot (`AccessibilitySnapshotBuilder`)

Raw HTML trees contain excessive CSS/layout wrappers (`<div>`, `<span>`, SVG paths). Agentium transforms CDP `Accessibility.getFullAXTree` output into a compact semantic representation:

- **Noise Pruning**: Drops ignored/hidden nodes, `InlineTextBox`, and unlabelled structural `generic`/`none` containers while hoisting meaningful children.
- **Deterministic `@ref` Assignment**: Assigns sequential `@e1`, `@e2`, ... identifiers to actionable or semantically significant nodes, storing a bidirectional lookup table to `backendDOMNodeId` and `axNodeId`.
- **High-SNR Prompt Format**:
  ```text
  @e1 [textbox "Email"] value="user@example.com" (focused)
  @e2 [button "Sign in"]
  @e3 [link "Forgot password?"]
  ```

### CDP Anti-Detection (`CdpStealthGuard`)

- Applies coherent CDP initialization scripts (`Page.addScriptToEvaluateOnNewDocument`) and launch argument hygiene (`--disable-blink-features=AutomationControlled`).
- Masks `navigator.webdriver`, normalizes `navigator.languages`, plugin/mimeType shapes, and WebGL/Permissions query consistency without breaking legitimate site scripts.

---

## 5. Base Profile Templates & Isolated Task Contexts

To eliminate account mix-ups ("串号") and destructive cookie clearing across concurrent tasks:

```text
[ Base Profile Template: "github-bot" ]  (Read-only / versioned snapshot)
          |
          +---> clone/seed into Task A --> BrowserContext (ctx_task_a)
          |                                   (isolated cookies, storage, cache)
          |
          +---> clone/seed into Task B --> BrowserContext (ctx_task_b)
                                              (isolated cookies, storage, cache)
```

- **Template Registry (`ProfileTemplateRegistry`)**: Stores named, versioned base auth templates (cookies, origin storage seeds, default permission profile).
- **Per-Task `BrowserContext` (`ContextIsolationManager`)**:
  - Every task gets an explicit `taskId` <-> `browserContextId` lease.
  - Seeded state is copied into the isolated context; mutations during the task never write back to the template unless explicitly committed via a separate promotion step.
  - Disposing a task context clears only that task's `browserContextId`, leaving the base login template and sibling tasks untouched.
- **macOS Profile Discovery & Safe Cookie Decryption (`profile-store.ts` & `cookie-import.ts`)**:
  - Discovers local Chrome and EGO Lite (`Citro Labs/ego lite`) profiles with extension manifests and emits actionable macOS Full Disk Access (`EPERM`/`EACCES`) guidance when TCC blocks `Google/Chrome`.
  - Decrypts source Chromium `Cookies` SQLite databases using the browser's macOS Keychain Safe Storage secret (`security find-generic-password`, `PBKDF2-SHA1` + `AES-128-CBC`, stripping Chrome 130+ `SHA-256(host_key)` prefixes) and injects via CDP `Network.setCookies` / `Storage.setCookies` (never logging secrets or plaintext cookies).

---

## 6. Unpacked Extensions & Automation Boundaries

Branded Google Chrome (137+) ignores `--load-extension` and rejects foreign `Secure Preferences` MAC signatures when copying extensions across browsers. Agentium solves this via standard CDP:

- **Unpacked Loading (`ExtensionManager`)**: Uses CDP `Extensions.loadUnpacked({ path, enableInIncognito: true })` and `Extensions.uninstall`, supporting both explicit `--extension <dir>` lists and best-effort mounting of `<profileDir>/Extensions/<id>/<version>` directories with per-extension failure isolation.
- **Direct Extension UI Automation (`TaskSession.openExtensionPage`)**: Opens `chrome-extension://<id>/<page>` (such as `popup.html` or `options.html`) via `Target.createTarget` + `Target.activateTarget`, allowing standard `@ref` `snapshot()` / `click()` / `fill()` control. Content scripts injected into host pages are similarly addressable via `@ref`.
- **Known Boundary**: CDP cannot click native Chrome toolbar icons outside the viewport; automation targets extension pages directly by URL (`chrome-extension://<id>/<page>`) or via host-page content script DOM.

---

## 7. Targeted Async Takeover Protocol

Human intervention is expensive and should never fire on ordinary popups or permission prompts.

- **Challenge Classification (`ChallengeDetector`)**:
  - Distinguishes **non-blocking noise** (cookie consent banners, permission prompts already handled by `PermissionPolicyEngine`) from **hard verification gates**:
    - `captcha` (reCAPTCHA, hCaptcha, Cloudflare Turnstile, Arkose)
    - `2fa` (TOTP, SMS OTP, WebAuthn/Passkey, hardware key)
    - `manual_login` (SSO/QR gate when no credential seed exists)
- **Async Suspend & Remote Takeover (`TakeoverCoordinator`)**:
  - Transitions task lease state: `running` -> `awaiting_human` -> `resumed` | `expired` | `cancelled`.
  - Emits a structured `TakeoverTicket` containing `ticketId`, `taskId`, `browserContextId`, `targetId`, `gateType`, `detectedSignals`, and `takeoverEndpoint` (CDP screencast / remote viewer URL).
  - Keeps the isolated `BrowserContext` alive while suspended, allowing an external operator or UI to complete the challenge and invoke `resolveTicket()` so the agent continues from the authenticated state.
