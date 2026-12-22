import Foundation
import Testing
@testable import CrewCueClientCore

private struct WebCheckoutTestLogger: Logger {
    func log(_ message: String) {}
}

/// Answers the web checkout POST with `checkout`, and GET /billing with `billingBodies` in turn
/// (the last one repeats). Records every request.
private final class WebCheckoutTransport: HTTPTransport, @unchecked Sendable {
    private let lock = NSLock()
    private var requests: [HTTPRequest] = []
    private var reads = 0
    let checkout: HTTPResponse
    let billingBodies: [String]

    init(checkout: HTTPResponse = HTTPResponse(status: 404, body: Data()), billingBodies: [String] = [unpaidWebBody]) {
        self.checkout = checkout
        self.billingBodies = billingBodies
    }

    var sent: [HTTPRequest] { lock.withLock { requests } }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        lock.withLock { requests.append(request) }
        if request.method == .post, request.url.path == "/race-rooms/room-1/billing/web-checkout" {
            return checkout
        }
        if request.method == .get, request.url.path == "/race-rooms/room-1/billing" {
            let n = lock.withLock { () -> Int in
                reads += 1
                return reads
            }
            let body = billingBodies[min(n, billingBodies.count) - 1]
            return HTTPResponse(status: 200, body: Data(body.utf8))
        }
        return HTTPResponse(status: 404, body: Data(#"{"error":"Not found"}"#.utf8))
    }
}

private let unpaidWebBody = #"{"roomId":"room-1","entitlement":{"status":"unpaid","lastUpdatedAt":"2026-12-04T00:00:00Z","source":"manual","crewTier":"one"},"crewCount":0,"crewLimit":1,"offers":["race_pass","race_pass_full_crew"],"webCheckout":{"available":true}}"#
private let unpaidOldApiBody = #"{"roomId":"room-1","entitlement":{"status":"unpaid","lastUpdatedAt":"2026-12-04T00:00:00Z","source":"manual","crewTier":"one"},"crewCount":0,"crewLimit":1,"offers":["race_pass","race_pass_full_crew"]}"#
private let paidWebBody = #"{"roomId":"room-1","entitlement":{"status":"paid","lastUpdatedAt":"2026-12-04T00:00:00Z","source":"provider_webhook","crewTier":"one"},"crewCount":0,"crewLimit":1,"offers":["crew_upgrade"],"webCheckout":{"available":true}}"#

private func graph(_ transport: some HTTPTransport) -> ClientGraph {
    ClientGraph(
        transport: transport,
        clock: SystemClock(),
        logger: WebCheckoutTestLogger(),
        baseURL: URL(string: "https://api.test"),
        tokenProvider: StaticTokenProvider(token: "token")
    )
}

private let instantPoll = EntitlementPollPolicy(attempts: 4, intervalSeconds: 2, sleep: { _ in })

private func state(_ body: String) throws -> RoomBillingState {
    RoomBillingState(try JSONDecoder().decode(RaceRoomBilling.self, from: Data(body.utf8)))
}

private func json(status: Int, _ body: String) -> HTTPResponse {
    HTTPResponse(status: status, body: Data(body.utf8))
}

// MARK: - Route

@Test func billingStateReadsWebCheckoutAndOlderApisReadAsOff() throws {
    #expect(try state(unpaidWebBody).webCheckoutAvailable)
    #expect(try state(unpaidOldApiBody).webCheckoutAvailable == false)
    #expect(BillingBridge.json(try state(unpaidWebBody))["webCheckoutAvailable"] as? Bool == true)
}

@Test func routeIsWebOnlyForAUSStorefrontWhenTheApiSellsWhatTheRoomNeeds() throws {
    let web = try state(unpaidWebBody)
    #expect(PurchaseRoute.decide(billing: web, product: .racePass, storefrontCountryCode: "USA") == .web)
    #expect(PurchaseRoute.decide(billing: web, product: .racePassFullCrew, storefrontCountryCode: "usa ") == .web)
    #expect(PurchaseRoute.decide(billing: web, product: .racePass, storefrontCountryCode: "US") == .web)
    // Outside the US, with no storefront (Android, StoreKit not ready), or a product the room
    // doesn't need: the store.
    #expect(PurchaseRoute.decide(billing: web, product: .racePass, storefrontCountryCode: "CAN") == .store)
    #expect(PurchaseRoute.decide(billing: web, product: .racePass, storefrontCountryCode: nil) == .store)
    #expect(PurchaseRoute.decide(billing: web, product: .crewUpgrade, storefrontCountryCode: "USA") == .store)
    // The API has web checkout off, or is older than it.
    #expect(PurchaseRoute.decide(billing: try state(unpaidOldApiBody), product: .racePass, storefrontCountryCode: "USA") == .store)
}

@Test func oneButtonWithTheExternalSymbolOnlyOnTheWeb() {
    #expect(PurchaseButton.title == "Confirm Purchase")
    #expect(PurchaseButton.showsExternalSymbol(.web))
    #expect(PurchaseButton.showsExternalSymbol(.store) == false)
    #expect(PurchaseButton.accessibilityLabel(route: .web, product: .racePass, price: "$14.99")
        == "Confirm Purchase, Race Pass, $14.99, opens in Safari")
    #expect(PurchaseButton.accessibilityLabel(route: .store, product: .racePass, price: "$14.99")
        == "Confirm Purchase, Race Pass, $14.99")
}

