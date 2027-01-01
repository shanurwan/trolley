import type { Page } from "playwright";
import { redactPaymentSecrets } from "../payment/provider.js";
import { cents, dollarsToCents, isZeroDecimalCurrency, type Cents } from "../types/money.js";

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
  readonly shopifyDomain?: string;
  readonly platformHint: "shopify" | "woocommerce" | "bigcommerce" | "unknown";
}

export interface CompactPageSnapshot {
  readonly url: string;
  readonly title: string;
  readonly elements: readonly IndexedElement[];
  readonly preTickedCheckboxes: readonly string[];
  readonly visiblePriceLines: readonly string[];
  /** Ordered visible text lines (redacted) for multi-line label -> price pairing. */
  readonly allVisibleLines: readonly string[];
  /** Quantity detected from visible quantity inputs (if present on cart/checkout). */
  readonly detectedQuantity?: number;
  readonly summaryText: string;
  readonly productMetadata: ProductMetadata;
}

const MAX_ELEMENTS = 80;
const MAX_SUMMARY_CHARS = 4000;
const MAX_LINE_LENGTH = 500;
const EXPIRY_CONTEXT_PATTERN =
  /\b(exp(?:iry|iration)?|valid\s*thru)\s*[:=]?\s*(0?[1-9]|1[0-2])\s*\/\s*(\d{2}|\d{4})\b/gi;

function scrubSensitive(text: string): string {
  return redactPaymentSecrets(text).replace(EXPIRY_CONTEXT_PATTERN, "$1=[REDACTED_EXP]");
}

interface RawSnapshotResult {
  elements: Array<{
    index: number;
    tag: string;
    role: string;
    name: string;
    type?: string;
    checked?: boolean;
    disabled?: boolean;
    selectorHint: string;
  }>;
  preTickedCheckboxes: string[];
  visiblePriceLines: string[];
  allVisibleLines: string[];
  detectedQuantity?: number;
  summaryText: string;
  ldTitle?: string;
  ldPriceRaw?: string;
  ldCurrency?: string;
  ldAvailability?: string;
  shopifyDomain?: string;
  platformHint: "shopify" | "woocommerce" | "bigcommerce" | "unknown";
}

