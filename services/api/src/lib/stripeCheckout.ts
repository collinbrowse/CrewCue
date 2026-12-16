/**
 * Web checkout through Stripe: US iPhone buyers pay on the web instead of the App Store.
 *
 * No Stripe SDK: the API creates Checkout Sessions with one form POST and checks webhook
 * signatures itself (HMAC-SHA256 over `<timestamp>.<raw body>`), so there is no dependency to
 * keep current. The room, product and buyer travel in the session's metadata (copied onto the
 * payment intent, which refunds and disputes name), and the signed webhook grants the purchase.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { BillingProductId } from "@crewcue/contracts";
import { BILLING_PRODUCT_IDS, isBillingProductId } from "./billingEntitlement.js";

const STRIPE_API = "https://api.stripe.com/v1";
const DEFAULT_RETURN_URL = "https://collinbrowse.github.io/crewcue/paid/";
/** Stripe's shortest allowed session life is 30 minutes; a minute more absorbs clock skew. */
const SESSION_LIFETIME_SECONDS = 31 * 60;
/** Stripe's own default tolerance for a webhook's signed timestamp. */
export const STRIPE_SIGNATURE_TOLERANCE_SECONDS = 300;

const PRICE_ENV: Readonly<Record<BillingProductId, string>> = {
  race_pass: "STRIPE_PRICE_RACE_PASS",
  crew_upgrade: "STRIPE_PRICE_CREW_UPGRADE",
  race_pass_full_crew: "STRIPE_PRICE_RACE_PASS_FULL_CREW"
};

export type WebCheckoutConfig = {
  secretKey: string;
  prices: Readonly<Record<BillingProductId, string>>;
  returnUrl: string;
};

function value(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const text = env[key]?.trim();
  return text ? text : undefined;
}

/**
 * Checkout settings, or undefined when web checkout is off. On only with `WEB_CHECKOUT=enabled`,
 * the secret key, the webhook secret (a purchase nobody hears about would never unlock), and a
 * price for every product. The apps read the result as `webCheckout.available`.
 */
export function readWebCheckoutConfig(env: NodeJS.ProcessEnv = process.env): WebCheckoutConfig | undefined {
  if (value(env, "WEB_CHECKOUT") !== "enabled") return undefined;
  const secretKey = value(env, "STRIPE_SECRET_KEY");
  if (!secretKey || !value(env, "STRIPE_WEBHOOK_SECRET")) return undefined;
  const prices = {} as Record<BillingProductId, string>;
  for (const product of BILLING_PRODUCT_IDS) {
    const price = value(env, PRICE_ENV[product]);
    if (!price) return undefined;
    prices[product] = price;
  }
  return { secretKey, prices, returnUrl: value(env, "WEB_CHECKOUT_RETURN_URL") ?? DEFAULT_RETURN_URL };
}

export function isWebCheckoutAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  return readWebCheckoutConfig(env) !== undefined;
}

/** Live keys (`sk_live_…`, `rk_live_…`) take only live events; anything else is test mode. */
export function isLiveStripeKey(secretKey: string | undefined): boolean {
  return /^(sk|rk)_live_/.test(secretKey ?? "");
}

export type WebCheckoutSession = { id: string; url: string; expiresAt: string };

export class StripeRequestError extends Error {
  constructor(
    message: string,
    readonly status?: number
  ) {
    super(message);
    this.name = "StripeRequestError";
  }
}

let fetchForTests: typeof fetch | undefined;

/** Test-only: Stripe API calls go to `impl` (undefined restores `fetch`). */
export function setStripeFetchForTests(impl: typeof fetch | undefined): void {
  fetchForTests = impl;
}

function returnUrl(base: string, roomId: string, result: "paid" | "cancelled"): string {
  const url = new URL(base);
  url.searchParams.set("room", roomId);
  url.searchParams.set("result", result);
  return url.toString();
}

/**
 * One Checkout Session for one product on one room. Cards only (Apple Pay and Google Pay are
 * card wallets), so payment is settled when the session completes: no delayed methods whose
 * money could still fail after the room unlocked.
 */
export async function createWebCheckoutSession(
  config: WebCheckoutConfig,
  input: { roomId: string; productId: BillingProductId; userId: string },
  now: Date = new Date()
): Promise<WebCheckoutSession> {
  const form = new URLSearchParams();
  form.set("mode", "payment");
  form.set("line_items[0][price]", config.prices[input.productId]);
  form.set("line_items[0][quantity]", "1");
  form.set("payment_method_types[0]", "card");
  form.set("client_reference_id", input.roomId);
  form.set("success_url", returnUrl(config.returnUrl, input.roomId, "paid"));
  form.set("cancel_url", returnUrl(config.returnUrl, input.roomId, "cancelled"));
  form.set("expires_at", String(Math.floor(now.getTime() / 1000) + SESSION_LIFETIME_SECONDS));
  for (const [key, text] of Object.entries({
    roomId: input.roomId,
    productId: input.productId,
    userId: input.userId
  })) {
    form.set(`metadata[${key}]`, text);
    form.set(`payment_intent_data[metadata][${key}]`, text);
  }

  const response = await (fetchForTests ?? fetch)(`${STRIPE_API}/checkout/sessions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${config.secretKey}`,
      "content-type": "application/x-www-form-urlencoded"
    },
    body: form.toString(),
    signal: AbortSignal.timeout(10_000)
  });
  const body = (await response.json().catch(() => undefined)) as
    | { id?: unknown; url?: unknown; expires_at?: unknown; error?: { type?: unknown } }
    | undefined;
  if (!response.ok) {
    throw new StripeRequestError(`stripe checkout session ${response.status} ${String(body?.error?.type ?? "")}`, response.status);
  }
  if (typeof body?.id !== "string" || typeof body.url !== "string" || typeof body.expires_at !== "number") {
    throw new StripeRequestError("stripe checkout session: unexpected response");
  }
  return { id: body.id, url: body.url, expiresAt: new Date(body.expires_at * 1000).toISOString() };
}

