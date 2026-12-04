import { existsSync } from "node:fs";
import { cp, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getDefaultStateDir } from "../daemon/daemon.js";

export type LocalBrowserSource = "chrome" | "ego" | "custom";

export interface LocalProfileCandidate {
  source: LocalBrowserSource;
  profileName: string;
  sourceDir: string;
}

export interface ImportedProfileRecord {
  id: string;
  source: LocalBrowserSource;
  sourceDir: string;
  targetDir: string;
  copiedEntries: string[];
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
 * Discover local Chrome / EGO Lite profile directories available for non-destructive import.
 */
export async function discoverLocalBrowserProfiles(
  platform: NodeJS.Platform = process.platform
): Promise<LocalProfileCandidate[]> {
  const home = os.homedir();
  const baseDirs: Array<{ source: LocalBrowserSource; root: string }> =
    platform === "darwin"
      ? [
          { source: "chrome", root: path.join(home, "Library/Application Support/Google/Chrome") },
          { source: "ego", root: path.join(home, "Library/Application Support/ego lite") },
          { source: "ego", root: path.join(home, "Library/Application Support/Ego") }
        ]
      : [
          { source: "chrome", root: path.join(home, ".config/google-chrome") },
          { source: "ego", root: path.join(home, ".config/ego-lite") }
        ];

  const found: LocalProfileCandidate[] = [];
  for (const base of baseDirs) {
    if (!existsSync(base.root)) {
      continue;
    }
    const entries = await readdir(base.root, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      if (entry.name === "Default" || entry.name.startsWith("Profile ")) {
        found.push({
          source: base.source,
          profileName: entry.name,
          sourceDir: path.join(base.root, entry.name)
        });
      }
    }
  }
  return found;
}

/**
 * Copy a local Chrome or EGO Lite profile into an isolated Agentium persistent profile directory,
 * skipping Chromium singleton locks so the source browser profile is never locked or mutated.
 */
export async function importLocalBrowserProfile(options: {
  source: LocalBrowserSource;
  sourceDir: string;
  targetProfileId: string;
  stateDir?: string;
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

  // Copy core auth/session state while skipping caches and singleton locks for speed & safety.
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

  for (const name of entries) {
    if (SKIPPED_LOCK_NAMES.has(name) || !preferredEntries.has(name)) {
      continue;
    }
    const src = path.join(options.sourceDir, name);
    const dst = path.join(targetDefaultDir, name);
    await cp(src, dst, { recursive: true, force: true });
    copiedEntries.push(name);
  }

  const record: ImportedProfileRecord = {
    id: options.targetProfileId,
    source: options.source,
    sourceDir: options.sourceDir,
    targetDir,
    copiedEntries,
    importedAt: new Date().toISOString()
  };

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
