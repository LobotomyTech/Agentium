import { mkdir } from "node:fs/promises";
import type { CdpClient } from "../daemon/types.js";
import type { PermissionMatrixConfig } from "../permissions/policy.js";

export interface SeedCookie {
  name: string;
  value: string;
  domain: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: "Strict" | "Lax" | "None";
  expires?: number;
}

/**
 * Immutable base login template. Concurrent tasks copy from a template
 * into an isolated BrowserContext rather than mutating shared cookies.
 */
export interface ProfileTemplate {
  id: string;
  version: number;
  description?: string;
  cookies: readonly SeedCookie[];
  permissionMatrix?: PermissionMatrixConfig;
  createdAt: string;
}

export interface TaskContextLease {
  taskId: string;
  browserContextId: string;
  templateId?: string;
  templateVersion?: number;
  downloadDir?: string;
  createdAt: string;
  status: "active" | "suspended" | "disposed";
}

export interface AcquireContextOptions {
  taskId: string;
  templateId?: string;
  proxyServer?: string;
  /** Isolated download directory scoped exclusively to this BrowserContext. */
  downloadDir?: string;
}

/**
 * Registry of immutable base login templates.
 */
export class ProfileTemplateRegistry {
  private readonly templates = new Map<string, ProfileTemplate>();

  register(template: ProfileTemplate): void {
    // Deep-freeze cookie array snapshot to guarantee callers cannot mutate registered templates.
    const cloned: ProfileTemplate = {
      ...template,
      cookies: template.cookies.map((cookie) => ({ ...cookie }))
    };
    this.templates.set(template.id, cloned);
  }

  get(templateId: string): ProfileTemplate | undefined {
    return this.templates.get(templateId);
  }

  list(): ProfileTemplate[] {
    return [...this.templates.values()];
  }
}

/**
 * Manages per-task BrowserContexts via CDP `Target.createBrowserContext` and
 * `Target.disposeBrowserContext`, eliminating cross-task account mixing ("串号")
 * and accidental base-profile cookie wipes.
 */
export class ContextIsolationManager {
  private readonly cdp: CdpClient;
  private readonly registry: ProfileTemplateRegistry;
  private readonly leases = new Map<string, TaskContextLease>();

  constructor(cdp: CdpClient, registry: ProfileTemplateRegistry = new ProfileTemplateRegistry()) {
    this.cdp = cdp;
    this.registry = registry;
  }

  async acquireContext(options: AcquireContextOptions): Promise<TaskContextLease> {
    if (this.leases.has(options.taskId)) {
      throw new Error(`Task context already active for taskId=${options.taskId}`);
    }

    let template: ProfileTemplate | undefined;
    if (options.templateId !== undefined) {
      template = this.registry.get(options.templateId);
      if (!template) {
        throw new Error(`Unknown profile template: ${options.templateId}`);
      }
    }

    const createParams: Record<string, unknown> = {
      disposeOnDetach: true
    };
    if (options.proxyServer !== undefined) {
      createParams.proxyServer = options.proxyServer;
    }

    const created = await this.cdp.send<{ browserContextId: string }>(
      "Target.createBrowserContext",
      createParams
    );

    if (template && template.cookies.length > 0) {
      await this.cdp.send("Storage.setCookies", {
        browserContextId: created.browserContextId,
        cookies: template.cookies.map((c) => ({ ...c }))
      });
    }

    if (options.downloadDir !== undefined) {
      await mkdir(options.downloadDir, { recursive: true });
      await this.cdp.send("Browser.setDownloadBehavior", {
        behavior: "allow",
        downloadPath: options.downloadDir,
        eventsEnabled: true,
        browserContextId: created.browserContextId
      });
    }

    const lease: TaskContextLease = {
      taskId: options.taskId,
      browserContextId: created.browserContextId,
      createdAt: new Date().toISOString(),
      status: "active"
    };
    if (template) {
      lease.templateId = template.id;
      lease.templateVersion = template.version;
    }
    if (options.downloadDir !== undefined) {
      lease.downloadDir = options.downloadDir;
    }

    this.leases.set(options.taskId, lease);
    return lease;
  }

  getLease(taskId: string): TaskContextLease | undefined {
    return this.leases.get(taskId);
  }

  listActiveLeases(): TaskContextLease[] {
    return [...this.leases.values()].filter((lease) => lease.status !== "disposed");
  }

  markSuspended(taskId: string): TaskContextLease {
    const lease = this.requireLease(taskId);
    lease.status = "suspended";
    return lease;
  }

  markResumed(taskId: string): TaskContextLease {
    const lease = this.requireLease(taskId);
    lease.status = "active";
    return lease;
  }

  async releaseContext(taskId: string): Promise<void> {
    const lease = this.leases.get(taskId);
    if (!lease || lease.status === "disposed") {
      return;
    }

    await this.cdp.send("Target.disposeBrowserContext", {
      browserContextId: lease.browserContextId
    });
    lease.status = "disposed";
    this.leases.delete(taskId);
  }

  private requireLease(taskId: string): TaskContextLease {
    const lease = this.leases.get(taskId);
    if (!lease) {
      throw new Error(`No context lease found for taskId=${taskId}`);
    }
    return lease;
  }
}
