/**
 * Standard CDP transport interface decoupled from desktop Electron/Mojo IPC.
 * Any WebSocket client or mock transport implementing `send` can drive Agentium.
 */
export interface CdpClient {
  send<TResult = unknown>(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string
  ): Promise<TResult>;
}

export interface ChromiumLaunchOptions {
  /** Absolute path to Chromium/Chrome binary. */
  executablePath?: string;
  /** User data directory for the standalone daemon process. */
  userDataDir: string;
  /** Remote debugging port bound on localhost (0 lets Chromium pick an open port). */
  remoteDebuggingPort?: number;
  /** Run headless (default: true). */
  headless?: boolean;
  /** Extra Chromium flags appended after Agentium baseline flags. */
  extraArgs?: readonly string[];
  /** Enable CDP stealth launch flags (default: true). */
  enableStealthFlags?: boolean;
}

export interface DaemonEndpoint {
  pid: number;
  webSocketDebuggerUrl: string;
  userDataDir: string;
}

/**
 * Mandatory baseline flags ensuring Chromium never stalls on first-run dialogs
 * or native permission prompts, and exposes standard CDP over WebSocket.
 */
export const AGENTIUM_BASELINE_FLAGS: readonly string[] = [
  "--deny-permission-prompts",
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-background-timer-throttling",
  "--disable-backgrounding-occluded-windows",
  "--disable-renderer-backgrounding",
  "--disable-popup-blocking",
  "--password-store=basic",
  "--use-mock-keychain"
];

/**
 * Build deterministic Chromium launch arguments for an independent daemon.
 */
export function buildChromiumLaunchArgs(options: ChromiumLaunchOptions): string[] {
  const port = options.remoteDebuggingPort ?? 0;
  const headless = options.headless ?? true;
  const enableStealth = options.enableStealthFlags ?? true;

  const args: string[] = [
    ...AGENTIUM_BASELINE_FLAGS,
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${options.userDataDir}`
  ];

  if (headless) {
    args.push("--headless=new");
  }

  if (enableStealth) {
    // Avoids the primary blink AutomationControlled signal without touching private IPC.
    args.push("--disable-blink-features=AutomationControlled");
  }

  if (options.extraArgs && options.extraArgs.length > 0) {
    args.push(...options.extraArgs);
  }

  return args;
}
