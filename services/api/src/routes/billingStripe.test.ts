/**
 * Web checkout (Stripe): the checkout route, the signed webhook, refunds and disputes, and the
 * billing view's `webCheckout` flag. Runs in memory and on Postgres (CI).
 */
import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "../app.js";
import { anonymizeBillingForUser, getBillingGrant, resetBillingStoreForTests } from "../lib/billingStore.js";
import { getPersistencePool } from "../lib/roomPersistence.js";
import {
  parseStripeEvent,
  setStripeFetchForTests,
  stripeSignatureHeader,
  verifyStripeSignature
} from "../lib/stripeCheckout.js";

const WEBHOOK_SECRET = "whsec_test_secret";
const STRIPE_ENV: Record<string, string> = {
  WEB_CHECKOUT: "enabled",
  STRIPE_SECRET_KEY: "sk_test_123",
  STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
  STRIPE_PRICE_RACE_PASS: "price_pass",
  STRIPE_PRICE_CREW_UPGRADE: "price_upgrade",
  STRIPE_PRICE_RACE_PASS_FULL_CREW: "price_full"
};
const ENV_KEYS = [...Object.keys(STRIPE_ENV), "WEB_CHECKOUT_RETURN_URL"];

type App = ReturnType<typeof buildApp>;

const savedEnv = { ...process.env };

beforeEach(async () => {
  Object.assign(process.env, STRIPE_ENV);
  await resetBillingStoreForTests();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  setStripeFetchForTests(undefined);
});

function token(app: App, sub: string): string {
  return app.jwt.sign({ sub, teamIds: ["team-1"], roomRoles: {} });
}

async function createRunnerRoom(app: App, runner: string): Promise<{ id: string }> {
  const response = await app.inject({
    method: "POST",
    url: "/race-rooms",
    payload: { teamId: "team-1", athleteId: runner, name: "Stripe Room", creatorRole: "athlete" },
    headers: { authorization: `Bearer ${token(app, runner)}` }
  });
  assert.equal(response.statusCode, 201);
  return response.json() as { id: string };
}

async function billing(app: App, roomId: string, user: string) {
  const response = await app.inject({
    method: "GET",
    url: `/race-rooms/${roomId}/billing`,
    headers: { authorization: `Bearer ${token(app, user)}` }
  });
  assert.equal(response.statusCode, 200);
  return response.json() as {
    entitlement: { status: string; crewTier: string; source: string };
    offers: string[];
    webCheckout?: { available: boolean };
  };
}

async function checkout(app: App, roomId: string, user: string | undefined, productId: unknown) {
  return app.inject({
    method: "POST",
    url: `/race-rooms/${roomId}/billing/web-checkout`,
    payload: { productId },
    headers: user ? { authorization: `Bearer ${token(app, user)}` } : {}
  });
}

let eventSeq = 0;
function stripeEvent(
  type: string,
  object: Record<string, unknown>,
  options: { id?: string; livemode?: boolean; created?: number } = {}
) {
  eventSeq += 1;
  return {
    id: options.id ?? `evt_${eventSeq}_${Date.now()}`,
    object: "event",
    type,
    livemode: options.livemode ?? false,
    created: options.created ?? Math.floor(Date.now() / 1000),
    data: { object }
  };
}

function sessionCompleted(input: { roomId: string; productId: string; paymentIntent: string; paid?: boolean; userId?: string }) {
  return stripeEvent("checkout.session.completed", {
    id: `cs_${input.paymentIntent}`,
    object: "checkout.session",
    payment_status: input.paid === false ? "unpaid" : "paid",
    payment_intent: input.paymentIntent,
    client_reference_id: input.roomId,
    metadata: { roomId: input.roomId, productId: input.productId, userId: input.userId ?? "runner" }
  });
}

async function webhook(
  app: App,
  body: unknown,
  options: { secret?: string; timestamp?: number; contentType?: string; signature?: string } = {}
) {
  const raw = JSON.stringify(body);
  const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
  return app.inject({
    method: "POST",
    url: "/billing/stripe",
    payload: raw,
    headers: {
      "content-type": options.contentType ?? "application/json; charset=utf-8",
      "stripe-signature": options.signature ?? stripeSignatureHeader(raw, options.secret ?? WEBHOOK_SECRET, timestamp)
    }
  });
}

