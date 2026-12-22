import Foundation
import Observation
import CrewCueClientCore

/// Buying one product for one race, by the one route this phone offers: Stripe in Safari when
/// client-core `PurchaseRoute` says web, the App Store otherwise. The Race Pass paywalls and the
/// Full Crew upgrade each own one. Only the server's billing read unlocks the race.
@MainActor
@Observable
final class RaceCheckout {
    enum Load: Equatable {
        case noRace
        case loaded
        case failed(offline: Bool)
        /// A purchase is running, or a newer load took over: leave the screen alone.
        case skipped
    }

    private(set) var billing: RoomBillingState?
    private(set) var status = ""
    private(set) var working = false
    private(set) var roomId: String?
    /// The payment went through but the server hasn't unlocked the race yet. Buying again would
    /// charge twice, so the button stays off until a refresh.
    private(set) var pending = false

    private var storefront: String?
    /// The API turned web checkout off after this billing was read.
    private var webTurnedOff = false
    /// What was bought and not unlocked yet: Safari is open, or the webhook is late.
    private var awaiting: BillingProduct?
    private var visit: WebCheckoutVisit?
    private var loads = 0
    /// Bumped by whatever supersedes a check still reading the billing.
    private var checks = 0

    private let client: AppClient
    private let purchaser: StorePurchaser
    private let web: WebCheckoutOpener
    /// The status line when nothing is being bought.
    private let resting: (RoomBillingState) -> String

    /// Back from Safari with no return link: Stripe's webhook is usually seconds behind.
    private static let foregroundReads = 5
    private static let foregroundInterval: Duration = .seconds(3)

    init(client: AppClient, purchaser: StorePurchaser, web: WebCheckoutOpener, resting: @escaping (RoomBillingState) -> String) {
        self.client = client
        self.purchaser = purchaser
        self.web = web
        self.resting = resting
    }

    func route(for product: BillingProduct) -> PurchaseRoute {
        if webTurnedOff { return .store }
        if let forced = web.forcedRoute { return forced }
        guard let billing else { return .store }
        return PurchaseRoute.decide(billing: billing, product: product, storefrontCountryCode: storefront)
    }

    // MARK: Loading

    func load(roomId requested: String?, noRaceStatus: String) async -> Load {
        loads += 1
        let ticket = loads
        let trimmed = requested?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if trimmed != roomId {
            // A purchase still running belongs to the old race; `apply` drops its result.
            forgetPurchase()
            billing = nil
            working = false
        }
        guard !trimmed.isEmpty else {
            roomId = nil
            status = noRaceStatus
            return .noRace
        }
        roomId = trimmed
        guard !working else { return .skipped }
        do {
            let state = try await RaceDayAPI.billing(graph: client.graph, roomId: trimmed)
            // Asked only when it matters; the button waits for the answer, so its icon never flips.
            let country = state.webCheckoutAvailable ? await web.storefrontCountryCode() : nil
            guard ticket == loads, !working else { return .skipped }
            storefront = country
            webTurnedOff = false
            show(state)
            return .loaded
        } catch {
            guard ticket == loads, !working else { return .skipped }
            let offline = BillingErrors.userFacing(error) == BillingErrors.offline
            status = offline ? BillingErrors.offline.message : StorePurchasers.purchaseFailedMessage
            return .failed(offline: offline)
        }
    }

    /// A fresh billing read. A race still waiting on Safari keeps saying so.
    private func show(_ state: RoomBillingState) {
        billing = state
        pending = false
        if let product = awaiting, visit != nil, !state.satisfies(product) {
            status = PurchasePhase.awaitingWeb(product).message
        } else {
            awaiting = nil
            status = resting(state)
        }
    }

    // MARK: Buying

    func buy(_ product: BillingProduct) async {
        guard let roomId, !working, !pending else { return }
        working = true
        checks += 1
        defer { working = false }
        if route(for: product) == .web, await payOnWeb(product, roomId: roomId) {
            return
        }
        status = PurchasePhase.purchasing(product).message
        let store = await purchaser.purchase(product: product, roomId: roomId)
        if store == .purchased, self.roomId == roomId {
            status = PurchasePhase.confirming(product).message
        }
        apply(await BillingFlow.complete(graph: client.graph, roomId: roomId, product: product, store: store), roomId: roomId, product: product)
    }

    /// Apple's offer code sheet. The caller words its result.
    func redeem() async -> StorePurchaseResult? {
        guard let roomId, !working else { return nil }
        working = true
        checks += 1
        defer { working = false }
        let store = await purchaser.presentRedeemSheet(roomId: roomId)
        return store
    }