// MARK: - Start

@Test func startPostsTheProductAndOpensStripesPage() async throws {
    let transport = WebCheckoutTransport(checkout: json(status: 201,
        #"{"url":"https://checkout.stripe.com/c/pay/cs_test_1","expiresAt":"2026-12-04T01:00:00.000Z"}"#))
    let start = await WebCheckoutFlow.start(graph: graph(transport), roomId: "room-1", product: .racePassFullCrew)
    #expect(start == .open(WebCheckoutSession(
        url: URL(string: "https://checkout.stripe.com/c/pay/cs_test_1")!,
        expiresAt: "2026-12-04T01:00:00.000Z"
    )))
    let post = try #require(transport.sent.first)
    #expect(post.method == .post)
    let body = try #require(post.body.flatMap { String(data: $0, encoding: .utf8) })
    #expect(body == #"{"productId":"race_pass_full_crew"}"#)
}

@Test func startNeverOpensAPageThatIsntStripeCheckout() async {
    for url in [
        "https://evil.example/pay",
        "http://checkout.stripe.com/c/pay/x",
        "https://checkout.stripe.com.evil.example/x",
        "https://user@checkout.stripe.com/x",
        "https://:@checkout.stripe.com/x",
        "https://checkout%2Estripe.com/x",
        "https://checkout.stripe.com:443/x"
    ] {
        let transport = WebCheckoutTransport(checkout: json(status: 201, #"{"url":"\#(url)","expiresAt":"2026-12-04T01:00:00.000Z"}"#))
        let start = await WebCheckoutFlow.start(graph: graph(transport), roomId: "room-1", product: .racePass)
        #expect(start == .failed(WebCheckoutErrors.badCheckoutPage), "\(url)")
    }
}

@Test func startFallsBackToTheStoreWhenTheApiTurnedWebCheckoutOff() async {
    let transport = WebCheckoutTransport(checkout: json(status: 503,
        #"{"error":"Web checkout unavailable","code":"web_checkout_unavailable"}"#))
    #expect(await WebCheckoutFlow.start(graph: graph(transport), roomId: "room-1", product: .racePass) == .useStore)
}

@Test func startSaysTheRaceAlreadyHasIt() async {
    let transport = WebCheckoutTransport(checkout: json(status: 409,
        #"{"error":"Product not offered","code":"product_not_offered","offers":["crew_upgrade"]}"#))
    let start = await WebCheckoutFlow.start(graph: graph(transport), roomId: "room-1", product: .racePass)
    #expect(start == .failed(WebCheckoutErrors.alreadyCovered))
    #expect(WebCheckoutErrors.alreadyCovered.message == "This race already has that. Pull to refresh.")
}

@Test func startShowsPurchaseCopyWhenStripeOrTheAnswerFails() async {
    for response in [
        json(status: 502, #"{"error":"Checkout unavailable","code":"web_checkout_failed"}"#),
        json(status: 201, #"{"nope":true}"#),
        json(status: 201, #"{"url":"","expiresAt":"2026-12-04T01:00:00.000Z"}"#)
    ] {
        let transport = WebCheckoutTransport(checkout: response)
        let start = await WebCheckoutFlow.start(graph: graph(transport), roomId: "room-1", product: .racePass)
        #expect(start == .failed(WebCheckoutErrors.badCheckoutPage))
        #expect(WebCheckoutErrors.badCheckoutPage.message == "Couldn't complete the purchase.")
    }
}

@Test func startOfflineSaysPurchasesNeedTheNetwork() async {
    struct Offline: HTTPTransport {
        func send(_ request: HTTPRequest) async throws -> HTTPResponse { throw URLError(.notConnectedToInternet) }
    }
    let start = await WebCheckoutFlow.start(graph: graph(Offline()), roomId: "room-1", product: .racePass)
    #expect(start == .failed(BillingErrors.offline))
}

// MARK: - Return link

@Test func returnLinkReadsThePageAndTheAppLink() throws {
    let page = try #require(URL(string: "https://collinbrowse.github.io/crewcue/paid/?room=room-1&result=paid"))
    #expect(WebCheckoutReturnLink.parse(page) == WebCheckoutReturn(roomId: "room-1", result: .paid))
    let cancelled = try #require(URL(string: "https://COLLINBROWSE.github.io/crewcue/paid/index.html?result=cancelled&room=a_B-9"))
    #expect(WebCheckoutReturnLink.parse(cancelled) == WebCheckoutReturn(roomId: "a_B-9", result: .cancelled))
    let noSlash = try #require(URL(string: "https://collinbrowse.github.io/crewcue/paid?room=room-1"))
    #expect(WebCheckoutReturnLink.parse(noSlash) == WebCheckoutReturn(roomId: "room-1", result: .paid))
    let app = try #require(URL(string: "crewcue://paid/room-1?result=cancelled"))
    #expect(WebCheckoutReturnLink.parse(app) == WebCheckoutReturn(roomId: "room-1", result: .cancelled))
    let appSlash = try #require(URL(string: "crewcue://paid/room-1/"))
    #expect(WebCheckoutReturnLink.parse(appSlash) == WebCheckoutReturn(roomId: "room-1", result: .paid))
    let appCase = try #require(URL(string: "CrewCue://PAID/room-1"))
    #expect(WebCheckoutReturnLink.parse(appCase) == WebCheckoutReturn(roomId: "room-1", result: .paid))
    let sameTwice = try #require(URL(string: "https://collinbrowse.github.io/crewcue/paid/?room=room-1&room=room-1"))
    #expect(WebCheckoutReturnLink.parse(sameTwice) == WebCheckoutReturn(roomId: "room-1", result: .paid))
}

@Test func aReturnLinkForAnotherRaceIsIgnored() throws {
    let link = try #require(URL(string: "crewcue://paid/other-room?result=paid"))
    #expect(WebCheckoutReturnLink.parse(link, awaitingRoomId: "room-1") == nil)
    #expect(WebCheckoutReturnLink.parse(link, awaitingRoomId: "other-room") == WebCheckoutReturn(roomId: "other-room", result: .paid))
}

@Test func returnLinkRefusesAnythingElse() throws {
    let refused = [
        "https://collinbrowse.github.io/crewcue/join/?room=room-1",
        "https://evil.example/crewcue/paid/?room=room-1",
        "http://collinbrowse.github.io/crewcue/paid/?room=room-1",
        "https://collinbrowse.github.io:8443/crewcue/paid/?room=room-1",
        "https://collinbrowse.github.io/crewcue/paid/?room=",
        "https://collinbrowse.github.io/crewcue/paid/?room=a%2Fb",
        "https://collinbrowse.github.io/crewcue/paid/?room=a&room=b",
        "https://collinbrowse.github.io/crewcue/paid/?room=room-1&result=refunded",
        "https://collinbrowse.github.io/crewcue/paid/extra/?room=room-1",
        "crewcue://join/123456",
        "crewcue://paid/",
        "crewcue://paid/a/b",
        "crewcue://paid/room-1?result=paid&result=cancelled",
        "crewcue://paid:80/room-1",
        "https://collinbrowse%2Egithub.io/crewcue/paid/?room=room-1",
        "crewcue://pa%69d/room-1",
        "crewcue://paid/room 1",
        "https://user@collinbrowse.github.io/crewcue/paid/?room=room-1",
        "https://collinbrowse.github.io/crewcue/paid/?room=\(String(repeating: "a", count: 65))"
    ]
    for raw in refused {
        guard let url = URL(string: raw) else { continue }
        #expect(WebCheckoutReturnLink.parse(url) == nil, "\(raw)")
    }
}

// MARK: - Return flow

@Test func paidReturnPollsUntilTheWebhookUnlocks() async {
    let transport = WebCheckoutTransport(billingBodies: [unpaidWebBody, unpaidWebBody, paidWebBody])
    let phase = await BillingFlow.webReturn(graph: graph(transport), roomId: "room-1", product: .racePass, result: .paid, poll: instantPoll)
    guard case .unlocked(let state) = phase else {
        Issue.record("expected unlocked, got \(phase)")
        return
    }
    #expect(state.isPaid)
    #expect(transport.sent.count == 3)
}

@Test func paidReturnWithALateWebhookEndsPendingNotFailed() async {
    let transport = WebCheckoutTransport(billingBodies: [unpaidWebBody])
    let phase = await BillingFlow.webReturn(graph: graph(transport), roomId: "room-1", product: .racePass, result: .paid, poll: instantPoll)
    #expect(phase == .pending(.racePass))
}

@Test func cancelledReturnReadsOnceAndCancels() async {
    let transport = WebCheckoutTransport(billingBodies: [unpaidWebBody])
    let phase = await BillingFlow.webReturn(graph: graph(transport), roomId: "room-1", product: .racePass, result: .cancelled, poll: instantPoll)
    #expect(phase == .cancelled)
    #expect(transport.sent.count == 1)
}

@Test func cancelledReturnStillUnlocksIfTheRaceWasPaid() async {
    let transport = WebCheckoutTransport(billingBodies: [paidWebBody])
    let phase = await BillingFlow.webReturn(graph: graph(transport), roomId: "room-1", product: .racePass, result: .cancelled, poll: instantPoll)
    guard case .unlocked = phase else {
        Issue.record("expected unlocked, got \(phase)")
        return
    }
}

@Test func offlineReturnsKeepTheirMeaning() async {
    struct Offline: HTTPTransport {
        func send(_ request: HTTPRequest) async throws -> HTTPResponse { throw URLError(.notConnectedToInternet) }
    }
    #expect(await BillingFlow.webReturn(graph: graph(Offline()), roomId: "room-1", product: .racePass, result: .cancelled, poll: instantPoll) == .cancelled)
    #expect(await BillingFlow.webReturn(graph: graph(Offline()), roomId: "room-1", product: .racePass, result: nil, poll: instantPoll) == .awaitingWeb(.racePass))
}

@Test func foregroundWithoutALinkReadsOnceAndKeepsWaiting() async {
    let transport = WebCheckoutTransport(billingBodies: [unpaidWebBody])
    let phase = await BillingFlow.webReturn(graph: graph(transport), roomId: "room-1", product: .racePass, result: nil, poll: instantPoll)
    #expect(phase == .awaitingWeb(.racePass))
    #expect(phase.message == "Finish paying in Safari. Your race unlocks when you're back.")
    #expect(BillingBridge.json(phase)["phase"] as? String == "awaitingWeb")
    #expect(transport.sent.count == 1)
}

@Test func aCheckoutPageIsReopenedOnlyForTheSamePurchaseUntilItIsNearlyExpired() throws {
    let session = WebCheckoutSession(url: try #require(URL(string: "https://checkout.stripe.com/c/pay/cs_1")), expiresAt: "2026-12-22T12:31:00.000Z")
    let visit = WebCheckoutVisit(roomId: "room-1", product: .racePass, session: session)
    let expires = try #require(ScheduleFormat.parseISO8601("2026-12-22T12:31:00.000Z"))
    #expect(visit.canReopen(roomId: "room-1", product: .racePass, now: expires.addingTimeInterval(-600)))
    #expect(!visit.canReopen(roomId: "room-1", product: .racePass, now: expires.addingTimeInterval(-60)))
    #expect(!visit.canReopen(roomId: "room-1", product: .racePass, now: expires.addingTimeInterval(60)))
    #expect(!visit.canReopen(roomId: "room-1", product: .racePassFullCrew, now: expires.addingTimeInterval(-600)))
    #expect(!visit.canReopen(roomId: "room-2", product: .racePass, now: expires.addingTimeInterval(-600)))
    #expect(visit.isOpen(now: expires.addingTimeInterval(-60)))
    #expect(!visit.isOpen(now: expires))
    #expect(visit.isRemembered(now: expires.addingTimeInterval(23 * 3600)))
    #expect(!visit.isRemembered(now: expires.addingTimeInterval(24 * 3600)))
    #expect(!visit.isOverdue(now: expires.addingTimeInterval(59 * 60)))
    #expect(visit.isOverdue(now: expires.addingTimeInterval(60 * 60)))
    #expect(try JSONDecoder().decode(WebCheckoutVisit.self, from: JSONEncoder().encode(visit)) == visit)
    let unreadable = WebCheckoutVisit(roomId: "room-1", product: .racePass, session: WebCheckoutSession(url: session.url, expiresAt: "soon"))
    #expect(!unreadable.canReopen(roomId: "room-1", product: .racePass, now: expires.addingTimeInterval(-600)))
}

@Test func anyPaidPassEndsAPassPurchaseButNotAnUpgrade() throws {
    let session = WebCheckoutSession(url: try #require(URL(string: "https://checkout.stripe.com/c/pay/cs_1")), expiresAt: "2026-12-22T12:31:00.000Z")
    #expect(WebCheckoutVisit(roomId: "room-1", product: .racePassFullCrew, session: session).settledBy == .racePass)
    #expect(WebCheckoutVisit(roomId: "room-1", product: .crewUpgrade, session: session).settledBy == .crewUpgrade)
}

@Test func theWebCheckoutScreenShowsTheChecklistCopy() {
    #expect(CrewCueClientCore.featureScreen(id: "billing-web-checkout", state: .success).accessibilityIdentifier == "crewcue.billing-web-checkout")
    #expect(CrewCueClientCore.featureScreen(id: "billing-web-checkout", state: .success).body == "Unlocked: you plus 1 crew member.")
    #expect(CrewCueClientCore.featureScreen(id: "billing-web-checkout", state: .empty).body == "Finish paying in Safari. Your race unlocks when you're back.")
    #expect(CrewCueClientCore.featureScreen(id: "billing-web-checkout", state: .error).body == "This race already has that. Pull to refresh.")
    #expect(CrewCueClientCore.featureScreen(id: "billing-web-checkout", state: .offline).body == "Offline. Purchases need the network.")
}
