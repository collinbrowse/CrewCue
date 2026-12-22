import Foundation
import XCTest
import CrewCueClientCore

/// `RaceCheckout`: one route per phone, and never a second charge for the same race while the
/// first payment is unconfirmed, whatever the order of links, foregrounds and race switches.
@MainActor
final class RaceCheckoutTests: XCTestCase {
    private var api: FakeBillingAPI!
    private var store: FakeStore!
    private var web: FakeWeb!
    private var clock: FakeClock!
    private var defaults: UserDefaults!
    private var suite = ""

    override func setUp() async throws {
        api = FakeBillingAPI()
        store = FakeStore()
        clock = FakeClock()
        web = FakeWeb(clock: clock)
        suite = "RaceCheckoutTests.\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: suite)
    }

    override func tearDown() async throws {
        defaults.removePersistentDomain(forName: suite)
    }

    private func make() -> RaceCheckout {
        let graph = ClientGraph(
            transport: api,
            clock: clock,
            logger: QuietLogger(),
            baseURL: URL(string: "https://api.test"),
            tokenProvider: StaticTokenProvider(token: "token")
        )
        let poll = EntitlementPollPolicy(attempts: 2, intervalSeconds: 0, sleep: { _ in await Task.yield() })
        return RaceCheckout(name: "test", client: AppClient(graph: graph), purchaser: store, web: web, poll: poll, defaults: defaults, resting: { $0.paywallStatus })
    }

    private func loaded(_ room: String = "a") async -> RaceCheckout {
        let checkout = make()
        let result = await checkout.load(roomId: room, noRaceStatus: "")
        XCTAssertEqual(result, .loaded)
        return checkout
    }

    private func until(_ what: String, _ condition: () -> Bool) async {
        for _ in 0..<500 where !condition() { try? await Task.sleep(for: .milliseconds(5)) }
        XCTAssertTrue(condition(), what)
    }

    func testTheUSStorefrontPaysOnTheWebAndNeverInTheStore() async {
        let checkout = await loaded()
        XCTAssertEqual(checkout.route(for: .racePass), .web)
        await checkout.buy(.racePass)
        XCTAssertEqual(web.opened.count, 1)
        XCTAssertTrue(store.bought.isEmpty)
        XCTAssertFalse(checkout.working)
        XCTAssertEqual(checkout.status, PurchasePhase.awaitingWeb(.racePass).message)
    }

    func testAnotherStorefrontBuysInTheStore() async {
        web.country = "CAN"
        let checkout = await loaded()
        await checkout.buy(.racePass)
        XCTAssertEqual(store.bought, ["a race_pass"])
        XCTAssertTrue(web.opened.isEmpty)
    }

    func testWebTurnedOffGoesStraightToTheStore() async {
        let checkout = await loaded()
        web.next = .useStore
        await checkout.buy(.racePass)
        XCTAssertEqual(store.bought, ["a race_pass"])
        XCTAssertEqual(checkout.route(for: .racePass), .store)
    }

    func testThePaidLinkUnlocksAndTellsTheShell() async {
        let checkout = await loaded()
        var told = 0
        checkout.onWebUnlock = { told += 1 }
        await checkout.buy(.racePass)
        api.pay("a")
        XCTAssertTrue(checkout.receive(WebCheckoutReturn(roomId: "a", result: .paid)))
        await until("unlocked") { checkout.billing?.isPaid == true && !checkout.working }
        XCTAssertEqual(told, 1)
        XCTAssertFalse(checkout.pending)
    }

    func testALinkForARaceThisPhoneDidNotPayForDoesNothing() async {
        let checkout = await loaded()
        XCTAssertFalse(checkout.receive(WebCheckoutReturn(roomId: "a", result: .paid)))
        XCTAssertFalse(checkout.pending)
        await checkout.buy(.racePass)
        XCTAssertFalse(checkout.receive(WebCheckoutReturn(roomId: "b", result: .paid)))
    }

    func testAnUnconfirmedStorePurchaseCantBeBoughtAgainEvenAfterSwitchingRaces() async {
        web.country = "CAN"
        let checkout = await loaded()
        await checkout.buy(.racePass)
        XCTAssertTrue(checkout.pending)
        _ = await checkout.load(roomId: "b", noRaceStatus: "")
        XCTAssertFalse(checkout.pending, "the other race can still be bought")
        _ = await checkout.load(roomId: "a", noRaceStatus: "")
        XCTAssertTrue(checkout.pending)
        await checkout.buy(.racePass)
        XCTAssertEqual(store.bought, ["a race_pass"])
        api.pay("a")
        _ = await checkout.load(roomId: "a", noRaceStatus: "")
        XCTAssertFalse(checkout.pending)
    }

