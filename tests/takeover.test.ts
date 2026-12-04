import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  applyCdpStealth,
  assessHumanChallenge,
  TakeoverCoordinator,
  type CdpClient
} from "../src/index.js";

describe("stealth & targeted takeover protocol", () => {
  it("ignores routine permission prompts and cookie banners, suspending only on CAPTCHA/2FA", () => {
    const routine = assessHumanChallenge({
      url: "https://news.example.com",
      title: "Daily News",
      textExcerpt: "We use cookies to improve your experience. Accept all cookies.",
      hasPermissionPrompt: true,
      hasCookieBanner: true
    });
    assert.equal(routine.requiresTakeover, false);

    const turnstile = assessHumanChallenge({
      url: "https://protected.example.com/login",
      title: "Just a moment...",
      textExcerpt: "Verify you are human by completing the action below.",
      indicators: ["cf-turnstile"]
    });
    assert.equal(turnstile.requiresTakeover, true);
    assert.equal(turnstile.gateType, "captcha");

    const twoFactor = assessHumanChallenge({
      url: "https://auth.example.com/mfa",
      textExcerpt: "Enter the 6-digit code from your authenticator app."
    });
    assert.equal(twoFactor.requiresTakeover, true);
    assert.equal(twoFactor.gateType, "two_factor");
  });

  it("suspends and resumes a human takeover ticket inside the live context", () => {
    const coordinator = new TakeoverCoordinator();
    const assessment = assessHumanChallenge({
      url: "https://example.com/challenge",
      indicators: ["g-recaptcha-response"]
    });

    const ticket = coordinator.suspendForTakeover({
      taskId: "task-42",
      browserContextId: "ctx_42",
      targetId: "target_9",
      assessment,
      remoteBaseUrl: "https://agentium.local:8443/"
    });

    assert.equal(ticket.status, "awaiting_human");
    assert.match(ticket.takeoverEndpoint, /^https:\/\/agentium\.local:8443\/takeover\/tko_/);

    const resumed = coordinator.resumeTicket(ticket.ticketId, "Human solved reCAPTCHA");
    assert.equal(resumed.status, "resumed");
    assert.equal(resumed.resolutionNote, "Human solved reCAPTCHA");
  });

  it("injects CDP stealth init script and User-Agent override", async () => {
    const sent: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
    const mockCdp: CdpClient = {
      async send<T>(method: string, params?: Record<string, unknown>): Promise<T> {
        sent.push({ method, params });
        return { identifier: "script-1" } as T;
      }
    };

    const res = await applyCdpStealth(mockCdp, {
      languages: ["zh-CN", "zh", "en"],
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
      platform: "MacIntel",
      maskWebdriver: true
    });

    assert.equal(res.scriptIdentifier, "script-1");
    assert.equal(sent[0]?.method, "Page.addScriptToEvaluateOnNewDocument");
    assert.match(String(sent[0]?.params?.source), /webdriver/);
    assert.equal(sent[1]?.method, "Emulation.setUserAgentOverride");
    assert.equal(sent[1]?.params?.acceptLanguage, "zh-CN,zh,en");
  });
});
