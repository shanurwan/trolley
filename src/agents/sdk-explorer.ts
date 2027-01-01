import Anthropic from "@anthropic-ai/sdk";
import { formatSnapshotForAgent, type CompactPageSnapshot } from "../browser/ax-snapshot.js";
import type { ExplorerAction, ExplorerRecoveryFn } from "../browser/quote-engine.js";

/**
 * Least-Privilege Explorer Agent (Anthropic tool-use over compact indexed AX snapshots).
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
  model: "claude-haiku-4-5-20251001",
  maxTurns: 10,
  maxCostUsd: 0.1,
  allowedTools: EXPLORER_ALLOWED_TOOLS,
};

/**
 * Validates that no explorer configuration or returned action can ever expose payment tools.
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

export interface MinimalMessagesClient {
  messages: {
    create(params: Anthropic.MessageCreateParamsNonStreaming): Promise<Anthropic.Message>;
  };
}

function estimateAnthropicCostUsd(model: string, inputTokens: number, outputTokens: number): number {
  const lower = model.toLowerCase();
  const [inPerM, outPerM] = lower.includes("opus")
    ? [15, 75]
    : lower.includes("sonnet")
      ? [3, 15]
      : [0.8, 4];
  return Number(((inputTokens * inPerM + outputTokens * outPerM) / 1_000_000).toFixed(6));
}

const STAGE_GOAL: Record<"add_to_cart" | "proceed_to_checkout" | "dismiss_obstacle", string> = {
  add_to_cart:
    "Pick the single interactive element index that adds the product to the shopping cart/bag. Never pick Buy Now, Shop Pay, or PayPal express checkout.",
  proceed_to_checkout:
    "Pick the single interactive element index that opens the cart or proceeds to standard guest checkout. Never pick Shop Pay, PayPal, Apple Pay, or a final Place Order / Pay Now button.",
  dismiss_obstacle:
    "Pick the single interactive element index that safely closes/declines a promotional popup or escapes a Shop Pay modal to guest checkout.",
};

/**
 * Creates a least-privilege Anthropic recovery explorer operating purely on compact indexed
 * accessibility snapshots. The model chooses an element index from the snapshot and deterministic
 * code resolves that index to a vetted selectorHint (never raw arbitrary CSS from the LLM).
 */
export function createAnthropicExplorer(opts?: {
  apiKey?: string;
  model?: string;
  client?: MinimalMessagesClient;
}): ExplorerRecoveryFn {
  const model = opts?.model ?? DEFAULT_EXPLORER_POLICY.model;
  const client: MinimalMessagesClient =
    opts?.client ?? new Anthropic({ apiKey: opts?.apiKey ?? process.env.ANTHROPIC_API_KEY });

  return async ({ stage, snapshot }: { stage: "add_to_cart" | "proceed_to_checkout" | "dismiss_obstacle"; snapshot: CompactPageSnapshot }) => {
    const promptText = formatSnapshotForAgent(snapshot);
    const response = await client.messages.create({
      model,
      max_tokens: 256,
      system:
        "You are a read-only e-commerce navigation helper. You NEVER enter payment details and NEVER submit orders. Choose one element index from the numbered list using the pick_element tool, or return no tool call if no safe matching element exists.",
      tools: [
        {
          name: "pick_element",
          description: "Select a single safe interactive element by its numbered index from the snapshot.",
          input_schema: {
            type: "object",
            properties: {
              tool: {
                type: "string",
                enum: ["browser_click", "browser_dismiss_popup", "browser_escape_login_hijack"],
              },
              elementIndex: {
                type: "integer",
                minimum: 1,
              },
            },
            required: ["tool", "elementIndex"],
          },
        },
      ],
      messages: [
        {
          role: "user",
          content: `Goal: ${STAGE_GOAL[stage]}\n\n${promptText}`,
        },
      ],
    });

    const costUsd = estimateAnthropicCostUsd(
      model,
      response.usage?.input_tokens ?? 0,
      response.usage?.output_tokens ?? 0,
    );

    const toolUse = response.content.find((block) => block.type === "tool_use");
    if (!toolUse || toolUse.type !== "tool_use") {
      return { costUsd };
    }

    if (toolUse.name !== "pick_element") {
      assertExplorerLeastPrivilege([toolUse.name]);
      return { costUsd };
    }

    const input = toolUse.input as { tool?: string; elementIndex?: number };
    if (!input.tool || typeof input.elementIndex !== "number") {
      return { costUsd };
    }

    assertExplorerLeastPrivilege([input.tool]);
    const allowedActionTools = new Set<ExplorerAction["tool"]>([
      "browser_click",
      "browser_dismiss_popup",
      "browser_escape_login_hijack",
    ]);
    if (!allowedActionTools.has(input.tool as ExplorerAction["tool"])) {
      return { costUsd };
    }

    const matchedEl = snapshot.elements.find((e) => e.index === input.elementIndex);
    if (!matchedEl || matchedEl.disabled) {
      return { costUsd };
    }

    return {
      action: {
        tool: input.tool as ExplorerAction["tool"],
        selector: matchedEl.selectorHint,
      },
      costUsd,
    };
  };
}
