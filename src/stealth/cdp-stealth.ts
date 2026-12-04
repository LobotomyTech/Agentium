import type { CdpClient } from "../daemon/types.js";

export interface StealthProfile {
  /** Languages exposed via navigator.languages and Accept-Language. */
  languages: readonly string[];
  /** Optional User-Agent override; keeps HeadlessChrome marker out when specified. */
  userAgent?: string;
  /** Platform override aligned with UA (e.g., "MacIntel", "Linux x86_64"). */
  platform?: string;
  /** Mask navigator.webdriver to false/undefined (default: true). */
  maskWebdriver?: boolean;
}

export const DEFAULT_STEALTH_PROFILE: StealthProfile = {
  languages: ["en-US", "en"],
  platform: "MacIntel",
  maskWebdriver: true
};

/**
 * Generates deterministic JS evaluated via CDP `Page.addScriptToEvaluateOnNewDocument`
 * before page scripts execute, minimizing automation fingerprint leakage.
 */
export function buildStealthInitScript(profile: StealthProfile = DEFAULT_STEALTH_PROFILE): string {
  const languagesJson = JSON.stringify(profile.languages);
  const maskWebdriver = profile.maskWebdriver ?? true;

  return `(() => {
  ${maskWebdriver ? `
  try {
    Object.defineProperty(Navigator.prototype, 'webdriver', {
      get: () => false,
      configurable: true
    });
  } catch (_) {}` : ""}

  try {
    Object.defineProperty(Navigator.prototype, 'languages', {
      get: () => ${languagesJson},
      configurable: true
    });
  } catch (_) {}

  if (!window.chrome) {
    Object.defineProperty(window, 'chrome', {
      value: { runtime: {} },
      configurable: true
    });
  }
})();`;
}

/**
 * Applies stealth init scripts and coherent UA/locale overrides over CDP.
 */
export async function applyCdpStealth(
  cdp: CdpClient,
  profile: StealthProfile = DEFAULT_STEALTH_PROFILE,
  sessionId?: string
): Promise<{ scriptIdentifier?: string }> {
  const source = buildStealthInitScript(profile);
  const result = await cdp.send<{ identifier?: string }>(
    "Page.addScriptToEvaluateOnNewDocument",
    { source },
    sessionId
  );

  if (profile.userAgent !== undefined) {
    const uaParams: Record<string, unknown> = {
      userAgent: profile.userAgent,
      acceptLanguage: profile.languages.join(",")
    };
    if (profile.platform !== undefined) {
      uaParams.platform = profile.platform;
    }
    await cdp.send("Emulation.setUserAgentOverride", uaParams, sessionId);
  }

  return result.identifier !== undefined ? { scriptIdentifier: result.identifier } : {};
}
