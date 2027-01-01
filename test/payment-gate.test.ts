import assert from "node:assert/strict";
import test from "node:test";
import { assertExplorerLeastPrivilege, EXPLORER_ALLOWED_TOOLS } from "../src/agents/sdk-explorer.js";
import { runGuards } from "../src/guards/runner.js";
import { InMemoryLedgerStore } from "../src/ledger/memory.js";
import { PostgresLedgerStore, type PostgresClientLike, type PostgresPoolLike } from "../src/ledger/postgres.js";
import { DuplicatePaymentError } from "../src/ledger/store.js";
import { PaymentGate } from "../src/payment/gate.js";
import { redactPaymentSecrets, type PaymentExecutionResult, type PaymentProvider } from "../src/payment/provider.js";
import { ProxyRouter } from "../src/proxy/router.js";
import { BasketSnapshotSchema, canonicalizeProductUrl, computeBasketHash, type Approval, type Quote } from "../src/types/checkout.js";
import { approvalId, attemptId, cents, purchaseId, quoteId, sessionId, tenantId, type PurchaseId } from "../src/types/money.js";

function makeBasket(totalCents = 5400) {
  return BasketSnapshotSchema.parse({
    merchantDomain: "roast.example",
    checkoutUrl: "https://roast.example/checkout",
    currency: "USD",
    items: [
      {
        title: "Hand Coffee Grinder",
        quantity: 1,
        unitPriceCents: totalCents - 500,
        recurring: false,
      },
    ],
    subtotalCents: totalCents - 500,
    shippingCents: 500,
    taxCents: 0,
    discountCents: 0,
    totalCents,
    shippingCountryCode: "US",
    checkoutSummaryText: "1x Hand Coffee Grinder",
    preTickedCheckboxes: [],
  });
}

async function seedQuoteAndApproval(
  ledger: InMemoryLedgerStore,
  opts?: { expiresOffsetMs?: number; revoked?: boolean; qid?: string; aid?: string; pid?: PurchaseId; productUrl?: string },
) {
  const basket = makeBasket(5400);
  const now = new Date();
  const qid = quoteId(opts?.qid ?? "qt_test_1");
  const pid = opts?.pid ?? purchaseId("pur_test_1");
  const aid = approvalId(opts?.aid ?? "app_test_1");
  const tid = tenantId("user_wan");
  const hash = computeBasketHash(basket);

  const quote: Quote = {
    id: qid,
    purchaseId: pid,
    tenantId: tid,
    productUrl: opts?.productUrl ?? "https://roast.example/products/grinder",
    basket,
    basketHash: hash,
    guardReport: runGuards({ basket, maxTotalCents: cents(5400) }),
    expiresAt: new Date(now.getTime() + 15 * 60_000),
    createdAt: now,
  };
  await ledger.saveQuote(quote);

  const approval: Approval = {
    id: aid,
    tenantId: tid,
    quoteId: qid,
    basketHash: hash,
    maxTotalCents: cents(5400),
    expectedCurrency: "USD",
    expectedItemTitle: "Hand Coffee Grinder",
    expectedQuantity: 1,
    allowRecurring: false,
    approvedBy: "wan",
    channel: "cli",
    expiresAt: new Date(now.getTime() + (opts?.expiresOffsetMs ?? 15 * 60_000)),
    ...(opts?.revoked ? { revokedAt: now } : {}),
    createdAt: now,
  };
  await ledger.saveApproval(approval);

  return { basket, qid, pid, aid };
}

test("two concurrent workers racing on the same quoteId produce strictly ONE payment", async () => {
  const ledger = new InMemoryLedgerStore();
  const { basket, qid, aid } = await seedQuoteAndApproval(ledger);

  let providerCalls = 0;
  const provider: PaymentProvider = {
    name: "stripe-test",
    async execute() {
      providerCalls++;
      await new Promise((r) => setTimeout(r, 25));
      return { outcome: "succeeded", merchantOrderId: "ord_123" };
    },
  };

  const proxyRouter = new ProxyRouter();
  const sid = sessionId("sess_race");
  proxyRouter.acquire(sid, "US", "direct");

  const gate = new PaymentGate({ ledger, provider, proxyRouter });

  const [r1, r2] = await Promise.all([
    gate.execute({ quoteId: qid, approvalId: aid, liveBasket: basket, sessionId: sid }),
    gate.execute({ quoteId: qid, approvalId: aid, liveBasket: basket, sessionId: sid }),
  ]);

  assert.equal(providerCalls, 1);
  const successes = [r1, r2].filter((r) => r.ok);
  const duplicates = [r1, r2].filter((r) => !r.ok && r.failureCode === "duplicate_payment");
  assert.equal(successes.length, 1);
  assert.equal(duplicates.length, 1);
});

