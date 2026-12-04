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

export type ChromeReleaseChannel =
  | "chrome-for-testing"
  | "chrome-stable"
  | "chrome-beta";

/**
 * Upstream Chrome for Testing release metadata endpoints.
 * Agentium tracks standard upstream Chrome / CfT releases and never relies on
 * legacy or custom-patched Chromium source forks.
 */
export const CHROME_FOR_TESTING_ENDPOINTS = {
  lastKnownGoodVersions:
    "https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json",
  knownGoodVersions:
    "https://googlechromelabs.github.io/chrome-for-testing/known-good-versions-with-downloads.json"
} as const;

export const DEFAULT_CHROME_CHANNEL: ChromeReleaseChannel = "chrome-for-testing";

/** Minimum Chromium milestone required for modern --headless=new and full CDP permissions/AX APIs. */
export const MINIMUM_CHROME_MILESTONE = 130;

export interface ChromiumLaunchOptions {
  /** Target upstream Chrome channel (default: "chrome-for-testing"). */
  channel?: ChromeReleaseChannel;
  /** Explicit absolute path to Chrome / Chrome for Testing binary. */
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

export interface ChromeLaunchPlan {
  channel: ChromeReleaseChannel;
  minimumMilestone: number;
  executableCandidates: readonly string[];
  args: string[];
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

/**
 * Standard upstream Chrome / Chrome for Testing binary locations by OS.
 */
export function getDefaultChromeExecutableCandidates(
  platform: NodeJS.Platform,
  channel: ChromeReleaseChannel = DEFAULT_CHROME_CHANNEL
): readonly string[] {
  if (platform === "darwin") {
    if (channel === "chrome-beta") {
      return [
        "/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta",
        "/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"
      ];
    }
    return [
      "/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    ];
  }

  if (platform === "linux") {
    if (channel === "chrome-beta") {
      return ["/usr/bin/google-chrome-beta", "/usr/bin/chrome-for-testing"];
    }
    return [
      "/opt/google/chrome-for-testing/chrome",
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable"
    ];
  }

  return [];
}

/**
 * Resolves a complete daemon launch plan targeting upstream modern Chrome / Chrome for Testing.
 */
export function resolveChromeLaunchPlan(
  options: ChromiumLaunchOptions,
  platform: NodeJS.Platform = process.platform
): ChromeLaunchPlan {
  const channel = options.channel ?? DEFAULT_CHROME_CHANNEL;
  const executableCandidates = options.executablePath
    ? [options.executablePath]
    : getDefaultChromeExecutableCandidates(platform, channel);

  return {
    channel,
    minimumMilestone: MINIMUM_CHROME_MILESTONE,
    executableCandidates,
    args: buildChromiumLaunchArgs(options)
  };
}