type FetchCall = { url: string; init: RequestInit };
function fakeStripe(response: { status?: number; body: unknown }): FetchCall[] {
  const calls: FetchCall[] = [];
  setStripeFetchForTests(async (url, init) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify(response.body), {
      status: response.status ?? 200,
      headers: { "content-type": "application/json" }
    });
  });
  return calls;
}

test("billing view says web checkout is available only when every Stripe setting is present", async () => {
  const app = buildApp();
  await app.ready();
  const room = await createRunnerRoom(app, "runner-flag");
  assert.deepEqual((await billing(app, room.id, "runner-flag")).webCheckout, { available: true });

  delete process.env.STRIPE_PRICE_CREW_UPGRADE;
  assert.deepEqual((await billing(app, room.id, "runner-flag")).webCheckout, { available: false });
  process.env.STRIPE_PRICE_CREW_UPGRADE = "price_upgrade";

  process.env.WEB_CHECKOUT = "off";
  assert.deepEqual((await billing(app, room.id, "runner-flag")).webCheckout, { available: false });
  const refused = await checkout(app, room.id, "runner-flag", "race_pass");
  assert.equal(refused.statusCode, 503);
  assert.equal((refused.json() as { code: string }).code, "web_checkout_unavailable");
  await app.close();
});

test("checkout creates a card-only Stripe session that carries the room, product and buyer", async () => {
  const app = buildApp();
  await app.ready();
  const room = await createRunnerRoom(app, "runner-checkout");
  const calls = fakeStripe({
    body: { id: "cs_test_1", url: "https://checkout.stripe.com/c/pay/cs_test_1", expires_at: 1_900_000_000 }
  });

  const response = await checkout(app, room.id, "runner-checkout", "race_pass_full_crew");
  assert.equal(response.statusCode, 201);
  assert.deepEqual(response.json(), {
    url: "https://checkout.stripe.com/c/pay/cs_test_1",
    expiresAt: new Date(1_900_000_000 * 1000).toISOString()
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, "https://api.stripe.com/v1/checkout/sessions");
  assert.equal((calls[0]!.init.headers as Record<string, string>).authorization, "Bearer sk_test_123");
  const form = new URLSearchParams(String(calls[0]!.init.body));
  assert.equal(form.get("mode"), "payment");
  assert.equal(form.get("line_items[0][price]"), "price_full");
  assert.equal(form.get("line_items[0][quantity]"), "1");
  assert.equal(form.get("payment_method_types[0]"), "card");
  assert.equal(form.get("client_reference_id"), room.id);
  assert.equal(form.get("metadata[roomId]"), room.id);
  assert.equal(form.get("metadata[productId]"), "race_pass_full_crew");
  assert.equal(form.get("metadata[userId]"), "runner-checkout");
  assert.equal(form.get("payment_intent_data[metadata][roomId]"), room.id);
  assert.equal(form.get("payment_intent_data[metadata][productId]"), "race_pass_full_crew");
  const success = new URL(form.get("success_url")!);
  assert.equal(`${success.origin}${success.pathname}`, "https://collinbrowse.github.io/crewcue/paid/");
  assert.equal(success.searchParams.get("room"), room.id);
  assert.equal(success.searchParams.get("result"), "paid");
  assert.equal(new URL(form.get("cancel_url")!).searchParams.get("result"), "cancelled");
  const expiresAt = Number(form.get("expires_at"));
  const now = Math.floor(Date.now() / 1000);
  assert.ok(expiresAt >= now + 30 * 60 && expiresAt <= now + 32 * 60, "session lives just over Stripe's 30 min minimum");
  await app.close();
});

test("checkout refuses strangers, unknown products, products the room doesn't need, and Stripe failures", async () => {
  const app = buildApp();
  await app.ready();
  const room = await createRunnerRoom(app, "runner-refuse");
  const calls = fakeStripe({ status: 400, body: { error: { type: "invalid_request_error" } } });

  assert.equal((await checkout(app, room.id, undefined, "race_pass")).statusCode, 401);
  assert.equal((await checkout(app, room.id, "stranger", "race_pass")).statusCode, 403);
  assert.equal((await checkout(app, "no-such-room", "runner-refuse", "race_pass")).statusCode, 404);
  assert.equal((await checkout(app, room.id, "runner-refuse", "gold_pass")).statusCode, 400);
  // An unpaid room is offered passes, not the upgrade on its own.
  const upgrade = await checkout(app, room.id, "runner-refuse", "crew_upgrade");
  assert.equal(upgrade.statusCode, 409);
  assert.deepEqual(upgrade.json(), {
    error: "Product not offered",
    code: "product_not_offered",
    offers: ["race_pass", "race_pass_full_crew"]
  });
  assert.equal(calls.length, 0, "nothing reaches Stripe before the checks pass");

  const failed = await checkout(app, room.id, "runner-refuse", "race_pass");
  assert.equal(failed.statusCode, 502);
  assert.equal((failed.json() as { code: string }).code, "web_checkout_failed");
  await app.close();
});

test("a paid session unlocks the room once, and a redelivery changes nothing", async () => {
  const app = buildApp();
  await app.ready();
  const room = await createRunnerRoom(app, "runner-paid");
  const event = sessionCompleted({ roomId: room.id, productId: "race_pass", paymentIntent: "pi_paid", userId: "runner-paid" });

  const first = await webhook(app, event);
  assert.equal(first.statusCode, 200);
  assert.equal((first.json() as { duplicate: boolean }).duplicate, false);
  const view = await billing(app, room.id, "runner-paid");
  assert.equal(view.entitlement.status, "paid");
  assert.equal(view.entitlement.crewTier, "one");
  assert.equal(view.entitlement.source, "provider_webhook");
  assert.deepEqual(view.offers, ["crew_upgrade"]);

  const grant = await getBillingGrant("stripe:pi_paid");
  assert.equal(grant?.source, "stripe");
  assert.equal(grant?.store, "stripe_web");
  assert.equal(grant?.environment, "SANDBOX");
  assert.equal(grant?.appUserId, "runner-paid");
  assert.equal(grant?.roomId, room.id);

  const again = await webhook(app, event);
  assert.equal(again.statusCode, 200);
  assert.equal((again.json() as { duplicate: boolean }).duplicate, true);

  // The same payment reported by another event id is still one grant.
  const sameMoney = await webhook(app, sessionCompleted({ roomId: room.id, productId: "race_pass", paymentIntent: "pi_paid" }));
  assert.equal((sameMoney.json() as { duplicate: boolean }).duplicate, true);
  await app.close();
});

test("the upgrade bought on the web lifts the crew cap of a paid room", async () => {
  const app = buildApp();
  await app.ready();
  const room = await createRunnerRoom(app, "runner-upgrade");
  await webhook(app, sessionCompleted({ roomId: room.id, productId: "race_pass", paymentIntent: "pi_pass" }));
  await webhook(app, sessionCompleted({ roomId: room.id, productId: "crew_upgrade", paymentIntent: "pi_upgrade" }));
  const view = await billing(app, room.id, "runner-upgrade");
  assert.equal(view.entitlement.crewTier, "unlimited");
  assert.deepEqual(view.offers, []);
  await app.close();
});

test("bad, stale, or missing signatures are refused, and no secret means 503", async () => {
  const app = buildApp();
  await app.ready();
  const room = await createRunnerRoom(app, "runner-sig");
  const event = sessionCompleted({ roomId: room.id, productId: "race_pass", paymentIntent: "pi_sig" });

  assert.equal((await webhook(app, event, { secret: "whsec_wrong" })).statusCode, 401);
  const stale = Math.floor(Date.now() / 1000) - 10 * 60;
  assert.equal((await webhook(app, event, { timestamp: stale })).statusCode, 401);
  assert.equal((await webhook(app, event, { signature: "" })).statusCode, 401);
  assert.equal((await billing(app, room.id, "runner-sig")).entitlement.status, "unpaid");

  // Without the secret key the API can't tell which Stripe mode to trust.
  delete process.env.STRIPE_SECRET_KEY;
  assert.equal((await webhook(app, event)).statusCode, 503);
  process.env.STRIPE_SECRET_KEY = "sk_test_123";
  delete process.env.STRIPE_WEBHOOK_SECRET;
  assert.equal((await webhook(app, event)).statusCode, 503);
  await app.close();
});

test("unpaid sessions, other events, and events from the other Stripe mode are acknowledged and ignored", async () => {
  const app = buildApp();
  await app.ready();
  const room = await createRunnerRoom(app, "runner-ignore");

  const unpaid = await webhook(app, sessionCompleted({ roomId: room.id, productId: "race_pass", paymentIntent: "pi_u", paid: false }));
  assert.deepEqual(unpaid.json(), { ok: true, ignored: true });
  const other = await webhook(app, stripeEvent("payment_intent.created", { id: "pi_other" }));
  assert.deepEqual(other.json(), { ok: true, ignored: true });

  const live = sessionCompleted({ roomId: room.id, productId: "race_pass", paymentIntent: "pi_live" });
  live.livemode = true;
  const mismatch = await webhook(app, live);
  assert.deepEqual(mismatch.json(), { ok: true, ignored: true });
  assert.equal((await billing(app, room.id, "runner-ignore")).entitlement.status, "unpaid");
  assert.equal(await getBillingGrant("stripe:pi_live"), undefined);
  await app.close();
});

test("with production keys (sk_live_ or a restricted rk_live_), a live web payment unlocks the race and a live refund locks it", async () => {
  // docs/runbooks/launch-owner-setup.md: production takes `sk_live_…` or a live restricted key.
  for (const [mode, secretKey] of [["secret", "sk_live_123"], ["restricted", "rk_live_123"]] as const) {
    process.env.STRIPE_SECRET_KEY = secretKey;
    const app = buildApp();
    await app.ready();
    const runner = `runner-live-${mode}`;
    const room = await createRunnerRoom(app, runner);
    assert.deepEqual((await billing(app, room.id, runner)).webCheckout, { available: true }, `${mode}: checkout offered`);

    // A test-mode event never unlocks a production race.
    const sandbox = sessionCompleted({ roomId: room.id, productId: "race_pass", paymentIntent: `pi_sandbox_${mode}`, userId: runner });
    assert.deepEqual((await webhook(app, sandbox)).json(), { ok: true, ignored: true }, `${mode}: test-mode event ignored`);
    assert.equal((await billing(app, room.id, runner)).entitlement.status, "unpaid");
    assert.equal(await getBillingGrant(`stripe:pi_sandbox_${mode}`), undefined);

    // The runner's real payment unlocks the race, recorded as a production purchase.
    const paid = sessionCompleted({ roomId: room.id, productId: "race_pass", paymentIntent: `pi_live_${mode}`, userId: runner });
    paid.livemode = true;
    const applied = await webhook(app, paid);
    assert.equal(applied.statusCode, 200);
    assert.equal((applied.json() as { duplicate: boolean }).duplicate, false, `${mode}: live payment applied`);
    assert.equal((await billing(app, room.id, runner)).entitlement.status, "paid", `${mode}: race unlocked`);
    const grant = await getBillingGrant(`stripe:pi_live_${mode}`);
    assert.equal(grant?.environment, "PRODUCTION");
    assert.equal(grant?.status, "active");

    // A full refund in live mode locks the race again.
    const refund = stripeEvent("charge.refunded", { id: `ch_live_${mode}`, payment_intent: `pi_live_${mode}`, refunded: true }, { livemode: true });
    assert.equal((await webhook(app, refund)).statusCode, 200);
    assert.equal((await billing(app, room.id, runner)).entitlement.status, "unpaid", `${mode}: refund locks the race`);
    assert.equal((await getBillingGrant(`stripe:pi_live_${mode}`))?.status, "revoked");
    await app.close();
  }
});

test("a full refund locks the race again; a partial refund keeps it", async () => {
  const app = buildApp();
  await app.ready();
  const room = await createRunnerRoom(app, "runner-refund");
  await webhook(app, sessionCompleted({ roomId: room.id, productId: "race_pass", paymentIntent: "pi_refund" }));

  const partial = await webhook(app, stripeEvent("charge.refunded", { id: "ch_1", payment_intent: "pi_refund", refunded: false }));
  assert.deepEqual(partial.json(), { ok: true, ignored: true });
  assert.equal((await billing(app, room.id, "runner-refund")).entitlement.status, "paid");

  const full = await webhook(app, stripeEvent("charge.refunded", { id: "ch_1", payment_intent: "pi_refund", refunded: true }));
  assert.equal(full.statusCode, 200);
  assert.equal((await billing(app, room.id, "runner-refund")).entitlement.status, "unpaid");
  assert.equal((await getBillingGrant("stripe:pi_refund"))?.status, "revoked");
  await app.close();
});

test("a refund that arrives before its purchase is retried until the purchase is stored", async () => {
  const app = buildApp();
  await app.ready();
  const room = await createRunnerRoom(app, "runner-early");
  const refund = stripeEvent("charge.refunded", { id: "ch_e", payment_intent: "pi_early", refunded: true });

  const early = await webhook(app, refund);
  assert.equal(early.statusCode, 409, "non-2xx so Stripe sends it again");
  await webhook(app, sessionCompleted({ roomId: room.id, productId: "race_pass", paymentIntent: "pi_early" }));
  assert.equal((await billing(app, room.id, "runner-early")).entitlement.status, "paid");

  const retried = await webhook(app, refund);
  assert.equal(retried.statusCode, 200);
  assert.equal((await billing(app, room.id, "runner-early")).entitlement.status, "unpaid");
  await app.close();
});

test("a refund for a charge that isn't a CrewCue purchase is acknowledged once it is over an hour old", async () => {
  const app = buildApp();
  await app.ready();
  const old = Math.floor(Date.now() / 1000) - 2 * 60 * 60;
  const response = await webhook(
    app,
    stripeEvent("charge.refunded", { id: "ch_other", payment_intent: "pi_not_ours", refunded: true }, { created: old })
  );
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { ok: true, ignored: true });
  assert.equal(await getBillingGrant("stripe:pi_not_ours"), undefined);
  await app.close();
});

