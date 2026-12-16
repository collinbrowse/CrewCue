import Foundation
import Testing
@testable import CrewCueClientCore

/// Records the route file of every course PUT, in order.
private actor CoursePutLog: HTTPTransport {
    private var files: [String] = []

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        if request.url.path.hasSuffix("gpx-preview") {
            let json = #"{"course":{"checkpoints":[{"id":"a","latitude":1,"longitude":2},{"id":"b","latitude":3,"longitude":4}]},"plannedPaceSecondsPerKm":360,"courseFileName":"route.gpx"}"#
            return HTTPResponse(status: 200, body: Data(json.utf8))
        }
        if request.method == .put, request.url.path.hasSuffix("/course") {
            let object = request.body.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
            files.append(object?["courseGpxXml"] as? String ?? "")
            return HTTPResponse(status: 200, body: Data(#"{}"#.utf8))
        }
        return HTTPResponse(status: 404, body: Data(#"{"error":"unexpected"}"#.utf8))
    }

    func putFiles() -> [String] { files }
}

private func courseGraph(_ transport: CoursePutLog, _ store: OutboxStore) -> ClientGraph {
    ClientGraph(
        transport: transport,
        clock: SystemClock(),
        logger: SilentLogger(),
        baseURL: URL(string: "https://example.invalid")!,
        tokenProvider: StaticTokenProvider(token: "token"),
        outbox: store
    )
}

/// The runner imported a course offline, then the app was killed (common on race morning). The
/// relaunched app must still send that queued route file, not hold it pending forever.
@Test func queuedCourseUploadStillSendsAfterARelaunch() async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let before = try OutboxStore(userId: "athlete-relaunch", directory: directory)
    let queued = try await before.enqueueGpx(
        roomId: "room",
        fileName: "route.gpx",
        gpxXml: "<gpx>queued</gpx>",
        raceStartAt: "2026-08-15T12:00:00.000Z",
        plannedPaceSecondsPerKm: 360,
        role: "athlete"
    )
    let relaunched = try OutboxStore(userId: "athlete-relaunch", directory: directory)
    let transport = CoursePutLog()
    let report = try await RaceDayAPI.flushOutbox(graph: courseGraph(transport, relaunched))
    #expect(report.accepted == [queued.id])
    #expect(await transport.putFiles() == ["<gpx>queued</gpx>"])
    #expect(try await relaunched.operations().isEmpty)
    try relaunched.wipe()
}

/// After a relaunch the runner imports a newer course online. The older file still queued from
/// before the relaunch must not be sent afterwards and replace the newer course.
@Test func olderQueuedCourseDoesNotReplaceANewerImportAfterARelaunch() async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let before = try OutboxStore(userId: "athlete-relaunch-newer", directory: directory)
    _ = try await before.enqueueGpx(
        roomId: "room",
        fileName: "old.gpx",
        gpxXml: "<gpx>old</gpx>",
        raceStartAt: "2026-08-15T12:00:00.000Z",
        plannedPaceSecondsPerKm: 360,
        role: "athlete"
    )
    let relaunched = try OutboxStore(userId: "athlete-relaunch-newer", directory: directory)
    let transport = CoursePutLog()
    let graph = courseGraph(transport, relaunched)
    _ = try await RaceDayAPI.importGpx(
        graph: graph,
        roomId: "room",
        fileName: "new.gpx",
        gpxXml: "<gpx>new</gpx>",
        raceStartAt: "2026-08-15T12:00:00.000Z",
        plannedPaceSecondsPerKm: 360
    )
    _ = try await RaceDayAPI.flushOutbox(graph: graph)
    let files = await transport.putFiles()
    #expect(files.last == "<gpx>new</gpx>")
    #expect(!files.contains("<gpx>old</gpx>"))
    #expect(try await relaunched.operations().filter { $0.type == "gpx" && $0.status == "pending" }.isEmpty)
    try relaunched.wipe()
}
