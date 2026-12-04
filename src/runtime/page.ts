import { copyFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { WebSocketCdpClient } from "../cdp/client.js";
import {
  AccessibilitySnapshotBuilder,
  type AccessibilitySnapshot,
  type RawAxNode,
  type SnapshotNode
} from "../snapshot/ax-snapshot.js";
import { applyCdpStealth, DEFAULT_STEALTH_PROFILE, type StealthProfile } from "../stealth/cdp-stealth.js";
import { PermissionPolicyEngine } from "../permissions/policy.js";

export interface AgentiumPageOptions {
  cdp: WebSocketCdpClient;
  sessionId: string;
  targetId: string;
  browserContextId: string;
  label: string;
  downloadDir?: string;
  permissionEngine?: PermissionPolicyEngine;
  stealth?: StealthProfile | false;
}

export interface SnapshotOptions {
  scope?: "viewport" | "full_page" | "subtree";
  root?: string;
  includeSemanticText?: boolean;
}

export interface SelectOptionInput {
  value?: string;
  label?: string;
  index?: number;
}

export interface ScreenshotOptions {
  path?: string;
  fullPage?: boolean;
  format?: "png" | "jpeg" | "webp";
}

export interface DownloadResult {
  guid: string;
  url: string;
  suggestedFilename: string;
  filePath: string;
  saveAs(destPath: string): Promise<string>;
}

export interface FileChooserHandle {
  mode: string;
  backendNodeId?: number;
  setFiles(files: string | readonly string[]): Promise<void>;
}

export interface PageFetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  saveAs?: string;
}

export interface PageFetchResult {
  ok: boolean;
  status: number;
  statusText: string;
  url: string;
  headers: Record<string, string>;
  body: string;
}

interface FrameTreeNode {
  frame: { id: string; parentId?: string; url: string };
  childFrames?: FrameTreeNode[];
}

interface ResolvedElement {
  backendDOMNodeId: number;
  objectId: string;
}

/**
 * High-level EGO-parity Page controller built strictly on standard CDP over WebSocket.
 * Never calls `Runtime.enable` on the main world so anti-bot Runtime probes stay blind.
 */
export class AgentiumPage {
  readonly cdp: WebSocketCdpClient;
  readonly sessionId: string;
  readonly targetId: string;
  readonly browserContextId: string;
  readonly label: string;

  private readonly downloadDir: string | undefined;
  private readonly permissionEngine: PermissionPolicyEngine;
  private readonly stealth: StealthProfile | false;
  private readonly snapshotBuilder = new AccessibilitySnapshotBuilder();
  private lastSnapshot: AccessibilitySnapshot | undefined;
  private initialized = false;

  readonly mouse: {
    click: (x: number, y: number, options?: { clickCount?: number; button?: "left" | "right" | "middle" }) => Promise<void>;
    move: (x: number, y: number) => Promise<void>;
    down: (x: number, y: number, button?: "left" | "right" | "middle") => Promise<void>;
    up: (x: number, y: number, button?: "left" | "right" | "middle") => Promise<void>;
    wheel: (deltaX: number, deltaY: number, x?: number, y?: number) => Promise<void>;
  };

  readonly keyboard: {
    down: (key: string) => Promise<void>;
    up: (key: string) => Promise<void>;
    press: (key: string) => Promise<void>;
    type: (text: string) => Promise<void>;
    insertText: (text: string) => Promise<void>;
  };

