import Foundation
import CrewCueClientCore

/// The store seam (#649). Screens buy through this; only `RevenueCatPurchaser` imports RevenueCat.
/// Every implementation reports a `StorePurchaseResult`, and the screen then waits for the server
/// (`BillingFlow`) because only the webhook marks a room paid.
@MainActor
protocol StorePurchaser: AnyObject {
    /// Localized store prices. Missing products fall back to `BillingProduct.fallbackPrice`.
    func prices(for products: [BillingProduct]) async -> [BillingProduct: String]
    func purchase(product: BillingProduct, roomId: String) async -> StorePurchaseResult
    /// Apple's offer code sheet. `.purchased` means the sheet closed and the room may unlock.
    func presentRedeemSheet(roomId: String) async -> StorePurchaseResult
}

/// The web checkout seam: the App Store storefront, the Stripe page to pay on, and Safari.
/// `RaceCheckout` decides when to use it (client-core `PurchaseRoute`).
@MainActor
protocol WebCheckoutOpener: AnyObject {
    /// Debug builds: the route `?route=web|store` forces. Nil leaves it to `PurchaseRoute.decide`.
    var forcedRoute: PurchaseRoute? { get }
    /// StoreKit's `Storefront.countryCode` (`USA`), or nil when the App Store doesn't say.
    func storefrontCountryCode() async -> String?
    func start(product: BillingProduct, roomId: String) async -> WebCheckoutStart
    /// Opens the page in the browser, never inside the app (App Review guideline 3.1.1).
    func open(_ visit: WebCheckoutVisit) async -> Bool
}