test("blocks payment if total jumps from $54.00 to $68.50 after human approval", async () => {
  const ledger = new InMemoryLedgerStore();
  const { qid, aid } = await seedQuoteAndApproval(ledger);

  let providerCalls = 0;
  const provider: PaymentProvider = {
    name: "stripe-test",
    async execute() {
      providerCalls++;
      return { outcome: "succeeded", merchantOrderId: "should_never_happen" };
    },
  };

  const gate = new PaymentGate({ ledger, provider });
  const mutatedBasket = makeBasket(6850);

  const res = await gate.execute({ quoteId: qid, approvalId: aid, liveBasket: mutatedBasket });
  assert.equal(res.ok, false);
  assert.equal(res.failureCode, "guard_blocked");
  assert.equal(providerCalls, 0);
});

test("rejects expired or revoked approvals", async () => {
  const ledger1 = new InMemoryLedgerStore();
  const expired = await seedQuoteAndApproval(ledger1, { expiresOffsetMs: -1000 });
  const noopProvider: PaymentProvider = {
    name: "noop",
    async execute() {
      throw new Error("must not run");
    },
  };

  const resExpired = await new PaymentGate({ ledger: ledger1, provider: noopProvider }).execute({
    quoteId: expired.qid,
    approvalId: expired.aid,
    liveBasket: expired.basket,
  });
  assert.equal(resExpired.ok, false);
  assert.equal(resExpired.failureCode, "approval_invalid");

  const ledger2 = new InMemoryLedgerStore();
  const revoked = await seedQuoteAndApproval(ledger2, { revoked: true });
  const resRevoked = await new PaymentGate({ ledger: ledger2, provider: noopProvider }).execute({
    quoteId: revoked.qid,
    approvalId: revoked.aid,
    liveBasket: revoked.basket,
  });
  assert.equal(resRevoked.ok, false);
  assert.equal(resRevoked.failureCode, "approval_invalid");
});

test("ambiguous payment permanently blocks automatic retries; failed_safe allows retry", async () => {
  const ledger = new InMemoryLedgerStore();
  const { basket, qid, aid } = await seedQuoteAndApproval(ledger);

  const outcomes: PaymentExecutionResult[] = [
    { outcome: "failed_safe", failureCode: "provider_declined", reason: "Card field not focused before submit" },
    { outcome: "ambiguous", reason: "Connection reset after POST /charge with card 4242 4242 4242 4242 cvc: 123" },
  ];

  let calls = 0;
  const provider: PaymentProvider = {
    name: "flaky-test",
    async execute() {
      const next = outcomes[calls++];
      if (!next) throw new Error("unexpected 3rd call");
      return next;
    },
  };

  const gate = new PaymentGate({ ledger, provider });

  // Attempt 1: failed_safe -> retry IS allowed.
  const r1 = await gate.execute({ quoteId: qid, approvalId: aid, liveBasket: basket });
  assert.equal(r1.ok, false);
  assert.equal(r1.failureCode, "provider_failed");

  // Attempt 2: ambiguous -> PAN/CVC scrubbed AND future retries are permanently blocked.
  const r2 = await gate.execute({ quoteId: qid, approvalId: aid, liveBasket: basket });
  assert.equal(r2.ok, false);
  assert.equal(r2.failureCode, "ambiguous_payment");
  assert.ok(!r2.reason.includes("4242"));
  assert.ok(!r2.reason.includes("123"));

  // Attempt 3: must be blocked by ledger duplicate check without touching provider.
  const r3 = await gate.execute({ quoteId: qid, approvalId: aid, liveBasket: basket });
  assert.equal(r3.ok, false);
  assert.equal(r3.failureCode, "duplicate_payment");
  assert.equal(calls, 2);
});