  constructor(options: AgentiumPageOptions) {
    this.cdp = options.cdp;
    this.sessionId = options.sessionId;
    this.targetId = options.targetId;
    this.browserContextId = options.browserContextId;
    this.label = options.label;
    this.downloadDir = options.downloadDir;
    this.permissionEngine = options.permissionEngine ?? new PermissionPolicyEngine();
    this.stealth = options.stealth === undefined ? DEFAULT_STEALTH_PROFILE : options.stealth;

    this.mouse = {
      click: async (x, y, opts) => {
        const button = opts?.button ?? "left";
        const clickCount = opts?.clickCount ?? 1;
        await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
        for (let i = 1; i <= clickCount; i += 1) {
          await this.send("Input.dispatchMouseEvent", {
            type: "mousePressed",
            x,
            y,
            button,
            clickCount: i
          });
          await this.send("Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x,
            y,
            button,
            clickCount: i
          });
        }
      },
      move: async (x, y) => {
        await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
      },
      down: async (x, y, button = "left") => {
        await this.send("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x,
          y,
          button,
          clickCount: 1
        });
      },
      up: async (x, y, button = "left") => {
        await this.send("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x,
          y,
          button,
          clickCount: 1
        });
      },
      wheel: async (deltaX, deltaY, x = 200, y = 200) => {
        await this.send("Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x,
          y,
          deltaX,
          deltaY
        });
      }
    };

    this.keyboard = {
      down: async (key) => {
        await this.send("Input.dispatchKeyEvent", { type: "keyDown", key });
      },
      up: async (key) => {
        await this.send("Input.dispatchKeyEvent", { type: "keyUp", key });
      },
      press: async (key) => {
        await this.send("Input.dispatchKeyEvent", { type: "keyDown", key });
        await this.send("Input.dispatchKeyEvent", { type: "keyUp", key });
      },
      type: async (text) => {
        for (const ch of text) {
          await this.send("Input.dispatchKeyEvent", { type: "char", text: ch });
        }
      },
      insertText: async (text) => {
        await this.send("Input.insertText", { text });
      }
    };
  }

  async init(): Promise<void> {
    if (this.initialized) {
      return;
    }
    // Enable Page/DOM/Accessibility ONLY — intentionally omit Runtime.enable for stealth.
    await this.send("Page.enable");
    await this.send("DOM.enable");
    await this.send("Accessibility.enable");

    if (this.stealth !== false) {
      await applyCdpStealth(this.cdp, this.stealth, this.sessionId);
    }
    this.initialized = true;
  }

  async send<TResult = unknown>(
    method: string,
    params?: Record<string, unknown>
  ): Promise<TResult> {
    return this.cdp.send<TResult>(method, params, this.sessionId);
  }

  async cdpCommand<TResult = unknown>(
    method: string,
    params?: Record<string, unknown>
  ): Promise<TResult> {
    return this.send<TResult>(method, params);
  }

  async goto(url: string, options: { timeoutMs?: number; waitUntil?: "load" | "domcontentloaded" } = {}): Promise<void> {
    await this.init();
    await this.applyPermissionsForUrl(url);

    const timeoutMs = options.timeoutMs ?? 30_000;
    const waitEvent =
      options.waitUntil === "domcontentloaded"
        ? "Page.domContentEventFired"
        : "Page.loadEventFired";

    const loadPromise = this.cdp.waitForEvent(
      waitEvent,
      (_params, sid) => sid === this.sessionId,
      timeoutMs
    );

    const nav = await this.send<{ errorText?: string }>("Page.navigate", { url });
    if (nav.errorText) {
      throw new Error(`Navigation failed for ${url}: ${nav.errorText}`);
    }
    await loadPromise;
    this.lastSnapshot = undefined;
  }

  async reload(timeoutMs = 30_000): Promise<void> {
    const loadPromise = this.cdp.waitForEvent(
      "Page.loadEventFired",
      (_params, sid) => sid === this.sessionId,
      timeoutMs
    );
    await this.send("Page.reload");
    await loadPromise;
    this.lastSnapshot = undefined;
  }

  async url(): Promise<string> {
    return this.evaluate<string>(() => window.location.href);
  }

  async title(): Promise<string> {
    return this.evaluate<string>(() => document.title);
  }

  async waitForTimeout(ms: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  async waitForLoadState(
    state: "load" | "domcontentloaded" | "complete" = "load",
    timeoutMs = 15_000
  ): Promise<void> {
    const targetStates =
      state === "domcontentloaded" ? ["interactive", "complete"] : ["complete"];
    await this.waitForFunction(
      (states: string[]) => states.includes(document.readyState),
      targetStates,
      { timeoutMs }
    );
  }

  async waitForURL(
    matcher: string | RegExp | ((currentUrl: string) => boolean),
    timeoutMs = 15_000
  ): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const current = await this.url();
      const matched =
        typeof matcher === "string"
          ? current.includes(matcher)
          : matcher instanceof RegExp
            ? matcher.test(current)
            : matcher(current);
      if (matched) {
        return current;
      }
      await this.waitForTimeout(50);
    }
    throw new Error(`Timed out (${timeoutMs}ms) waiting for URL match`);
  }

  async waitForSelector(selector: string, timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        await this.resolveTarget(selector);
        return;
      } catch {
        await this.waitForTimeout(50);
      }
    }
    throw new Error(`Timed out (${timeoutMs}ms) waiting for selector: ${selector}`);
  }

  async waitForFunction<TArg = unknown>(
    fn: ((arg: TArg) => unknown) | string,
    arg?: TArg,
    options: { timeoutMs?: number; pollMs?: number } = {}
  ): Promise<void> {
    const timeoutMs = options.timeoutMs ?? 15_000;
    const pollMs = options.pollMs ?? 50;
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      const ok = await this.evaluate<unknown>(fn as (a: unknown) => unknown, arg);
      if (ok) {
        return;
      }
      await this.waitForTimeout(pollMs);
    }
    throw new Error(`Timed out (${timeoutMs}ms) waiting for predicate`);
  }

  /**
   * Capture an accessibility tree `@ref` snapshot across the main frame and child iframes.
   */
  async snapshot(options: SnapshotOptions = {}): Promise<AccessibilitySnapshot> {
    await this.init();
    const { frameTree } = await this.send<{ frameTree: FrameTreeNode }>("Page.getFrameTree");
    const allFrameIds = collectFrameIds(frameTree);

    let rootFrameId = frameTree.frame.id;
    let rootAxNodeId: string | undefined;

    if (options.scope === "subtree" && options.root) {
      const refNode = this.lastSnapshot?.resolveRef(options.root);
      if (refNode) {
        if (refNode.role === "Iframe" && refNode.backendDOMNodeId !== undefined) {
          const childFrameId = await this.resolveIframeFrameId(refNode.backendDOMNodeId);
          if (childFrameId) {
            rootFrameId = childFrameId;
          }
        } else {
          rootAxNodeId = refNode.axNodeId;
          if (refNode.frameId) {
            rootFrameId = refNode.frameId;
          }
        }
      }
    }

    const combinedNodes: RawAxNode[] = [];
    if (options.scope === "subtree") {
      const res = await this.send<{ nodes: RawAxNode[] }>("Accessibility.getFullAXTree", {
        frameId: rootFrameId
      });
      for (const n of res.nodes) {
        combinedNodes.push({ ...n, frameId: n.frameId ?? rootFrameId });
      }
    } else {
      const mainRes = await this.send<{ nodes: RawAxNode[] }>("Accessibility.getFullAXTree", {
        frameId: frameTree.frame.id
      });
      const mainNodes = mainRes.nodes.map((n) => ({
        ...n,
        frameId: n.frameId ?? frameTree.frame.id
      }));
      combinedNodes.push(...mainNodes);

      // Fetch child iframe AX subtrees and attach their root nodes cleanly.
      const iframeParent = mainNodes.find((n) => n.role?.value === "Iframe");
      for (const childFrameId of allFrameIds) {
        if (childFrameId === frameTree.frame.id) {
          continue;
        }
        try {
          const childRes = await this.send<{ nodes: RawAxNode[] }>(
            "Accessibility.getFullAXTree",
            { frameId: childFrameId }
          );
          const prefixed = prefixAxSubtree(childRes.nodes, childFrameId);
          if (prefixed.length > 0 && iframeParent) {
            iframeParent.childIds = [...(iframeParent.childIds ?? []), prefixed[0]!.nodeId];
          }
          combinedNodes.push(...prefixed);
        } catch {
          // Cross-origin or detached transient frames may skip without aborting snapshot.
        }
      }
    }

    const buildOpts: { includeSemanticText?: boolean; rootAxNodeId?: string } = {};
    if (options.includeSemanticText !== undefined) {
      buildOpts.includeSemanticText = options.includeSemanticText;
    }
    if (rootAxNodeId !== undefined) {
      buildOpts.rootAxNodeId = rootAxNodeId;
    }

    const built = this.snapshotBuilder.build(combinedNodes, buildOpts);
    this.lastSnapshot = built;
    return built;
  }

  async click(target: string, options?: { clickCount?: number; button?: "left" | "right" | "middle" }): Promise<void> {
    const el = await this.resolveTarget(target);
    const point = await this.scrollAndGetCenter(el);
    await this.mouse.click(point.x, point.y, options);
  }

  async dblclick(target: string): Promise<void> {
    await this.click(target, { clickCount: 2 });
  }

  async hover(target: string): Promise<void> {
    const el = await this.resolveTarget(target);
    const point = await this.scrollAndGetCenter(el);
    await this.mouse.move(point.x, point.y);
  }

  async scroll(deltaX: number, deltaY: number, target?: string): Promise<void> {
    if (target) {
      const el = await this.resolveTarget(target);
      const point = await this.scrollAndGetCenter(el);
      await this.mouse.wheel(deltaX, deltaY, point.x, point.y);
      return;
    }
    await this.evaluate(
      ([dx, dy]: [number, number]) => window.scrollBy(dx, dy),
      [deltaX, deltaY]
    );
  }

  async focus(target: string): Promise<void> {
    const el = await this.resolveTarget(target);
    await this.send("DOM.focus", { backendNodeId: el.backendDOMNodeId });
  }

  async press(key: string, target?: string): Promise<void> {
    if (target) {
      await this.focus(target);
    }
    await this.keyboard.press(key);
  }

  async fill(target: string, value: string): Promise<void> {
    const el = await this.resolveTarget(target);
    await this.scrollAndGetCenter(el);
    await this.send("DOM.focus", { backendNodeId: el.backendDOMNodeId });

    await this.send("Runtime.callFunctionOn", {
      objectId: el.objectId,
      functionDeclaration: `function(val) {
        if ("value" in this) {
          const proto = this instanceof HTMLTextAreaElement
            ? HTMLTextAreaElement.prototype
            : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
          if (setter) setter.call(this, val);
          else this.value = val;
        } else if (this.isContentEditable) {
          this.textContent = val;
        }
        this.dispatchEvent(new Event("input", { bubbles: true }));
        this.dispatchEvent(new Event("change", { bubbles: true }));
      }`,
      arguments: [{ value }]
    });
  }

  async selectOption(
    target: string,
    option: string | SelectOptionInput | readonly (string | SelectOptionInput)[]
  ): Promise<string[]> {
    const el = await this.resolveTarget(target);
    const inputs = Array.isArray(option) ? option : [option];
    const normalized = inputs.map((item) =>
      typeof item === "string" ? { value: item, label: item } : item
    );

    const res = await this.send<{ result: { value?: string[] } }>("Runtime.callFunctionOn", {
      objectId: el.objectId,
      returnByValue: true,
      functionDeclaration: `function(specs) {
        const options = Array.from(this.options || []);
        const selected = [];
        for (const opt of options) {
          opt.selected = false;
        }
        for (const spec of specs) {
          let match = null;
          if (typeof spec.index === "number") {
            match = options[spec.index] || null;
          } else {
            match = options.find((o) =>
              (spec.value !== undefined && o.value === spec.value) ||
              (spec.label !== undefined && o.text.trim() === spec.label)
            ) || null;
          }
          if (match) {
            match.selected = true;
            selected.push(match.value);
          }
        }
        this.dispatchEvent(new Event("input", { bubbles: true }));
        this.dispatchEvent(new Event("change", { bubbles: true }));
        return selected;
      }`,
      arguments: [{ value: normalized }]
    });

    return res.result.value ?? [];
  }

  async setInputFiles(target: string, files: string | readonly string[]): Promise<void> {
    const el = await this.resolveTarget(target);
    const fileList = Array.isArray(files) ? [...files] : [files];
    await this.send("DOM.setFileInputFiles", {
      backendNodeId: el.backendDOMNodeId,
      files: fileList
    });
  }

  async waitForFileChooser(timeoutMs = 10_000): Promise<FileChooserHandle> {
    await this.send("Page.setInterceptFileChooserDialog", { enabled: true });
    const event = await this.cdp.waitForEvent<{ mode?: string; backendNodeId?: number }>(
      "Page.fileChooserOpened",
      (_p, sid) => sid === this.sessionId,
      timeoutMs
    );

    const handle: FileChooserHandle = {
      mode: event.params.mode ?? "selectSingle",
      setFiles: async (files) => {
        const list = Array.isArray(files) ? [...files] : [files];
        if (event.params.backendNodeId === undefined) {
          throw new Error("FileChooser opened without backendNodeId");
        }
        await this.send("DOM.setFileInputFiles", {
          backendNodeId: event.params.backendNodeId,
          files: list
        });
      }
    };
    if (event.params.backendNodeId !== undefined) {
      handle.backendNodeId = event.params.backendNodeId;
    }
    return handle;
  }

  async waitForDownload(
    trigger: () => Promise<void>,
    options: { timeoutMs?: number; saveAs?: string } = {}
  ): Promise<DownloadResult> {
    const timeoutMs = options.timeoutMs ?? 30_000;

    const beginPromise = this.cdp.waitForEvent<{
      guid: string;
      url: string;
      suggestedFilename: string;
    }>("Browser.downloadWillBegin", undefined, timeoutMs);

    await trigger();
    const { params: begin } = await beginPromise;

    const donePromise = this.cdp.waitForEvent<{
      guid: string;
      state: string;
      filePath?: string;
    }>(
      "Browser.downloadProgress",
      (p) => p.guid === begin.guid && (p.state === "completed" || p.state === "canceled"),
      timeoutMs
    );

    const { params: progress } = await donePromise;
    if (progress.state !== "completed") {
      throw new Error(`Download ${begin.guid} did not complete (state=${progress.state})`);
    }

    const filePath =
      progress.filePath ??
      (this.downloadDir
        ? path.join(this.downloadDir, begin.suggestedFilename)
        : begin.suggestedFilename);

    const result: DownloadResult = {
      guid: begin.guid,
      url: begin.url,
      suggestedFilename: begin.suggestedFilename,
      filePath,
      saveAs: async (destPath: string) => {
        await mkdir(path.dirname(destPath), { recursive: true });
        await copyFile(filePath, destPath);
        return destPath;
      }
    };

    if (options.saveAs) {
      await result.saveAs(options.saveAs);
    }
    return result;
  }

  async acceptDialog(promptText?: string): Promise<void> {
    const params: Record<string, unknown> = { accept: true };
    if (promptText !== undefined) {
      params.promptText = promptText;
    }
    await this.send("Page.handleJavaScriptDialog", params);
  }

  async dismissDialog(): Promise<void> {
    await this.send("Page.handleJavaScriptDialog", { accept: false });
  }

  async screenshot(options: ScreenshotOptions = {}): Promise<Buffer> {
    const params: Record<string, unknown> = {
      format: options.format ?? "png"
    };
    if (options.fullPage) {
      params.captureBeyondViewport = true;
    }
    const { data } = await this.send<{ data: string }>("Page.captureScreenshot", params);
    const buffer = Buffer.from(data, "base64");
    if (options.path) {
      await mkdir(path.dirname(options.path), { recursive: true });
      await writeFile(options.path, buffer);
    }
    return buffer;
  }

  /**
   * Evaluate JS inside the page without ever calling `Runtime.enable`.
   */
  async evaluate<TResult = unknown, TArg = unknown>(
    fnOrExpression: ((arg: TArg) => TResult | Promise<TResult>) | string,
    arg?: TArg
  ): Promise<TResult> {
    const expression =
      typeof fnOrExpression === "string"
        ? fnOrExpression
        : `(${fnOrExpression.toString()})(${arg === undefined ? "" : JSON.stringify(arg)})`;

    const res = await this.send<{
      result?: { value?: TResult; description?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true
    });

    if (res.exceptionDetails) {
      const detail =
        res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? "Evaluation error";
      throw new Error(`Page.evaluate failed: ${detail}`);
    }

    return res.result?.value as TResult;
  }

  async fetch(url: string, options: PageFetchOptions = {}): Promise<PageFetchResult> {
    const res = await this.evaluate<PageFetchResult, { url: string; options: PageFetchOptions }>(
      async ({ url: targetUrl, options: fetchOpts }) => {
        const init: RequestInit = { method: fetchOpts.method ?? "GET" };
        if (fetchOpts.headers !== undefined) {
          init.headers = fetchOpts.headers;
        }
        if (fetchOpts.body !== undefined) {
          init.body = fetchOpts.body;
        }
        const resp = await window.fetch(targetUrl, init);
        const headers: Record<string, string> = {};
        resp.headers.forEach((v, k) => {
          headers[k] = v;
        });
        const body = await resp.text();
        return {
          ok: resp.ok,
          status: resp.status,
          statusText: resp.statusText,
          url: resp.url,
          headers,
          body
        };
      },
      { url, options }
    );

    if (options.saveAs) {
      await mkdir(path.dirname(options.saveAs), { recursive: true });
      await writeFile(options.saveAs, res.body, "utf8");
    }
    return res;
  }

  async close(): Promise<void> {
    await this.cdp.send("Target.closeTarget", { targetId: this.targetId });
  }

  getLastSnapshot(): AccessibilitySnapshot | undefined {
    return this.lastSnapshot;
  }

  private async applyPermissionsForUrl(url: string): Promise<void> {
    if (!url.startsWith("http://") && !url.startsWith("https://")) {
      return;
    }
    try {
      const origin = new URL(url).origin;
      await this.permissionEngine.applyToOrigin(this.cdp, origin, this.browserContextId);
    } catch {
      // Invalid or non-origin URLs skip origin permission application cleanly.
    }
  }

  private async resolveTarget(target: string): Promise<ResolvedElement> {
    if (target.startsWith("@") || /^e\d+$/.test(target)) {
      const refNode: SnapshotNode | undefined = this.lastSnapshot?.resolveRef(target);
      if (!refNode || refNode.backendDOMNodeId === undefined) {
        throw new Error(`Unknown snapshot ref "${target}". Run page.snapshot() first.`);
      }
      const resolved = await this.send<{ object: { objectId?: string } }>("DOM.resolveNode", {
        backendNodeId: refNode.backendDOMNodeId
      });
      if (!resolved.object.objectId) {
        throw new Error(`Snapshot ref "${target}" is detached from the DOM.`);
      }
      return {
        backendDOMNodeId: refNode.backendDOMNodeId,
        objectId: resolved.object.objectId
      };
    }

    const cssSelector = normalizeSelector(target);
    const evalRes = await this.send<{
      result?: { objectId?: string };
      exceptionDetails?: { text?: string };
    }>("Runtime.evaluate", {
      expression: buildSelectorLookupExpression(target, cssSelector),
      returnByValue: false
    });

    const objectId = evalRes.result?.objectId;
    if (!objectId) {
      throw new Error(`No element matched selector: ${target}`);
    }

    const described = await this.send<{ node: { backendNodeId: number } }>("DOM.describeNode", {
      objectId
    });
    return {
      backendDOMNodeId: described.node.backendNodeId,
      objectId
    };
  }

  private async scrollAndGetCenter(el: ResolvedElement): Promise<{ x: number; y: number }> {
    try {
      await this.send("DOM.scrollIntoViewIfNeeded", { backendNodeId: el.backendDOMNodeId });
    } catch {
      // Fallback to JS scrollIntoView if layout box is not immediately resolvable.
    }

    const rectRes = await this.send<{
      result?: { value?: { x: number; y: number; width: number; height: number } };
    }>("Runtime.callFunctionOn", {
      objectId: el.objectId,
      returnByValue: true,
      functionDeclaration: `function() {
        this.scrollIntoView({ block: "center", inline: "center" });
        const r = this.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height };
      }`
    });

    const box = rectRes.result?.value;
    if (!box || (box.width === 0 && box.height === 0)) {
      throw new Error("Target element has zero layout bounding box.");
    }
    return { x: box.x, y: box.y };
  }

  private async resolveIframeFrameId(backendDOMNodeId: number): Promise<string | undefined> {
    try {
      const described = await this.send<{ node: { frameId?: string } }>("DOM.describeNode", {
        backendNodeId: backendDOMNodeId
      });
      return described.node.frameId;
    } catch {
      return undefined;
    }
  }
}

