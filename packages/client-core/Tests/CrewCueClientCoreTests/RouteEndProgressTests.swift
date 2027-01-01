import Foundation
import Testing
@testable import CrewCueClientCore

// A 50 km route whose file has no finish waypoint: the last checkpoint is an aid station at 40 km
// and the finish is the route's end. The wire shapes are what the API sends for such a race: the
// schedule ends with a `finish` row that names no checkpoint, and the projection carries
// `finishCrossed` and the course length but no `finishCheckpointId`.

private let start = Date(timeIntervalSince1970: 1_786_795_200)

private func iso(_ seconds: Double) -> String {
    RaceDayReadouts.iso8601(start.addingTimeInterval(seconds))
}

private func stop(_ id: String, _ elapsed: Double) -> [String: Any] {
    ["id": "stop-\(id)", "checkpointId": id, "clockArrivalAt": iso(elapsed), "elapsedSeconds": elapsed, "plannedStoppageSeconds": 0]
}

private func split(_ id: String, _ meters: Double, crossedAt: Double?) -> [String: Any] {
    [
        "checkpointId": id, "distanceMetersFromStart": meters, "crossedAtRecordedAt": crossedAt.map(iso) as Any? ?? NSNull(),
        "plannedElapsedSecondsAtCross": meters * 0.36, "plannedStopSeconds": 0, "visits": [Any]()
    ]
}

/// What a crew phone shows for a ping `progress` meters along, taken `elapsed` seconds into the
/// race (planned: 10 km an hour, so the last aid at 4 h and the finish at 5 h).
private func crewPhone(
    progress: Double, elapsed: Double, finishWaypoint: Bool = false, finished: Bool = false
) async throws -> (readout: [String: Any], timeline: [[String: Any]]) {
    var checkpoints: [[String: Any]] = [
        ["id": "start", "title": "Start", "distanceMetersFromStart": 0],
        ["id": "last-aid", "title": "Last Aid", "distanceMetersFromStart": 40_000]
    ]
    var splits = [split("start", 0, crossedAt: 0), split("last-aid", 40_000, crossedAt: progress >= 40_000 ? 14_400 : nil)]
    if finishWaypoint {
        checkpoints.append(["id": "finish", "title": "Finish", "distanceMetersFromStart": 50_000])
        splits.append(split("finish", 50_000, crossedAt: finished ? elapsed : nil))
    }
    var projection: [String: Any] = [
        "roomId": "room", "asOfPingId": "p1", "asOfRecordedAt": iso(elapsed), "progressMeters": progress,
        "courseLengthMeters": 50_000, "plannedPaceSecondsPerKm": 360, "etaFinishPlanIso": iso(18_000),
        "checkpointSplits": splits, "finishCrossed": finished,
        "stoppageSummary": ["totalPlannedStopSeconds": 0, "totalActualStopSeconds": 0, "remainingPlannedStopSeconds": 0]
    ]
    if finishWaypoint { projection["finishCheckpointId"] = "finish" }
    var request: [String: Any] = [
        "op": "projectAidSheet", "checkpoints": checkpoints, "selectedIndex": 0, "follow": true,
        "nowMs": start.addingTimeInterval(elapsed).timeIntervalSince1970 * 1000,
        "sheet": [
            "roomId": "room", "raceStartAt": iso(0),
            "stops": [stop("start", 0), stop("last-aid", 14_400), stop("finish", 18_000)]
        ],
        "runner": [
            "roomId": "room", "stalenessThresholdSeconds": 900, "evaluatedAt": iso(elapsed),
            "ping": [
                "pingId": "p1", "latitude": 40.0, "longitude": -105.0, "recordedAt": iso(elapsed),
                "receivedAt": iso(elapsed), "progressMeters": progress
            ]
        ]
    ]
    request["live"] = projection
    let json = String(decoding: try JSONSerialization.data(withJSONObject: request), as: UTF8.self)
    let text = await RuntimeCall.perform(json)
    let envelope = try #require(try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any])
    let result = try #require(envelope["result"] as? [String: Any])
    return (try #require(result["readout"] as? [String: Any]), try #require(result["timeline"] as? [[String: Any]]))
}

@Test func atTheLastAidOfACourseWithNoFinishWaypointTheRaceIsNotComplete() async throws {
    let readout = try await crewPhone(progress: 40_000, elapsed: 14_400).readout
    #expect(readout["percentLabel"] as? String == "80%", "10 km are still to run")
    #expect(readout["totalMilesLabel"] as? String == "31.1", "the race is the whole route, not the distance to its last aid")
    #expect(readout["courseStripLabel"] as? String == "24.9 of 31.1 mi")
}

@Test func aRunnerLateOnTheLastLegToTheRouteEndReadsBehind() async throws {
    // 45 km at 6 h: the finish was planned at 5 h.
    let readout = try await crewPhone(progress: 45_000, elapsed: 21_600).readout
    #expect(readout["status"] as? String == "behind")
    #expect(readout["statusLabel"] as? String == "BEHIND 1H")
}

@Test func theRouteEndFinishRowHasItsDistanceAndIsDoneOnceTheRunnerIsThere() async throws {
    let ahead = try #require(try await crewPhone(progress: 45_000, elapsed: 16_200).timeline.last)
    #expect(ahead["kicker"] as? String == "CP3 — 31.1 MI")
    #expect(ahead["distanceToLabel"] as? String == "3.1 MI")
    #expect(ahead["state"] as? String == "current")
    // The server counts the finish from a little short of the route's end.
    let done = try await crewPhone(progress: 49_800, elapsed: 21_600, finished: true)
    #expect(done.timeline.last?["state"] as? String == "done")
    #expect(done.readout["status"] as? String == "onTrack", "a finished runner isn't running late")
}

@Test func aRunnerWhoFinishedALittleShortOfTheRouteEndIsAt100Percent() async throws {
    // The server counts the finish from 1% short, and the phone stops tracking there: no later ping
    // moves the runner on, so 99% would stay up after the race.
    let done = try await crewPhone(progress: 49_500, elapsed: 18_000, finished: true).readout
    #expect(done["percentLabel"] as? String == "100%")
    #expect(done["progressFraction"] as? Double == 1)
    let almost = try await crewPhone(progress: 49_400, elapsed: 18_000).readout
    #expect(almost["percentLabel"] as? String == "99%", "not finished until the server says so")
}

@Test func aCourseWithAFinishWaypointReadsAsBefore() async throws {
    let named = try await crewPhone(progress: 40_000, elapsed: 14_400, finishWaypoint: true)
    #expect(named.readout["percentLabel"] as? String == "80%")
    #expect(named.readout["status"] as? String == "onTrack")
    #expect(named.timeline.last?["kicker"] as? String == "CP3 — 31.1 MI")
}
