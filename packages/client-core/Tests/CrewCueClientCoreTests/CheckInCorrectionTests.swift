import Foundation
import Testing
@testable import CrewCueClientCore

/// Crew enter a 6-minute stop, change it to 46 minutes, then change it back. The last entry is
/// what the race must hold: a later check-in is a new write, not a retry of the first one.
@Test func aCheckInChangedBackToItsFirstTimesReachesTheRace() async throws {
    let store = try checkInStore()
    let server = CheckInServer()
    let graph = checkInGraph(transport: server, outbox: store)

    for departure in ["2026-08-15T14:16:00.000Z", "2026-08-15T14:56:00.000Z", "2026-08-15T14:16:00.000Z"] {
        _ = try await enqueueCheckIn(store, departureAt: departure)
        let report = try await RaceDayAPI.flushOutbox(graph: graph)
        #expect(report.accepted.count == 1)
    }

    #expect(await server.departureAt == "2026-08-15T14:16:00.000Z")
}

/// A resend of one queued check-in keeps its key, so the server can still recognize it.
@Test func aResentCheckInKeepsItsKey() async throws {
    let store = try checkInStore()
    let server = CheckInServer(failures: 1)
    let graph = checkInGraph(transport: server, outbox: store)

    _ = try await enqueueCheckIn(store, departureAt: "2026-08-15T14:16:00.000Z")
    let first = try await RaceDayAPI.flushOutbox(graph: graph)
    #expect(first.pending.count == 1)
    let second = try await RaceDayAPI.flushOutbox(graph: graph)
    #expect(second.accepted.count == 1)

    let keys = await server.keys
    #expect(keys.count == 2)
    #expect(Set(keys).count == 1)
}

private func checkInStore() throws -> OutboxStore {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    return try OutboxStore(userId: "crew-1", directory: directory)
}

private func enqueueCheckIn(_ store: OutboxStore, departureAt: String) async throws -> CheckInEnqueue {
    try await store.enqueueCheckIn(
        roomId: "room",
        checkpointId: "aid-1",
        arrivalAt: "2026-08-15T14:10:00.000Z",
        departureAt: departureAt,
        role: "crew_member"
    )
}

private func checkInGraph(transport: any HTTPTransport, outbox: OutboxStore) -> ClientGraph {
    ClientGraph(
        transport: transport,
        clock: SystemClock(),
        logger: SilentLogger(),
        baseURL: URL(string: "https://example.invalid"),
        tokenProvider: StaticTokenProvider(token: "token"),
        outbox: outbox
    )
}

/// Models `POST .../manual-stop`: a key already completed is answered 200 and nothing is written.
private actor CheckInServer: HTTPTransport {
    private(set) var departureAt: String?
    private(set) var keys: [String] = []
    private var completed: Set<String> = []
    private var failures: Int

    init(failures: Int = 0) {
        self.failures = failures
    }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        let key = request.headers["Idempotency-Key"] ?? ""
        keys.append(key)
        if failures > 0 {
            failures -= 1
            return HTTPResponse(status: 503, body: Data("{}".utf8))
        }
        if completed.insert(key).inserted {
            let body = try JSONSerialization.jsonObject(with: request.body ?? Data()) as? [String: Any]
            departureAt = body?["departureAt"] as? String
        }
        return HTTPResponse(status: 200, body: Data("{}".utf8))
    }
}
