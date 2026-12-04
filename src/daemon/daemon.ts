import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WebSocketCdpClient } from "../cdp/client.js";
import {
  resolveChromeLaunchPlan,
  type ChromeReleaseChannel,
  type ChromiumLaunchOptions,
  type DaemonEndpoint
} from "./types.js";

export interface DaemonStateRecord extends DaemonEndpoint {
  executablePath: string;
  headless: boolean;
  channel: ChromeReleaseChannel;
  startedAt: string;
  controlSocketPath?: string;
}

export interface AgentiumDaemonOptions {
  /** Base state directory for daemon.json & default profile (default: ~/.agentium). */
  stateDir?: string;
  /** User data directory passed to Chrome (default: <stateDir>/profiles/default). */
  userDataDir?: string;
  /** Explicit Chrome / Chrome for Testing binary path. */
  executablePath?: string;
  /** Target upstream release channel (default: "chrome-for-testing"). */
  channel?: ChromeReleaseChannel;
  /** Run headless (default: true). */
  headless?: boolean;
  /** Remote debugging port (0 lets Chrome bind an ephemeral localhost port). */
  remoteDebuggingPort?: number;
  /** Extra Chrome launch flags. */
  extraArgs?: readonly string[];
  /** Enable stealth launch flags (default: true). */
  enableStealthFlags?: boolean;
  /** Startup timeout in ms (default: 15000). */
  startupTimeoutMs?: number;
  /** Detach Chrome process so daemon can outlive short-lived callers (default: false). */
  detached?: boolean;
}

export function getDefaultStateDir(): string {
  return path.join(os.homedir(), ".agentium");
}

