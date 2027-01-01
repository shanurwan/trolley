export interface BenchmarkStoreTarget {
  readonly id: string;
  readonly name: string;
  readonly domain: string;
  readonly url: string;
  readonly platform: "shopify" | "woocommerce" | "bigcommerce";
  readonly shippingCountry: string;
  readonly stressTestFocus: string;
}

/**
 * Initial 5-store worldwide diversity corpus for Milestone 1 & 2.
 * All automated gym runs operate strictly in QUOTE-ONLY mode (stopping at the payment gate).
 */
export const BENCHMARK_STORES: readonly BenchmarkStoreTarget[] = [
  {
    id: "fellow",
    name: "Fellow Products",
    domain: "fellowproducts.com",
    url: "https://fellowproducts.com/products/carter-move-mug",
    platform: "shopify",
    shippingCountry: "US",
    stressTestFocus: "Shopify US DTC, promo popups, variant selection, Shop Pay express hijack",
  },
  {
    id: "bluebottle",
    name: "Blue Bottle Coffee",
    domain: "bluebottlecoffee.com",
    url: "https://bluebottlecoffee.com/us/eng/product/bella-donovan",
    platform: "shopify",
    shippingCountry: "US",
    stressTestFocus: "One-time vs recurring subscription toggle & cart upsell guards",
  },
  {
    id: "keychron",
    name: "Keychron",
    domain: "keychron.com",
    url: "https://www.keychron.com/products/keychron-k2-wireless-mechanical-keyboard",
    platform: "shopify",
    shippingCountry: "MY",
    stressTestFocus: "Multi-axis variants, global shipping (US & MY), geo-currency sensitivity",
  },
  {
    id: "nalgene",
    name: "Nalgene",
    domain: "nalgene.com",
    url: "https://nalgene.com/product/32oz-wide-mouth-bottle/",
    platform: "woocommerce",
    shippingCountry: "US",
    stressTestFocus: "Real WooCommerce DOM, non-Shopify cart & shipping estimator",
  },
  {
    id: "skullcandy",
    name: "Skullcandy",
    domain: "skullcandy.com",
    url: "https://www.skullcandy.com/products/dime-3-true-wireless-earbuds",
    platform: "bigcommerce",
    shippingCountry: "US",
    stressTestFocus: "BigCommerce enterprise SPA, cookie walls, stricter IP/bot posture",
  },
];