test("card redaction and explorer least-privilege invariants hold", () => {
  const scrubbed = redactPaymentSecrets("Failed submitting 4111-1111-1111-1111 with cvv=999");
  assert.equal(scrubbed.includes("4111"), false);
  assert.equal(scrubbed.includes("999"), false);

  assert.doesNotThrow(() => assertExplorerLeastPrivilege(EXPLORER_ALLOWED_TOOLS));
  assert.throws(() => assertExplorerLeastPrivilege([...EXPLORER_ALLOWED_TOOLS, "card_fill_iframe"]));
  assert.throws(() => assertExplorerLeastPrivilege(["payment_submit"]));
});

test("after ambiguous payment, a NEW quoteId for the same purchaseId is still blocked (Issue #2)", async () => {
  const ledger = new InMemoryLedgerStore();
  const sharedPurchase = purchaseId("pur_shared_grinder");
  const q1 = await seedQuoteAndApproval(ledger, { qid: "qt_1", aid: "app_1", pid: sharedPurchase });
  const q2 = await seedQuoteAndApproval(ledger, { qid: "qt_2", aid: "app_2", pid: sharedPurchase });

  let calls = 0;
  const provider: PaymentProvider = {
    name: "ambiguous-provider",
    async execute() {
      calls++;
      return { outcome: "ambiguous", reason: "Network dropped after submit" };
    },
  };

  const gate = new PaymentGate({ ledger, provider });

  const r1 = await gate.execute({ quoteId: q1.qid, approvalId: q1.aid, liveBasket: q1.basket });
  assert.equal(r1.ok, false);
  assert.equal(r1.failureCode, "ambiguous_payment");

  // Retrying with a BRAND NEW quote & approval for the same purchaseId MUST be refused.
  const r2 = await gate.execute({ quoteId: q2.qid, approvalId: q2.aid, liveBasket: q2.basket });
  assert.equal(r2.ok, false);
  assert.equal(r2.failureCode, "duplicate_payment");
  assert.equal(calls, 1);
});

test("handoff_required saves as waiting_for_shopper, blocks duplicate payments, and resumes cleanly (Issue #10)", async () => {
  const ledger = new InMemoryLedgerStore();
  const { basket, qid, aid } = await seedQuoteAndApproval(ledger);

  let executeCalls = 0;
  const provider: PaymentProvider = {
    name: "3ds-provider",
    async execute() {
      executeCalls++;
      return { outcome: "handoff_required", challengeType: "3ds", reason: "Bank requires 3-D Secure confirmation" };
    },
  };

  const gate = new PaymentGate({ ledger, provider });

  const paused = await gate.execute({ quoteId: qid, approvalId: aid, liveBasket: basket });
  assert.equal(paused.ok, false);
  assert.equal(paused.failureCode, "handoff_required");
  assert.equal(paused.attempt?.status, "waiting_for_shopper");

  // Trying to pay again while paused must NOT start a second payment.
  const dup = await gate.execute({ quoteId: qid, approvalId: aid, liveBasket: basket });
  assert.equal(dup.ok, false);
  assert.equal(dup.failureCode, "duplicate_payment");
  assert.equal(executeCalls, 1);

  // Resuming that exact attempt completes it cleanly to 'succeeded'.
  const resumed = await gate.resumeHandoff({
    attemptId: paused.attempt!.id,
    resolveHandoff: async () => ({ outcome: "succeeded", merchantOrderId: "ord_3ds_999" }),
  });
  assert.equal(resumed.ok, true);
  if (resumed.ok) {
    assert.equal(resumed.attempt.status, "succeeded");
    assert.equal(resumed.attempt.merchantOrderId, "ord_3ds_999");
  }

  // Cannot resume an already-succeeded attempt.
  const secondResume = await gate.resumeHandoff({
    attemptId: paused.attempt!.id,
    resolveHandoff: async () => ({ outcome: "succeeded", merchantOrderId: "should_not_run" }),
  });
  assert.equal(secondResume.ok, false);
  assert.equal(secondResume.failureCode, "duplicate_payment");
});