export function findInstalledChromeExecutable(
  candidates: readonly string[]
): string | undefined {
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Persistent Chrome daemon & CDP WebSocket connection pool.
 * Eliminates per-CLI cold starts and exposes headless/headful switching on the same profile.
 */
export class AgentiumDaemon {
  readonly stateDir: string;
  readonly stateFilePath: string;
  private options: AgentiumDaemonOptions;
  private process: ChildProcess | undefined;
  private state: DaemonStateRecord | undefined;
  private browserClient: WebSocketCdpClient | undefined;

  constructor(options: AgentiumDaemonOptions = {}) {
    this.stateDir = options.stateDir ?? getDefaultStateDir();
    this.stateFilePath = path.join(this.stateDir, "daemon.json");
    this.options = { ...options };
  }

  get currentState(): DaemonStateRecord | undefined {
    return this.state;
  }

  /**
   * Ensure a Chrome daemon is running (attaches to an existing live daemon if present,
   * otherwise spawns a new one) and returns a warm CDP WebSocket client.
   */
  async start(): Promise<DaemonStateRecord> {
    if (this.state && isProcessAlive(this.state.pid)) {
      return this.state;
    }

    const existing = await this.tryAttachExisting();
    if (existing) {
      return existing;
    }

    return this.spawnFreshChrome();
  }

  /**
   * Returns a pooled, connected CDP WebSocket client for the running Chrome daemon.
   */
  async getClient(): Promise<WebSocketCdpClient> {
    const state = await this.start();
    if (this.browserClient?.isConnected) {
      return this.browserClient;
    }
    this.browserClient = new WebSocketCdpClient(state.webSocketDebuggerUrl);
    await this.browserClient.connect();
    return this.browserClient;
  }

  /**
   * Switch between headless and headful modes while retaining the same persistent userDataDir.
   */
  async setHeadless(headless: boolean): Promise<DaemonStateRecord> {
    if (this.state && this.state.headless === headless && isProcessAlive(this.state.pid)) {
      return this.state;
    }
    await this.stop();
    this.options = { ...this.options, headless };
    return this.spawnFreshChrome();
  }

  async stop(): Promise<void> {
    const child = this.process;
    const pid = child?.pid ?? this.state?.pid;
    const exitPromise =
      child && child.exitCode === null
        ? new Promise<void>((resolve) => {
            child.once("exit", () => resolve());
          })
        : undefined;

    if (this.browserClient) {
      try {
        await this.browserClient.send("Browser.close");
      } catch {
        // Fallback to process termination if CDP close fails or socket already dropped.
      }
      await this.browserClient.close().catch(() => undefined);
      this.browserClient = undefined;
    }

    if (exitPromise) {
      await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 2000))]);
    }

    if (pid !== undefined && isProcessAlive(pid)) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // Ignore ESRCH if process exited concurrently.
      }
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && isProcessAlive(pid)) {
        await new Promise((r) => setTimeout(r, 50));
      }
      if (isProcessAlive(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Process already exited.
        }
      }
    }

    const activeDir = this.state?.userDataDir ?? this.options.userDataDir;
    if (activeDir) {
      await rm(path.join(activeDir, "DevToolsActivePort"), { force: true }).catch(() => undefined);
    }

    this.process = undefined;
    this.state = undefined;
    await rm(this.stateFilePath, { force: true });
  }

  async tryAttachExisting(): Promise<DaemonStateRecord | undefined> {
    if (!existsSync(this.stateFilePath)) {
      return undefined;
    }
    try {
      const raw = await readFile(this.stateFilePath, "utf8");
      const record = JSON.parse(raw) as DaemonStateRecord;
      if (!isProcessAlive(record.pid)) {
        await rm(this.stateFilePath, { force: true });
        return undefined;
      }

      const client = new WebSocketCdpClient(record.webSocketDebuggerUrl, {
        requestTimeoutMs: 3000
      });
      await client.connect();
      await client.send("Browser.getVersion");
      this.browserClient = client;
      this.state = record;
      return record;
    } catch {
      return undefined;
    }
  }

  private async spawnFreshChrome(): Promise<DaemonStateRecord> {
    const userDataDir =
      this.options.userDataDir ?? path.join(this.stateDir, "profiles", "default");
    await mkdir(this.stateDir, { recursive: true });
    await mkdir(userDataDir, { recursive: true });
    // Clear any stale DevToolsActivePort before spawning Chrome so port polling never reads an old endpoint.
    await rm(path.join(userDataDir, "DevToolsActivePort"), { force: true });

    const launchOptions: ChromiumLaunchOptions = {
      userDataDir,
      remoteDebuggingPort: this.options.remoteDebuggingPort ?? 0,
      headless: this.options.headless ?? true,
      enableStealthFlags: this.options.enableStealthFlags ?? true
    };
    if (this.options.channel !== undefined) {
      launchOptions.channel = this.options.channel;
    }
    if (this.options.executablePath !== undefined) {
      launchOptions.executablePath = this.options.executablePath;
    }
    if (this.options.extraArgs !== undefined) {
      launchOptions.extraArgs = this.options.extraArgs;
    }

    const plan = resolveChromeLaunchPlan(launchOptions);
    const executablePath = findInstalledChromeExecutable(plan.executableCandidates);
    if (!executablePath) {
      throw new Error(
        `No Chrome / Chrome for Testing executable found. Checked: ${plan.executableCandidates.join(", ")}`
      );
    }

    const spawnStartedAtMs = Date.now();
    const detached = this.options.detached ?? false;
    const child = spawn(executablePath, plan.args, {
      stdio: ["ignore", "pipe", "pipe"],
      detached
    });
    if (detached) {
      child.unref();
    }
    this.process = child;

    const wsUrl = await this.waitForWebSocketUrl(
      child,
      userDataDir,
      this.options.startupTimeoutMs ?? 15_000,
      spawnStartedAtMs
    );

    if (!child.pid) {
      throw new Error("Chrome spawned without a valid PID.");
    }

    const record: DaemonStateRecord = {
      pid: child.pid,
      webSocketDebuggerUrl: wsUrl,
      userDataDir,
      executablePath,
      headless: this.options.headless ?? true,
      channel: plan.channel,
      startedAt: new Date().toISOString()
    };

    this.state = record;
    await writeFile(this.stateFilePath, JSON.stringify(record, null, 2), "utf8");

    this.browserClient = new WebSocketCdpClient(wsUrl);
    await this.browserClient.connect();

    return record;
  }

  private waitForWebSocketUrl(
    child: ChildProcess,
    userDataDir: string,
    timeoutMs: number,
    spawnStartedAtMs: number
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      let stderrBuf = "";
      let settled = false;

      const finish = (err?: Error, wsUrl?: string) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        clearInterval(activePortPoller);
        child.stderr?.off("data", onStderr);
        child.off("exit", onExit);
        if (err) {
          reject(err);
        } else if (wsUrl) {
          resolve(wsUrl);
        }
      };

      const onStderr = (chunk: Buffer | string) => {
        stderrBuf += chunk.toString();
        const match = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (match?.[1]) {
          finish(undefined, match[1]);
        }
      };

      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        finish(
          new Error(
            `Chrome exited before exposing CDP (code=${code}, signal=${signal}): ${stderrBuf.slice(-400)}`
          )
        );
      };

      child.stderr?.on("data", onStderr);
      child.once("exit", onExit);

      // Backup discovery via DevToolsActivePort file in case stderr buffering delays output.
      const activePortPath = path.join(userDataDir, "DevToolsActivePort");
      const activePortPoller = setInterval(async () => {
        if (!existsSync(activePortPath)) {
          return;
        }
        try {
          const info = await stat(activePortPath);
          if (info.mtimeMs + 50 < spawnStartedAtMs) {
            return;
          }
          const content = await readFile(activePortPath, "utf8");
          const [portLine, pathLine] = content.trim().split(/\r?\n/);
          if (portLine && pathLine && /^\d+$/.test(portLine.trim())) {
            finish(undefined, `ws://127.0.0.1:${portLine.trim()}${pathLine.trim()}`);
          }
        } catch {
          // Retry on next poll interval until file write finishes.
        }
      }, 50);

      const timer = setTimeout(() => {
        finish(
          new Error(
            `Timed out (${timeoutMs}ms) waiting for Chrome DevTools WebSocket URL. Stderr: ${stderrBuf.slice(-400)}`
          )
        );
      }, timeoutMs);
    });
  }
}
