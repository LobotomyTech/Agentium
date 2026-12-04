#!/usr/bin/env node
import { existsSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { WebSocketCdpClient } from "./cdp/client.js";
import {
  discoverLocalBrowserProfiles,
  importLocalBrowserProfile,
  listManagedProfiles,
  type LocalBrowserSource
} from "./context/profile-store.js";
import { AgentiumDaemon, getDefaultStateDir } from "./daemon/daemon.js";
import { AgentiumPage } from "./runtime/page.js";
import { PermissionPolicyEngine } from "./permissions/policy.js";

interface CliActiveTabState {
  browserContextId: string;
  targetId: string;
  url?: string;
}

function getFlagValue(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) {
    return undefined;
  }
  return args[idx + 1];
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function printUsage(): void {
  console.log(`Agentium CLI v0.1 - Agent-native Chromium runtime

Usage:
  agentium daemon start [--headful] [--profile <id>] [--state-dir <dir>]
  agentium daemon status [--state-dir <dir>]
  agentium daemon stop [--state-dir <dir>]
  agentium profile discover
  agentium profile list [--state-dir <dir>]
  agentium profile import --from <chrome|ego|custom> --name <id> [--source-dir <dir>]
  agentium open <url> [--state-dir <dir>]
  agentium snapshot [--state-dir <dir>]
  agentium click <refOrSelector> [--state-dir <dir>]
  agentium fill <refOrSelector> <text> [--state-dir <dir>]
  agentium screenshot <outPath> [--state-dir <dir>]
  agentium eval <expression> [--state-dir <dir>]
`);
}

async function attachActivePage(
  daemon: AgentiumDaemon,
  cdp: WebSocketCdpClient,
  createIfMissing = false
): Promise<{ page: AgentiumPage; tabState: CliActiveTabState }> {
  const sessionPath = path.join(daemon.stateDir, "cli-tab.json");
  let tabState: CliActiveTabState | undefined;

  if (existsSync(sessionPath)) {
    try {
      tabState = JSON.parse(await readFile(sessionPath, "utf8")) as CliActiveTabState;
    } catch {
      tabState = undefined;
    }
  }

  if (tabState) {
    try {
      const attached = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId: tabState.targetId,
        flatten: true
      });
      const page = new AgentiumPage({
        cdp,
        sessionId: attached.sessionId,
        targetId: tabState.targetId,
        browserContextId: tabState.browserContextId,
        label: "cli",
        permissionEngine: new PermissionPolicyEngine()
      });
      await page.init();
      return { page, tabState };
    } catch {
      tabState = undefined;
    }
  }

  if (!createIfMissing) {
    throw new Error("No active CLI page found. Run `agentium open <url>` first.");
  }

  const ctx = await cdp.send<{ browserContextId: string }>("Target.createBrowserContext", {
    disposeOnDetach: false
  });
  const target = await cdp.send<{ targetId: string }>("Target.createTarget", {
    url: "about:blank",
    browserContextId: ctx.browserContextId
  });
  const attached = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
    targetId: target.targetId,
    flatten: true
  });

  tabState = {
    browserContextId: ctx.browserContextId,
    targetId: target.targetId
  };
  await writeFile(sessionPath, JSON.stringify(tabState, null, 2), "utf8");

  const page = new AgentiumPage({
    cdp,
    sessionId: attached.sessionId,
    targetId: target.targetId,
    browserContextId: ctx.browserContextId,
    label: "cli",
    permissionEngine: new PermissionPolicyEngine()
  });
  await page.init();
  return { page, tabState };
}

