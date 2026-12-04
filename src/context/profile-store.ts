import { existsSync } from "node:fs";
import { cp, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getDefaultStateDir } from "../daemon/daemon.js";
import { readDecryptedCookiesFromProfile } from "./cookie-import.js";

export type LocalBrowserSource = "chrome" | "ego" | "custom";

export interface DiscoveredExtensionSummary {
  id: string;
  version: string;
  name: string;
  manifestVersion?: number;
  unpackedPath: string;
  popupPage?: string;
  optionsPage?: string;
}

export interface LocalProfileCandidate {
  source: LocalBrowserSource;
  profileName: string;
  sourceDir: string;
  extensions: DiscoveredExtensionSummary[];
}

export interface ProfileDiscoveryWarning {
  source: LocalBrowserSource;
  root: string;
  code: string;
  message: string;
}

export interface ProfileDiscoveryResult {
  profiles: LocalProfileCandidate[];
  warnings: ProfileDiscoveryWarning[];
}

export interface ImportedProfileRecord {
  id: string;
  source: LocalBrowserSource;
  sourceDir: string;
  targetDir: string;
  copiedEntries: string[];
  discoveredExtensions: DiscoveredExtensionSummary[];
  decryptedCookieCount?: number;
  cookieTemplatePath?: string;
  importedAt: string;
}

const SKIPPED_LOCK_NAMES = new Set([
  "SingletonLock",
  "SingletonSocket",
  "SingletonCookie",
  "lockfile",
  "RunningChromeVersion"
]);

/**
 * Scan `<profileDir>/Extensions/<id>/<version>/manifest.json` for unpacked-compatible extensions.
 */
export async function scanProfileExtensions(
  profileDir: string
): Promise<DiscoveredExtensionSummary[]> {
  const extRoot = path.join(profileDir, "Extensions");
  if (!existsSync(extRoot)) {
    return [];
  }

  let extIds: string[];
  try {
    extIds = await readdir(extRoot);
  } catch {
    return [];
  }

  const discovered: DiscoveredExtensionSummary[] = [];
  for (const id of extIds) {
    if (id === "Temp" || id.startsWith(".")) {
      continue;
    }
    const idDir = path.join(extRoot, id);
    let versions: string[];
    try {
      versions = (await readdir(idDir)).sort();
    } catch {
      continue;
    }
    const latestVersion = versions[versions.length - 1];
    if (!latestVersion) {
      continue;
    }
    const unpackedPath = path.join(idDir, latestVersion);
    const manifestPath = path.join(unpackedPath, "manifest.json");
    if (!existsSync(manifestPath)) {
      continue;
    }

    try {
      const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
        name?: string;
        manifest_version?: number;
        action?: { default_popup?: string };
        browser_action?: { default_popup?: string };
        options_page?: string;
        options_ui?: { page?: string };
      };
      const summary: DiscoveredExtensionSummary = {
        id,
        version: latestVersion,
        name: manifest.name ?? id,
        unpackedPath
      };
      if (manifest.manifest_version !== undefined) {
        summary.manifestVersion = manifest.manifest_version;
      }
      const popup = manifest.action?.default_popup ?? manifest.browser_action?.default_popup;
      if (popup) {
        summary.popupPage = popup;
      }
      const optionsPage = manifest.options_page ?? manifest.options_ui?.page;
      if (optionsPage) {
        summary.optionsPage = optionsPage;
      }
      discovered.push(summary);
    } catch {
      // Skip unreadable or malformed extension manifest cleanly.
    }
  }

  return discovered;
}

/**
 * Discover local Chrome / EGO Lite profile directories available for non-destructive import,
 * reporting clear actionable warnings if macOS TCC blocks access (EPERM/EACCES).
 */
export async function discoverLocalBrowserProfiles(
  options: {
    platform?: NodeJS.Platform;
    baseDirs?: readonly { source: LocalBrowserSource; root: string }[];
  } = {}
): Promise<ProfileDiscoveryResult> {
  const platform = options.platform ?? process.platform;
  const home = os.homedir();
  const baseDirs =
    options.baseDirs ??
    (platform === "darwin"
      ? [
          { source: "chrome" as const, root: path.join(home, "Library/Application Support/Google/Chrome") },
          { source: "ego" as const, root: path.join(home, "Library/Application Support/Citro Labs/ego lite") },
          { source: "ego" as const, root: path.join(home, "Library/Application Support/ego lite") },
          { source: "ego" as const, root: path.join(home, "Library/Application Support/Ego") }
        ]
      : [
          { source: "chrome" as const, root: path.join(home, ".config/google-chrome") },
          { source: "ego" as const, root: path.join(home, ".config/ego-lite") }
        ]);

  const profiles: LocalProfileCandidate[] = [];
  const warnings: ProfileDiscoveryWarning[] = [];

  for (const base of baseDirs) {
    let entries;
    try {
      entries = await readdir(base.root, { withFileTypes: true });
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === "ENOENT") {
        continue;
      }
      if (code === "EPERM" || code === "EACCES") {
        warnings.push({
          source: base.source,
          root: base.root,
          code,
          message:
            `Permission denied (${code}) accessing "${base.root}". ` +
            `On macOS, grant "Full Disk Access" (完全磁盘访问权限) or "App Data" access to your Terminal/host application in System Settings -> Privacy & Security, then retry.`
        });
        continue;
      }
      warnings.push({
        source: base.source,
        root: base.root,
        code: code ?? "ERR_DISCOVERY",
        message: err instanceof Error ? err.message : String(err)
      });
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      if (entry.name === "Default" || entry.name.startsWith("Profile ")) {
        const sourceDir = path.join(base.root, entry.name);
        const extensions = await scanProfileExtensions(sourceDir);
        profiles.push({
          source: base.source,
          profileName: entry.name,
          sourceDir,
          extensions
        });
      }
    }
  }

  return { profiles, warnings };
}

