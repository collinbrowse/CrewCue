import Foundation
import Testing
@testable import CrewCueClientCore

// The API keeps the last check-in it receives for an aid station. A check-in that failed to send
// must not go out again after a newer one for the same aid station has landed.

@Test func aFailedCheckInIsNotResentOverTheNewerOne() async throws {
    let store = try makeStore()
    let server = LastWriteServer(failures: 1)
    let graph = makeGraph(server, store)
    // Crew enter a 6-minute stop, then correct it to 46 minutes. Same arrival, so both rows share an id.
    try await checkIn(store, departureAt: "2026-08-15T14:16:00.000Z")
    try await checkIn(store, departureAt: "2026-08-15T14:56:00.000Z")

    // The first send fails; the correction lands.
    let first = try await RaceDayAPI.flushOutbox(graph: graph)
    #expect(first.accepted.count == 1)
    #expect(await server.departures == ["aid-1": "2026-08-15T14:56:00.000Z"])

    _ = try await RaceDayAPI.flushOutbox(graph: graph)
    #expect(await server.departures == ["aid-1": "2026-08-15T14:56:00.000Z"])
    #expect(first.pending.isEmpty)
    #expect(try await store.operations().isEmpty)
}

@Test func aFailedCheckInAtAnotherAidStationOrRaceIsStillResent() async throws {
    let store = try makeStore()
    let server = LastWriteServer(failures: 2)
    let graph = makeGraph(server, store)
    try await checkIn(store, checkpointId: "aid-2", departureAt: "2026-08-15T14:16:00.000Z")
    try await checkIn(store, roomId: "other-room", departureAt: "2026-08-15T14:16:00.000Z")
    try await checkIn(store, departureAt: "2026-08-15T14:56:00.000Z")

    let first = try await RaceDayAPI.flushOutbox(graph: graph)
    #expect(first.pending.count == 2)
    let second = try await RaceDayAPI.flushOutbox(graph: graph)
    #expect(second.accepted.count == 2)
    #expect(try await store.operations().isEmpty)
}

@Test func aFailedCorrectionStaysQueuedAfterTheOlderCheckInLands() async throws {
    let store = try makeStore()
    try await checkIn(store, departureAt: "2026-08-15T14:16:00.000Z")
    try await checkIn(store, departureAt: "2026-08-15T14:56:00.000Z")

    let report = try await store.flush { operation in
        operation.payloadJSON.contains("14:16")
            ? OutboxFailureResolution(status: "accepted", retryable: false, feedback: "Sent.")
            : OutboxFailureResolution(status: "pending", retryable: true, feedback: "Offline.")
    }
    #expect(report.pending.count == 1)
    let queued = try await store.operations()
    #expect(queued.count == 1)
    #expect(queued.first?.payloadJSON.contains("14:56") == true)
}

private func makeStore() throws -> OutboxStore {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    return try OutboxStore(userId: "crew-1", directory: directory)
}

private func checkIn(
    _ store: OutboxStore,
    roomId: String = "room",
    checkpointId: String = "aid-1",
    departureAt: String
) async throws {
    let result = try await store.enqueueCheckIn(
        roomId: roomId,
        checkpointId: checkpointId,
        arrivalAt: "2026-08-15T14:10:00.000Z",
        departureAt: departureAt,
        role: "crew_member"
    )
    guard case .queued = result else {
        throw ClientHTTPError(status: 0, message: "check-in was not queued")
    }
}

private func makeGraph(_ transport: any HTTPTransport, _ outbox: OutboxStore) -> ClientGraph {
    ClientGraph(
        transport: transport,
        clock: SystemClock(),
        logger: SilentLogger(),
        baseURL: URL(string: "https://example.invalid"),
        tokenProvider: StaticTokenProvider(token: "token"),
        outbox: outbox
    )
}

/// Answers 503 to the first `failures` requests, then keeps the last departure sent per checkpoint.
private actor LastWriteServer: HTTPTransport {
    private(set) var departures: [String: String] = [:]
    private var failures: Int

    init(failures: Int) {
        self.failures = failures
    }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        if failures > 0 {
            failures -= 1
            return HTTPResponse(status: 503, body: Data("{}".utf8))
        }
        let body = try JSONSerialization.jsonObject(with: request.body ?? Data()) as? [String: Any]
        let checkpoint = request.url.pathComponents.dropLast().last ?? ""
        departures[checkpoint] = body?["departureAt"] as? String
        return HTTPResponse(status: 200, body: Data("{}".utf8))
    }
}
