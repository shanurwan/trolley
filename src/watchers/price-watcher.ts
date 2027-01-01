import { cents, formatCents, type Cents, type WatchId } from "../types/money.js";

export interface LandedPriceObservation {
  readonly observedAt: Date;
  readonly currency: string;
  readonly subtotalCents: Cents;
  readonly shippingCents: Cents;
  readonly taxCents: Cents;
  readonly discountCents: Cents;
  /** Optional strikethrough / "was" price advertised on the product page. */
  readonly advertisedWasCents?: Cents;
  readonly couponCode?: string;
}

export interface PriceWatchRule {
  readonly id: WatchId;
  readonly productUrl: string;
  readonly currency: string;
  readonly targetLandedCents: Cents;
  readonly baselineLandedCents: Cents;
  readonly baselineShippingCents: Cents;
}

export interface PriceWatchVerdict {
  readonly landedCents: Cents;
  readonly shouldNotify: boolean;
  readonly classification: "real_drop" | "fake_discount_shipping_trap" | "no_drop" | "target_hit";
  readonly deltaFromBaselineCents: number;
  readonly summary: string;
}

export function computeLandedCents(obs: LandedPriceObservation): Cents {
  const total =
    (obs.subtotalCents as number) +
    (obs.shippingCents as number) +
    (obs.taxCents as number) -
    (obs.discountCents as number);
  return cents(Math.max(0, total));
}

/**
 * Evaluates whether a product actually became cheaper on a TRUE LANDED basis
 * (item + shipping + tax - verified discount), catching the classic e-commerce trick
 * where a store advertises a discount while raising shipping or inflating MSRP.
 */
export function evaluatePriceObservation(
  rule: PriceWatchRule,
  obs: LandedPriceObservation,
): PriceWatchVerdict {
  const landed = computeLandedCents(obs);
  const delta = (landed as number) - (rule.baselineLandedCents as number);
  const shippingIncrease = (obs.shippingCents as number) - (rule.baselineShippingCents as number);
  const claimsDiscount =
    (obs.discountCents as number) > 0 ||
    (obs.advertisedWasCents !== undefined && obs.advertisedWasCents > obs.subtotalCents);

  if (claimsDiscount && delta >= 0 && shippingIncrease > 0) {
    return {
      landedCents: landed,
      shouldNotify: false,
      classification: "fake_discount_shipping_trap",
      deltaFromBaselineCents: delta,
      summary: `Fake discount detected: advertised savings were offset by a +${formatCents(cents(shippingIncrease), obs.currency)} shipping increase (landed total ${formatCents(landed, obs.currency)} vs baseline ${formatCents(rule.baselineLandedCents, obs.currency)}).`,
    };
  }

  if (landed <= rule.targetLandedCents) {
    return {
      landedCents: landed,
      shouldNotify: true,
      classification: "target_hit",
      deltaFromBaselineCents: delta,
      summary: `Target hit! True landed total is ${formatCents(landed, obs.currency)} (target: ${formatCents(rule.targetLandedCents, obs.currency)}).`,
    };
  }

  if (delta < 0) {
    return {
      landedCents: landed,
      shouldNotify: false,
      classification: "real_drop",
      deltaFromBaselineCents: delta,
      summary: `Real landed drop of ${formatCents(cents(Math.abs(delta)), obs.currency)} to ${formatCents(landed, obs.currency)}, still above target ${formatCents(rule.targetLandedCents, obs.currency)}.`,
    };
  }

  return {
    landedCents: landed,
    shouldNotify: false,
    classification: "no_drop",
    deltaFromBaselineCents: delta,
    summary: `No landed price drop (${formatCents(landed, obs.currency)} vs baseline ${formatCents(rule.baselineLandedCents, obs.currency)}).`,
  };
}
