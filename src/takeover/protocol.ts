import { randomUUID } from "node:crypto";

export type HumanGateType = "captcha" | "two_factor" | "manual_login";

export interface PageObservationSignals {
  url: string;
  title?: string;
  /** Visible text excerpt from snapshot or page summary. */
  textExcerpt?: string;
  /** Active DOM/network indicators collected from CDP or accessibility tree. */
  indicators?: readonly string[];
  /** True if a browser permission prompt was observed (auto-handled, never triggers takeover). */
  hasPermissionPrompt?: boolean;
  /** True if a cookie consent banner was observed (auto-handled, never triggers takeover). */
  hasCookieBanner?: boolean;
}

export interface ChallengeAssessment {
  requiresTakeover: boolean;
  gateType?: HumanGateType;
  matchedSignals: string[];
  reason: string;
}

export type TakeoverTicketStatus = "awaiting_human" | "resumed" | "cancelled" | "expired";

export interface TakeoverTicket {
  ticketId: string;
  taskId: string;
  browserContextId: string;
  targetId: string;
  gateType: HumanGateType;
  reason: string;
  matchedSignals: readonly string[];
  takeoverEndpoint: string;
  status: TakeoverTicketStatus;
  createdAt: string;
  expiresAt: string;
  resolvedAt?: string;
  resolutionNote?: string;
}

export interface CreateTicketInput {
  taskId: string;
  browserContextId: string;
  targetId: string;
  assessment: ChallengeAssessment;
  remoteBaseUrl: string;
  ttlSeconds?: number;
}

const CAPTCHA_PATTERNS: readonly RegExp[] = [
  /recaptcha/i,
  /hcaptcha/i,
  /cf-turnstile|cloudflare.*verify you are human|checking your browser/i,
  /arkose|funcaptcha/i,
  /g-recaptcha-response/i
];

const TWO_FACTOR_PATTERNS: readonly RegExp[] = [
  /two-factor|2fa|two-step verification/i,
  /authenticator app|totp|one-time (?:code|passcode)/i,
  /enter (?:the )?(?:6-digit|verification) code/i,
  /passkey|security key|webauthn/i
];

const MANUAL_LOGIN_PATTERNS: readonly RegExp[] = [
  /scan qr code to sign in/i,
  /enterprise sso required/i
];

function findMatches(haystack: string, patterns: readonly RegExp[]): string[] {
  const matched: string[] = [];
  for (const pattern of patterns) {
    const match = haystack.match(pattern);
    if (match?.[0]) {
      matched.push(match[0]);
    }
  }
  return matched;
}

/**
 * Determines whether page state represents a hard human-only gate (CAPTCHA / 2FA / QR SSO)
 * vs routine dialogs (permission prompts, cookie banners) handled autonomously by Agentium.
 */
export function assessHumanChallenge(signals: PageObservationSignals): ChallengeAssessment {
  const combined = [
    signals.url,
    signals.title ?? "",
    signals.textExcerpt ?? "",
    ...(signals.indicators ?? [])
  ].join("\n");

  const captchaMatches = findMatches(combined, CAPTCHA_PATTERNS);
  if (captchaMatches.length > 0) {
    return {
      requiresTakeover: true,
      gateType: "captcha",
      matchedSignals: captchaMatches,
      reason: "Detected anti-bot CAPTCHA gate requiring human verification."
    };
  }

  const twoFactorMatches = findMatches(combined, TWO_FACTOR_PATTERNS);
  if (twoFactorMatches.length > 0) {
    return {
      requiresTakeover: true,
      gateType: "two_factor",
      matchedSignals: twoFactorMatches,
      reason: "Detected 2FA / Passkey challenge requiring human approval."
    };
  }

  const loginMatches = findMatches(combined, MANUAL_LOGIN_PATTERNS);
  if (loginMatches.length > 0) {
    return {
      requiresTakeover: true,
      gateType: "manual_login",
      matchedSignals: loginMatches,
      reason: "Detected interactive SSO/QR login gate."
    };
  }

  return {
    requiresTakeover: false,
    matchedSignals: [],
    reason: "No CAPTCHA or 2FA gate detected; continue autonomous execution."
  };
}

/**
 * Coordinates async suspend/resume tickets so tasks pause cleanly on CAPTCHA/2FA
 * and resume inside the exact isolated BrowserContext once cleared.
 */
export class TakeoverCoordinator {
  private readonly tickets = new Map<string, TakeoverTicket>();

  suspendForTakeover(input: CreateTicketInput): TakeoverTicket {
    if (!input.assessment.requiresTakeover || !input.assessment.gateType) {
      throw new Error("Cannot create takeover ticket when assessment does not require takeover.");
    }

    const nowMs = Date.now();
    const ttlMs = (input.ttlSeconds ?? 600) * 1000;
    const ticketId = `tko_${randomUUID()}`;
    const base = input.remoteBaseUrl.replace(/\/+$/, "");

    const ticket: TakeoverTicket = {
      ticketId,
      taskId: input.taskId,
      browserContextId: input.browserContextId,
      targetId: input.targetId,
      gateType: input.assessment.gateType,
      reason: input.assessment.reason,
      matchedSignals: [...input.assessment.matchedSignals],
      takeoverEndpoint: `${base}/takeover/${ticketId}?targetId=${encodeURIComponent(input.targetId)}`,
      status: "awaiting_human",
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + ttlMs).toISOString()
    };

    this.tickets.set(ticketId, ticket);
    return ticket;
  }

  getTicket(ticketId: string): TakeoverTicket | undefined {
    return this.tickets.get(ticketId);
  }

  resumeTicket(ticketId: string, resolutionNote?: string, nowMs = Date.now()): TakeoverTicket {
    const ticket = this.requireTicket(ticketId);
    if (ticket.status !== "awaiting_human") {
      throw new Error(`Ticket ${ticketId} is not awaiting human action (status=${ticket.status}).`);
    }
    if (nowMs > Date.parse(ticket.expiresAt)) {
      ticket.status = "expired";
      throw new Error(`Ticket ${ticketId} expired before human takeover completed.`);
    }

    ticket.status = "resumed";
    ticket.resolvedAt = new Date(nowMs).toISOString();
    if (resolutionNote !== undefined) {
      ticket.resolutionNote = resolutionNote;
    }
    return ticket;
  }

  cancelTicket(ticketId: string, reason?: string): TakeoverTicket {
    const ticket = this.requireTicket(ticketId);
    if (ticket.status !== "awaiting_human") {
      throw new Error(`Ticket ${ticketId} cannot be cancelled from status=${ticket.status}.`);
    }

    ticket.status = "cancelled";
    ticket.resolvedAt = new Date().toISOString();
    if (reason !== undefined) {
      ticket.resolutionNote = reason;
    }
    return ticket;
  }

  private requireTicket(ticketId: string): TakeoverTicket {
    const ticket = this.tickets.get(ticketId);
    if (!ticket) {
      throw new Error(`Unknown takeover ticket: ${ticketId}`);
    }
    return ticket;
  }
}
