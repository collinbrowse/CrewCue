import Foundation
import Observation
import CrewCueClientCore

/// Buying one product for one race, by the one route this phone offers: Stripe in Safari when
/// client-core `PurchaseRoute` says web, the App Store otherwise. The Race Pass paywalls and the
/// Full Crew upgrade each own one. Only the server's billing read unlocks the race.
///
/// Nothing here may lead to a second charge, so what is already paid or payable is kept per race,
/// not per screen: `unconfirmed` survives a race switch and `visits` a relaunch.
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

    private struct Unconfirmed {
        var product: BillingProduct
        /// Only a return link said so. A link can be stale, so this one is dropped once the
        /// payment would have shown up (`WebCheckoutVisit.isOverdue`). A store payment never is.
        var onWeb: Bool
    }

    private(set) var billing: RoomBillingState?
    private(set) var status = ""
    private(set) var working = false
    private(set) var roomId: String?

    /// This race's payment went through but the server hasn't unlocked it yet, or its App Store
    /// sheet is still open. Buying again could charge twice, so the button stays off.
    var pending: Bool { roomId.map { unconfirmed[$0] != nil || inStore[$0] != nil } ?? false }

    /// Runs when a return from Safari unlocked a race: the tabs behind the paywall are stale.
    @ObservationIgnored var onWebUnlock: () -> Void = {}

    private var storefront: String?
    /// The API turned web checkout off after this billing was read.
    private var webTurnedOff = false
    /// Paid and not yet unlocked, by race.
    private var unconfirmed: [String: Unconfirmed] = [:]
    /// Store purchases that haven't answered yet, by race. They outlive a race switch.
    private var inStore: [String: BillingProduct] = [:]
    /// Checkout pages this phone opened, by race, until they are settled or long expired.
    private var visits: [String: WebCheckoutVisit]
    /// A return that arrived while something else was running.
    private var heldReturn: WebCheckoutReturn?
    private var heldForeground = false
    private var loads = 0
    /// The operation that owns `working`. A race switch disowns it.
    private var operation = 0
    /// Bumped by sign-out: a store sheet still open then belongs to the last account.
    private var session = 0
    /// Bumped by whatever supersedes a check still reading the billing.
    private var checks = 0

    private let client: AppClient
    private let purchaser: StorePurchaser
    private let web: WebCheckoutOpener
    private let poll: EntitlementPollPolicy
    private let defaults: UserDefaults
    private let visitsKey: String
    /// The status line when nothing is being bought.
    private let resting: (RoomBillingState) -> String

    /// Back from Safari with no return link: Stripe's webhook is usually seconds behind.
    private static let foregroundReads = 5
    private static let foregroundSeconds: Double = 3

    init(
        name: String,
        client: AppClient,
        purchaser: StorePurchaser,
        web: WebCheckoutOpener,
        poll: EntitlementPollPolicy = EntitlementPollPolicy(),
        defaults: UserDefaults = .standard,
        resting: @escaping (RoomBillingState) -> String
    ) {
        self.client = client
        self.purchaser = purchaser
        self.web = web
        self.poll = poll
        self.defaults = defaults
        self.resting = resting
        visitsKey = "webCheckoutVisits.\(name)"
        visits = defaults.data(forKey: visitsKey)
            .flatMap { try? JSONDecoder().decode([String: WebCheckoutVisit].self, from: $0) } ?? [:]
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
            // A purchase still running belongs to the old race and finishes there.
            operation += 1
            checks += 1
            working = false
            heldForeground = false
            billing = nil
            status = ""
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
            if waitingFor(trimmed) != nil {
                Task { await appBecameActive() }
            }
            return .loaded
        } catch {
            guard ticket == loads, !working else { return .skipped }
            let offline = BillingErrors.userFacing(error) == BillingErrors.offline
            status = offline ? BillingErrors.offline.message : BillingErrors.purchaseFailedMessage
            return .failed(offline: offline)
        }
    }

    /// A fresh billing read for the race on screen. One still waiting for its payment says so.
    private func show(_ state: RoomBillingState) {
        billing = state
        settle(state)
        let now = client.graph.clock.now()
        if let paid = unconfirmed[state.roomId], paid.onWeb,
           visits[state.roomId].map({ $0.isOverdue(now: now) }) ?? true {
            unconfirmed[state.roomId] = nil
        }
        if let paid = unconfirmed[state.roomId] {
            status = PurchasePhase.pending(paid.product).message
        } else if let product = inStore[state.roomId] {
            status = PurchasePhase.purchasing(product).message
        } else if let visit = visits[state.roomId], visit.isOpen(now: now), !visit.cancelled {
            status = PurchasePhase.awaitingWeb(visit.product).message
        } else {
            status = resting(state)
        }
    }

    /// Forgets what this read shows as paid.
    private func settle(_ state: RoomBillingState) {
        if let paid = unconfirmed[state.roomId], state.satisfies(paid.product) {
            unconfirmed[state.roomId] = nil
        }
        if let visit = visits[state.roomId], state.satisfies(visit.settledBy) {
            setVisit(nil, roomId: state.roomId)
        }
    }

    /// What a billing read must include for this race to stop waiting; nil when it isn't.
    private func waitingFor(_ roomId: String) -> BillingProduct? {
        if let paid = unconfirmed[roomId] { return paid.product }
        guard let visit = recentVisit(roomId), !visit.cancelled else { return nil }
        return visit.settledBy
    }

    /// The page this phone last opened for the race, payable or not: the buyer may have paid it in
    /// time and come back hours later.
    private func recentVisit(_ roomId: String) -> WebCheckoutVisit? {
        guard let visit = visits[roomId], visit.isRemembered(now: client.graph.clock.now()) else { return nil }
        return visit
    }

    private func setVisit(_ visit: WebCheckoutVisit?, roomId: String) {
        let now = client.graph.clock.now()
        visits[roomId] = visit
        visits = visits.filter { $0.value.isRemembered(now: now) }
        if visits.isEmpty {
            defaults.removeObject(forKey: visitsKey)
        } else if let data = try? JSONEncoder().encode(visits) {
            defaults.set(data, forKey: visitsKey)
        }
    }

    // MARK: One operation at a time

    private func begin() -> Int {
        operation += 1
        checks += 1
        working = true
        return operation
    }

    private func end(_ ticket: Int) {
        guard ticket == operation else { return }
        working = false
        let held = heldReturn
        let foreground = heldForeground
        heldReturn = nil
        heldForeground = false
        if let held {
            Task { await returned(held) }
        } else if foreground {
            Task { await appBecameActive() }
        }
    }

    // MARK: Buying

    func buy(_ product: BillingProduct) async {
        guard let roomId, !working, !pending else { return }
        let ticket = begin()
        defer { end(ticket) }
        if route(for: product) == .web, await payOnWeb(product, roomId: roomId, ticket: ticket) {
            return
        }
        status = PurchasePhase.purchasing(product).message
        let account = session
        inStore[roomId] = product
        let store = await purchaser.purchase(product: product, roomId: roomId)
        guard account == session else { return }
        inStore[roomId] = nil
        if store == .purchased {
            unconfirmed[roomId] = Unconfirmed(product: product, onWeb: false)
            if self.roomId == roomId { status = PurchasePhase.confirming(product).message }
        }
        let phase = await BillingFlow.complete(graph: client.graph, roomId: roomId, product: product, store: store, poll: poll)
        guard account == session else { return }
        apply(phase, roomId: roomId)
    }

    /// Apple's offer code sheet, then the wait for the server. `onResult` words the sheet's
    /// answer. A closed sheet doesn't prove a code was redeemed, so buying stays possible.
    func redeem(_ product: BillingProduct, onResult: (StorePurchaseResult) -> Void) async {
        guard let roomId, !working else { return }
        let ticket = begin()
        defer { end(ticket) }
        let store = await purchaser.presentRedeemSheet(roomId: roomId)
        guard self.roomId == roomId else { return }
        onResult(store)
        guard store == .purchased else { return }
        status = PurchasePhase.confirming(product).message
        apply(await BillingFlow.awaitUnlock(graph: client.graph, roomId: roomId, product: product, poll: poll), roomId: roomId)
    }

    /// False when web checkout was turned off meanwhile: buy through the store instead.
    private func payOnWeb(_ product: BillingProduct, roomId: String, ticket: Int) async -> Bool {
        if let visit = recentVisit(roomId) {
            // A page opened earlier, for this plan or the other, may already be paid.
            let phase = await BillingFlow.webReturn(graph: client.graph, roomId: roomId, product: visit.settledBy, result: nil)
            guard ticket == operation else { return true }
            if case .unlocked = phase {
                apply(phase, roomId: roomId)
                return true
            }
            if visit.canReopen(roomId: roomId, product: product, now: client.graph.clock.now()) {
                await open(visit, ticket: ticket)
                return true
            }
        }
        let start = await web.start(product: product, roomId: roomId)
        guard ticket == operation else { return true }
        switch start {
        case .open(let session):
            await open(WebCheckoutVisit(roomId: roomId, product: product, session: session), ticket: ticket)
        case .useStore:
            webTurnedOff = true
            return false
        case .failed(let error):
            status = error.message
            if error == WebCheckoutErrors.alreadyCovered,
               let state = try? await RaceDayAPI.billing(graph: client.graph, roomId: roomId),
               ticket == operation {
                billing = state
                settle(state)
                if state.satisfies(product) { status = resting(state) }
            }
        }
        return true
    }

    private func open(_ visit: WebCheckoutVisit, ticket: Int) async {
        var next = visit
        next.cancelled = false
        // Waiting before Safari opens: the app can be back before `open` returns.
        setVisit(next, roomId: next.roomId)
        status = PurchasePhase.awaitingWeb(next.product).message
        if await web.open(next) == false {
            setVisit(nil, roomId: next.roomId)
            if ticket == operation { status = BillingErrors.purchaseFailedMessage }
        }
    }

    /// The end of a purchase. For a race no longer on screen only the bookkeeping counts.
    private func apply(_ phase: PurchasePhase, roomId: String) {
        if case .unlocked(let state) = phase { settle(state) }
        guard self.roomId == roomId else { return }
        status = phase.message
        if case .unlocked(let state) = phase { billing = state }
    }

    // MARK: Back from Safari

    /// The return link. True when this phone opened a checkout page for that race: any site can
    /// open `crewcue://paid/<id>`, and a link for another race does nothing.
    func receive(_ link: WebCheckoutReturn) -> Bool {
        guard let visit = recentVisit(link.roomId) else { return false }
        // A store payment outranks the link's claim: it never goes overdue.
        if link.result == .paid, unconfirmed[link.roomId]?.onWeb != false {
            unconfirmed[link.roomId] = Unconfirmed(product: visit.settledBy, onWeb: true)
        }
        // Another race on screen, or none yet (a cold launch): `load` picks it up.
        guard roomId == link.roomId else { return true }
        if working {
            heldReturn = link
        } else {
            Task { await returned(link) }
        }
        return true
    }

    private func returned(_ link: WebCheckoutReturn) async {
        guard !working, roomId == link.roomId, let visit = visits[link.roomId] else { return }
        // A stale cancel link after the paid one.
        if link.result == .cancelled, pending { return }
        let ticket = begin()
        defer { end(ticket) }
        if link.result == .paid {
            status = PurchasePhase.confirming(visit.product).message
        } else {
            var stopped = visit
            stopped.cancelled = true
            setVisit(stopped, roomId: link.roomId)
        }
        let phase = await BillingFlow.webReturn(graph: client.graph, roomId: link.roomId, product: visit.settledBy, result: link.result, poll: poll)
        apply(phase, roomId: link.roomId)
        if case .unlocked = phase { onWebUnlock() }
    }

    /// The app is in front again, with or without a return link. Says nothing new unless the
    /// race unlocked: the buyer may still be paying.
    func appBecameActive() async {
        guard let roomId, let product = waitingFor(roomId) else { return }
        guard !working else {
            heldForeground = true
            return
        }
        checks += 1
        let ticket = checks
        for read in 0..<Self.foregroundReads {
            if read > 0 {
                await poll.sleep(Self.foregroundSeconds)
                guard ticket == checks else { return }
            }
            let phase = await BillingFlow.webReturn(graph: client.graph, roomId: roomId, product: product, result: nil)
            guard ticket == checks else { return }
            if case .unlocked = phase {
                apply(phase, roomId: roomId)
                onWebUnlock()
                return
            }
        }
    }

    /// Signed out.
    func clear() {
        loads += 1
        operation += 1
        checks += 1
        session += 1
        unconfirmed = [:]
        inStore = [:]
        visits = [:]
        defaults.removeObject(forKey: visitsKey)
        heldReturn = nil
        heldForeground = false
        billing = nil
        status = ""
        working = false
        roomId = nil
        storefront = nil
        webTurnedOff = false
    }
}
