import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  AGENTIUM_BASELINE_FLAGS,
  CHROME_FOR_TESTING_ENDPOINTS,
  DEFAULT_CHROME_CHANNEL,
  MINIMUM_CHROME_MILESTONE,
  buildChromiumLaunchArgs,
  resolveChromeLaunchPlan,
  PermissionPolicyEngine,
  matchOriginPattern,
  type CdpClient
} from "../src/index.js";

describe("daemon baseline & permission policy", () => {
  it("targets upstream Chrome / Chrome for Testing with --deny-permission-prompts and CDP args", () => {
    assert.ok(AGENTIUM_BASELINE_FLAGS.includes("--deny-permission-prompts"));
    assert.equal(DEFAULT_CHROME_CHANNEL, "chrome-for-testing");
    assert.ok(MINIMUM_CHROME_MILESTONE >= 130);
    assert.match(CHROME_FOR_TESTING_ENDPOINTS.lastKnownGoodVersions, /chrome-for-testing/);

    const plan = resolveChromeLaunchPlan(
      {
        userDataDir: "/tmp/agentium-daemon",
        remoteDebuggingPort: 9222,
        headless: true
      },
      "darwin"
    );

    assert.equal(plan.channel, "chrome-for-testing");
    assert.ok(plan.executableCandidates[0]?.includes("Google Chrome for Testing"));
    assert.ok(plan.args.includes("--deny-permission-prompts"));
    assert.ok(plan.args.includes("--remote-debugging-port=9222"));
    assert.ok(plan.args.includes("--user-data-dir=/tmp/agentium-daemon"));
    assert.ok(plan.args.includes("--headless=new"));
    assert.ok(plan.args.includes("--disable-blink-features=AutomationControlled"));
    assert.equal(
      buildChromiumLaunchArgs({ userDataDir: "/tmp/a" }).includes("--headless=new"),
      true
    );
  });

  it("matches exact origins and wildcard subdomains accurately", () => {
    assert.equal(matchOriginPattern("*", "https://any.site.test"), true);
    assert.equal(matchOriginPattern("https://maps.example.com", "https://maps.example.com/path"), true);
    assert.equal(matchOriginPattern("https://*.example.com", "https://app.example.com"), true);
    assert.equal(matchOriginPattern("https://*.example.com", "https://evil-example.com"), false);
  });

  it("resolves exact origin overrides above wildcard rules and compiles CDP calls", async () => {
    const engine = new PermissionPolicyEngine({
      defaults: {
        geolocation: "denied",
        notifications: "denied"
      },
      rules: [
        {
          originPattern: "https://*.example.com",
          permissions: { notifications: "granted", geolocation: "denied" }
        },
        {
          originPattern: "https://maps.example.com",
          permissions: { geolocation: "granted" }
        }
      ]
    });

    const resolved = engine.resolveForOrigin("https://maps.example.com/search?q=coffee");
    assert.equal(resolved.geolocation, "granted");
    assert.equal(resolved.notifications, "granted");

    const calls: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
    const mockCdp: CdpClient = {
      async send<T>(method: string, params?: Record<string, unknown>): Promise<T> {
        calls.push({ method, params });
        return {} as T;
      }
    };

    await engine.applyToOrigin(mockCdp, "https://maps.example.com", "ctx_123");

    const grantCall = calls.find((c) => c.method === "Browser.grantPermissions");
    assert.ok(grantCall);
    assert.equal(grantCall.params?.origin, "https://maps.example.com");
    assert.equal(grantCall.params?.browserContextId, "ctx_123");
    assert.ok(
      Array.isArray(grantCall.params?.permissions) &&
        grantCall.params.permissions.includes("geolocation") &&
        grantCall.params.permissions.includes("notifications")
    );

    const deniedMicrophone = calls.find(
      (c) =>
        c.method === "Browser.setPermission" &&
        (c.params?.permission as { name?: string } | undefined)?.name === "microphone"
    );
    assert.ok(deniedMicrophone);
    assert.equal(deniedMicrophone.params?.setting, "denied");
  });
});
