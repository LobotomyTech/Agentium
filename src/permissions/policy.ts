import type { CdpClient } from "../daemon/types.js";

/**
 * CDP PermissionType values supported by Browser.grantPermissions / Browser.setPermission.
 */
export type ManagedPermissionName =
  | "geolocation"
  | "notifications"
  | "clipboardReadWrite"
  | "clipboardSanitizedWrite"
  | "midi"
  | "midiSysex"
  | "audioCapture"
  | "videoCapture"
  | "backgroundSync"
  | "sensors"
  | "idleDetection"
  | "paymentHandler";

export type PermissionSetting = "granted" | "denied" | "prompt";

export interface OriginPermissionRule {
  /** Exact origin (e.g. "https://app.example.com") or wildcard host ("https://*.example.com") or "*". */
  originPattern: string;
  permissions: Partial<Record<ManagedPermissionName, PermissionSetting>>;
}

export interface PermissionMatrixConfig {
  /** Baseline fallback for any permission not matched by an origin rule. */
  defaults: Partial<Record<ManagedPermissionName, PermissionSetting>>;
  /** Ordered rules; more specific rules or later overrides take precedence cleanly. */
  rules?: readonly OriginPermissionRule[];
}

export interface CdpPermissionCommand {
  method: "Browser.grantPermissions" | "Browser.setPermission";
  params: Record<string, unknown>;
}

/**
 * Safe agent defaults: suppress intrusive prompt-heavy capabilities unless explicitly granted.
 */
export const DEFAULT_PERMISSION_MATRIX: PermissionMatrixConfig = {
  defaults: {
    geolocation: "denied",
    notifications: "denied",
    audioCapture: "denied",
    videoCapture: "denied",
    midi: "denied",
    midiSysex: "denied",
    idleDetection: "denied",
    clipboardReadWrite: "denied",
    clipboardSanitizedWrite: "granted"
  },
  rules: []
};

function normalizeOrigin(origin: string): string {
  try {
    const parsed = new URL(origin);
    return parsed.origin;
  } catch {
    return origin.replace(/\/+$/, "");
  }
}

/**
 * Match an origin against "*", exact origin, or wildcard subdomain ("https://*.example.com").
 */
export function matchOriginPattern(pattern: string, origin: string): boolean {
  if (pattern === "*") {
    return true;
  }
  const normalizedTarget = normalizeOrigin(origin);
  const normalizedPattern = pattern.replace(/\/+$/, "");

  if (!normalizedPattern.includes("*")) {
    return normalizedTarget === normalizedPattern;
  }

  // Convert wildcard subdomain pattern like "https://*.example.com" into a strict regex.
  const escaped = normalizedPattern
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\\\*\\\./g, "(?:[a-zA-Z0-9-]+\\.)+");
  const regex = new RegExp(`^${escaped}$`);
  return regex.test(normalizedTarget);
}

/**
 * Resolves and applies declarative permission policies over standard CDP,
 * preventing browser permission dialogs from blocking agent runs.
 */
export class PermissionPolicyEngine {
  private readonly config: PermissionMatrixConfig;

  constructor(config: PermissionMatrixConfig = DEFAULT_PERMISSION_MATRIX) {
    this.config = {
      defaults: { ...DEFAULT_PERMISSION_MATRIX.defaults, ...config.defaults },
      rules: config.rules ? [...config.rules] : []
    };
  }

  /**
   * Resolve effective permission map for a given origin.
   */
  resolveForOrigin(origin: string): Record<ManagedPermissionName, PermissionSetting> {
    const resolved = { ...this.config.defaults } as Record<
      ManagedPermissionName,
      PermissionSetting
    >;

    const rules = this.config.rules ?? [];
    // Apply wildcard rules first, then exact-origin rules so specific policies win regardless of order.
    const ordered = [
      ...rules.filter((rule) => rule.originPattern === "*"),
      ...rules.filter((rule) => rule.originPattern !== "*" && rule.originPattern.includes("*")),
      ...rules.filter((rule) => !rule.originPattern.includes("*"))
    ];

    for (const rule of ordered) {
      if (!matchOriginPattern(rule.originPattern, origin)) {
        continue;
      }
      for (const [key, value] of Object.entries(rule.permissions)) {
        if (value !== undefined) {
          resolved[key as ManagedPermissionName] = value;
        }
      }
    }

    return resolved;
  }

  /**
   * Build exact CDP calls (`Browser.grantPermissions` + `Browser.setPermission`)
   * for a target origin and optional `browserContextId`.
   */
  compileCdpCommands(origin: string, browserContextId?: string): CdpPermissionCommand[] {
    const normalizedOrigin = normalizeOrigin(origin);
    const resolved = this.resolveForOrigin(normalizedOrigin);
    const commands: CdpPermissionCommand[] = [];

    const grantedNames: ManagedPermissionName[] = [];
    const explicitSettings: Array<[ManagedPermissionName, PermissionSetting]> = [];

    for (const [perm, setting] of Object.entries(resolved) as Array<
      [ManagedPermissionName, PermissionSetting]
    >) {
      if (setting === "granted") {
        grantedNames.push(perm);
      } else {
        explicitSettings.push([perm, setting]);
      }
    }

    if (grantedNames.length > 0) {
      const grantParams: Record<string, unknown> = {
        origin: normalizedOrigin,
        permissions: grantedNames
      };
      if (browserContextId !== undefined) {
        grantParams.browserContextId = browserContextId;
      }
      commands.push({
        method: "Browser.grantPermissions",
        params: grantParams
      });
    }

    for (const [perm, setting] of explicitSettings) {
      const setParams: Record<string, unknown> = {
        origin: normalizedOrigin,
        permission: { name: toDescriptorName(perm) },
        setting
      };
      if (browserContextId !== undefined) {
        setParams.browserContextId = browserContextId;
      }
      commands.push({
        method: "Browser.setPermission",
        params: setParams
      });
    }

    return commands;
  }

  /**
   * Execute compiled permission commands over a CDP client.
   */
  async applyToOrigin(
    cdp: CdpClient,
    origin: string,
    browserContextId?: string
  ): Promise<CdpPermissionCommand[]> {
    const commands = this.compileCdpCommands(origin, browserContextId);
    for (const command of commands) {
      await cdp.send(command.method, command.params);
    }
    return commands;
  }
}

function toDescriptorName(permission: ManagedPermissionName): string {
  switch (permission) {
    case "clipboardReadWrite":
      return "clipboard-read";
    case "clipboardSanitizedWrite":
      return "clipboard-write";
    case "audioCapture":
      return "microphone";
    case "videoCapture":
      return "camera";
    case "backgroundSync":
      return "background-sync";
    case "idleDetection":
      return "idle-detection";
    case "paymentHandler":
      return "payment-handler";
    case "midiSysex":
      return "midi";
    default:
      return permission;
  }
}
