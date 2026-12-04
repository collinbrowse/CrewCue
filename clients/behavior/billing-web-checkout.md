# billing-web-checkout

## Entry
crewcue://dev/billing-web-checkout

## Action
Every paywall (onboarding Race Pass page, the Race Pass page, Room members' Full Crew upgrade) shows exactly one way to pay, chosen by client-core `PurchaseRoute.decide`: **web** when the room's billing says `webCheckout.available`, the room still needs the product, and the App Store storefront is the United States (StoreKit `Storefront.countryCode` `USA`); **store** otherwise. Android has no storefront to pass and always gets the store.

The runner picks a product on the plan cards, which show each product's title and price. One button, `PurchaseButton.title` "Confirm Purchase", buys it. On the web route the button ends with the `arrow.up.right.square` symbol and VoiceOver reads "…, opens in Safari" (`PurchaseButton.accessibilityLabel`); on the store route it has no symbol and opens the App Store sheet as in billing-purchase. Redeem code stays on both routes.

Web route: the app calls `WebCheckoutFlow.start` (POST /race-rooms/:roomId/billing/web-checkout) and opens the returned Stripe page in Safari (never an in-app browser), then shows `PurchasePhase.awaitingWeb`. Stripe sends the buyer to `https://collinbrowse.github.io/crewcue/paid/?room=<id>&result=paid|cancelled`, which opens the app (Universal Link, or the page's `crewcue://paid/<id>` button); `WebCheckoutReturnLink.parse(_:awaitingRoomId:)` reads it (a link for any other race is ignored: any site can open `crewcue://paid/…`) and `BillingFlow.webReturn` polls the billing until the Stripe webhook unlocks the room. Coming back to the app with no link reads the billing once and keeps waiting. A 503 `web_checkout_unavailable` (web turned off since the page loaded) reloads billing and shows the store route instead. A 409 `product_not_offered` shows "This race already has that. Pull to refresh."

Debug builds: `?route=web|store` on the deeplink forces the route; `?return=paid|cancelled` simulates coming back from Safari, with the fake purchaser unlocking on `paid`.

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
- crewcue.billing-web-checkout.confirm
- crewcue.billing-web-checkout.plan
- crewcue.billing-web-checkout.status

## Native SDK pocket
none