test("two concurrent resumeHandoff calls cannot overwrite succeeded with a slower failed_safe (Issue #19)", async () => {
  const ledger = new InMemoryLedgerStore();
  const sharedPurchase = purchaseId("pur_resume_race");
  const q1 = await seedQuoteAndApproval(ledger, { qid: "qt_r1", aid: "app_r1", pid: sharedPurchase });
  const q2 = await seedQuoteAndApproval(ledger, { qid: "qt_r2", aid: "app_r2", pid: sharedPurchase });

  let providerCalls = 0;
  const provider: PaymentProvider = {
    name: "3ds-race-provider",
    async execute() {
      providerCalls++;
      return { outcome: "handoff_required", challengeType: "3ds", reason: "Bank confirmation required" };
    },
  };

  const gate = new PaymentGate({ ledger, provider });
  const paused = await gate.execute({ quoteId: q1.qid, approvalId: q1.aid, liveBasket: q1.basket });
  assert.equal(paused.ok, false);
  assert.equal(paused.attempt?.status, "waiting_for_shopper");

  let resolveCalls = 0;
  const [resFast, resSlow] = await Promise.all([
    gate.resumeHandoff({
      attemptId: paused.attempt!.id,
      resolveHandoff: async () => {
        resolveCalls++;
        await new Promise((r) => setTimeout(r, 20));
        return { outcome: "succeeded", merchantOrderId: "ord_race_win" };
      },
    }),
    gate.resumeHandoff({
      attemptId: paused.attempt!.id,
      resolveHandoff: async () => {
        resolveCalls++;
        await new Promise((r) => setTimeout(r, 60));
        return { outcome: "failed_safe", failureCode: "provider_declined", reason: "Stale timeout" };
      },
    }),
  ]);

  assert.equal(resolveCalls, 1);
  assert.equal(resFast.ok, true);
  assert.equal(resSlow.ok, false);
  assert.equal(resSlow.failureCode, "duplicate_payment");

  const finalAttempt = await ledger.getPaymentAttempt(paused.attempt!.id);
  assert.equal(finalAttempt?.status, "succeeded");
  assert.equal(finalAttempt?.merchantOrderId, "ord_race_win");

  const retry = await gate.execute({ quoteId: q2.qid, approvalId: q2.aid, liveBasket: q2.basket });
  assert.equal(retry.ok, false);
  assert.equal(retry.failureCode, "duplicate_payment");
  assert.equal(providerCalls, 1);
});

test("canonicalizeProductUrl strips tracking params while preserving variant query params", () => {
  assert.equal(
    canonicalizeProductUrl("https://ROAST.example/products/grinder/?utm_source=x&fbclid=123#reviews"),
    "https://roast.example/products/grinder",
  );
  assert.equal(
    canonicalizeProductUrl("https://roast.example/products/grinder?variant=42&utm_campaign=sale"),
    "https://roast.example/products/grinder?variant=42",
  );
});

test("concurrent AND sequential payments for the same product with DIFFERENT purchaseIds and utm_source are atomically blocked (Issue #2)", async () => {
  // 10 concurrent pairs with different purchaseIds & tracking params -> strictly 1 provider call each pair!
  for (let i = 0; i < 10; i++) {
    const ledger = new InMemoryLedgerStore();
    const q1 = await seedQuoteAndApproval(ledger, {
      qid: `qt_a_${i}`,
      aid: `app_a_${i}`,
      pid: purchaseId(`pur_a_${i}`),
      productUrl: "https://roast.example/products/grinder",
    });
    const q2 = await seedQuoteAndApproval(ledger, {
      qid: `qt_b_${i}`,
      aid: `app_b_${i}`,
      pid: purchaseId(`pur_b_${i}`),
      productUrl: "https://roast.example/products/grinder?utm_source=email&fbclid=xyz",
    });

    let calls = 0;
    const provider: PaymentProvider = {
      name: "concurrent-ambiguous",
      async execute() {
        calls++;
        await new Promise((r) => setTimeout(r, 15));
        return { outcome: "ambiguous", reason: "Lost reply" };
      },
    };

    const gate = new PaymentGate({ ledger, provider });
    const [r1, r2] = await Promise.all([
      gate.execute({ quoteId: q1.qid, approvalId: q1.aid, liveBasket: q1.basket }),
      gate.execute({ quoteId: q2.qid, approvalId: q2.aid, liveBasket: q2.basket }),
    ]);

    assert.equal(calls, 1, `Pair ${i}: expected strictly 1 provider call, got ${calls}`);
    assert.equal([r1, r2].filter((r) => !r.ok && r.failureCode === "duplicate_payment").length, 1);

    // Sequential follow-up with a 3rd purchaseId & utm_medium also blocked while ambiguous!
    const q3 = await seedQuoteAndApproval(ledger, {
      qid: `qt_c_${i}`,
      aid: `app_c_${i}`,
      pid: purchaseId(`pur_c_${i}`),
      productUrl: "https://roast.example/products/grinder/?utm_medium=sms",
    });
    const r3 = await gate.execute({ quoteId: q3.qid, approvalId: q3.aid, liveBasket: q3.basket });
    assert.equal(r3.ok, false);
    assert.equal(r3.failureCode, "duplicate_payment");
    assert.equal(calls, 1);
  }
});

