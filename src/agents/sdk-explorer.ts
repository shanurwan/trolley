/**
 * Claude Agent SDK Explorer Boundary.
 *
 * Architectural invariant (ADR-001):
 * The explorer agent is strictly granted navigation, DOM inspection, popup dismissal,
 * and cart/shipping reading tools. It is PHYSICALLY DENIED card credentials and any
 * tool capable of submitting a payment.
 */

export const EXPLORER_ALLOWED_TOOLS = [
  "browser_navigate",
  "browser_click",
  "browser_type_non_sensitive",
  "browser_select_variant",
  "browser_dismiss_popup",
  "browser_escape_login_hijack",
  "browser_read_basket_snapshot",
  "browser_detect_challenge",
] as const;

export const EXPLORER_FORBIDDEN_TOOLS = [
  "card_fill_iframe",
  "payment_submit",
  "vault_read_card",
] as const;

export type ExplorerAllowedTool = (typeof EXPLORER_ALLOWED_TOOLS)[number];

export interface ExplorerPolicy {
  readonly model: string;
  readonly maxTurns: number;
  readonly maxCostUsd: number;
  readonly allowedTools: readonly ExplorerAllowedTool[];
}

export const DEFAULT_EXPLORER_POLICY: ExplorerPolicy = {
  model: "claude-sonnet-4-5",
  maxTurns: 15,
  maxCostUsd: 0.15,
  allowedTools: EXPLORER_ALLOWED_TOOLS,
};

/**
 * Validates that no explorer configuration can ever accidentally expose payment tools.
 */
export function assertExplorerLeastPrivilege(toolNames: readonly string[]): void {
  const forbidden = new Set<string>(EXPLORER_FORBIDDEN_TOOLS);
  for (const name of toolNames) {
    if (forbidden.has(name)) {
      throw new Error(
        `Security invariant violation: explorer agent cannot be granted forbidden payment tool '${name}'.`,
      );
    }
  }
}
