import type { Page } from "playwright";
import { dollarsToCents, type Cents } from "../types/money.js";

export interface IndexedElement {
  readonly index: number;
  readonly tag: string;
  readonly role: string;
  readonly name: string;
  readonly type?: string;
  readonly checked?: boolean;
  readonly disabled?: boolean;
  readonly selectorHint: string;
}

export interface ProductMetadata {
  readonly title?: string;
  readonly priceCents?: Cents;
  readonly currency?: string;
  readonly availability?: string;
  readonly platformHint: "shopify" | "woocommerce" | "bigcommerce" | "unknown";
}

export interface CompactPageSnapshot {
  readonly url: string;
  readonly title: string;
  readonly elements: readonly IndexedElement[];
  readonly preTickedCheckboxes: readonly string[];
  readonly visiblePriceLines: readonly string[];
  readonly summaryText: string;
  readonly productMetadata: ProductMetadata;
}

const MAX_ELEMENTS = 80;
const MAX_SUMMARY_CHARS = 2000;

/**
 * Captures a compact, bounded indexed view of interactive elements, structured JSON-LD
 * product metadata, pre-ticked checkboxes, and visible price lines.
 *
 * Security invariant: skips password fields and card inputs so sensitive values are never
 * serialized into snapshots or LLM contexts.
 */
