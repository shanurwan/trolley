import type { BasketSnapshot, FailureCode, RunTelemetry } from "../types/checkout.js";
import type { AttemptId, QuoteId } from "../types/money.js";

export interface PaymentExecutionInput {
  readonly attemptId: AttemptId;
  readonly quoteId: QuoteId;
  readonly basket: BasketSnapshot;
  /**
   * Optional Playwright page or frame handle passed directly from browser runtime
   * when executing live cross-origin iframe card fills (Milestone 3).
   */
  readonly browserContextId?: string;
}

export type PaymentExecutionResult =
  | {
      readonly outcome: "succeeded";
      readonly merchantOrderId: string;
      readonly telemetry?: RunTelemetry;
    }
  | {
      /** Verified that no payment was submitted (e.g. validation error before submit). Safe to retry. */
      readonly outcome: "failed_safe";
      readonly failureCode: FailureCode;
      readonly reason: string;
      readonly telemetry?: RunTelemetry;
    }
  | {
      /**
       * Submit occurred or browser/network crashed in flight; merchant confirmation unknown.
       * NEVER automatically retry an ambiguous payment.
       */
      readonly outcome: "ambiguous";
      readonly reason: string;
      readonly telemetry?: RunTelemetry;
    }
  | {
      /** Site requires interactive human step (3-D Secure, bank OTP, CAPTCHA). */
      readonly outcome: "handoff_required";
      readonly challengeType: "3ds" | "otp" | "captcha";
      readonly reason: string;
    };

/**
 * Pluggable payment execution seam.
 * - Milestone 0-3 (personal & CI): LocalVaultProvider / StripeTestProvider
 * - Future SaaS: VirtualCardProvider (single-use merchant-locked cards / Stripe SPT)
 */
export interface PaymentProvider {
  readonly name: string;
  execute(input: PaymentExecutionInput): Promise<PaymentExecutionResult>;
}

// Matches 13 to 19 digit card numbers with optional spaces or dashes.
const PAN_PATTERN = /\b(?:\d[ -]*?){13,19}\b/g;
const CVC_PATTERN = /\b(cvc|cvv|security[_\s-]?code)\s*[:=]\s*\d{3,4}\b/gi;

/**
 * Unconditional card-secrecy guardrail for logs, telemetry, and error strings.
 */
export function redactPaymentSecrets(text: string): string {
  return text
    .replace(PAN_PATTERN, "[REDACTED_PAN]")
    .replace(CVC_PATTERN, "$1=[REDACTED_CVC]");
}
