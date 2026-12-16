# Billing API (#649)

Runners pay per race through Apple or Google in-app purchase, handled by RevenueCat, or, on iPhones in the US, through Stripe web checkout. Crew never pay. Pricing and store rules: `docs/product/pricing-and-v1-scope.md`. Store and RevenueCat setup: `docs/runbooks/mobile-release.md` (Billing).

| Product id (consumable) | Effect on the room |
| --- | --- |
| `race_pass` | `paid`, crew tier `one` (runner + 1 crew) |
| `crew_upgrade` | crew tier `unlimited`, once the room also has a pass |
| `race_pass_full_crew` | `paid`, crew tier `unlimited` |

A room's entitlement is recomputed from all of its grants (purchases and comps) under the room lock. Grants live in Postgres (`billing_grants`, migration `0019_billing_grants.sql`); each webhook delivery is recorded by event id (`billing_webhook_events`).

## `POST /billing/revenuecat`

RevenueCat webhook. No JWT. The `Authorization` header must equal `REVENUECAT_WEBHOOK_AUTH` (the value configured in RevenueCat). The apps set the subscriber attribute `crewcue_room_id` to the room before buying; the event's `subscriber_attributes.crewcue_room_id.value` attaches the purchase.

| Event `type` | Action |
| --- | --- |
| `NON_RENEWING_PURCHASE`, `INITIAL_PURCHASE`, `REFUND_REVERSED` | grant the transaction |
| `CANCELLATION`, `EXPIRATION` (refund or revocation) | revoke the transaction: the tier drops, existing members stay, new crew are refused |
| anything else (`TEST`, `TRANSFER`, …) or another product | acknowledged, ignored |

| Code | Meaning |
| --- | --- |
| 200 `{ok, duplicate, entitlement}` | Applied. `duplicate: true` for a redelivered event id or an already-recorded transaction (nothing changes). |
| 200 `{ok, unknownRoom: true}` | No room attribute, or no such room. The grant is stored with `room_id` null and logged (`billing_webhook_unknown_room`); support can attach it. |
| 400 | Not a RevenueCat event body |
| 401 | Missing or wrong `Authorization` |
| 503 | `REVENUECAT_WEBHOOK_AUTH` is not set |

If applying a grant fails, the delivery record is removed so RevenueCat's retry applies it. A delivery that was recorded but never finished (the request failed earlier, or the API stopped mid-request) is also taken again on retry, not acknowledged as a duplicate.

## `POST /race-rooms/:roomId/billing/web-checkout`

Web checkout through Stripe. Member JWT, body `{ productId }`. Creates a Stripe Checkout Session (card payments only, which include Apple Pay and Google Pay, so the money is settled when the session completes) that lives just over 30 minutes. The room, product and buyer go in the session's metadata and the payment intent's metadata. The app opens `url` in Safari and polls the billing view; only the webhook below unlocks the room. Stripe returns the buyer to `WEB_CHECKOUT_RETURN_URL` (default `https://collinbrowse.github.io/crewcue/paid/`) with `?room=<id>&result=paid|cancelled`. Rate limited to 10 a minute per user.

| Code | Meaning |
| --- | --- |
| 201 `{ url, expiresAt }` | Open `url` (`WebCheckoutSessionResponse`) |
| 400 | Unknown product |
| 401 / 403 / 404 | No JWT / not a member / no such room |
| 409 `{ code: "product_not_offered", offers }` | The room doesn't need that product (a paid room is never sold its pass again; the upgrade alone needs a pass first) |
| 502 `{ code: "web_checkout_failed" }` | Stripe refused or didn't answer |
| 503 `{ code: "web_checkout_unavailable" }` | Web checkout is off: `WEB_CHECKOUT` isn't `enabled`, or a Stripe key, the webhook secret or a price id is missing |

## `POST /billing/stripe`

Stripe webhook. No JWT. The `Stripe-Signature` header must sign the raw body with `STRIPE_WEBHOOK_SECRET` within 5 minutes (any one `v1` of several passes, as when a secret is rolled). Events whose `livemode` doesn't match `STRIPE_SECRET_KEY` (live `sk_live_`/`rk_live_` vs test) are acknowledged and ignored. Deliveries share `billing_webhook_events` with RevenueCat, keyed `stripe:<event id>`. Grants are `source: stripe`, `store: stripe_web`, keyed `stripe:<payment intent id>`.

| Event | Action |
| --- | --- |
| `checkout.session.completed` with `payment_status: paid` | grant the product from the session metadata to its room; never brings back a payment already refunded or lost in a dispute |
| `charge.refunded` with `refunded: true` (the whole charge) | revoke; a partial refund keeps the race |
| `charge.dispute.closed` | `lost` revokes, `won` grants again |
| anything else | acknowledged, ignored |

| Code | Meaning |
| --- | --- |
| 200 `{ok, duplicate, entitlement}` | Applied, or already applied |
| 200 `{ok, unknownRoom: true}` | The room is gone; the grant is stored with `room_id` null for support |
| 200 `{ok, ignored: true}` | Not an event that changes a room, or the wrong Stripe mode |
| 400 | Not JSON, or not a Stripe event |
| 401 | Missing, wrong or stale signature |
| 409 `{ code: "unknown_transaction" }` | A refund or dispute, under an hour old, for a payment the API hasn't stored yet (Stripe doesn't promise order). Not recorded, so Stripe's retry applies it once the purchase arrives. Older ones are acknowledged and ignored: the charge isn't a CrewCue purchase. |
| 503 | `STRIPE_WEBHOOK_SECRET` or `STRIPE_SECRET_KEY` is not set (the key says which Stripe mode to trust) |

Only ids are stored from a Stripe delivery (event, payment, product, room and buyer), never Stripe's customer details. Account deletion empties the deliveries that name the user.

Turning web checkout off (`WEB_CHECKOUT` not `enabled`) stops new sessions only; keep the secret key and webhook secret so refunds still arrive. Setup: [launch-owner-setup.md](../runbooks/launch-owner-setup.md) step 7.1.

## `GET /race-rooms/:roomId/billing`

Members only, **not** entitlement-gated, so an unpaid room can show its paywall and the apps can poll after a purchase (the webhook may land after the store says "purchased"). Returns `RaceRoomBilling`: `entitlement` (with `crewTier`), `crewCount`, `crewLimit` (absent when unlimited), `offers` (products that would change the room), and `webCheckout: { available }` (whether the web checkout route will sell; the iPhone app also checks its storefront is the US).

## `POST /billing/admin/comp`

Admin only: header `x-crewcue-billing-admin-secret` must equal `BILLING_ADMIN_SECRET`. Body `{ roomId, unlimited? }`. Marks the room paid with no purchase (source `admin_comp`); idempotent per room and tier. Use the script, never an app:

```bash
CREWCUE_API_URL=https://<api-host> BILLING_ADMIN_SECRET=... npm run billing:comp -- <roomId> [--unlimited]
```

## `POST /race-rooms/:roomId/billing/dev-purchase`

Debug builds' fake purchaser. Member JWT, body `{ productId }`. Records a `dev_fake` grant through the same path as the webhook. Unless `NODE_ENV` is `development` or `test` (unset counts as deployed), it answers 403 unless `BILLING_MANUAL_ENTITLEMENT=enabled` (staging).