export async function runCli(argv: readonly string[]): Promise<number> {
  if (argv.length === 0 || hasFlag(argv, "--help") || hasFlag(argv, "-h")) {
    printUsage();
    return 0;
  }

  const stateDir = getFlagValue(argv, "--state-dir") ?? getDefaultStateDir();
  const [cmd, sub] = argv;

  if (cmd === "daemon") {
    const profileId = getFlagValue(argv, "--profile") ?? "default";
    const daemon = new AgentiumDaemon({
      stateDir,
      userDataDir: path.join(stateDir, "profiles", profileId),
      headless: !hasFlag(argv, "--headful"),
      detached: true
    });

    if (sub === "start") {
      const state = hasFlag(argv, "--headful")
        ? await daemon.setHeadless(false)
        : await daemon.start();
      const cdp = await daemon.getClient();
      const version = await cdp.send<{ product: string }>("Browser.getVersion");
      console.log(JSON.stringify({ status: "running", ...state, product: version.product }, null, 2));
      await cdp.close();
      return 0;
    }

    if (sub === "status") {
      const existing = await daemon.tryAttachExisting();
      if (!existing) {
        console.log(JSON.stringify({ status: "stopped" }, null, 2));
        return 0;
      }
      const cdp = await daemon.getClient();
      const version = await cdp.send<{ product: string }>("Browser.getVersion");
      console.log(JSON.stringify({ status: "running", ...existing, product: version.product }, null, 2));
      await cdp.close();
      return 0;
    }

    if (sub === "stop") {
      await daemon.tryAttachExisting();
      await daemon.stop();
      await rm(path.join(stateDir, "cli-tab.json"), { force: true });
      console.log(JSON.stringify({ status: "stopped" }, null, 2));
      return 0;
    }
  }

  if (cmd === "profile") {
    if (sub === "discover") {
      const candidates = await discoverLocalBrowserProfiles();
      console.log(JSON.stringify(candidates, null, 2));
      return 0;
    }
    if (sub === "list") {
      const profiles = await listManagedProfiles(stateDir);
      console.log(JSON.stringify(profiles, null, 2));
      return 0;
    }
    if (sub === "import") {
      const source = (getFlagValue(argv, "--from") ?? "chrome") as LocalBrowserSource;
      const targetProfileId = getFlagValue(argv, "--name");
      let sourceDir = getFlagValue(argv, "--source-dir");
      if (!targetProfileId) {
        throw new Error("Missing required flag: --name <id>");
      }
      if (!sourceDir) {
        const discovered = await discoverLocalBrowserProfiles();
        const match = discovered.find((d) => d.source === source);
        if (!match) {
          throw new Error(`No local ${source} profile found; specify --source-dir explicitly.`);
        }
        sourceDir = match.sourceDir;
      }
      const record = await importLocalBrowserProfile({
        source,
        sourceDir,
        targetProfileId,
        stateDir
      });
      console.log(JSON.stringify(record, null, 2));
      return 0;
    }
  }

  const daemon = new AgentiumDaemon({ stateDir, detached: true });
  await daemon.start();
  const cdp = await daemon.getClient();

  try {
    if (cmd === "open") {
      const url = sub;
      if (!url) {
        throw new Error("Usage: agentium open <url>");
      }
      const { page } = await attachActivePage(daemon, cdp, true);
      await page.goto(url);
      const snap = await page.snapshot();
      console.log(snap.formatText());
      return 0;
    }

    if (cmd === "snapshot") {
      const { page } = await attachActivePage(daemon, cdp, false);
      const snap = await page.snapshot();
      console.log(snap.formatText());
      return 0;
    }

    if (cmd === "click") {
      const target = sub;
      if (!target) {
        throw new Error("Usage: agentium click <refOrSelector>");
      }
      const { page } = await attachActivePage(daemon, cdp, false);
      if (target.startsWith("@") || /^e\d+$/.test(target)) {
        await page.snapshot();
      }
      await page.click(target);
      console.log(`clicked ${target}`);
      return 0;
    }

    if (cmd === "fill") {
      const target = sub;
      const value = argv[2];
      if (!target || value === undefined) {
        throw new Error("Usage: agentium fill <refOrSelector> <text>");
      }
      const { page } = await attachActivePage(daemon, cdp, false);
      if (target.startsWith("@") || /^e\d+$/.test(target)) {
        await page.snapshot();
      }
      await page.fill(target, value);
      console.log(`filled ${target}`);
      return 0;
    }

    if (cmd === "screenshot") {
      const outPath = sub;
      if (!outPath) {
        throw new Error("Usage: agentium screenshot <outPath>");
      }
      const { page } = await attachActivePage(daemon, cdp, false);
      await page.screenshot({ path: path.resolve(outPath) });
      console.log(path.resolve(outPath));
      return 0;
    }

    if (cmd === "eval") {
      const expr = sub;
      if (!expr) {
        throw new Error("Usage: agentium eval <expression>");
      }
      const { page } = await attachActivePage(daemon, cdp, false);
      const value = await page.evaluate(expr);
      console.log(JSON.stringify(value, null, 2));
      return 0;
    }

    printUsage();
    return 1;
  } finally {
    await cdp.close();
  }
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]).endsWith(path.join("dist", "src", "cli.js"));
if (isEntrypoint) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    });
}