function collectFrameIds(node: FrameTreeNode): string[] {
  const ids = [node.frame.id];
  for (const child of node.childFrames ?? []) {
    ids.push(...collectFrameIds(child));
  }
  return ids;
}

function prefixAxSubtree(nodes: readonly RawAxNode[], frameId: string): RawAxNode[] {
  const prefix = `${frameId}:`;
  return nodes.map((node) => {
    const mapped: RawAxNode = {
      ...node,
      nodeId: `${prefix}${node.nodeId}`,
      frameId
    };
    if (node.childIds) {
      mapped.childIds = node.childIds.map((id) => `${prefix}${id}`);
    }
    return mapped;
  });
}

function normalizeSelector(target: string): string {
  if (target.startsWith("loc=css:")) {
    return target.slice("loc=css:".length);
  }
  if (target.startsWith("css=")) {
    return target.slice("css=".length);
  }
  return target;
}

function buildSelectorLookupExpression(rawTarget: string, cssSelector: string): string {
  if (rawTarget.startsWith("text=")) {
    const query = rawTarget.slice("text=".length).replace(/^"|"$/g, "");
    return `(() => {
      const q = ${JSON.stringify(query)};
      const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_ELEMENT);
      let node;
      while ((node = walker.nextNode())) {
        const text = (node.textContent || "").trim();
        if (text === q || (text.includes(q) && node.children.length === 0)) return node;
      }
      return null;
    })()`;
  }

  if (rawTarget.startsWith("xpath=")) {
    const xp = rawTarget.slice("xpath=".length);
    return `document.evaluate(${JSON.stringify(xp)}, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue`;
  }

  return `document.querySelector(${JSON.stringify(cssSelector)})`;
}
