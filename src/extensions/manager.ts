import { existsSync } from "node:fs";
import path from "node:path";
import type { CdpClient } from "../daemon/types.js";
import { scanProfileExtensions } from "../context/profile-store.js";

export interface LoadedExtension {
  id: string;
  path: string;
  name?: string;
}

export interface FailedExtensionLoad {
  path: string;
  name?: string;
  error: string;
}

export interface ExtensionLoadReport {
  loaded: LoadedExtension[];
  failed: FailedExtensionLoad[];
}

/**
 * Manages unpacked Chromium extensions via standard CDP (`Extensions.loadUnpacked` /
 * `Extensions.uninstall`), bypassing Chrome 137+ branded builds' `--load-extension` restriction.
 */
export class ExtensionManager {
  private readonly loadedMap = new Map<string, LoadedExtension>();

  async loadUnpacked(
    cdp: CdpClient,
    extensionPath: string,
    nameOrOptions?: string | { name?: string; enableInIncognito?: boolean }
  ): Promise<LoadedExtension> {
    const resolved = path.resolve(extensionPath);
    if (!existsSync(path.join(resolved, "manifest.json"))) {
      throw new Error(`manifest.json not found in unpacked extension directory: ${resolved}`);
    }

    const opts = typeof nameOrOptions === "string" ? { name: nameOrOptions } : (nameOrOptions ?? {});
    const enableInIncognito = opts.enableInIncognito ?? true;

    const res = await cdp.send<{ id: string }>("Extensions.loadUnpacked", {
      path: resolved,
      enableInIncognito
    });
    const entry: LoadedExtension = {
      id: res.id,
      path: resolved
    };
    if (opts.name !== undefined) {
      entry.name = opts.name;
    }
    this.loadedMap.set(res.id, entry);
    return entry;
  }

  async loadMany(
    cdp: CdpClient,
    paths: readonly (string | { path: string; name?: string })[]
  ): Promise<ExtensionLoadReport> {
    const loaded: LoadedExtension[] = [];
    const failed: FailedExtensionLoad[] = [];

    for (const item of paths) {
      const extPath = typeof item === "string" ? item : item.path;
      const extName = typeof item === "string" ? undefined : item.name;
      try {
        const entry = await this.loadUnpacked(cdp, extPath, extName);
        loaded.push(entry);
      } catch (err) {
        const fail: FailedExtensionLoad = {
          path: path.resolve(extPath),
          error: err instanceof Error ? err.message : String(err)
        };
        if (extName !== undefined) {
          fail.name = extName;
        }
        failed.push(fail);
      }
    }

    return { loaded, failed };
  }

  /**
   * Scan `<profileDir>/Extensions/<id>/<version>` and load compatible extensions as unpacked.
   * Individual failures are captured in `failed` rather than aborting browser startup.
   */
  async loadFromProfileDir(cdp: CdpClient, profileDir: string): Promise<ExtensionLoadReport> {
    const discovered = await scanProfileExtensions(profileDir);
    return this.loadMany(
      cdp,
      discovered.map((ext) => ({ path: ext.unpackedPath, name: ext.name }))
    );
  }

  async uninstall(cdp: CdpClient, extensionId: string): Promise<void> {
    await cdp.send("Extensions.uninstall", { id: extensionId });
    this.loadedMap.delete(extensionId);
  }

  listLoaded(): LoadedExtension[] {
    return [...this.loadedMap.values()];
  }
}

/**
 * Construct a normalized `chrome-extension://<id>/<page>` URL.
 */
export function buildExtensionPageUrl(extensionId: string, pagePath = "popup.html"): string {
  const cleanPage = pagePath.replace(/^\/+/, "");
  return `chrome-extension://${extensionId}/${cleanPage}`;
}