    func testAPurchaseFinishingForTheOldRaceLeavesTheNewOnesPurchaseRunning() async {
        web.country = "CAN"
        store.holds = true
        let checkout = await loaded()
        let first = Task { await checkout.buy(.racePass) }
        await until("a in the store") { store.waiting.count == 1 }
        _ = await checkout.load(roomId: "b", noRaceStatus: "")
        let second = Task { await checkout.buy(.racePass) }
        await until("b in the store") { store.waiting.count == 2 }
        store.finish(0)
        await first.value
        XCTAssertTrue(checkout.working, "b's button must stay busy")
        XCTAssertEqual(checkout.roomId, "b")
        XCTAssertEqual(checkout.billing?.roomId, "b")
        store.finish(1)
        await second.value
        XCTAssertFalse(checkout.working)
        XCTAssertEqual(store.bought, ["a race_pass", "b race_pass"])
    }

    func testTappingAgainReopensTheSamePageUnlessItIsAlreadyPaid() async {
        let checkout = await loaded()
        await checkout.buy(.racePass)
        await checkout.buy(.racePass)
        XCTAssertEqual(web.started, 1)
        XCTAssertEqual(web.opened.count, 2)
        // Paid meanwhile, and the runner now taps the other plan: no second page.
        api.pay("a")
        await checkout.buy(.racePassFullCrew)
        XCTAssertEqual(web.started, 1)
        XCTAssertEqual(web.opened.count, 2)
        XCTAssertEqual(checkout.billing?.isPaid, true)
    }

    func testCancelledThenPaidOnTheSamePageStillUnlocks() async {
        let checkout = await loaded()
        await checkout.buy(.racePass)
        XCTAssertTrue(checkout.receive(WebCheckoutReturn(roomId: "a", result: .cancelled)))
        await until("cancelled") { checkout.status == PurchasePhase.cancelled.message && !checkout.working }
        api.pay("a")
        XCTAssertTrue(checkout.receive(WebCheckoutReturn(roomId: "a", result: .paid)))
        await until("unlocked") { checkout.billing?.isPaid == true }
    }

    func testARelaunchRemembersThePageAndThePaidLink() async {
        await loaded().buy(.racePass)
        let relaunched = make()
        XCTAssertTrue(relaunched.receive(WebCheckoutReturn(roomId: "a", result: .paid)))
        _ = await relaunched.load(roomId: "a", noRaceStatus: "")
        XCTAssertTrue(relaunched.pending)
        XCTAssertEqual(relaunched.status, PurchasePhase.pending(.racePass).message)
        await relaunched.buy(.racePass)
        XCTAssertEqual(web.started, 1)
        relaunched.clear()
        XCTAssertFalse(make().receive(WebCheckoutReturn(roomId: "a", result: .paid)), "sign-out forgets it")
    }

    func testALinkThatArrivesBeforeSafariReportsOpenIsNotLost() async {
        let checkout = await loaded()
        web.onOpen = { [api] in
            api!.pay("a")
            XCTAssertTrue(checkout.receive(WebCheckoutReturn(roomId: "a", result: .paid)))
        }
        await checkout.buy(.racePass)
        await until("unlocked") { checkout.billing?.isPaid == true }
    }

    func testComingBackWithNoLinkUnlocksOnceTheServerSaysSo() async {
        let checkout = await loaded()
        await checkout.buy(.racePass)
        await checkout.appBecameActive()
        XCTAssertEqual(checkout.status, PurchasePhase.awaitingWeb(.racePass).message)
        api.pay("a")
        await checkout.appBecameActive()
        XCTAssertEqual(checkout.billing?.isPaid, true)
    }

    func testGoingBackToARaceWhoseStoreSheetIsStillOpenCantBuyItAgain() async {
        web.country = "CAN"
        store.holds = true
        let checkout = await loaded()
        let first = Task { await checkout.buy(.racePass) }
        await until("a in the store") { store.waiting.count == 1 }
        _ = await checkout.load(roomId: "b", noRaceStatus: "")
        XCTAssertFalse(checkout.pending)
        _ = await checkout.load(roomId: "a", noRaceStatus: "")
        XCTAssertTrue(checkout.pending)
        await checkout.buy(.racePass)
        XCTAssertEqual(store.bought, ["a race_pass"])
        store.finish(0)
        await first.value
        XCTAssertTrue(checkout.pending, "paid, not unlocked yet")
    }

    func testAStorePurchaseAnsweredAfterSignOutIsNotTheNextAccounts() async {
        web.country = "CAN"
        store.holds = true
        let checkout = await loaded()
        let first = Task { await checkout.buy(.racePass) }
        await until("in the store") { store.waiting.count == 1 }
        checkout.clear()
        store.finish(0)
        await first.value
        _ = await checkout.load(roomId: "a", noRaceStatus: "")
        XCTAssertFalse(checkout.pending)
    }

    func testReturningAfterThePageExpiredStillUnlocks() async {
        let checkout = await loaded()
        await checkout.buy(.racePass)
        api.pay("a")
        clock.advance(3 * 3600)
        await checkout.appBecameActive()
        XCTAssertEqual(checkout.billing?.isPaid, true)
    }