// Executed as plain JS inside Chromium so bundlers (tsx/esbuild keepNames __name) cannot break page.evaluate.
const SNAPSHOT_EVAL_FN = `function(opts) {
  var maxElements = opts.maxElements;
  var maxSummaryChars = opts.maxSummaryChars;
  var maxLineLength = opts.maxLineLength;
  var SENSITIVE_ATTR_RE = /password|passwd|pwd|passcode|card[-_ ]?(num|no|notes|info|data|details|holder|input)|ccnum|cc[-_]|cvc|cvv|csc|security[-_ ]?code|expir|exp[-_ ]?(month|year|date)|pan\\b|\\bpin\\b/i;

  function escapeAttr(val) {
    return val.replace(/[\\r\\n]+/g, " ").replace(/\\\\/g, "\\\\\\\\").replace(/"/g, '\\\\"').trim().slice(0, 80);
  }

  function isVisible(el) {
    var style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
      return false;
    }
    var rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function collectAllNodes(root) {
    var out = [];
    var stack = [root];
    while (stack.length > 0 && out.length < 4000) {
      var cur = stack.pop();
      var children = cur.children;
      for (var i = children.length - 1; i >= 0; i--) {
        var child = children[i];
        out.push(child);
        if (child.shadowRoot) stack.push(child.shadowRoot);
        stack.push(child);
      }
    }
    return out;
  }

  function getLabelText(el) {
    var aria = el.getAttribute("aria-label");
    if (aria) return aria.trim().slice(0, 120);
    if (el.id) {
      var root = el.getRootNode();
      var lbl = root && root.querySelector ? root.querySelector('label[for="' + CSS.escape(el.id) + '"]') : null;
      if (lbl && lbl.textContent) return lbl.textContent.replace(/\\s+/g, " ").trim().slice(0, 120);
    }
    var wrappingLabel = el.closest("label");
    if (wrappingLabel && wrappingLabel.textContent) {
      return wrappingLabel.textContent.replace(/\\s+/g, " ").trim().slice(0, 120);
    }
    if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
      return (el.getAttribute("placeholder") || el.getAttribute("name") || "").trim().slice(0, 120);
    }
    return (el.innerText || el.textContent || el.getAttribute("placeholder") || "")
      .replace(/\\s+/g, " ")
      .trim()
      .slice(0, 120);
  }

  function isSensitiveControl(el, labelText) {
    var tag = el.tagName;
    var isEditable = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable || el.getAttribute("contenteditable") === "true";
    if (!isEditable) return false;
    var type = (el.type || "").toLowerCase();
    if (type === "password") return true;
    var fingerprint = [
      el.autocomplete || "",
      el.name || "",
      el.id || "",
      el.getAttribute("placeholder") || "",
      el.getAttribute("aria-label") || "",
      labelText
    ].join(" ");
    return SENSITIVE_ATTR_RE.test(fingerprint);
  }

  function buildSelectorHint(el) {
    if (el.id) return "#" + CSS.escape(el.id);
    var testId = el.getAttribute("data-testid");
    if (testId) return '[data-testid="' + escapeAttr(testId) + '"]';
    var dataTest = el.getAttribute("data-test");
    if (dataTest) return '[data-test="' + escapeAttr(dataTest) + '"]';
    var aria = el.getAttribute("aria-label");
    if (aria) return el.tagName.toLowerCase() + '[aria-label="' + escapeAttr(aria) + '"]';
    var nameAttr = el.getAttribute("name");
    if (nameAttr) return el.tagName.toLowerCase() + '[name="' + escapeAttr(nameAttr) + '"]';
    return el.tagName.toLowerCase();
  }

  var INTERACTIVE_TAGS = { BUTTON: 1, INPUT: 1, SELECT: 1, TEXTAREA: 1 };
  var INTERACTIVE_ROLES = { button: 1, checkbox: 1, radio: 1, tab: 1 };
  var allNodes = collectAllNodes(document);
  var elements = [];
  var preTickedCheckboxes = [];
  var idx = 1;

  for (var i = 0; i < allNodes.length; i++) {
    var node = allNodes[i];
    var roleAttr = (node.getAttribute("role") || "").toLowerCase();
    var isInteractive =
      Boolean(INTERACTIVE_TAGS[node.tagName]) ||
      (node.tagName === "A" && node.hasAttribute("href")) ||
      Boolean(INTERACTIVE_ROLES[roleAttr]) ||
      Boolean(node.isContentEditable);

    if (!isInteractive || !isVisible(node)) continue;
    var name = getLabelText(node);
    if (isSensitiveControl(node, name)) continue;

    var tag = node.tagName.toLowerCase();
    var role = roleAttr || tag;
    var type = tag === "input" ? (node.type || "text").toLowerCase() : undefined;
    var checked = (type === "checkbox" || type === "radio")
      ? Boolean(node.checked)
      : (node.getAttribute("aria-checked") === "true" ? true : undefined);
    var disabled = Boolean(node.disabled) || node.getAttribute("aria-disabled") === "true";

    if ((type === "checkbox" || role === "checkbox") && checked && name) {
      preTickedCheckboxes.push(name);
    }

    if (elements.length < maxElements) {
      var item = {
        index: idx++,
        tag: tag,
        role: role,
        name: name,
        selectorHint: buildSelectorHint(node)
      };
      if (type) item.type = type;
      if (checked !== undefined) item.checked = checked;
      if (disabled) item.disabled = true;
      elements.push(item);
    }
  }

  var bodyText = (document.body ? document.body.innerText : "").replace(/\\r/g, "");
  var splitLines = bodyText.split("\\n");
  var allVisibleLines = [];
  for (var j = 0; j < splitLines.length; j++) {
    var cleaned = splitLines[j].replace(/\\s+/g, " ").trim();
    if (cleaned.length > 0 && cleaned.length <= maxLineLength) {
      allVisibleLines.push(cleaned);
    }
  }

  var PRICE_OR_TERMS_RE = /(\\$|€|£|¥|\\bUSD\\b|\\bMYR\\b|\\bRM\\b|\\bCAD\\b|\\bAUD\\b|\\bEUR\\b|\\bGBP\\b|\\bJPY\\b|subtotal|shipping|delivery|tax|vat|gst|discount|promo|total|quantity|qty|every\\s+\\d+\\s+(day|week|month)|per\\s+(month|week|year)|\\/mo\\b|\\/yr\\b|each\\s+(month|week)|recurring|membership|subscribe|auto[\\s-]?renew)/i;
  var RECURRING_RE = /every\\s+\\d+\\s+(day|week|month)|per\\s+(month|week|year)|\\/mo\\b|each\\s+(month|week)|recurring|membership|subscribe|auto[\\s-]?renew/i;

  var matchedLines = [];
  var recurringLines = [];
  for (var k = 0; k < allVisibleLines.length; k++) {
    var line = allVisibleLines[k];
    if (PRICE_OR_TERMS_RE.test(line)) {
      matchedLines.push(line);
      if (RECURRING_RE.test(line)) recurringLines.push(line);
    }
  }

  var tailPriceLines = matchedLines.slice(-60);
  var seen = {};
  var visiblePriceLines = [];
  var combined = tailPriceLines.concat(recurringLines);
  for (var m = 0; m < combined.length; m++) {
    if (!seen[combined[m]]) {
      seen[combined[m]] = true;
      visiblePriceLines.push(combined[m]);
    }
  }

  var summaryText = visiblePriceLines.join(" | ").slice(-maxSummaryChars);

  var jsonLdScripts = document.querySelectorAll('script[type="application/ld+json"]');
  var ldTitle, ldPriceRaw, ldCurrency, ldAvailability;

  function scanNode(obj) {
    if (!obj || typeof obj !== "object") return;
    if (Array.isArray(obj)) {
      for (var x = 0; x < obj.length; x++) scanNode(obj[x]);
      return;
    }
    var rawType = obj["@type"];
    var isProduct = rawType === "Product" || (Array.isArray(rawType) && rawType.indexOf("Product") !== -1);
    if (isProduct) {
      if (typeof obj.name === "string" && !ldTitle) ldTitle = obj.name.trim();
      var offers = obj.offers;
      var offerList = Array.isArray(offers) ? offers : (offers ? [offers] : []);
      for (var y = 0; y < offerList.length; y++) {
        var o = offerList[y];
        if (!o || typeof o !== "object") continue;
        var rawPrice = o.price !== undefined ? o.price : o.lowPrice;
        if (rawPrice !== undefined && ldPriceRaw === undefined) ldPriceRaw = String(rawPrice).trim();
        if (typeof o.priceCurrency === "string" && !ldCurrency) ldCurrency = o.priceCurrency.toUpperCase();
        if (typeof o.availability === "string" && !ldAvailability) ldAvailability = o.availability;
      }
    }
    if (obj["@graph"]) scanNode(obj["@graph"]);
  }

  for (var s = 0; s < jsonLdScripts.length; s++) {
    try {
      scanNode(JSON.parse(jsonLdScripts[s].textContent || "{}"));
    } catch (e) {}
  }

  var htmlHead = document.documentElement ? document.documentElement.outerHTML.slice(0, 15000) : "";
  var platformHint = "unknown";
  if ("Shopify" in window || /cdn\\.shopify\\.com|myshopify\\.com|shopify-section/i.test(htmlHead)) {
    platformHint = "shopify";
  } else if (/woocommerce|wc-block|wp-content\\/plugins\\/woocommerce/i.test(htmlHead)) {
    platformHint = "woocommerce";
  } else if (/bigcommerce|cdn11\\.bigcommerce\\.com|bc-sf-filter/i.test(htmlHead)) {
    platformHint = "bigcommerce";
  }

  var shopifyDomain;
  try {
    if (window.Shopify && typeof window.Shopify.shop === "string" && /\\.myshopify\\.com$/i.test(window.Shopify.shop.trim())) {
      shopifyDomain = window.Shopify.shop.trim().toLowerCase();
    }
  } catch (e) {}

  var detectedQuantity;
  for (var qi = 0; qi < allNodes.length; qi++) {
    var qNode = allNodes[qi];
    if (qNode.tagName !== "INPUT" || !isVisible(qNode)) continue;
    var qMeta = (qNode.name || "") + " " + (qNode.id || "") + " " + (qNode.getAttribute("aria-label") || "");
    if (/\\b(qty|quantity)\\b/i.test(qMeta)) {
      var qVal = parseInt(qNode.value || "", 10);
      if (Number.isInteger(qVal) && qVal >= 1 && qVal <= 999) {
        detectedQuantity = qVal;
        break;
      }
    }
  }

  return {
    elements: elements,
    preTickedCheckboxes: preTickedCheckboxes,
    visiblePriceLines: visiblePriceLines,
    allVisibleLines: allVisibleLines.slice(-200),
    detectedQuantity: detectedQuantity,
    summaryText: summaryText,
    ldTitle: ldTitle,
    ldPriceRaw: ldPriceRaw,
    ldCurrency: ldCurrency,
    ldAvailability: ldAvailability,
    shopifyDomain: shopifyDomain,
    platformHint: platformHint
  };
}`;