export async function captureCompactSnapshot(page: Page): Promise<CompactPageSnapshot> {
  const url = page.url();
  const title = await page.title().catch(() => "");

  const raw = await page.evaluate(
    ({ maxElements, maxSummaryChars }) => {
      const isVisible = (el: Element): boolean => {
        const htmlEl = el as HTMLElement;
        const style = window.getComputedStyle(htmlEl);
        if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
          return false;
        }
        const rect = htmlEl.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };

      const isSensitiveInput = (el: Element): boolean => {
        if (el.tagName !== "INPUT") return false;
        const input = el as HTMLInputElement;
        const type = (input.type || "").toLowerCase();
        const ac = (input.autocomplete || "").toLowerCase();
        const name = (input.name || "").toLowerCase();
        const id = (input.id || "").toLowerCase();
        return (
          type === "password" ||
          ac.includes("cc-") ||
          /card[-_ ]?number|cvc|cvv|pan\b|expir/i.test(`${name} ${id}`)
        );
      };

      const buildSelectorHint = (el: Element): string => {
        const htmlEl = el as HTMLElement;
        if (htmlEl.id) return `#${CSS.escape(htmlEl.id)}`;
        const testId = htmlEl.getAttribute("data-testid") || htmlEl.getAttribute("data-test");
        if (testId) return `[data-testid="${testId}"]`;
        const aria = htmlEl.getAttribute("aria-label");
        if (aria) return `${el.tagName.toLowerCase()}[aria-label="${aria.slice(0, 60).replaceAll('"', '\\"')}"]`;
        const nameAttr = htmlEl.getAttribute("name");
        if (nameAttr) return `${el.tagName.toLowerCase()}[name="${nameAttr.slice(0, 60).replaceAll('"', '\\"')}"]`;
        return el.tagName.toLowerCase();
      };

      const getLabelText = (el: Element): string => {
        const htmlEl = el as HTMLElement;
        const aria = htmlEl.getAttribute("aria-label");
        if (aria) return aria.trim();
        if (htmlEl.id) {
          const lbl = document.querySelector(`label[for="${CSS.escape(htmlEl.id)}"]`);
          if (lbl?.textContent) return lbl.textContent.trim();
        }
        const wrappingLabel = el.closest("label");
        if (wrappingLabel?.textContent) return wrappingLabel.textContent.trim();
        return (htmlEl.innerText || htmlEl.textContent || htmlEl.getAttribute("placeholder") || "")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 120);
      };

      const interactiveNodes = Array.from(
        document.querySelectorAll(
          'button, a[href], input, select, textarea, [role="button"], [role="checkbox"], [role="radio"], [role="tab"]',
        ),
      );

      const elements: Array<{
        index: number;
        tag: string;
        role: string;
        name: string;
        type?: string;
        checked?: boolean;
        disabled?: boolean;
        selectorHint: string;
      }> = [];
      const preTickedCheckboxes: string[] = [];

      let idx = 1;
      for (const node of interactiveNodes) {
        if (!isVisible(node) || isSensitiveInput(node)) continue;
        const tag = node.tagName.toLowerCase();
        const role = node.getAttribute("role") || tag;
        const name = getLabelText(node);
        const input = node as HTMLInputElement;
        const type = tag === "input" ? (input.type || "text").toLowerCase() : undefined;
        const checked =
          type === "checkbox" || type === "radio"
            ? Boolean(input.checked)
            : node.getAttribute("aria-checked") === "true"
              ? true
              : undefined;
        const disabled = (node as HTMLButtonElement).disabled || node.getAttribute("aria-disabled") === "true";

        if ((type === "checkbox" || role === "checkbox") && checked && name) {
          preTickedCheckboxes.push(name);
        }

        if (elements.length < maxElements) {
          elements.push({
            index: idx++,
            tag,
            role,
            name,
            ...(type ? { type } : {}),
            ...(checked !== undefined ? { checked } : {}),
            ...(disabled ? { disabled: true } : {}),
            selectorHint: buildSelectorHint(node),
          });
        }
      }

      // Extract visible price / total / shipping / recurring text lines.
      const bodyText = (document.body?.innerText || "").replace(/\r/g, "");
      const lines = bodyText
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && l.length < 180);

      const visiblePriceLines = lines
        .filter((line) =>
          /(\$|\bUSD\b|\bMYR\b|\bRM\b|€|£|subtotal|shipping|delivery|tax|discount|total|every\s+\d+\s+(day|week|month)|subscribe|auto[\s-]?renew)/i.test(
            line,
          ),
        )
        .slice(0, 40);

      const summaryText = visiblePriceLines.join(" | ").slice(0, maxSummaryChars);

      // Parse JSON-LD Product schemas (works on Shopify, WooCommerce, BigCommerce, custom).
      const jsonLdScripts = Array.from(document.querySelectorAll('script[type="application/ld+json"]'));
      let ldTitle: string | undefined;
      let ldPrice: number | undefined;
      let ldCurrency: string | undefined;
      let ldAvailability: string | undefined;

      const scanNode = (obj: unknown): void => {
        if (!obj || typeof obj !== "object") return;
        if (Array.isArray(obj)) {
          obj.forEach(scanNode);
          return;
        }
        const rec = obj as Record<string, unknown>;
        const rawType = rec["@type"];
        const isProduct =
          rawType === "Product" ||
          (Array.isArray(rawType) && rawType.includes("Product"));

        if (isProduct) {
          if (typeof rec.name === "string" && !ldTitle) ldTitle = rec.name.trim();
          const offers = rec.offers;
          const offerList = Array.isArray(offers) ? offers : offers ? [offers] : [];
          for (const off of offerList) {
            if (!off || typeof off !== "object") continue;
            const o = off as Record<string, unknown>;
            const rawPrice = o.price ?? o.lowPrice;
            if (rawPrice !== undefined && ldPrice === undefined) {
              const parsed = Number(String(rawPrice).replace(/[^0-9.]/g, ""));
              if (Number.isFinite(parsed) && parsed >= 0) ldPrice = parsed;
            }
            if (typeof o.priceCurrency === "string" && !ldCurrency) {
              ldCurrency = o.priceCurrency.toUpperCase();
            }
            if (typeof o.availability === "string" && !ldAvailability) {
              ldAvailability = o.availability;
            }
          }
        }

        if (rec["@graph"]) scanNode(rec["@graph"]);
      };

      for (const script of jsonLdScripts) {
        try {
          scanNode(JSON.parse(script.textContent || "{}"));
        } catch {
          // Ignore malformed JSON-LD blocks on real storefronts.
        }
      }

      // Detect platform hints from HTML signals.
      const htmlHead = document.documentElement?.outerHTML.slice(0, 15000) || "";
      let platformHint: "shopify" | "woocommerce" | "bigcommerce" | "unknown" = "unknown";
      if (
        "Shopify" in window ||
        /cdn\.shopify\.com|myshopify\.com|shopify-section/i.test(htmlHead)
      ) {
        platformHint = "shopify";
      } else if (/woocommerce|wc-block|wp-content\/plugins\/woocommerce/i.test(htmlHead)) {
        platformHint = "woocommerce";
      } else if (/bigcommerce|cdn11\.bigcommerce\.com|bc-sf-filter/i.test(htmlHead)) {
        platformHint = "bigcommerce";
      }

      return {
        elements,
        preTickedCheckboxes,
        visiblePriceLines,
        summaryText,
        ldTitle,
        ldPrice,
        ldCurrency,
        ldAvailability,
        platformHint,
      };
    },
    { maxElements: MAX_ELEMENTS, maxSummaryChars: MAX_SUMMARY_CHARS },
  );

  const productMetadata: ProductMetadata = {
    platformHint: raw.platformHint,
    ...(raw.ldTitle ? { title: raw.ldTitle } : {}),
    ...(raw.ldPrice !== undefined ? { priceCents: dollarsToCents(raw.ldPrice) } : {}),
    ...(raw.ldCurrency ? { currency: raw.ldCurrency } : {}),
    ...(raw.ldAvailability ? { availability: raw.ldAvailability } : {}),
  };

  return {
    url,
    title,
    elements: raw.elements,
    preTickedCheckboxes: raw.preTickedCheckboxes,
    visiblePriceLines: raw.visiblePriceLines,
    summaryText: raw.summaryText,
    productMetadata,
  };
}

/**
 * Formats a compact snapshot into a token-efficient text prompt for an Explorer agent.
 */
export function formatSnapshotForAgent(snapshot: CompactPageSnapshot): string {
  const header = `URL: ${snapshot.url}\nTitle: ${snapshot.title}\nPlatform: ${snapshot.productMetadata.platformHint}`;
  const elements = snapshot.elements
    .map((e) => {
      const flags = [
        e.type ? `type=${e.type}` : "",
        e.checked !== undefined ? `checked=${e.checked}` : "",
        e.disabled ? "disabled" : "",
      ]
        .filter(Boolean)
        .join(" ");
      return `[${e.index}] ${e.role} "${e.name}"${flags ? ` (${flags})` : ""}`;
    })
    .join("\n");

  const prices = snapshot.visiblePriceLines.slice(0, 15).join("\n");
  return `${header}\n\nInteractive Elements:\n${elements}\n\nVisible Price/Terms Lines:\n${prices}`;
}