    func testAStalePaidLinkStopsBlockingOnceThePaymentIsOverdue() async {
        let checkout = await loaded()
        await checkout.buy(.racePass)
        XCTAssertTrue(checkout.receive(WebCheckoutReturn(roomId: "a", result: .paid)))
        await until("read") { !checkout.working && checkout.status == PurchasePhase.pending(.racePass).message }
        _ = await checkout.load(roomId: "a", noRaceStatus: "")
        XCTAssertTrue(checkout.pending, "the webhook may still be on its way")
        clock.advance(2 * 3600)
        _ = await checkout.load(roomId: "a", noRaceStatus: "")
        XCTAssertFalse(checkout.pending)
    }

    func testAnUnconfirmedStorePaymentNeverGoesOverdue() async {
        web.country = "CAN"
        let checkout = await loaded()
        await checkout.buy(.racePass)
        clock.advance(48 * 3600)
        _ = await checkout.load(roomId: "a", noRaceStatus: "")
        XCTAssertTrue(checkout.pending)
    }

    func testAPaidLinkNeverMakesAStorePaymentGoOverdue() async {
        let checkout = await loaded()
        await checkout.buy(.racePass)
        // Web checkout is turned off, so the next tap pays in the store.
        web.country = "CAN"
        _ = await checkout.load(roomId: "a", noRaceStatus: "")
        await checkout.buy(.racePass)
        XCTAssertEqual(store.bought, ["a race_pass"])
        XCTAssertTrue(checkout.receive(WebCheckoutReturn(roomId: "a", result: .paid)))
        await until("read") { !checkout.working && checkout.status == PurchasePhase.pending(.racePass).message }
        clock.advance(2 * 3600)
        _ = await checkout.load(roomId: "a", noRaceStatus: "")
        XCTAssertTrue(checkout.pending)
    }

    func testAClosedRedeemSheetDoesNotBlockBuying() async {
        let checkout = await loaded()
        await checkout.redeem(.racePass) { _ in }
        XCTAssertFalse(checkout.pending)
    }
}

private final class FakeClock: Clock, @unchecked Sendable {
    private let lock = NSLock()
    private var time = Date(timeIntervalSince1970: 1_797_940_800)

    func now() -> Date { lock.withLock { time } }
    func advance(_ seconds: Double) { lock.withLock { time += seconds } }
}

private struct QuietLogger: Logger {
    func log(_ message: String) {}
}

private final class FakeBillingAPI: HTTPTransport, @unchecked Sendable {
    private let lock = NSLock()
    private var paid: Set<String> = []

    func pay(_ room: String) { lock.withLock { _ = paid.insert(room) } }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        let room = request.url.pathComponents.dropFirst(2).first ?? ""
        let isPaid = lock.withLock { paid.contains(room) }
        let status = isPaid ? "paid" : "unpaid"
        let offers = isPaid ? #"["crew_upgrade"]"# : #"["race_pass","race_pass_full_crew"]"#
        let body = #"{"roomId":"\#(room)","entitlement":{"status":"\#(status)","lastUpdatedAt":"2026-12-04T00:00:00Z","source":"manual","crewTier":"one"},"crewCount":0,"crewLimit":1,"offers":\#(offers),"webCheckout":{"available":true}}"#
        return HTTPResponse(status: 200, body: Data(body.utf8))
    }
}

@MainActor
private final class FakeStore: StorePurchaser {
    var bought: [String] = []
    var holds = false
    var waiting: [CheckedContinuation<Void, Never>] = []

    func finish(_ index: Int) { waiting[index].resume() }

    func prices(for products: [BillingProduct]) async -> [BillingProduct: String] { [:] }

    func purchase(product: BillingProduct, roomId: String) async -> StorePurchaseResult {
        bought.append("\(roomId) \(product.rawValue)")
        if holds { await withCheckedContinuation { waiting.append($0) } }
        return .purchased
    }

    func presentRedeemSheet(roomId: String) async -> StorePurchaseResult { .purchased }
}

@MainActor
private final class FakeWeb: WebCheckoutOpener {
    var country: String? = "USA"
    var next: WebCheckoutStart?
    var started = 0
    var opened: [WebCheckoutVisit] = []
    var onOpen: () -> Void = {}
    private let clock: FakeClock

    init(clock: FakeClock) { self.clock = clock }

    var forcedRoute: PurchaseRoute? { nil }

    func storefrontCountryCode() async -> String? { country }

    func start(product: BillingProduct, roomId: String) async -> WebCheckoutStart {
        started += 1
        let page = URL(string: "https://checkout.stripe.com/c/pay/\(started)")!
        return next ?? .open(WebCheckoutSession(url: page, expiresAt: clock.now().addingTimeInterval(1800).formatted(.iso8601)))
    }

    func open(_ visit: WebCheckoutVisit) async -> Bool {
        opened.append(visit)
        onOpen()
        return true
    }
}
