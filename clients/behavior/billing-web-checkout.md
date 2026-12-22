# billing-web-checkout

## Entry
crewcue://dev/billing-web-checkout

## Action
Every iPhone paywall (onboarding's paywall, the Race Pass page, Room members' Full Crew upgrade) shows exactly one way to pay, chosen by client-core `PurchaseRoute.decide`: **web** when the room's billing says `webCheckout.available`, the room still needs the product, and the App Store storefront is the United States (StoreKit `Storefront.countryCode` `USA`); **store** otherwise. Android has no storefront to pass, always buys from the store, and keeps its per-plan buy buttons (billing-purchase).

The runner picks a product on the plan cards, which show each product's title and price; the Race Pass alone starts picked. On the web route the prices are the US prices Stripe charges (`BillingProduct.fallbackPrice`). One button, `PurchaseButton.title` "Confirm Purchase", buys it. On the web route the button ends with the `arrow.up.right.square` symbol and VoiceOver reads "…, opens in Safari" (`PurchaseButton.accessibilityLabel`); on the store route it has no symbol and opens the App Store sheet as in billing-purchase. Redeem code stays on both routes.

Web route: the app calls `WebCheckoutFlow.start` (POST /race-rooms/:roomId/billing/web-checkout) and opens the returned Stripe page in Safari (never an in-app browser), then shows `PurchasePhase.awaitingWeb`. Stripe sends the buyer to `https://collinbrowse.github.io/crewcue/paid/?room=<id>&result=paid|cancelled`, which opens the app (Universal Link, or the page's `crewcue://paid/<id>` button); `WebCheckoutReturnLink.parse` reads it (only a race this phone opened a checkout page for shows anything: any site can open `crewcue://paid/…`) and `BillingFlow.webReturn` polls the billing until the Stripe webhook unlocks the room. Coming back to the app with no link reads the billing a few times over about 12 seconds and keeps waiting. Tapping Confirm Purchase again for the same product checks the billing, then reopens the same Stripe page until it nearly expires (`WebCheckoutVisit`), so one phone doesn't open two payable pages for one purchase. The page is remembered across a relaunch, since iOS may close the app while the buyer is in Safari. Once a payment is reported but not confirmed, that race's button stays off, even after switching races, until a billing read shows it unlocked; pull to refresh reads it on every paywall. If only a return link reported it, a read an hour after the page expired turns the button back on, because the link was stale. The page is remembered for 24 hours after it expires, so a late return still checks the race. A 503 `web_checkout_unavailable` (web turned off since the page loaded) drops the symbol and goes straight to the App Store sheet. A 409 `product_not_offered` shows "This race already has that. Pull to refresh."

Debug builds: `?route=web|store` on the deeplink forces the route; `?return=paid|cancelled` opens nothing and plays the return link two seconds later, with the fake purchaser unlocking on `paid` (after `?webhookDelay=<seconds>`, if set).

## API
GET /race-rooms/:roomId/billing (`webCheckout.available`, poll), POST /race-rooms/:roomId/billing/web-checkout, server-side POST /billing/stripe

## Permissions
none

## Success
Unlocked: you plus 1 crew member.

## Empty
Finish paying in Safari. Your race unlocks when you're back.

## Error
This race already has that. Pull to refresh.

## Offline
Offline. Purchases need the network.

## Accessibility labels
- crewcue.billing-web-checkout
- crewcue.billing-web-checkout.buy-pass
- crewcue.billing-web-checkout.buy-full-crew
- crewcue.billing-web-checkout.confirm
- crewcue.billing-web-checkout.status

## Native SDK pocket
none