test("PostgresLedgerStore 23505 retries > pool size reuse held client and never deadlock the pool (PR #23 review)", async () => {
  const MAX_POOL = 3;
  let checkedOut = 0;
  const waiters: Array<() => void> = [];

  const acquireSlot = async (): Promise<void> => {
    while (checkedOut >= MAX_POOL) {
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
    checkedOut++;
  };

  const releaseSlot = (): void => {
    checkedOut--;
    const next = waiters.shift();
    if (next) next();
  };

  const existingRow: Record<string, unknown> = {
    id: "att_existing_paid",
    purchase_id: "pur_pool_deadlock",
    tenant_id: "user_1",
    quote_id: "qt_1",
    approval_id: "app_1",
    product_key: "https://roast.example/products/grinder",
    status: "succeeded",
    provider: "stripe",
    amount_cents: 5400,
    currency: "USD",
    merchant_order_id: "ord_paid_1",
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  const boundedPool: PostgresPoolLike = {
    async connect(): Promise<PostgresClientLike> {
      await acquireSlot();
      let released = false;
      return {
        async query(sql: string) {
          // Simulate async DB round-trip so all MAX_POOL connections are concurrently held.
          await new Promise((r) => setTimeout(r, 5));
          if (sql.includes("INSERT INTO payment_attempts")) {
            const dupErr = Object.assign(new Error("duplicate key value violates unique constraint"), {
              code: "23505",
            });
            throw dupErr;
          }
          if (sql.includes("WHERE purchase_id = $1")) {
            return { rows: [existingRow] };
          }
          return { rows: [] };
        },
        release() {
          if (!released) {
            released = true;
            releaseSlot();
          }
        },
      };
    },
    async query(sql: string) {
      // Calling pool.query while all MAX_POOL clients are held would deadlock on a real pg.Pool!
      await acquireSlot();
      try {
        if (sql.includes("WHERE purchase_id = $1")) {
          return { rows: [existingRow] };
        }
        return { rows: [] };
      } finally {
        releaseSlot();
      }
    },
    async end() {},
  };

  const ledger = new PostgresLedgerStore(boundedPool);
  const now = new Date();
  const results = await Promise.all(
    Array.from({ length: 29 }, (_, idx) =>
      ledger
        .acquirePaymentAttempt({
          id: attemptId(`att_retry_${idx}`),
          purchaseId: purchaseId("pur_pool_deadlock"),
          tenantId: tenantId("user_1"),
          quoteId: quoteId("qt_1"),
          approvalId: approvalId("app_1"),
          productKey: "https://roast.example/products/grinder",
          status: "pending",
          provider: "stripe",
          amountCents: cents(5400),
          currency: "USD",
          createdAt: now,
          updatedAt: now,
        })
        .then(
          () => "unexpected_ok",
          (err) => (err instanceof DuplicatePaymentError ? err.existingAttempt.status : String(err)),
        ),
    ),
  );

  assert.equal(results.length, 29);
  assert.ok(results.every((r) => r === "succeeded"), `Expected 29 DuplicatePaymentErrors, got: ${results.join(",")}`);
  assert.equal(checkedOut, 0);
});
