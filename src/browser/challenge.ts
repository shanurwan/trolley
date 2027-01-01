import type { Page } from "playwright";

export type PageObstacle =
  | { readonly kind: "none" }
  | {
      /** Interactive human challenge (CAPTCHA / Turnstile / Cloudflare verify). Never bypass; hand off. */
      readonly kind: "challenge_required";
      readonly challengeProvider: "cloudflare" | "recaptcha" | "hcaptcha" | "generic_captcha";
      readonly evidence: string;
    }
  | {
      /** Express wallet/account hijack (e.g. Shop Pay SMS login modal) blocking guest checkout. */
      readonly kind: "shop_pay_hijack";
      readonly escapeSelector?: string;
      readonly evidence: string;
    }
  | {
      /** Cookie banner or promotional newsletter popup with a safe dismiss control. */
      readonly kind: "popup_overlay";
      readonly dismissSelector: string;
      readonly evidence: string;
    };

/**
 * Deterministically inspects the live page for interactive human challenges,
 * Shop Pay / wallet hijacks, or dismissible promotional/cookie overlays.
 */
export async function detectPageObstacle(page: Page): Promise<PageObstacle> {
  const url = page.url();
  const title = await page.title().catch(() => "");

  const result = await page.evaluate(
    ({ pageTitle, pageUrl }) => {
      const bodyText = (document.body?.innerText || "").slice(0, 5000);

      // 1. Challenge / CAPTCHA detection (strict handoff — never bypass).
      if (
        /just a moment|verify you are human|checking your browser|attention required/i.test(pageTitle) ||
        /verify you are human|checking if the site connection is secure/i.test(bodyText) ||
        document.querySelector('iframe[src*="challenges.cloudflare.com"], #cf-challenge-running, .cf-turnstile')
      ) {
        return {
          kind: "challenge_required" as const,
          challengeProvider: "cloudflare" as const,
          evidence: `Cloudflare/Turnstile challenge detected on ${pageUrl}`,
        };
      }

      if (
        document.querySelector('iframe[src*="recaptcha"], .g-recaptcha, #recaptcha') ||
        /i'?m not a robot/i.test(bodyText)
      ) {
        return {
          kind: "challenge_required" as const,
          challengeProvider: "recaptcha" as const,
          evidence: `reCAPTCHA challenge detected on ${pageUrl}`,
        };
      }

      if (document.querySelector('iframe[src*="hcaptcha.com"], .h-captcha')) {
        return {
          kind: "challenge_required" as const,
          challengeProvider: "hcaptcha" as const,
          evidence: `hCaptcha challenge detected on ${pageUrl}`,
        };
      }

      // 2. Shop Pay / express account hijack modal blocking guest checkout.
      const shopPayDialog = document.querySelector(
        '[data-testid*="shop-pay"], [id*="shop-pay-modal"], [aria-label*="Shop Pay" i], .shop-pay-modal',
      );
      const guestEscape = Array.from(document.querySelectorAll("button, a")).find((el) =>
        /check\s*out\s+as\s+guest|continue\s+as\s+guest|use\s+a\s+different\s+payment|back\s+to\s+guest/i.test(
          (el.textContent || "").trim(),
        ),
      );
      if (shopPayDialog && isVisible(shopPayDialog)) {
        return {
          kind: "shop_pay_hijack" as const,
          ...(guestEscape ? { escapeSelector: selectorFor(guestEscape) } : {}),
          evidence: "Shop Pay login/express overlay blocking guest checkout",
        };
      }

      // 3. Dismissible newsletter / promo / cookie popup overlays.
      const modalCandidates = Array.from(
        document.querySelectorAll(
          '[role="dialog"], [aria-modal="true"], .klaviyo-popup, .needsclick, #onetrust-banner-sdk, [class*="cookie" i], [id*="cookie" i], [class*="popup" i], [class*="modal" i]',
        ),
      ).filter(isVisible);

      for (const modal of modalCandidates) {
        const dismissBtn = Array.from(
          modal.querySelectorAll('button, a, [role="button"]'),
        ).find((el) => {
          if (!isVisible(el)) return false;
          const text = `${el.getAttribute("aria-label") || ""} ${el.textContent || ""}`.trim();
          return /^(close|dismiss|no thanks|no,?\s*thanks|decline|reject all|continue without|skip|×|✕|x)$/i.test(
            text,
          ) || /close\s+(dialog|modal|popup)|no\s+thanks|decline\s+offer|reject\s+all|accept\s+necessary/i.test(text);
        });

        if (dismissBtn) {
          return {
            kind: "popup_overlay" as const,
            dismissSelector: selectorFor(dismissBtn),
            evidence: `Overlay dismissed via "${(dismissBtn.getAttribute("aria-label") || dismissBtn.textContent || "").trim().slice(0, 40)}"`,
          };
        }
      }

      return { kind: "none" as const };

      function isVisible(el: Element): boolean {
        const style = window.getComputedStyle(el as HTMLElement);
        if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
          return false;
        }
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      }

      function selectorFor(el: Element): string {
        const htmlEl = el as HTMLElement;
        if (htmlEl.id) return `#${CSS.escape(htmlEl.id)}`;
        const testId = htmlEl.getAttribute("data-testid");
        if (testId) return `[data-testid="${testId}"]`;
        const aria = htmlEl.getAttribute("aria-label");
        if (aria) return `${el.tagName.toLowerCase()}[aria-label="${aria.replaceAll('"', '\\"')}"]`;
        const text = (htmlEl.textContent || "").trim().slice(0, 40);
        if (text) return `${el.tagName.toLowerCase()}:has-text("${text.replaceAll('"', '\\"')}")`;
        return el.tagName.toLowerCase();
      }
    },
    { pageTitle: title, pageUrl: url },
  );

  return result;
}