/**
 * Captures a compact, bounded indexed view of interactive elements (light DOM + open Shadow DOM),
 * structured JSON-LD product metadata, pre-ticked checkboxes, and visible price/terms lines.
 */
export async function captureCompactSnapshot(page: Page): Promise<CompactPageSnapshot> {
  const url = page.url();
  const title = scrubSensitive(await page.title().catch(() => ""));

  const args = {
    maxElements: MAX_ELEMENTS,
    maxSummaryChars: MAX_SUMMARY_CHARS,
    maxLineLength: MAX_LINE_LENGTH,
  };
  const raw = (await page.evaluate(`(${SNAPSHOT_EVAL_FN})(${JSON.stringify(args)})`)) as RawSnapshotResult;

  const parsedLdCents = raw.ldPriceRaw
    ? parseJsonLdPriceToCents(raw.ldPriceRaw, raw.ldCurrency)
    : undefined;
  const productMetadata: ProductMetadata = {
    platformHint: raw.platformHint,
    ...(raw.ldTitle ? { title: scrubSensitive(raw.ldTitle) } : {}),
    ...(parsedLdCents !== undefined ? { priceCents: parsedLdCents } : {}),
    ...(raw.ldCurrency ? { currency: raw.ldCurrency } : {}),
    ...(raw.ldAvailability ? { availability: raw.ldAvailability } : {}),
    ...(raw.shopifyDomain ? { shopifyDomain: raw.shopifyDomain } : {}),
  };

  return {
    url,
    title,
    elements: raw.elements.map((e) => ({ ...e, name: scrubSensitive(e.name) })),
    preTickedCheckboxes: raw.preTickedCheckboxes.map(scrubSensitive),
    visiblePriceLines: raw.visiblePriceLines.map(scrubSensitive),
    allVisibleLines: raw.allVisibleLines.map(scrubSensitive),
    ...(raw.detectedQuantity !== undefined ? { detectedQuantity: raw.detectedQuantity } : {}),
    summaryText: scrubSensitive(raw.summaryText),
    productMetadata,
  };
}

