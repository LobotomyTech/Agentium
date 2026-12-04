import { randomUUID } from "node:crypto";
import path from "node:path";
import type { WebSocketCdpClient } from "../cdp/client.js";
import {
  ContextIsolationManager,
  ProfileTemplateRegistry,
  type TaskContextLease
} from "../context/isolation.js";
import { AgentiumDaemon, type AgentiumDaemonOptions } from "../daemon/daemon.js";
import {
  PermissionPolicyEngine,
  type PermissionMatrixConfig
} from "../permissions/policy.js";
import type { StealthProfile } from "../stealth/cdp-stealth.js";
import {
  TakeoverCoordinator,
  assessHumanChallenge,
  type ChallengeAssessment,
  type TakeoverTicket
} from "../takeover/protocol.js";
import { AgentiumPage } from "./page.js";

export interface CreateTaskOptions {
  taskId?: string;
  name?: string;
  templateId?: string;
  downloadDir?: string;
  proxyServer?: string;
  permissionMatrix?: PermissionMatrixConfig;
  stealth?: StealthProfile | false;
}

export interface AgentiumRuntimeOptions {
  daemon?: AgentiumDaemon | AgentiumDaemonOptions;
  registry?: ProfileTemplateRegistry;
  defaultPermissions?: PermissionMatrixConfig;
  remoteTakeoverBaseUrl?: string;
}

export class TaskSession {
  readonly taskId: string;
  readonly name: string;
  readonly lease: TaskContextLease;

  private readonly cdp: WebSocketCdpClient;
  private readonly isolation: ContextIsolationManager;
  private readonly permissions: PermissionPolicyEngine;
  private readonly takeover: TakeoverCoordinator;
  private readonly remoteBaseUrl: string;
  private readonly stealth: StealthProfile | false | undefined;
  private readonly pageMap = new Map<string, AgentiumPage>();
  private pageSeq = 0;

  constructor(params: {
    taskId: string;
    name: string;
    lease: TaskContextLease;
    cdp: WebSocketCdpClient;
    isolation: ContextIsolationManager;
    permissions: PermissionPolicyEngine;
    takeover: TakeoverCoordinator;
    remoteBaseUrl: string;
    stealth?: StealthProfile | false;
  }) {
    this.taskId = params.taskId;
    this.name = params.name;
    this.lease = params.lease;
    this.cdp = params.cdp;
    this.isolation = params.isolation;
    this.permissions = params.permissions;
    this.takeover = params.takeover;
    this.remoteBaseUrl = params.remoteBaseUrl;
    this.stealth = params.stealth;
  }

  get browserContextId(): string {
    return this.lease.browserContextId;
  }

  async newPage(initialUrl?: string): Promise<AgentiumPage> {
    const created = await this.cdp.send<{ targetId: string }>("Target.createTarget", {
      url: "about:blank",
      browserContextId: this.lease.browserContextId
    });

    const attached = await this.cdp.send<{ sessionId: string }>("Target.attachToTarget", {
      targetId: created.targetId,
      flatten: true
    });

    this.pageSeq += 1;
    const label = `p${this.pageSeq}`;
    const pageOpts: ConstructorParameters<typeof AgentiumPage>[0] = {
      cdp: this.cdp,
      sessionId: attached.sessionId,
      targetId: created.targetId,
      browserContextId: this.lease.browserContextId,
      label,
      permissionEngine: this.permissions
    };
    if (this.lease.downloadDir !== undefined) {
      pageOpts.downloadDir = this.lease.downloadDir;
    }
    if (this.stealth !== undefined) {
      pageOpts.stealth = this.stealth;
    }

    const page = new AgentiumPage(pageOpts);
    await page.init();
    this.pageMap.set(label, page);

    if (initialUrl) {
      await page.goto(initialUrl);
    }

    return page;
  }

  page(label: string): AgentiumPage | undefined {
    return this.pageMap.get(label);
  }

  pages(): AgentiumPage[] {
    return [...this.pageMap.values()];
  }

  /**
   * Inspect current page for genuine CAPTCHA / 2FA gates; routine permission prompts never suspend.
   */
  async inspectChallenge(page: AgentiumPage): Promise<ChallengeAssessment> {
    const [url, title, snapshot, indicators] = await Promise.all([
      page.url(),
      page.title(),
      page.snapshot(),
      page.evaluate(() => {
        const found: string[] = [];
        const checks: Array<[string, string]> = [
          [".cf-turnstile, input[name='cf-turnstile-response']", "cf-turnstile"],
          [".g-recaptcha, textarea[name='g-recaptcha-response'], iframe[src*='recaptcha']", "g-recaptcha-response"],
          [".h-captcha, iframe[src*='hcaptcha']", "hcaptcha"],
          ["iframe[src*='arkoselabs'], #arkose", "arkose"],
          ["input[autocomplete='one-time-code']", "one-time code"]
        ];
        for (const [selector, tag] of checks) {
          if (document.querySelector(selector)) {
            found.push(tag);
          }
        }
        return found;
      })
    ]);

    return assessHumanChallenge({
      url,
      title,
      textExcerpt: snapshot.formatText(),
      indicators
    });
  }

