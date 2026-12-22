import Foundation

/// How this phone pays for a race. Every paywall shows exactly one option (owner, 2026-12-03):
/// the web when it can be used, the store otherwise.
public enum PurchaseRoute: String, Equatable, Sendable {
    /// App Store or Google Play, through the app's `StorePurchaser`.
    case store
    /// Stripe web checkout, opened in Safari (`RaceDayAPI.createWebCheckout`).
    case web

    /// `.web` only when the API sells on the web, the App Store storefront is the United States
    /// (the only place Apple lets an app link out to buy), and the room still needs `product`.
    /// Android passes no storefront and always gets `.store`.
    ///
    /// `storefrontCountryCode` is StoreKit's `Storefront.countryCode`, ISO 3166-1 alpha-3
    /// (`USA`); the alpha-2 `US` is accepted too.
    public static func decide(
        billing: RoomBillingState,
        product: BillingProduct,
        storefrontCountryCode: String?
    ) -> PurchaseRoute {
        guard billing.webCheckoutAvailable, billing.offers.contains(product) else { return .store }
        guard let code = storefrontCountryCode?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased(),
              usStorefronts.contains(code) else { return .store }
        return .web
    }

    static let usStorefronts: Set<String> = ["USA", "US"]
}

/// The paywall's one purchase button. The same words on both routes; the web route adds an
/// open-externally symbol after the title because the purchase continues in Safari.
public enum PurchaseButton {
    public static let title = "Confirm Purchase"
    /// SF Symbol drawn after the title on the web route.
    public static let externalSymbol = "arrow.up.right.square"

    public static func showsExternalSymbol(_ route: PurchaseRoute) -> Bool {
        route == .web
    }

    /// VoiceOver: the symbol alone says nothing, so the web route says where it goes.
    public static func accessibilityLabel(route: PurchaseRoute, product: BillingProduct, price: String) -> String {
        let base = "\(title), \(product.title), \(price)"
        return route == .web ? "\(base), opens in Safari" : base
    }
}

/// `POST /race-rooms/:roomId/billing/web-checkout`: the Stripe page to open.
public struct WebCheckoutSession: Equatable, Sendable, Codable {
    public var url: URL
    public var expiresAt: String

    public init(url: URL, expiresAt: String) {
        self.url = url
        self.expiresAt = expiresAt
    }

    /// Stripe's hosted checkout. The app opens nothing else, whatever the API returns.
    public static let checkoutHost = "checkout.stripe.com"

    /// The raw text must start `https://checkout.stripe.com` (any case) and then a path, query,
    /// fragment or the end, so no encoded or decorated host (`%2E`, userinfo, a port) gets through.
    public static func isCheckoutURL(_ url: URL) -> Bool {
        WebCheckoutReturnLink.rawAuthority(url.absoluteString, is: "https://" + checkoutHost, allowPort: false)
            && url.host?.lowercased() == checkoutHost
    }
}

/// A checkout page this phone opened for one race and product. Kept so that tapping Confirm
/// Purchase again reopens the same page: a second page for the same purchase could be paid too.
public struct WebCheckoutVisit: Equatable, Sendable, Codable {
    public var roomId: String
    public var product: BillingProduct
    public var session: WebCheckoutSession
    /// The buyer came back through Stripe's cancel link. The page can still be paid.
    public var cancelled = false

    public init(roomId: String, product: BillingProduct, session: WebCheckoutSession) {
        self.roomId = roomId
        self.product = product
        self.session = session
    }

    /// Whether the page can still be paid.
    public func isOpen(now: Date) -> Bool {
        guard let expires = ScheduleFormat.parseISO8601(session.expiresAt) else { return false }
        return expires > now
    }

    /// How long after expiry a page still counts as this phone's: the buyer may have paid it in
    /// time and only come back to the app hours later.
    public static let rememberedSeconds: Double = 24 * 60 * 60
    /// How long after expiry Stripe's webhook gets to report a payment.
    public static let overdueSeconds: Double = 60 * 60

    /// Whether a return to the app should still check this race.
    public func isRemembered(now: Date) -> Bool {
        isOpen(now: now.addingTimeInterval(-Self.rememberedSeconds))
    }

    /// Whether a payment would have reached the server by now. If a billing read still says
    /// unpaid, the return link that claimed one was stale.
    public func isOverdue(now: Date) -> Bool {
        !isOpen(now: now.addingTimeInterval(-Self.overdueSeconds))
    }

    /// What a billing read must include for this visit to be over. Any paid pass ends a pass
    /// purchase: the buyer may have paid an earlier page for the other plan.
    public var settledBy: BillingProduct {
        product == .crewUpgrade ? .crewUpgrade : .racePass
    }

    /// Too close to Stripe's expiry to send someone back to type a card number.
    public static let reopenMarginSeconds: Double = 120