test("a session's retry that lands after its refund never unlocks the race again", async () => {
  const app = buildApp();
  await app.ready();
  const room = await createRunnerRoom(app, "runner-late-retry");
  const paid = sessionCompleted({ roomId: room.id, productId: "race_pass", paymentIntent: "pi_late" });
  await webhook(app, paid);
  await webhook(app, stripeEvent("charge.refunded", { id: "ch_l", payment_intent: "pi_late", refunded: true }));
  assert.equal((await billing(app, room.id, "runner-late-retry")).entitlement.status, "unpaid");

  // The same session reported again (a retry after a failed apply, or a new event id).
  const retry = await webhook(app, sessionCompleted({ roomId: room.id, productId: "race_pass", paymentIntent: "pi_late" }));
  assert.equal(retry.statusCode, 200);
  assert.equal((await billing(app, room.id, "runner-late-retry")).entitlement.status, "unpaid");
  assert.equal((await getBillingGrant("stripe:pi_late"))?.status, "revoked");
  await app.close();
});

test("the API keeps ids only from Stripe deliveries, and account deletion clears them", async () => {
  const app = buildApp();
  await app.ready();
  const room = await createRunnerRoom(app, "runner-privacy");
  const event = sessionCompleted({ roomId: room.id, productId: "race_pass", paymentIntent: "pi_privacy", userId: "runner-privacy" });
  (event.data.object as Record<string, unknown>).customer_details = {
    email: "runner@example.com",
    name: "Runner Person",
    address: { line1: "1 Trail Rd" }
  };
  await webhook(app, event);
  assert.equal(await anonymizeBillingForUser("runner-privacy"), 1);
  assert.equal((await getBillingGrant("stripe:pi_privacy"))?.appUserId, null);

  const pool = getPersistencePool();
  if (pool) {
    const rows = await pool.query<{ payload: Record<string, unknown> }>(
      "SELECT payload FROM billing_webhook_events WHERE event_id = $1",
      [`stripe:${event.id}`]
    );
    assert.equal(rows.rows.length, 1);
    assert.deepEqual(rows.rows[0]!.payload, {}, "deleted user's delivery is emptied");
    assert.ok(!JSON.stringify(rows.rows).includes("runner@example.com"));
  }
  await app.close();
});