  /**
   * Suspend task only when a genuine human gate exists (or explicit manual handOff is requested).
   */
  async handOff(page: AgentiumPage, assessment?: ChallengeAssessment): Promise<TakeoverTicket> {
    const resolvedAssessment = assessment ?? (await this.inspectChallenge(page));
    const effectiveAssessment: ChallengeAssessment = resolvedAssessment.requiresTakeover
      ? resolvedAssessment
      : {
          requiresTakeover: true,
          gateType: "manual_login",
          matchedSignals: ["explicit_handoff"],
          reason: "Explicit human takeover requested."
        };

    this.isolation.markSuspended(this.taskId);
    return this.takeover.suspendForTakeover({
      taskId: this.taskId,
      browserContextId: this.lease.browserContextId,
      targetId: page.targetId,
      assessment: effectiveAssessment,
      remoteBaseUrl: this.remoteBaseUrl
    });
  }

  resume(ticketId: string, note?: string): TakeoverTicket {
    const ticket = this.takeover.resumeTicket(ticketId, note);
    this.isolation.markResumed(this.taskId);
    return ticket;
  }

  async finish(): Promise<void> {
    this.pageMap.clear();
    await this.isolation.releaseContext(this.taskId);
  }
}

/**
 * Top-level Agentium SDK entry point combining Daemon, Context Isolation,
 * Permission Matrix, Accessibility Snapshots, and Targeted Takeover.
 */
export class AgentiumRuntime {
  readonly daemon: AgentiumDaemon;
  readonly registry: ProfileTemplateRegistry;
  readonly takeover: TakeoverCoordinator;

  private readonly defaultPermissions: PermissionMatrixConfig | undefined;
  private readonly remoteTakeoverBaseUrl: string;
  private isolation: ContextIsolationManager | undefined;
  private readonly tasks = new Map<string, TaskSession>();

  constructor(options: AgentiumRuntimeOptions = {}) {
    this.daemon =
      options.daemon instanceof AgentiumDaemon
        ? options.daemon
        : new AgentiumDaemon(options.daemon);
    this.registry = options.registry ?? new ProfileTemplateRegistry();
    this.takeover = new TakeoverCoordinator();
    this.defaultPermissions = options.defaultPermissions;
    this.remoteTakeoverBaseUrl =
      options.remoteTakeoverBaseUrl ?? "http://127.0.0.1:43110";
  }

  async start(): Promise<void> {
    await this.daemon.start();
    const cdp = await this.daemon.getClient();
    if (!this.isolation) {
      this.isolation = new ContextIsolationManager(cdp, this.registry);
    }
  }

  async createTask(options: CreateTaskOptions = {}): Promise<TaskSession> {
    await this.start();
    const cdp = await this.daemon.getClient();
    const isolation = this.isolation!;

    const taskId = options.taskId ?? `task_${randomUUID().slice(0, 8)}`;
    const downloadDir =
      options.downloadDir ?? path.join(this.daemon.stateDir, "downloads", taskId);

    const acquireOpts: Parameters<ContextIsolationManager["acquireContext"]>[0] = {
      taskId,
      downloadDir
    };
    if (options.templateId !== undefined) {
      acquireOpts.templateId = options.templateId;
    }
    if (options.proxyServer !== undefined) {
      acquireOpts.proxyServer = options.proxyServer;
    }

    const lease = await isolation.acquireContext(acquireOpts);
    const permissionEngine = new PermissionPolicyEngine(
      options.permissionMatrix ?? this.defaultPermissions
    );

    const sessionParams: ConstructorParameters<typeof TaskSession>[0] = {
      taskId,
      name: options.name ?? taskId,
      lease,
      cdp,
      isolation,
      permissions: permissionEngine,
      takeover: this.takeover,
      remoteBaseUrl: this.remoteTakeoverBaseUrl
    };
    if (options.stealth !== undefined) {
      sessionParams.stealth = options.stealth;
    }

    const session = new TaskSession(sessionParams);
    this.tasks.set(taskId, session);
    return session;
  }

  getTask(taskId: string): TaskSession | undefined {
    return this.tasks.get(taskId);
  }

  async close(): Promise<void> {
    for (const task of [...this.tasks.values()]) {
      await task.finish().catch(() => undefined);
    }
    this.tasks.clear();
    this.isolation = undefined;
    await this.daemon.stop();
  }
}