    /// After a redeemed code: wait for the server.
    func confirmRedeemed(_ product: BillingProduct) async {
        guard let roomId, !working else { return }
        working = true
        checks += 1
        defer { working = false }
        status = PurchasePhase.confirming(product).message
        apply(await BillingFlow.awaitUnlock(graph: client.graph, roomId: roomId, product: product), roomId: roomId, product: product)
    }

    /// False when web checkout was turned off meanwhile: buy through the store instead.
    private func payOnWeb(_ product: BillingProduct, roomId: String) async -> Bool {
        if let visit, visit.canReopen(roomId: roomId, product: product, now: client.graph.clock.now()) {
            // The page may already be paid: look before sending anyone back to it.
            let phase = await BillingFlow.webReturn(graph: client.graph, roomId: roomId, product: product, result: nil)
            if case .unlocked = phase {
                apply(phase, roomId: roomId, product: product)
            } else {
                await open(visit)
            }
            return true
        }
        switch await web.start(product: product, roomId: roomId) {
        case .open(let session):
            await open(WebCheckoutVisit(roomId: roomId, product: product, session: session))
        case .useStore:
            guard self.roomId == roomId else { return true }
            webTurnedOff = true
            return false
        case .failed(let error):
            guard self.roomId == roomId else { return true }
            status = error.message
            if error == WebCheckoutErrors.alreadyCovered,
               let state = try? await RaceDayAPI.billing(graph: client.graph, roomId: roomId),
               self.roomId == roomId {
                billing = state
                if state.satisfies(product) { status = resting(state) }
            }
        }
        return true
    }

    private func open(_ next: WebCheckoutVisit) async {
        guard roomId == next.roomId else { return }
        // Waiting before Safari opens: the app can be back before `open` returns.
        visit = next
        awaiting = next.product
        status = PurchasePhase.awaitingWeb(next.product).message
        if await web.open(next) == false, visit == next {
            awaiting = nil
            status = BillingErrors.purchaseFailedMessage
        }
    }

    private func apply(_ phase: PurchasePhase, roomId: String, product: BillingProduct) {
        // Signed out, or switched race, while it ran.
        guard self.roomId == roomId else { return }
        status = phase.message
        switch phase {
        case .unlocked(let state):
            billing = state
            pending = false
            awaiting = nil
            visit = nil
        case .pending:
            pending = true
            awaiting = product
        default:
            break
        }
    }

    // MARK: Back from Safari

    /// The return link. True when it was for the race this is waiting on.
    func receive(_ url: URL) -> Bool {
        guard let roomId, let visit, awaiting != nil, visit.roomId == roomId,
              let link = WebCheckoutReturnLink.parse(url, awaitingRoomId: roomId) else { return false }
        guard !working else { return true }
        Task { await returned(link.result, visit: visit) }
        return true
    }

    private func returned(_ result: WebCheckoutResult, visit: WebCheckoutVisit) async {
        guard !working, roomId == visit.roomId else { return }
        working = true
        checks += 1
        defer { working = false }
        if result == .paid {
            status = PurchasePhase.confirming(visit.product).message
        }
        let phase = await BillingFlow.webReturn(graph: client.graph, roomId: visit.roomId, product: visit.product, result: result)
        if phase == .cancelled, roomId == visit.roomId {
            awaiting = nil
        }
        apply(phase, roomId: visit.roomId, product: visit.product)
    }

    /// The app is in front again, with or without a return link. Says nothing new unless the
    /// race unlocked: the buyer may still be paying.
    func appBecameActive() async {
        guard let roomId, let product = awaiting, !working else { return }
        checks += 1
        let ticket = checks
        for read in 0..<Self.foregroundReads {
            if read > 0 {
                try? await Task.sleep(for: Self.foregroundInterval)
                guard ticket == checks else { return }
            }
            let phase = await BillingFlow.webReturn(graph: client.graph, roomId: roomId, product: product, result: nil)
            guard ticket == checks else { return }
            if case .unlocked = phase {
                apply(phase, roomId: roomId, product: product)
                return
            }
        }
    }

    func clear() {
        loads += 1
        forgetPurchase()
        billing = nil
        status = ""
        working = false
        roomId = nil
        storefront = nil
        webTurnedOff = false
    }

    private func forgetPurchase() {
        checks += 1
        awaiting = nil
        visit = nil
        pending = false
    }
}
