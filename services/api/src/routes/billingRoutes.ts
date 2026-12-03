/**
 * Billing (#649): RevenueCat webhook, Stripe web checkout and its webhook, the room billing
 * view the apps poll, the admin comp, and the debug fake purchase.
 *
 * Purchases are consumables attached to one race room. The webhooks are the only
 * production paths that mark a room paid; the apps never mark it themselves.
 */
import { randomUUID, timingSafeEqual } from "node:crypto";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import { z } from "zod";
import type { RaceRoom, RaceRoomBilling } from "@crewcue/contracts";
import {
  billingViewOf,
  entitlementFromGrants,
  isBillingProductId,
  offersFor,
  parseRevenueCatEvent,
  type BillingGrant
} from "../lib/billingEntitlement.js";
import {
  createWebCheckoutSession,
  isLiveStripeKey,
  isWebCheckoutAvailable,
  parseStripeEvent,
  readWebCheckoutConfig,
  storedStripePayload,
  verifyStripeSignature
} from "../lib/stripeCheckout.js";

/**
 * How long a refund or dispute for a payment the API hasn't stored is sent back for retry. Only
 * a purchase still on its way explains one, and that takes minutes; past this, the charge isn't
 * a CrewCue purchase (another product on the same Stripe account) and is acknowledged.
 */
const UNKNOWN_TRANSACTION_RETRY_SECONDS = 60 * 60;
import { isManualBillingAllowed } from "../lib/billingEnv.js";
import {
  forgetWebhookEvent,
  getBillingGrant,
  listBillingGrantsForRoom,
  recordWebhookEvent,
  updateWebhookEventOutcome,
  upsertBillingGrant
} from "../lib/billingStore.js";
import { commitRaceRoomUpdateAsync, getRaceRoom } from "./raceRooms.js";

export const BILLING_ADMIN_SECRET_HEADER = "x-crewcue-billing-admin-secret";