    /// Whether to reopen this page instead of asking for a new one. False once it has (nearly)
    /// expired, or when its expiry can't be read.
    public func canReopen(roomId: String, product: BillingProduct, now: Date) -> Bool {
        guard self.roomId == roomId, self.product == product,
              let expires = ScheduleFormat.parseISO8601(session.expiresAt) else { return false }
        return expires.timeIntervalSince(now) > Self.reopenMarginSeconds
    }
}

/// What tapping the web route's button leads to.
public enum WebCheckoutStart: Equatable, Sendable {
    /// Open this page in Safari, then wait (`PurchasePhase.awaitingWeb`).
    case open(WebCheckoutSession)
    /// The API turned web checkout off since the paywall loaded: buy through the store instead.
    case useStore
    case failed(UserFacingError)
}

public enum WebCheckoutErrors {
    /// 409 `product_not_offered`: the race already has what this sells (paid on another phone,
    /// or the store purchase landed first).
    public static let alreadyCovered = UserFacingError(
        code: "product_not_offered",
        message: "This race already has that. Pull to refresh.",
        retryable: false
    )

    /// The API answered with a page that isn't Stripe's checkout.
    public static let badCheckoutPage = UserFacingError(
        code: "web_checkout_failed",
        message: BillingErrors.purchaseFailedMessage,
        retryable: true
    )
}

extension RaceDayAPI {
    private struct WebCheckoutWire: Decodable {
        var url: String
        var expiresAt: String
    }

    /// Members only. The server checks the product against the room's offers.
    public static func createWebCheckout(graph: ClientGraph, roomId: String, product: BillingProduct) async throws -> WebCheckoutSession {
        let data = try await sendData(
            graph,
            "/race-rooms/\(roomId)/billing/web-checkout",
            method: .post,
            body: #"{"productId":"\#(product.rawValue)"}"#
        )
        let wire = try JSONDecoder().decode(WebCheckoutWire.self, from: data)
        guard let url = URL(string: wire.url) else {
            throw ClientHTTPError(status: 502, message: "Checkout page missing.")
        }
        return WebCheckoutSession(url: url, expiresAt: wire.expiresAt)
    }
}

public enum WebCheckoutFlow {
    /// Asks the API for a checkout page. Maps the API's refusals into what the paywall does next.
    public static func start(graph: ClientGraph, roomId: String, product: BillingProduct) async -> WebCheckoutStart {
        do {
            let session = try await RaceDayAPI.createWebCheckout(graph: graph, roomId: roomId, product: product)
            guard WebCheckoutSession.isCheckoutURL(session.url) else {
                graph.logger.log("web checkout refused page host \(session.url.host ?? "")")
                return .failed(WebCheckoutErrors.badCheckoutPage)
            }
            return .open(session)
        } catch let http as ClientHTTPError where http.status == 503 && http.reason == "web_checkout_unavailable" {
            return .useStore
        } catch let http as ClientHTTPError where http.status == 409 && http.reason == "product_not_offered" {
            return .failed(WebCheckoutErrors.alreadyCovered)
        } catch let http as ClientHTTPError where http.status == 502 {
            // Stripe refused or didn't answer, or the API's answer had no page.
            return .failed(WebCheckoutErrors.badCheckoutPage)
        } catch is DecodingError {
            return .failed(WebCheckoutErrors.badCheckoutPage)
        } catch {
            return .failed(BillingErrors.userFacing(error))
        }
    }
}

public enum WebCheckoutResult: String, Equatable, Sendable {
    case paid
    case cancelled
}

/// Where Stripe sends the buyer back: the return page on the site, or `crewcue://paid/<room>`,
/// which that page's Open CrewCue button opens.
public struct WebCheckoutReturn: Equatable, Sendable {
    public var roomId: String
    public var result: WebCheckoutResult

    public init(roomId: String, result: WebCheckoutResult) {
        self.roomId = roomId
        self.result = result
    }
}

/// Parses the return links. The page's host and path live here and in the API's
/// `WEB_CHECKOUT_RETURN_URL` default; the site's `apple-app-site-association` lists the path.
public enum WebCheckoutReturnLink {
    public static let page = "https://collinbrowse.github.io/crewcue/paid/"
    public static let appHost = "paid"
    public static let roomQueryItem = "room"
    public static let resultQueryItem = "result"

    /// Room ids the API makes: letters, digits, `-` and `_`.
    public static func isRoomId(_ value: String) -> Bool {
        (1...64).contains(value.utf8.count) && value.utf8.allSatisfy { byte in
            (0x30...0x39).contains(byte) || (0x41...0x5A).contains(byte) || (0x61...0x7A).contains(byte) || byte == 0x2D || byte == 0x5F
        }
    }