test("stored Stripe deliveries never include the buyer's contact details", async () => {
  const app = buildApp();
  await app.ready();
  const room = await createRunnerRoom(app, "runner-stored");
  const event = sessionCompleted({ roomId: room.id, productId: "race_pass", paymentIntent: "pi_stored", userId: "runner-stored" });
  (event.data.object as Record<string, unknown>).customer_details = { email: "keep-out@example.com" };
  await webhook(app, event);
  const pool = getPersistencePool();
  if (pool) {
    const rows = await pool.query<{ payload: Record<string, unknown> }>(
      "SELECT payload FROM billing_webhook_events WHERE event_id = $1",
      [`stripe:${event.id}`]
    );
    assert.deepEqual(rows.rows[0]!.payload, {
      provider: "stripe",
      id: `stripe:${event.id}`,
      type: "checkout.session.completed",
      livemode: false,
      created: event.created,
      transactionId: "stripe:pi_stored",
      productId: "race_pass",
      roomId: room.id,
      userId: "runner-stored"
    });
  }
  await app.close();
});

test("a lost dispute locks the race; a won dispute unlocks it again", async () => {
  const app = buildApp();
  await app.ready();
  const room = await createRunnerRoom(app, "runner-dispute");
  await webhook(app, sessionCompleted({ roomId: room.id, productId: "race_pass_full_crew", paymentIntent: "pi_dispute" }));

  await webhook(app, stripeEvent("charge.dispute.closed", { id: "dp_1", payment_intent: "pi_dispute", status: "lost" }));
  assert.equal((await billing(app, room.id, "runner-dispute")).entitlement.status, "unpaid");

  await webhook(app, stripeEvent("charge.dispute.closed", { id: "dp_1", payment_intent: "pi_dispute", status: "won" }));
  const view = await billing(app, room.id, "runner-dispute");
  assert.equal(view.entitlement.status, "paid");
  assert.equal(view.entitlement.crewTier, "unlimited");
  await app.close();
});

