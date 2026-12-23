import Foundation
import Testing
@testable import CrewCueClientCore

// A connection that dies without a reset never answers (see `Deadline`). The rows in that request
// must go back to pending, or nothing behind them is sent until the app is relaunched.

@Test func aPingBatchThatNeverAnswersDoesNotStopTheRunnersLaterPings() async throws {
    let server = HangingServer(hangsOn: "/pings/batch")
    let graph = try makeGraph(server)
    let first = try await queuePing(graph, at: "2026-08-15T14:00:00.000Z")

    let hung = try? await flush(graph)
    #expect(hung?.pending == [first])
    #expect(hung?.sessionExpired == false)

    // The phone has service again: the next sample goes out with the one that was held.
    let second = try await queuePing(graph, at: "2026-08-15T14:03:00.000Z")
    let next = try await flush(graph)
    #expect(next.accepted == [first, second])
    #expect(await server.storedPings == ["2026-08-15T14:00:00.000Z", "2026-08-15T14:03:00.000Z"])
    #expect(try await #require(graph.outbox).operations().isEmpty)
    await server.release()
}

@Test func aCheckInThatNeverAnswersIsSentAgainUnderTheSameKey() async throws {
    let server = HangingServer(hangsOn: "/manual-stop")
    let graph = try makeGraph(server)
    let outbox = try #require(graph.outbox)
    _ = try await outbox.enqueueCheckIn(
        roomId: "room", checkpointId: "aid-1",
        arrivalAt: "2026-08-15T14:10:00.000Z", departureAt: "2026-08-15T14:16:00.000Z", role: "crew_member"
    )
    _ = try await outbox.enqueueChat(roomId: "room", text: "at aid 1", clientMessageId: "chat-1", role: "crew_member")

    // The message queued behind the hung check-in still goes out in the same flush.
    let hung = try? await flush(graph)
    #expect(hung?.accepted == ["chat-1"])
    #expect(hung?.pending.count == 1)

    let next = try await flush(graph)
    #expect(next.accepted.count == 1)
    #expect(try await outbox.operations().isEmpty)
    let keys = await server.checkInKeys
    #expect(keys.count == 2)
    #expect(Set(keys).count == 1)
    await server.release()
}

// MARK: Helpers

/// A flush with a short request deadline. The outer limit only keeps a flush that never returns
/// from hanging the test run.
private func flush(_ graph: ClientGraph) async throws -> FlushReport {
    try await Deadline.run(seconds: 30) {
        try await RaceDayAPI.flushOutbox(graph: graph, deadlineSeconds: 0.3)
    }
}

private func queuePing(_ graph: ClientGraph, at recordedAt: String) async throws -> String {
    let queued = try await #require(graph.outbox).enqueuePing(
        roomId: "room", role: "athlete", latitude: 39.1, longitude: -106.4, recordedAt: recordedAt
    )
    guard case .queued(let operation) = queued else {
        throw ClientHTTPError(status: 0, message: "ping was not queued")
    }
    return operation.id
}

private func makeGraph(_ transport: any HTTPTransport) throws -> ClientGraph {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    return ClientGraph(
        transport: transport,
        clock: SystemClock(),
        logger: SilentLogger(),
        baseURL: URL(string: "https://example.invalid")!,
        tokenProvider: StaticTokenProvider(token: "token"),
        outbox: try OutboxStore(userId: "user-1", directory: directory)
    )
}

/// Never answers the first request whose path ends in `hangsOn` (until `release`); every other one succeeds.
private actor HangingServer: HTTPTransport {
    private let hangsOn: String
    private var hasHung = false
    private var held: CheckedContinuation<Void, Never>?
    private(set) var storedPings: [String] = []
    private(set) var checkInKeys: [String] = []

    init(hangsOn: String) {
        self.hangsOn = hangsOn
    }

    func release() {
        held?.resume()
        held = nil
    }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        let path = request.url.path
        if path.hasSuffix("/manual-stop"), let key = request.headers["Idempotency-Key"] {
            checkInKeys.append(key)
        }
        if path.hasSuffix(hangsOn), !hasHung {
            hasHung = true
            await withCheckedContinuation { held = $0 }
            throw URLError(.networkConnectionLost)
        }
        guard path.hasSuffix("/pings/batch") else {
            return HTTPResponse(status: 200, body: Data("{}".utf8))
        }
        let object = try JSONSerialization.jsonObject(with: request.body ?? Data()) as? [String: Any]
        let times = (object?["points"] as? [[String: Any]] ?? []).compactMap { $0["recordedAt"] as? String }
        storedPings.append(contentsOf: times)
        let results = times.map { ["recordedAt": $0, "decision": "accepted"] }
        let answer: [String: Any] = [
            "roomId": "room", "receivedAt": "2026-08-15T14:03:01.000Z", "results": results, "acceptedCount": times.count
        ]
        return HTTPResponse(status: 200, body: try JSONSerialization.data(withJSONObject: answer))
    }
}
