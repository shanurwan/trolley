import type { FailureCode } from "../types/checkout.js";
import type { SessionId } from "../types/money.js";

export type ProxyTier = "direct" | "isp" | "residential";

export interface ProxyEndpointConfig {
  readonly server: string;
  readonly usernameTemplate?: string;
  readonly password?: string;
  readonly costPerGbUsd: number;
}

export interface ProxyPoolConfig {
  readonly isp?: ProxyEndpointConfig;
  readonly residential?: ProxyEndpointConfig;
  readonly defaultTier?: ProxyTier;
}

export interface PlaywrightProxySettings {
  readonly server: string;
  readonly bypass?: string;
  readonly username?: string;
  readonly password?: string;
}

export interface StickyProxyLease {
  readonly sessionId: SessionId;
  readonly tier: ProxyTier;
  readonly countryCode: string;
  readonly lockedForPayment: boolean;
  readonly playwrightProxy?: PlaywrightProxySettings;
  bytesIn: number;
  bytesOut: number;
}

const NETWORK_ESCALATABLE_FAILURES = new Set<FailureCode>(["ip_blocked", "geo_mismatch"]);

const TIER_ORDER: readonly ProxyTier[] = ["direct", "isp", "residential"];

/**
 * Sticky-session ISP & Residential Proxy Router for Playwright checkouts.
 *
 * Key invariants:
 * 1. Every checkout session is pinned to one sticky session ID and shipping-matched exit country.
 * 2. Tier escalation happens ONLY on classified network/geo failures (ip_blocked, geo_mismatch),
 *    never on selector_drift or out_of_stock.
 * 3. Once locked for payment, IP rotation/escalation is strictly forbidden so merchants do not
 *    flag mid-checkout IP swaps as card fraud.
 */
export class ProxyRouter {
  private readonly config: ProxyPoolConfig;
  private readonly leases = new Map<SessionId, StickyProxyLease>();

  constructor(config: ProxyPoolConfig = {}) {
    this.config = config;
  }

  availableTiers(): readonly ProxyTier[] {
    const tiers: ProxyTier[] = ["direct"];
    if (this.config.isp) tiers.push("isp");
    if (this.config.residential) tiers.push("residential");
    return tiers;
  }

  acquire(sessionId: SessionId, shippingCountryCode: string, requestedTier?: ProxyTier): StickyProxyLease {
    const existing = this.leases.get(sessionId);
    if (existing) {
      if (existing.countryCode !== shippingCountryCode.toUpperCase()) {
        throw new Error(
          `Geo mismatch on existing sticky lease ${sessionId}: pinned to ${existing.countryCode}, requested ${shippingCountryCode.toUpperCase()}`,
        );
      }
      return existing;
    }

    const tier = requestedTier ?? this.config.defaultTier ?? "direct";
    const lease = this.createLease(sessionId, tier, shippingCountryCode.toUpperCase());
    this.leases.set(sessionId, lease);
    return lease;
  }

  /**
   * Lock the session's IP right before payment entry so no retry or escalation can swap IPs mid-charge.
   */
  lockForPayment(sessionId: SessionId): StickyProxyLease {
    const lease = this.requireLease(sessionId);
    const locked: StickyProxyLease = { ...lease, lockedForPayment: true };
    this.leases.set(sessionId, locked);
    return locked;
  }

  /**
   * Decides whether to escalate proxy tier after a classified failure.
   * Returns undefined if escalation is forbidden or no higher tier is configured.
   */
  escalateOnFailure(sessionId: SessionId, failureCode: FailureCode): StickyProxyLease | undefined {
    const lease = this.requireLease(sessionId);

    if (lease.lockedForPayment) {
      return undefined;
    }

    if (!NETWORK_ESCALATABLE_FAILURES.has(failureCode)) {
      return undefined;
    }

    const currentIdx = TIER_ORDER.indexOf(lease.tier);
    const available = this.availableTiers();
    for (let i = currentIdx + 1; i < TIER_ORDER.length; i++) {
      const candidate = TIER_ORDER[i]!;
      if (available.includes(candidate)) {
        const nextLease = this.createLease(sessionId, candidate, lease.countryCode);
        nextLease.bytesIn = lease.bytesIn;
        nextLease.bytesOut = lease.bytesOut;
        this.leases.set(sessionId, nextLease);
        return nextLease;
      }
    }

    return undefined;
  }

  recordTraffic(sessionId: SessionId, bytesIn: number, bytesOut: number): void {
    const lease = this.requireLease(sessionId);
    lease.bytesIn += Math.max(0, bytesIn);
    lease.bytesOut += Math.max(0, bytesOut);
  }

  estimateCostUsd(sessionId: SessionId): number {
    const lease = this.requireLease(sessionId);
    const totalGb = (lease.bytesIn + lease.bytesOut) / (1024 * 1024 * 1024);
    const endpoint = lease.tier === "isp" ? this.config.isp : lease.tier === "residential" ? this.config.residential : undefined;
    if (!endpoint) return 0;
    return Number((totalGb * endpoint.costPerGbUsd).toFixed(6));
  }

  release(sessionId: SessionId): void {
    this.leases.delete(sessionId);
  }

  private requireLease(sessionId: SessionId): StickyProxyLease {
    const lease = this.leases.get(sessionId);
    if (!lease) {
      throw new Error(`No active proxy lease for session ${sessionId}`);
    }
    return lease;
  }

  private createLease(sessionId: SessionId, tier: ProxyTier, countryCode: string): StickyProxyLease {
    if (tier === "direct") {
      return {
        sessionId,
        tier,
        countryCode,
        lockedForPayment: false,
        bytesIn: 0,
        bytesOut: 0,
      };
    }

    const endpoint = tier === "isp" ? this.config.isp : this.config.residential;
    if (!endpoint) {
      throw new Error(`Proxy tier '${tier}' requested but not configured in ProxyPoolConfig.`);
    }

    const username = endpoint.usernameTemplate
      ?.replaceAll("{country}", countryCode.toLowerCase())
      .replaceAll("{session}", sessionId);

    return {
      sessionId,
      tier,
      countryCode,
      lockedForPayment: false,
      playwrightProxy: {
        server: endpoint.server,
        ...(username !== undefined ? { username } : {}),
        ...(endpoint.password !== undefined ? { password: endpoint.password } : {}),
      },
      bytesIn: 0,
      bytesOut: 0,
    };
  }
}

export function proxyPoolFromEnv(env: NodeJS.ProcessEnv = process.env): ProxyPoolConfig {
  return {
    ...(env.PROXY_ISP_URL
      ? {
          isp: {
            server: env.PROXY_ISP_URL,
            ...(env.PROXY_ISP_USERNAME_TEMPLATE ? { usernameTemplate: env.PROXY_ISP_USERNAME_TEMPLATE } : {}),
            ...(env.PROXY_ISP_PASSWORD ? { password: env.PROXY_ISP_PASSWORD } : {}),
            costPerGbUsd: Number(env.PROXY_ISP_COST_PER_GB_USD ?? "0.5"),
          },
        }
      : {}),
    ...(env.PROXY_RESI_URL
      ? {
          residential: {
            server: env.PROXY_RESI_URL,
            ...(env.PROXY_RESI_USERNAME_TEMPLATE ? { usernameTemplate: env.PROXY_RESI_USERNAME_TEMPLATE } : {}),
            ...(env.PROXY_RESI_PASSWORD ? { password: env.PROXY_RESI_PASSWORD } : {}),
            costPerGbUsd: Number(env.PROXY_RESI_COST_PER_GB_USD ?? "4.0"),
          },
        }
      : {}),
  };
}