/**
 * Parses Schema.org JSON-LD prices where "." is ALWAYS the decimal separator (never thousands).
 */
export function parseJsonLdPriceToCents(raw: string, currency = "USD"): Cents | undefined {
  const cleaned = raw.replace(/[^0-9.,]/g, "").trim();
  if (!cleaned) return undefined;

  let normalized = cleaned;
  const lastComma = cleaned.lastIndexOf(",");
  const lastDot = cleaned.lastIndexOf(".");
  if (lastComma > -1 && lastDot > -1) {
    normalized = lastComma > lastDot ? cleaned.replaceAll(".", "").replace(",", ".") : cleaned.replaceAll(",", "");
  } else if (lastComma > -1) {
    const decimals = cleaned.length - lastComma - 1;
    normalized = decimals === 1 || decimals === 2 ? cleaned.replace(",", ".") : cleaned.replaceAll(",", "");
  }

  const num = Number(normalized);
  if (!Number.isFinite(num) || num < 0) return undefined;
  return isZeroDecimalCurrency(currency) ? cents(Math.round(num)) : dollarsToCents(num);
}

/**
 * Parses visible storefront prices cleanly across US, European, and zero-decimal locales:
 * - "49.99" -> 4999, "49,99" -> 4999
 * - "1,234.56" -> 123456, "1.234,56" -> 123456
 * - "1.234" (lone dot + 3 digits = European thousands!) -> 123400 (or 1234 for JPY)
 * - "5.5" -> 550
 * - "5000" (JPY) -> 5000
 */
export function parseLocaleDecimalToCents(raw: string, currency = "USD"): Cents | undefined {
  const cleaned = raw.replace(/[^0-9.,]/g, "").trim();
  if (!cleaned) return undefined;

  let normalized = cleaned;
  const lastComma = cleaned.lastIndexOf(",");
  const lastDot = cleaned.lastIndexOf(".");

  if (lastComma > -1 && lastDot > -1) {
    if (lastComma > lastDot) {
      normalized = cleaned.replaceAll(".", "").replace(",", ".");
    } else {
      normalized = cleaned.replaceAll(",", "");
    }
  } else if (lastComma > -1) {
    const decimals = cleaned.length - lastComma - 1;
    normalized =
      decimals === 1 || decimals === 2 ? cleaned.replace(",", ".") : cleaned.replaceAll(",", "");
  } else if (lastDot > -1) {
    // Handle European thousands separator: "1.234" or "1.234.567" (every group after a dot has 3 digits).
    const parts = cleaned.split(".");
    const isThousandsGrouped =
      parts.length >= 2 &&
      parts[0]!.length >= 1 &&
      parts[0]!.length <= 3 &&
      parts.slice(1).every((p) => p.length === 3);
    normalized = isThousandsGrouped ? parts.join("") : cleaned;
  }

  const num = Number(normalized);
  if (!Number.isFinite(num) || num < 0) return undefined;
  return isZeroDecimalCurrency(currency) ? cents(Math.round(num)) : dollarsToCents(num);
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

  const prices = snapshot.visiblePriceLines.slice(-20).join("\n");
  return scrubSensitive(
    `${header}\n\nInteractive Elements:\n${elements}\n\nVisible Price/Terms Lines:\n${prices}`,
  );
}