test("a paid session for a room that doesn't exist is stored for support and never applied", async () => {
  const app = buildApp();
  await app.ready();
  const response = await webhook(app, sessionCompleted({ roomId: "gone-room", productId: "race_pass", paymentIntent: "pi_gone", userId: "runner-gone" }));
  assert.deepEqual(response.json(), { ok: true, unknownRoom: true });
  const grant = await getBillingGrant("stripe:pi_gone");
  assert.equal(grant?.roomId, null);
  assert.equal(grant?.appUserId, "runner-gone");
  assert.equal(grant?.status, "active");
  await app.close();
});

test("signature check: Stripe's header format, rolled secrets, and the tolerance", () => {
  const body = Buffer.from('{"id":"evt_1"}');
  const now = 1_800_000_000;
  const good = stripeSignatureHeader(body, "whsec_a", now);
  assert.ok(verifyStripeSignature(body, good, "whsec_a", now));
  const rolled = `${good},v1=${"0".repeat(64)}`;
  assert.ok(verifyStripeSignature(body, rolled, "whsec_a", now), "one matching v1 of several passes");
  const withV0 = `${good},v0=deadbeef`;
  assert.ok(verifyStripeSignature(body, withV0, "whsec_a", now));
  assert.equal(verifyStripeSignature(body, good, "whsec_a", now + 301), false);
  assert.equal(verifyStripeSignature(Buffer.from('{"id":"evt_2"}'), good, "whsec_a", now), false);
  assert.equal(verifyStripeSignature(body, "v1=abc", "whsec_a", now), false);
  assert.equal(verifyStripeSignature(body, undefined, "whsec_a", now), false);
});

test("event parsing: expanded payment intents and sessions with no product", () => {
  const expanded = parseStripeEvent(
    stripeEvent("charge.refunded", { id: "ch", payment_intent: { id: "pi_x" }, refunded: true })
  );
  assert.equal(expanded?.transactionId, "stripe:pi_x");
  assert.equal(expanded?.action, "revoke");
  const noProduct = parseStripeEvent(
    stripeEvent("checkout.session.completed", { payment_status: "paid", payment_intent: "pi_y", metadata: {} })
  );
  assert.equal(noProduct?.action, "ignore");
  assert.equal(parseStripeEvent({ type: "x" }), undefined);
});
