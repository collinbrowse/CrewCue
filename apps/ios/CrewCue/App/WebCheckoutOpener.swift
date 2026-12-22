import Foundation
import StoreKit
import UIKit
import CrewCueClientCore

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

@MainActor
enum WebCheckouts {
    static func make(client: AppClient, fakeStore: FakeStoreOptions) -> WebCheckoutOpener {
        #if DEBUG
        return FakeWebCheckout(client: client, options: fakeStore)
        #else
        return SafariWebCheckout(client: client)
        #endif
    }
}

@MainActor
class SafariWebCheckout: WebCheckoutOpener {
    fileprivate let client: AppClient

    init(client: AppClient) {
        self.client = client
    }

    var forcedRoute: PurchaseRoute? { nil }

    func storefrontCountryCode() async -> String? {
        await Storefront.current?.countryCode
    }

    func start(product: BillingProduct, roomId: String) async -> WebCheckoutStart {
        await WebCheckoutFlow.start(graph: client.graph, roomId: roomId, product: product)
    }

    func open(_ visit: WebCheckoutVisit) async -> Bool {
        await UIApplication.shared.open(visit.session.url)
    }
}

#if DEBUG
/// The real checkout, plus two dev link knobs. `?route=` forces the route. `?return=paid|cancelled`
/// needs no Stripe: nothing opens, and two seconds later the return link comes back through
/// `onOpenURL` as Safari's would, after the dev purchase route has unlocked the race for `paid`.
@MainActor
final class FakeWebCheckout: SafariWebCheckout {
    private let options: FakeStoreOptions

    init(client: AppClient, options: FakeStoreOptions) {
        self.options = options
        super.init(client: client)
    }

    override var forcedRoute: PurchaseRoute? { options.route }

    override func start(product: BillingProduct, roomId: String) async -> WebCheckoutStart {
        guard options.webReturn != nil, let page = URL(string: "https://\(WebCheckoutSession.checkoutHost)/c/pay/dev") else {
            return await super.start(product: product, roomId: roomId)
        }
        let expires = client.graph.clock.now().addingTimeInterval(31 * 60)
        return .open(WebCheckoutSession(url: page, expiresAt: expires.formatted(.iso8601)))
    }

    override func open(_ visit: WebCheckoutVisit) async -> Bool {
        guard let result = options.webReturn else { return await super.open(visit) }
        let client = client
        let delay = options.webhookDelaySeconds
        Task {
            try? await Task.sleep(for: .seconds(2))
            if result == .paid {
                _ = await FakeStorePurchaser.purchase(graph: client.graph, roomId: visit.roomId, product: visit.product, webhookDelaySeconds: delay)
            }
            if let link = URL(string: "crewcue://\(WebCheckoutReturnLink.appHost)/\(visit.roomId)?result=\(result.rawValue)") {
                await UIApplication.shared.open(link)
            }
        }
        return true
    }
}
#endif
