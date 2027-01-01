import type { Page } from "playwright";

export type PageObstacle =
  | { readonly kind: "none" }
  | {
      /** Interactive human challenge (CAPTCHA / Turnstile / PerimeterX / DataDome). Never bypass; hand off. */
      readonly kind: "challenge_required";
      readonly challengeProvider:
        | "cloudflare"
        | "recaptcha"
        | "hcaptcha"
        | "perimeterx"
        | "datadome"
        | "generic_captcha";
      readonly evidence: string;
    }
  | {
      /** Express wallet/account hijack modal (e.g. Shop Pay SMS login modal) blocking guest checkout. */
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

// Plain JS browser evaluator (immune to esbuild/tsx keepNames __name transforms).
const OBSTACLE_EVAL_FN = `function(opts) {
  var pageTitle = opts.pageTitle;
  var pageUrl = opts.pageUrl;
  var bodyText = (document.body ? document.body.innerText : "").trim();
  var shortInterstitial = bodyText.length < 1800;

  function isVisible(el) {
    if (!el) return false;
    var style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
      return false;
    }
    var rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function escapeAttr(val) {
    return val.replace(/[\\r\\n]+/g, " ").replace(/\\\\/g, "\\\\\\\\").replace(/"/g, '\\\\"').trim().slice(0, 80);
  }

  function safeSelectorFor(el) {
    if (el.id) return "#" + CSS.escape(el.id);
    var testId = el.getAttribute("data-testid");
    if (testId) return '[data-testid="' + escapeAttr(testId) + '"]';
    var aria = el.getAttribute("aria-label");
    if (aria) return el.tagName.toLowerCase() + '[aria-label="' + escapeAttr(aria) + '"]';
    var text = (el.textContent || "").replace(/[\\r\\n]+/g, " ").trim().slice(0, 40);
    if (text) return el.tagName.toLowerCase() + ':has-text("' + escapeAttr(text) + '")';
    return undefined;
  }

  // 1. Visible interactive challenges (strict human handoff — never bypass).
  var cfEl = document.querySelector('iframe[src*="challenges.cloudflare.com"], #cf-challenge-running, .cf-turnstile:not([data-size="invisible"])');
  if (
    isVisible(cfEl) ||
    /^(just a moment|attention required)/i.test(pageTitle.trim()) ||
    (shortInterstitial && /verify you are human|checking if the site connection is secure/i.test(bodyText))
  ) {
    return {
      kind: "challenge_required",
      challengeProvider: "cloudflare",
      evidence: "Cloudflare/Turnstile challenge detected on " + pageUrl
    };
  }

  var recaptchaEl = document.querySelector('iframe[src*="recaptcha/api2/anchor"], iframe[src*="recaptcha/api2/bframe"], .g-recaptcha:not([data-size="invisible"])');
  if (
    (isVisible(recaptchaEl) && !recaptchaEl.closest(".grecaptcha-badge")) ||
    (shortInterstitial && /i'?m not a robot/i.test(bodyText))
  ) {
    return {
      kind: "challenge_required",
      challengeProvider: "recaptcha",
      evidence: "Visible reCAPTCHA challenge detected on " + pageUrl
    };
  }

  var hcaptchaEl = document.querySelector('iframe[src*="hcaptcha.com"], .h-captcha:not([data-size="invisible"])');
  if (isVisible(hcaptchaEl)) {
    return {
      kind: "challenge_required",
      challengeProvider: "hcaptcha",
      evidence: "Visible hCaptcha challenge detected on " + pageUrl
    };
  }

  var pxEl = document.querySelector('#px-captcha, iframe[src*="perimeterx"]');
  if (isVisible(pxEl) || (shortInterstitial && /press\\s*&\\s*hold|before we continue/i.test(bodyText))) {
    return {
      kind: "challenge_required",
      challengeProvider: "perimeterx",
      evidence: "PerimeterX challenge detected on " + pageUrl
    };
  }

  var ddEl = document.querySelector('iframe[src*="captcha-delivery.com"], iframe[src*="datadome"]');
  if (isVisible(ddEl)) {
    return {
      kind: "challenge_required",
      challengeProvider: "datadome",
      evidence: "DataDome challenge detected on " + pageUrl
    };
  }

  var arkoseEl = document.querySelector('iframe[src*="arkoselabs"], iframe[src*="funcaptcha"]');
  if (isVisible(arkoseEl)) {
    return {
      kind: "challenge_required",
      challengeProvider: "generic_captcha",
      evidence: "Arkose/FunCaptcha challenge detected on " + pageUrl
    };
  }

  // 2. Shop Pay / express account hijack MODAL (must be a modal/dialog, never an inline PDP button).
  var modalNodes = document.querySelectorAll('[role="dialog"], [aria-modal="true"], [data-testid*="shop-pay-modal"], [id*="shop-pay-modal"], .shop-pay-modal');
  for (var i = 0; i < modalNodes.length; i++) {
    var modal = modalNodes[i];
    if (modal.tagName === "BODY" || modal.tagName === "HTML" || !isVisible(modal)) continue;
    var modalText = (modal.textContent || "").slice(0, 1000);
    var modalMeta = (modal.id || "") + " " + (modal.getAttribute("data-testid") || "") + " " + (modal.className || "");
    var isShopPayModal =
      /shop-pay/i.test(modalMeta) ||
      /sign\\s+in\\s+with\\s+shop\\s+pay|enter\\s+the\\s+code\\s+sent\\s+to|shop\\s+pay\\s+code/i.test(modalText);

    if (isShopPayModal) {
      var btns = modal.querySelectorAll("button, a");
      var escapeSelector;
      for (var b = 0; b < btns.length; b++) {
        if (isVisible(btns[b]) && /check\\s*out\\s+as\\s+guest|continue\\s+as\\s+guest|use\\s+a\\s+different\\s+payment|back\\s+to\\s+guest/i.test((btns[b].textContent || "").trim())) {
          escapeSelector = safeSelectorFor(btns[b]);
          break;
        }
      }
      var res = {
        kind: "shop_pay_hijack",
        evidence: "Shop Pay login/express overlay blocking guest checkout"
      };
      if (escapeSelector) res.escapeSelector = escapeSelector;
      return res;
    }
  }

  // 3. Dismissible newsletter / promo / cookie popup overlays (explicitly excluding Cart Drawers).
  var popupNodes = document.querySelectorAll('[role="dialog"], [aria-modal="true"], .klaviyo-popup, .needsclick[role="dialog"], #onetrust-banner-sdk, div[class*="cookie-banner" i], div[id*="cookie-banner" i], div[class*="newsletter" i][class*="modal" i], div[class*="popup-modal" i]');
  for (var p = 0; p < popupNodes.length; p++) {
    var pop = popupNodes[p];
    if (pop.tagName === "BODY" || pop.tagName === "HTML" || !isVisible(pop)) continue;

    var popHint = (pop.id || "") + " " + (pop.className || "") + " " + (pop.getAttribute("aria-label") || "");
    var popText = (pop.textContent || "").slice(0, 1200);
    var looksLikeCartDrawer =
      /\\b(cart|bag|basket|mini-cart)\\b/i.test(popHint) ||
      (/\\b(subtotal|your\\s+cart|your\\s+bag)\\b/i.test(popText) && /\\b(check\\s*out|proceed\\s+to\\s+checkout)\\b/i.test(popText));
    if (looksLikeCartDrawer) continue;

    var popBtns = pop.querySelectorAll('button, a, [role="button"]');
    for (var k = 0; k < popBtns.length; k++) {
      var el = popBtns[k];
      if (!isVisible(el)) continue;
      var txt = ((el.getAttribute("aria-label") || "") + " " + (el.textContent || "")).replace(/\\s+/g, " ").trim();
      var matchesDismiss =
        /^(close|dismiss|no thanks|no,?\\s*thanks|decline|reject all|continue without|skip|×|✕|x)$/i.test(txt) ||
        /close\\s+(dialog|modal|popup)|no\\s+thanks|decline\\s+offer|reject\\s+all|accept\\s+necessary/i.test(txt);
      if (matchesDismiss) {
        var sel = safeSelectorFor(el);
        if (sel) {
          return {
            kind: "popup_overlay",
            dismissSelector: sel,
            evidence: 'Overlay dismissed via "' + txt.slice(0, 40) + '"'
          };
        }
      }
    }
  }

  return { kind: "none" };
}`;

/**
 * Deterministically inspects the live page for visible interactive human challenges,
 * Shop Pay / wallet hijack modals, or dismissible promotional/cookie overlays.
 */
export async function detectPageObstacle(page: Page): Promise<PageObstacle> {
  const url = page.url();
  const title = await page.title().catch(() => "");
  const args = { pageTitle: title, pageUrl: url };
  return (await page.evaluate(`(${OBSTACLE_EVAL_FN})(${JSON.stringify(args)})`)) as PageObstacle;
}