    /// `https://collinbrowse.github.io/crewcue/paid/?room=<id>&result=paid|cancelled` or
    /// `crewcue://paid/<id>?result=…`. A missing result reads as `paid` (the app then checks the
    /// server, which decides). Nil for anything else.
    public static func parse(_ url: URL) -> WebCheckoutReturn? {
        let raw = url.absoluteString
        guard raw.utf8.count <= InviteLink.maxInputLength,
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              components.user == nil, components.password == nil,
              let scheme = components.scheme?.lowercased() else { return nil }
        let items = components.queryItems ?? []
        guard let result = resultValue(items) else { return nil }
        switch scheme {
        case "https":
            guard rawAuthority(raw, is: "https://" + pageParts.host, allowPort: true),
                  components.host?.lowercased() == pageParts.host,
                  components.port == nil || components.port == 443,
                  pathMatches(components.percentEncodedPath),
                  let room = single(items.filter { $0.name == roomQueryItem }.map { $0.value ?? "" }) else { return nil }
            return WebCheckoutReturn(roomId: room, result: result)
        case InviteLink.appScheme:
            guard rawAuthority(raw, is: "\(InviteLink.appScheme)://\(appHost)", allowPort: false),
                  components.host?.lowercased() == appHost, components.port == nil else { return nil }
            var path = components.percentEncodedPath
            if path.hasSuffix("/") { path.removeLast() }
            guard path.hasPrefix("/") else { return nil }
            let room = String(path.dropFirst())
            return isRoomId(room) ? WebCheckoutReturn(roomId: room, result: result) : nil
        default:
            return nil
        }
    }

    /// `parse`, but only for the race the paywall is waiting on. Any website or app can open
    /// `crewcue://paid/<id>`; a link for another race is ignored, so it never shows payment copy.
    public static func parse(_ url: URL, awaitingRoomId: String) -> WebCheckoutReturn? {
        guard let link = parse(url), link.roomId == awaitingRoomId else { return nil }
        return link
    }

    /// The raw text starts with exactly this scheme and host (any case), then a path, query,
    /// fragment or the end (or a port, when allowed). Catches what a parser would decode into the
    /// same host, such as `%2E`, the way `InviteLink` does.
    static func rawAuthority(_ raw: String, is expected: String, allowPort: Bool) -> Bool {
        let lower = raw.lowercased()
        guard lower.hasPrefix(expected.lowercased()) else { return false }
        guard let next = lower.dropFirst(expected.count).first else { return true }
        return (allowPort ? "/?#:" : "/?#").contains(next)
    }

    private static let pageParts: (host: String, segments: [String]) = {
        let components = URLComponents(string: page)
        let path = components?.percentEncodedPath ?? "/"
        return (components?.host?.lowercased() ?? "", path.split(separator: "/").map(String.init))
    }()

    /// The page's path, with or without its trailing slash, or its `index.html`.
    private static func pathMatches(_ path: String) -> Bool {
        var segments = path.split(separator: "/", omittingEmptySubsequences: true).map(String.init)
        if segments.last == "index.html" { segments.removeLast() }
        return segments == pageParts.segments
    }

    private static func resultValue(_ items: [URLQueryItem]) -> WebCheckoutResult? {
        let values = items.filter { $0.name == resultQueryItem }.map { $0.value ?? "" }
        if values.isEmpty { return .paid }
        guard let first = values.first, values.allSatisfy({ $0 == first }) else { return nil }
        return WebCheckoutResult(rawValue: first)
    }

    private static func single(_ values: [String]) -> String? {
        guard let first = values.first, isRoomId(first), values.allSatisfy({ $0 == first }) else { return nil }
        return first
    }
}

extension BillingFlow {
    /// Back from web checkout.
    /// - `.paid` (the return link said so): poll like a store purchase; a late webhook ends as
    ///   `.pending`, never a failure.
    /// - `.cancelled`: one read, since the buyer may have paid in another tab, else `.cancelled`.
    /// - `nil` (the app came back to the foreground with no link): one read, else keep waiting
    ///   (`.awaitingWeb`), because the buyer may still be paying.
    public static func webReturn(
        graph: ClientGraph,
        roomId: String,
        product: BillingProduct,
        result: WebCheckoutResult?,
        poll: EntitlementPollPolicy = EntitlementPollPolicy()
    ) async -> PurchasePhase {
        if result == .paid {
            return await awaitUnlock(graph: graph, roomId: roomId, product: product, poll: poll)
        }
        if let state = try? await RaceDayAPI.billing(graph: graph, roomId: roomId), state.satisfies(product) {
            graph.logger.log("billing unlocked \(roomId) \(product.rawValue) on web return")
            return .unlocked(state)
        }
        return result == .cancelled ? .cancelled : .awaitingWeb(product)
    }
}
