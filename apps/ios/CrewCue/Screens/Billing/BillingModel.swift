import Foundation
import Observation
import CrewCueClientCore

/// Copy from clients/behavior/billing-redeem.md.
enum BillingRedeemCopy {
    static let empty = "Have a code? Redeem it with the App Store or Google Play."
    static let success = "Code redeemed. Unlocking your race."
    static let error = "Couldn't open code redemption."
    static let offline = "Offline. Redeeming a code needs the network."
}

/// Paywall for one unpaid race (clients/behavior/billing-purchase.md, billing-web-checkout.md,
/// billing-redeem.md). `RaceCheckout` takes the payment by the route this phone offers.
@MainActor
@Observable
final class BillingPurchaseModel {
    /// The plan Confirm Purchase buys. The cheaper one until the runner picks.
    private(set) var selected = BillingProduct.racePass
    private(set) var redeemStatus = BillingRedeemCopy.empty
    private(set) var loading = false

    private var storePrices: [BillingProduct: String] = [:]
    private let checkout: RaceCheckout
    private let purchaser: StorePurchaser
    private var generation = 0

    init(client: AppClient, purchaser: StorePurchaser, web: WebCheckoutOpener) {
        self.purchaser = purchaser
        checkout = RaceCheckout(name: "race-pass", client: client, purchaser: purchaser, web: web, resting: { $0.paywallStatus })
    }

    var billing: RoomBillingState? { checkout.billing }
    var status: String { checkout.status }
    var working: Bool { checkout.working }
    var roomId: String? { checkout.roomId }
    var unlocked: Bool { billing?.isPaid == true }
    var route: PurchaseRoute { checkout.route(for: selected) }
    var canBuy: Bool { !working && !loading && !checkout.pending && billing != nil && !unlocked }

    /// The web charges the US prices the products already carry; the store sets its own.
    func price(_ product: BillingProduct) -> String {
        if checkout.route(for: product) == .web { return product.fallbackPrice }
        return storePrices[product] ?? product.fallbackPrice
    }

    func select(_ product: BillingProduct) {
        guard canBuy else { return }
        selected = product
    }

    func activate(roomId: String?) async {
        generation += 1
        let ticket = generation
        loading = true
        defer { if ticket == generation { loading = false } }
        if roomId != self.roomId {
            redeemStatus = BillingRedeemCopy.empty
            selected = .racePass
        }
        let result = await checkout.load(roomId: roomId, noRaceStatus: "No race yet.")
        guard ticket == generation else { return }
        // Redeeming also needs the network; say so where the Redeem button is.
        if result == .failed(offline: true) {
            redeemStatus = BillingRedeemCopy.offline
        } else if result == .loaded, redeemStatus == BillingRedeemCopy.offline {
            redeemStatus = BillingRedeemCopy.empty
        }
        guard result != .noRace, result != .skipped else { return }
        let loaded = await purchaser.prices(for: [.racePass, .racePassFullCrew])
        if ticket == generation { storePrices = loaded }
    }

    func buy() async {
        guard canBuy else { return }
        await checkout.buy(selected)
    }

    func redeem() async {
        await checkout.redeem(.racePass) { result in
            switch result {
            case .purchased:
                redeemStatus = BillingRedeemCopy.success
            case .cancelled:
                redeemStatus = BillingRedeemCopy.empty
            case .failed(_, let offline):
                redeemStatus = offline ? BillingRedeemCopy.offline : BillingRedeemCopy.error
            }
        }
    }

    /// Runs when a return from Safari unlocked the race.
    func onWebUnlock(_ action: @escaping () -> Void) { checkout.onWebUnlock = action }

    func receiveWebReturn(_ link: WebCheckoutReturn) -> Bool { checkout.receive(link) }

    func appBecameActive() async { await checkout.appBecameActive() }

    func clear() {
        generation += 1
        checkout.clear()
        selected = .racePass
        redeemStatus = BillingRedeemCopy.empty
        storePrices = [:]
        loading = false
    }
}

/// Full Crew upgrade on Room members (clients/behavior/billing-upgrade.md).
@MainActor
@Observable
final class CrewUpgradeModel {
    private(set) var role: String?
    private(set) var loading = false

    private var storePrice: String?
    private let checkout: RaceCheckout
    private let purchaser: StorePurchaser
    private var generation = 0
    private static let product = BillingProduct.crewUpgrade

    init(client: AppClient, purchaser: StorePurchaser, web: WebCheckoutOpener) {
        self.purchaser = purchaser
        checkout = RaceCheckout(name: "crew-upgrade", client: client, purchaser: purchaser, web: web, resting: { $0.summary })
    }

    var billing: RoomBillingState? { checkout.billing }
    var status: String { checkout.status }
    var working: Bool { checkout.working }
    var roomId: String? { checkout.roomId }
    var route: PurchaseRoute { checkout.route(for: Self.product) }
    var offered: Bool { billing?.offers.contains(Self.product) == true }
    var canBuy: Bool { offered && !working && !loading && !checkout.pending }

    var price: String {
        if route == .web { return Self.product.fallbackPrice }
        return storePrice ?? Self.product.fallbackPrice
    }

    /// The runner's paid room has no crew seat left.
    var runnerLimitMessage: String? {
        guard role == "athlete", let billing, billing.isPaid, !billing.isUnlimited, !billing.hasCrewSeat else { return nil }
        return BillingErrors.crewLimitForRunner.message
    }

    func activate(roomId: String?, role: String?) async {
        generation += 1
        let ticket = generation
        self.role = role
        loading = true
        defer { if ticket == generation { loading = false } }
        let result = await checkout.load(roomId: roomId, noRaceStatus: "")
        guard ticket == generation, result != .noRace, result != .skipped else { return }
        let loaded = await purchaser.prices(for: [Self.product])
        if ticket == generation, let localized = loaded[Self.product] {
            storePrice = localized
        }
    }

    func buy() async {
        guard canBuy else { return }
        await checkout.buy(Self.product)
    }

    /// Runs when a return from Safari unlocked the race.
    func onWebUnlock(_ action: @escaping () -> Void) { checkout.onWebUnlock = action }

    func receiveWebReturn(_ link: WebCheckoutReturn) -> Bool { checkout.receive(link) }

    func appBecameActive() async { await checkout.appBecameActive() }

    func clear() {
        generation += 1
        checkout.clear()
        storePrice = nil
        loading = false
        role = nil
    }
}