/**
 * Whether `header` (`Stripe-Signature: t=…,v1=…[,v1=…]`) signs `rawBody` with `secret`, within
 * the tolerance. Any one matching `v1` passes (Stripe sends two while a secret is being rolled).
 */
export function verifyStripeSignature(
  rawBody: Buffer,
  header: string | string[] | undefined,
  secret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000)
): boolean {
  const text = Array.isArray(header) ? header[0] : header;
  if (!text) return false;
  let timestamp: number | undefined;
  const signatures: string[] = [];
  for (const part of text.split(",")) {
    const [key, ...rest] = part.trim().split("=");
    const val = rest.join("=");
    if (key === "t") timestamp = Number(val);
    else if (key === "v1" && val) signatures.push(val);
  }
  if (timestamp === undefined || !Number.isFinite(timestamp) || signatures.length === 0) return false;
  if (Math.abs(nowSeconds - timestamp) > STRIPE_SIGNATURE_TOLERANCE_SECONDS) return false;
  const expected = createHmac("sha256", secret).update(`${timestamp}.`).update(rawBody).digest();
  return signatures.some((signature) => {
    const given = Buffer.from(signature, "hex");
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

/** Test and tooling helper: the header Stripe would send for `rawBody`. */
export function stripeSignatureHeader(rawBody: string | Buffer, secret: string, timestamp: number): string {
  const signature = createHmac("sha256", secret).update(`${timestamp}.`).update(rawBody).digest("hex");
  return `t=${timestamp},v1=${signature}`;
}

export type StripeAction = "grant" | "revoke" | "ignore";

export type ParsedStripeEvent = {
  /** Prefixed (`stripe:evt_…`) so it never meets a RevenueCat event id in the shared table. */
  eventId: string;
  type: string;
  livemode: boolean;
  /** When Stripe created the event (Unix seconds), or undefined. */
  created?: number;
  action: StripeAction;
  /** `stripe:<payment intent id>`: the session, its refunds and its disputes all name it. */
  transactionId?: string;
  /** Present on a completed session; refunds and disputes use the stored grant's. */
  productId?: BillingProductId;
  roomId?: string;
  userId?: string;
};

function text(input: unknown): string | undefined {
  return typeof input === "string" && input.trim().length > 0 ? input.trim() : undefined;
}

/** A payment intent is a string id, or an expanded object with one. */
function paymentIntentId(input: unknown): string | undefined {
  if (typeof input === "string") return text(input);
  if (input && typeof input === "object") return text((input as { id?: unknown }).id);
  return undefined;
}

/**
 * Maps the events the endpoint subscribes to:
 * - `checkout.session.completed` with `payment_status: paid` grants;
 * - `charge.refunded` when the whole charge is refunded revokes (a partial refund keeps the race);
 * - `charge.dispute.closed` revokes when lost and grants again when won.
 * Anything else is acknowledged and ignored.
 */
export function parseStripeEvent(body: unknown): ParsedStripeEvent | undefined {
  if (!body || typeof body !== "object") return undefined;
  const event = body as Record<string, unknown>;
  const id = text(event.id);
  const type = text(event.type);
  const object = (event.data as { object?: unknown } | undefined)?.object;
  if (!id || !type || !object || typeof object !== "object") return undefined;
  const o = object as Record<string, unknown>;
  const base = {
    eventId: `stripe:${id}`,
    type,
    livemode: event.livemode === true,
    created: typeof event.created === "number" ? event.created : undefined
  };
  const transaction = (pi: string | undefined) => (pi ? `stripe:${pi}` : undefined);

  if (type === "checkout.session.completed") {
    const metadata = (o.metadata ?? {}) as Record<string, unknown>;
    const productId = text(metadata.productId);
    const transactionId = transaction(paymentIntentId(o.payment_intent));
    const paid = o.payment_status === "paid";
    return {
      ...base,
      action: paid && transactionId && isBillingProductId(productId) ? "grant" : "ignore",
      transactionId,
      productId: isBillingProductId(productId) ? productId : undefined,
      roomId: text(metadata.roomId) ?? text(o.client_reference_id),
      userId: text(metadata.userId)
    };
  }
  if (type === "charge.refunded") {
    const transactionId = transaction(paymentIntentId(o.payment_intent));
    return { ...base, action: o.refunded === true && transactionId ? "revoke" : "ignore", transactionId };
  }
  if (type === "charge.dispute.closed") {
    const transactionId = transaction(paymentIntentId(o.payment_intent));
    const action: StripeAction = !transactionId ? "ignore" : o.status === "lost" ? "revoke" : o.status === "won" ? "grant" : "ignore";
    return { ...base, action, transactionId };
  }
  return { ...base, action: "ignore" };
}

/**
 * What the API keeps of a Stripe delivery in `billing_webhook_events`: ids only. Stripe bodies
 * carry the buyer's email, name and address (`customer_details`), which the API never needs;
 * `userId` is kept so account deletion can clear these rows (`anonymizeBillingForUser`).
 */
export function storedStripePayload(event: ParsedStripeEvent): Record<string, unknown> {
  return {
    provider: "stripe",
    id: event.eventId,
    type: event.type,
    livemode: event.livemode,
    ...(event.created !== undefined ? { created: event.created } : {}),
    ...(event.transactionId ? { transactionId: event.transactionId } : {}),
    ...(event.productId ? { productId: event.productId } : {}),
    ...(event.roomId ? { roomId: event.roomId } : {}),
    ...(event.userId ? { userId: event.userId } : {})
  };
}