function secretMatches(expected: string | undefined, provided: string | string[] | undefined): boolean {
  const want = expected?.trim();
  const got = Array.isArray(provided) ? provided[0] : provided;
  if (!want || !got) return false;
  const a = Buffer.from(want);
  const b = Buffer.from(got.trim());
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The billing view every billing route answers with, plus whether web checkout is on. */
function billingResponse(room: RaceRoom): RaceRoomBilling {
  return { ...billingViewOf(room), webCheckout: { available: isWebCheckoutAvailable() } };
}

/** Recompute one room's entitlement from all of its grants, under the room lock. */
async function recomputeRoomEntitlement(roomId: string): Promise<RaceRoom | undefined> {
  return commitRaceRoomUpdateAsync(roomId, async (latest) => {
    const grants = await listBillingGrantsForRoom(latest.id);
    const entitlement = entitlementFromGrants(grants, new Date().toISOString());
    return entitlement ? { ...latest, entitlement } : latest;
  });
}

/**
 * Apply one grant and recompute the entitlement of the room it belongs to, under the
 * room lock so it serializes with joins and other grants.
 *
 * A transaction keeps the first room it was stored with, so a later event for it (a
 * refund, a refund reversed) can name another room or none. The stored grant's room is
 * the one recomputed; the event's room, when different, is recomputed too, which leaves
 * it as its own grants say. Returns the stored grant's room (else the event's), or
 * undefined when neither exists.
 */
export async function applyBillingGrant(
  grant: Omit<BillingGrant, "createdAt" | "updatedAt">,
  log: FastifyBaseLogger
): Promise<{ room?: RaceRoom; changed: boolean }> {
  const { grant: stored, changed } = await upsertBillingGrant(grant);
  const roomIds = [...new Set([stored.roomId, grant.roomId].filter((id): id is string => Boolean(id)))];
  let room: RaceRoom | undefined;
  for (const roomId of roomIds) {
    const updated = await recomputeRoomEntitlement(roomId);
    if (!updated) continue;
    room ??= updated;
    log.info(
      {
        billing: {
          roomId: updated.id,
          transactionId: grant.transactionId,
          productId: grant.productId,
          source: grant.source,
          grantStatus: stored.status,
          entitlementStatus: updated.entitlement.status,
          crewTier: updated.entitlement.crewTier
        }
      },
      "billing_grant_applied"
    );
  }
  return { room, changed };
}

let webhookRoomLookupFailureForTests: Error | undefined;

/** Test-only: the next webhook's room read throws `error` once, as a database read that fails. */
export function setWebhookRoomLookupFailureForTests(error: Error | undefined): void {
  webhookRoomLookupFailureForTests = error;
}

const compInput = z.object({
  roomId: z.string().trim().min(1),
  unlimited: z.boolean().optional()
});

const devPurchaseInput = z.object({
  productId: z.string().refine(isBillingProductId, "Unknown product")
});

const webCheckoutInput = devPurchaseInput;

export async function billingRoutes(app: FastifyInstance) {
  /**
   * RevenueCat webhook. RevenueCat sends the configured authorization value verbatim
   * in the Authorization header. Idempotent on event id (redelivery) and on
   * transaction id (the same purchase reported twice).
   */
  app.post("/billing/revenuecat", async (request, reply) => {
    const expected = process.env.REVENUECAT_WEBHOOK_AUTH;
    if (!expected?.trim()) {
      request.log.error("billing_webhook_not_configured");
      return reply.code(503).send({ error: "Billing webhook not configured" });
    }
    if (!secretMatches(expected, request.headers.authorization)) {
      request.log.warn("billing_webhook_bad_secret");
      return reply.code(401).send({ error: "Unauthorized" });
    }

    const event = parseRevenueCatEvent(request.body);
    if (!event) {
      return reply.code(400).send({ error: "Invalid webhook payload" });
    }

    const fresh = await recordWebhookEvent({
      eventId: event.eventId,
      eventType: event.type,
      transactionId: event.transactionId,
      roomId: event.roomId,
      outcome: "received",
      payload: request.body
    });
    if (!fresh) {
      request.log.info({ billing: { eventId: event.eventId, type: event.type } }, "billing_webhook_duplicate");
      return reply.send({ ok: true, duplicate: true });
    }

    if (event.action === "ignore" || !event.transactionId || !event.productId) {
      await updateWebhookEventOutcome(event.eventId, "ignored");
      return reply.send({ ok: true, ignored: true });
    }

    const lookupFailure = webhookRoomLookupFailureForTests;
    if (lookupFailure) {
      webhookRoomLookupFailureForTests = undefined;
      throw lookupFailure;
    }
    const knownRoom = event.roomId ? await getRaceRoom(event.roomId) : undefined;
    // A later event for a stored transaction (a refund naming no room, or a room that is
    // gone) still applies to the room the transaction was stored with.
    const storedRoomId = knownRoom ? undefined : (await getBillingGrant(event.transactionId))?.roomId;
    const targetRoomId = knownRoom?.id ?? storedRoomId ?? undefined;
    if (!targetRoomId) {
      // Kept for support (the runner paid; a person can attach it) but never applied.
      await upsertBillingGrant({
        transactionId: event.transactionId,
        roomId: null,
        productId: event.productId,
        appUserId: event.appUserId ?? null,
        source: "revenuecat",
        status: event.action === "grant" ? "active" : "revoked",
        store: event.store,
        environment: event.environment
      });
      await updateWebhookEventOutcome(event.eventId, "unknown_room");
      request.log.warn(
        {
          billing: {
            eventId: event.eventId,
            transactionId: event.transactionId,
            productId: event.productId,
            roomId: event.roomId ?? null,
            appUserId: event.appUserId ?? null
          }
        },
        "billing_webhook_unknown_room"
      );
      return reply.send({ ok: true, unknownRoom: true });
    }

    try {
      const { room, changed } = await applyBillingGrant(
        {
          transactionId: event.transactionId,
          roomId: targetRoomId,
          productId: event.productId,
          appUserId: event.appUserId ?? null,
          source: "revenuecat",
          status: event.action === "grant" ? "active" : "revoked",
          store: event.store,
          environment: event.environment
        },
        request.log
      );
      await updateWebhookEventOutcome(event.eventId, changed ? "applied" : "duplicate_transaction");
      return reply.send({ ok: true, duplicate: !changed, entitlement: room?.entitlement });
    } catch (err) {
      // Let RevenueCat's retry apply it.
      await forgetWebhookEvent(event.eventId).catch(() => undefined);
      throw err;
    }
  });

  /**
   * Stripe webhook. No JWT: the `Stripe-Signature` header must sign the raw body with
   * `STRIPE_WEBHOOK_SECRET`. Its own scope reads JSON as a raw buffer (the signature covers the
   * exact bytes); no other route sees that parser.
   */
  app.register(async (scope) => {
    scope.addContentTypeParser("application/json", { parseAs: "buffer" }, (_request, body, done) => done(null, body));
    scope.post("/billing/stripe", async (request, reply) => {
      const secret = process.env.STRIPE_WEBHOOK_SECRET?.trim();
      // The secret key says which Stripe mode this API takes; without it no event is trusted.
      if (!secret || !process.env.STRIPE_SECRET_KEY?.trim()) {
        request.log.error("billing_stripe_webhook_not_configured");
        return reply.code(503).send({ error: "Billing webhook not configured" });
      }
      const raw = request.body;
      if (!Buffer.isBuffer(raw)) {
        return reply.code(400).send({ error: "Invalid webhook payload" });
      }
      if (!verifyStripeSignature(raw, request.headers["stripe-signature"], secret)) {
        request.log.warn("billing_stripe_bad_signature");
        return reply.code(401).send({ error: "Unauthorized" });
      }
      let body: unknown;
      try {
        body = JSON.parse(raw.toString("utf8"));
      } catch {
        return reply.code(400).send({ error: "Invalid webhook payload" });
      }
      const event = parseStripeEvent(body);
      if (!event) {
        return reply.code(400).send({ error: "Invalid webhook payload" });
      }
      // A test-mode event never touches a live API, and a live one never a test API.
      if (event.livemode !== isLiveStripeKey(process.env.STRIPE_SECRET_KEY)) {
        request.log.warn({ billing: { eventId: event.eventId, livemode: event.livemode } }, "billing_stripe_mode_mismatch");
        return reply.send({ ok: true, ignored: true });
      }

      const fresh = await recordWebhookEvent({
        eventId: event.eventId,
        eventType: event.type,
        transactionId: event.transactionId,
        roomId: event.roomId,
        outcome: "received",
        payload: storedStripePayload(event)
      });
      if (!fresh) {
        request.log.info({ billing: { eventId: event.eventId, type: event.type } }, "billing_webhook_duplicate");
        return reply.send({ ok: true, duplicate: true });
      }
      if (event.action === "ignore" || !event.transactionId) {
        await updateWebhookEventOutcome(event.eventId, "ignored");
        return reply.send({ ok: true, ignored: true });
      }

      try {
        // Refunds and disputes name only the payment: the stored grant has the product and room.
        const stored = await getBillingGrant(event.transactionId);
        const productId = event.productId ?? stored?.productId;
        if (!productId) {
          const logged = { billing: { eventId: event.eventId, type: event.type, transactionId: event.transactionId } };
          const ageSeconds = event.created === undefined ? 0 : Date.now() / 1000 - event.created;
          if (ageSeconds > UNKNOWN_TRANSACTION_RETRY_SECONDS) {
            await updateWebhookEventOutcome(event.eventId, "unknown_transaction");
            request.log.warn(logged, "billing_stripe_unknown_transaction");
            return reply.send({ ok: true, ignored: true });
          }
          // A refund or dispute that arrived before its purchase (Stripe doesn't promise order):
          // forget it and answer non-2xx so Stripe's retry applies it once the grant exists.
          await forgetWebhookEvent(event.eventId);
          request.log.warn(logged, "billing_stripe_unknown_transaction_retry");
          return reply.code(409).send({ error: "Unknown transaction; retry later", code: "unknown_transaction" });
        }
        // A completed session never brings back a payment that was refunded or lost in a dispute
        // (its retry can land after the refund). Only a won dispute grants a revoked payment again.
        if (event.type === "checkout.session.completed" && stored?.status === "revoked") {
          await updateWebhookEventOutcome(event.eventId, "already_revoked");
          return reply.send({ ok: true, duplicate: true });
        }
        const knownRoom = event.roomId ? await getRaceRoom(event.roomId) : undefined;
        const targetRoomId = knownRoom?.id ?? stored?.roomId ?? undefined;
        const grant = {
          transactionId: event.transactionId,
          roomId: targetRoomId ?? null,
          productId,
          appUserId: event.userId ?? stored?.appUserId ?? null,
          source: "stripe" as const,
          status: event.action === "grant" ? ("active" as const) : ("revoked" as const),
          store: "stripe_web",
          environment: event.livemode ? "PRODUCTION" : "SANDBOX"
        };
        if (!targetRoomId) {
          // Kept for support (the runner paid; a person can attach it) but never applied.
          await upsertBillingGrant(grant);
          await updateWebhookEventOutcome(event.eventId, "unknown_room");
          request.log.warn(
            {
              billing: {
                eventId: event.eventId,
                transactionId: event.transactionId,
                productId,
                roomId: event.roomId ?? null,
                appUserId: grant.appUserId
              }
            },
            "billing_webhook_unknown_room"
          );
          return reply.send({ ok: true, unknownRoom: true });
        }
        const { room, changed } = await applyBillingGrant(grant, request.log);
        await updateWebhookEventOutcome(event.eventId, changed ? "applied" : "duplicate_transaction");
        return reply.send({ ok: true, duplicate: !changed, entitlement: room?.entitlement });
      } catch (err) {
        // Let Stripe's retry apply it.
        await forgetWebhookEvent(event.eventId).catch(() => undefined);
        throw err;
      }
    });
  });

  /**
   * Web checkout: a Stripe Checkout Session for one product on this room. Members only, and only
   * a product in the room's offers, so a paid room is never sold its pass again. The app opens
   * the returned URL in Safari and polls the billing view; only the Stripe webhook unlocks.
   */
  app.post("/race-rooms/:roomId/billing/web-checkout", async (request, reply) => {
    if (!request.identity) {
      return reply.code(401).send({ error: "Unauthorized" });
    }
    const config = readWebCheckoutConfig();
    if (!config) {
      return reply.code(503).send({ error: "Web checkout unavailable", code: "web_checkout_unavailable" });
    }
    const roomId = (request.params as { roomId: string }).roomId;
    const room = await getRaceRoom(roomId);
    if (!room) {
      return reply.code(404).send({ error: "Race room not found" });
    }
    if (!room.memberships.some((member) => member.userId === request.identity?.sub)) {
      return reply.code(403).send({ error: "Forbidden" });
    }
    const parsed = webCheckoutInput.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid checkout payload" });
    }
    if (!offersFor(room).includes(parsed.data.productId)) {
      return reply.code(409).send({ error: "Product not offered", code: "product_not_offered", offers: offersFor(room) });
    }
    try {
      const session = await createWebCheckoutSession(config, {
        roomId: room.id,
        productId: parsed.data.productId,
        userId: request.identity.sub
      });
      request.log.info(
        { billing: { roomId: room.id, productId: parsed.data.productId, sessionId: session.id } },
        "billing_web_checkout_created"
      );
      return reply.code(201).send({ url: session.url, expiresAt: session.expiresAt });
    } catch (err) {
      request.log.error({ err }, "billing_web_checkout_failed");
      return reply.code(502).send({ error: "Checkout unavailable", code: "web_checkout_failed" });
    }
  });

  /** Members only, not entitlement-gated: the paywall and the post-purchase poll read it. */
  app.get("/race-rooms/:roomId/billing", async (request, reply) => {
    if (!request.identity) {
      return reply.code(401).send({ error: "Unauthorized" });
    }
    const roomId = (request.params as { roomId: string }).roomId;
    const room = await getRaceRoom(roomId);
    if (!room) {
      return reply.code(404).send({ error: "Race room not found" });
    }
    if (!room.memberships.some((member) => member.userId === request.identity?.sub)) {
      return reply.code(403).send({ error: "Forbidden" });
    }
    return reply.send(billingResponse(room));
  });

  /**
   * Admin comp for race directors (`npm run billing:comp`). Gated by a server secret
   * the apps never hold; never typed into an app (App Review 3.1.1).
   */
  app.post("/billing/admin/comp", async (request, reply) => {
    if (!secretMatches(process.env.BILLING_ADMIN_SECRET, request.headers[BILLING_ADMIN_SECRET_HEADER])) {
      return reply.code(401).send({ error: "Unauthorized" });
    }
    const parsed = compInput.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid comp payload" });
    }
    const room = await getRaceRoom(parsed.data.roomId);
    if (!room) {
      return reply.code(404).send({ error: "Race room not found" });
    }
    const unlimited = parsed.data.unlimited === true;
    const { room: updated } = await applyBillingGrant(
      {
        transactionId: `comp:${room.id}:${unlimited ? "unlimited" : "one"}`,
        roomId: room.id,
        productId: unlimited ? "race_pass_full_crew" : "race_pass",
        appUserId: null,
        source: "admin_comp",
        status: "active"
      },
      request.log
    );
    if (!updated) {
      return reply.code(404).send({ error: "Race room not found" });
    }
    return reply.send(billingResponse(updated));
  });

  /**
   * Debug fake purchaser: the same grant path as the webhook, without a store.
   * Refused in production (see isManualBillingAllowed).
   */
  app.post("/race-rooms/:roomId/billing/dev-purchase", async (request, reply) => {
    if (!request.identity) {
      return reply.code(401).send({ error: "Unauthorized" });
    }
    if (!isManualBillingAllowed()) {
      return reply.code(403).send({ error: "Fake purchases are disabled" });
    }
    const roomId = (request.params as { roomId: string }).roomId;
    const room = await getRaceRoom(roomId);
    if (!room) {
      return reply.code(404).send({ error: "Race room not found" });
    }
    if (!room.memberships.some((member) => member.userId === request.identity?.sub)) {
      return reply.code(403).send({ error: "Forbidden" });
    }
    const parsed = devPurchaseInput.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid purchase payload" });
    }
    const { room: updated } = await applyBillingGrant(
      {
        transactionId: `dev:${randomUUID()}`,
        roomId: room.id,
        productId: parsed.data.productId,
        appUserId: request.identity.sub,
        source: "dev_fake",
        status: "active"
      },
      request.log
    );
    if (!updated) {
      return reply.code(404).send({ error: "Race room not found" });
    }
    return reply.send(billingResponse(updated));
  });
}
