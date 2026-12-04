import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  AGENTIUM_BASELINE_FLAGS,
  buildChromiumLaunchArgs,
  PermissionPolicyEngine,
  matchOriginPattern,
  type CdpClient
} from "../src/index.js";

describe("daemon baseline & permission policy", () => {
  it("always includes --deny-permission-prompts and CDP websocket port in launch args", () => {
    assert.ok(AGENTIUM_BASELINE_FLAGS.includes("--deny-permission-prompts"));

    const args = buildChromiumLaunchArgs({
      userDataDir: "/tmp/agentium-daemon",
      remoteDebuggingPort: 9222,
      headless: true
    });

    assert.ok(args.includes("--deny-permission-prompts"));
    assert.ok(args.includes("--remote-debugging-port=9222"));
    assert.ok(args.includes("--user-data-dir=/tmp/agentium-daemon"));
    assert.ok(args.includes("--headless=new"));
    assert.ok(args.includes("--disable-blink-features=AutomationControlled"));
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