/**
 * Copy a local Chrome or EGO Lite profile into an isolated Agentium persistent profile directory,
 * skipping Chromium singleton locks so the source browser profile is never locked or mutated.
 * Optionally decrypts macOS Keychain-encrypted Cookies into a 0600 cookie template file.
 */
export async function importLocalBrowserProfile(options: {
  source: LocalBrowserSource;
  sourceDir: string;
  targetProfileId: string;
  stateDir?: string;
  includeExtensions?: boolean;
  decryptCookies?: boolean;
  safeStoragePassword?: string;
  keychainTimeoutMs?: number;
}): Promise<ImportedProfileRecord> {
  if (!existsSync(options.sourceDir)) {
    throw new Error(`Source profile directory does not exist: ${options.sourceDir}`);
  }
  const sourceStats = await stat(options.sourceDir);
  if (!sourceStats.isDirectory()) {
    throw new Error(`Source profile path is not a directory: ${options.sourceDir}`);
  }

  const stateDir = options.stateDir ?? getDefaultStateDir();
  const targetDir = path.join(stateDir, "profiles", options.targetProfileId);
  const targetDefaultDir = path.join(targetDir, "Default");
  await mkdir(targetDefaultDir, { recursive: true });

  const copiedEntries: string[] = [];
  const entries = await readdir(options.sourceDir);

  const preferredEntries = new Set([
    "Cookies",
    "Cookies-journal",
    "Login Data",
    "Login Data-journal",
    "Local Storage",
    "Session Storage",
    "IndexedDB",
    "Preferences",
    "Secure Preferences",
    "Web Data"
  ]);
  if (options.includeExtensions ?? true) {
    preferredEntries.add("Extensions");
  }

  for (const name of entries) {
    if (SKIPPED_LOCK_NAMES.has(name) || !preferredEntries.has(name)) {
      continue;
    }
    const src = path.join(options.sourceDir, name);
    const dst = path.join(targetDefaultDir, name);
    await cp(src, dst, { recursive: true, force: true });
    copiedEntries.push(name);
  }

  const discoveredExtensions = await scanProfileExtensions(targetDefaultDir);

  const record: ImportedProfileRecord = {
    id: options.targetProfileId,
    source: options.source,
    sourceDir: options.sourceDir,
    targetDir,
    copiedEntries,
    discoveredExtensions,
    importedAt: new Date().toISOString()
  };

  if (options.decryptCookies) {
    const readOpts: Parameters<typeof readDecryptedCookiesFromProfile>[0] = {
      profileDir: targetDefaultDir,
      source: options.source
    };
    if (options.safeStoragePassword !== undefined) {
      readOpts.safeStoragePassword = options.safeStoragePassword;
    }
    if (options.keychainTimeoutMs !== undefined) {
      readOpts.keychainTimeoutMs = options.keychainTimeoutMs;
    }

    const decrypted = await readDecryptedCookiesFromProfile(readOpts);
    const cookieTemplatePath = path.join(targetDir, "agentium-cookies.json");
    await writeFile(cookieTemplatePath, JSON.stringify(decrypted.cookies), {
      encoding: "utf8",
      mode: 0o600
    });
    record.decryptedCookieCount = decrypted.stats.decryptedCount;
    record.cookieTemplatePath = cookieTemplatePath;
  }

  await writeFile(
    path.join(targetDir, "agentium-profile.json"),
    JSON.stringify(record, null, 2),
    "utf8"
  );

  return record;
}

export async function listManagedProfiles(
  stateDir: string = getDefaultStateDir()
): Promise<Array<{ id: string; dir: string; metadata?: ImportedProfileRecord }>> {
  const profilesRoot = path.join(stateDir, "profiles");
  if (!existsSync(profilesRoot)) {
    return [];
  }
  const entries = await readdir(profilesRoot, { withFileTypes: true });
  const results: Array<{ id: string; dir: string; metadata?: ImportedProfileRecord }> = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const dir = path.join(profilesRoot, entry.name);
    const metaPath = path.join(dir, "agentium-profile.json");
    let metadata: ImportedProfileRecord | undefined;
    if (existsSync(metaPath)) {
      try {
        metadata = JSON.parse(await readFile(metaPath, "utf8")) as ImportedProfileRecord;
      } catch {
        // Ignore malformed optional metadata file.
      }
    }
    results.push(metadata ? { id: entry.name, dir, metadata } : { id: entry.name, dir });
  }
  return results;
}
