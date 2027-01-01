import Foundation

public enum TrackStatus: String, Equatable, Sendable {
    case onTrack
    case ahead
    case behind
    case unknown
}

/// Course elevation samples ordered by distance. Built from the room's baseline track.
public struct ElevationProfile: Equatable, Sendable {
    public var samples: [(distanceMeters: Double, elevationMeters: Double)]

    public init(samples: [(distanceMeters: Double, elevationMeters: Double)]) {
        self.samples = samples
            .filter { $0.distanceMeters.isFinite && $0.elevationMeters.isFinite }
            .sorted { $0.distanceMeters < $1.distanceMeters }
    }

    public init(points: [RaceCourseBaselinePoint]) {
        self.init(samples: points.compactMap { point in
            guard let elevation = point.elevationMeters else { return nil }
            return (point.distanceMetersFromStart, elevation)
        })
    }

    public static func == (lhs: ElevationProfile, rhs: ElevationProfile) -> Bool {
        lhs.samples.count == rhs.samples.count && zip(lhs.samples, rhs.samples).allSatisfy {
            $0.distanceMeters == $1.distanceMeters && $0.elevationMeters == $1.elevationMeters
        }
    }

    /// The course's profile for the race readouts: the baseline track when it carries elevation,
    /// else the saved route line's vertices. The server's baseline track holds distance and time
    /// only, so on a saved race the climb comes from the route line. Nil when neither has two
    /// elevations (a GPX without `<ele>`): the readouts then show no climb rather than a made-up 0.
    public static func course(baseline: [RaceCourseBaselinePoint]?, route: [CourseRoutePoint]) -> ElevationProfile? {
        if let baseline {
            let profile = ElevationProfile(points: baseline)
            if profile.samples.count >= 2 { return profile }
        }
        return ElevationProfile(route: route)
    }

    /// Total climb between two course distances. The ends are interpolated between the samples
    /// around them, so a sparse line (or an aid just ahead, with no sample in between) still has
    /// a climb. Nil when the profile has fewer than two samples or doesn't reach the range.
    public func gainMeters(from start: Double, to end: Double) -> Double? {
        guard start.isFinite, end.isFinite, end > start, samples.count >= 2,
              let first = samples.first, let last = samples.last else { return nil }
        let from = max(start, first.distanceMeters)
        let to = min(end, last.distanceMeters)
        guard to > from, let startElevation = elevation(at: from), let endElevation = elevation(at: to) else { return nil }
        let inside = samples.filter { $0.distanceMeters > from && $0.distanceMeters < to }.map(\.elevationMeters)
        let path = [startElevation] + inside + [endElevation]
        var gain = 0.0
        for (previous, next) in zip(path, path.dropFirst()) where next > previous {
            gain += next - previous
        }
        return gain
    }

    /// Elevation at a course distance, linear between the samples around it. Nil off the profile.
    func elevation(at distance: Double) -> Double? {
        guard let first = samples.first, let last = samples.last,
              distance >= first.distanceMeters, distance <= last.distanceMeters else { return nil }
        guard let upper = samples.firstIndex(where: { $0.distanceMeters >= distance }) else { return nil }
        let high = samples[upper]
        if upper == 0 || high.distanceMeters == distance { return high.elevationMeters }
        let low = samples[upper - 1]
        let span = high.distanceMeters - low.distanceMeters
        guard span > 0 else { return high.elevationMeters }
        return low.elevationMeters + (high.elevationMeters - low.elevationMeters) * (distance - low.distanceMeters) / span
    }
}

/// The athlete's latest accepted ping, read from the API. Race progress comes only from this,
/// never from the viewing phone's GPS, so every crew member sees the same readout.
public struct RunnerPing: Equatable, Sendable {
    public var pingId: String
    public var latitude: Double
    public var longitude: Double
    /// Athlete device time for the sample. "Last ping" readouts use this.
    public var recordedAt: Date
    /// Route-snapped progress from the server projection for this ping. Nil when the room has none.
    public var progressMeters: Double?
    /// Recorded before the race start: the runner's test ping. It shows the dot and the last-ping
    /// age only; it puts the runner nowhere on the course and makes no on-track call.
    public var preStart: Bool

    public init(
        pingId: String,
        latitude: Double,
        longitude: Double,
        recordedAt: Date,
        progressMeters: Double? = nil,
        preStart: Bool = false
    ) {
        self.pingId = pingId
        self.latitude = latitude
        self.longitude = longitude
        self.recordedAt = recordedAt
        self.progressMeters = progressMeters
        self.preStart = preStart
    }
}

/// Whether crew can trust the runner readouts right now.
public enum RunnerPingState: String, Equatable, Sendable {
    /// The athlete has not sent an accepted ping yet.
    case none
    case live
    /// The latest ping is older than the room's staleness threshold.
    case stale
}

/// What every crew phone knows about the runner's position.
public struct RunnerProgress: Equatable, Sendable {
    /// Server default when the athlete app has not declared an upload interval (15 minutes).
    public static let defaultStalenessThresholdSeconds: Double = 15 * 60
    /// How often crew phones read the latest ping again while race day is on screen.
    public static let refreshIntervalSeconds: Double = 30

    public static let none = RunnerProgress(ping: nil)

    public var ping: RunnerPing?
    public var stalenessThresholdSeconds: Double

    public init(ping: RunnerPing?, stalenessThresholdSeconds: Double = RunnerProgress.defaultStalenessThresholdSeconds) {
        self.ping = ping
        self.stalenessThresholdSeconds = stalenessThresholdSeconds.isFinite && stalenessThresholdSeconds > 0
            ? stalenessThresholdSeconds
            : RunnerProgress.defaultStalenessThresholdSeconds
    }

    /// Maps the wire response. A ping with an unreadable time or position counts as no ping.
    public init(response: RaceRoomLatestPingResponse) {
        let ping = response.ping.flatMap { wire -> RunnerPing? in
            guard let recordedAt = ScheduleFormat.parseISO8601(wire.recordedAt),
                  wire.latitude.isFinite, wire.longitude.isFinite,
                  (-90...90).contains(wire.latitude), (-180...180).contains(wire.longitude) else {
                return nil
            }
            return RunnerPing(
                pingId: wire.pingId,
                latitude: wire.latitude,
                longitude: wire.longitude,
                recordedAt: recordedAt,
                progressMeters: wire.progressMeters.flatMap { $0.isFinite && $0 >= 0 ? $0 : nil },
                preStart: wire.preStart == true
            )
        }
        self.init(ping: ping, stalenessThresholdSeconds: response.stalenessThresholdSeconds)
    }

    /// Server progress when the projection has it, else the ping snapped to the nearest checkpoint.
    /// A pre-start ping is at the start whatever its position: the race has not begun.
    public func progressMeters(checkpoints: [AidStationCheckpoint]) -> Double {
        guard let ping, ping.preStart == false else { return 0 }
        if let meters = ping.progressMeters { return meters }
        return AidStationSheet.progressMeters(latitude: ping.latitude, longitude: ping.longitude, checkpoints: checkpoints)
    }

    public func state(now: Date) -> RunnerPingState {
        guard let ping else { return .none }
        return now.timeIntervalSince(ping.recordedAt) > stalenessThresholdSeconds ? .stale : .live
    }
}

/// Race-wide readouts for the map sheet, chat header, and profile stats.
public struct RaceDayReadout: Equatable, Sendable {
    public var status: TrackStatus
    public var statusLabel: String
    public var progressFraction: Double
    public var progressLabel: String
    public var percentLabel: String
    public var totalMilesLabel: String
    public var currentMileLabel: String
    public var elapsedLabel: String
    public var averagePaceLabel: String
    public var lastPingLabel: String?
    public var pingState: RunnerPingState
    /// Chip text: "NO PING YET" or "LAST PING: 3 MIN AGO".
    public var pingLabel: String
    /// Server live finish ETA (ISO 8601 UTC); apps format it in local time. Nil without a live projection.
    public var finishEtaAt: String?
    /// Earliest and latest likely finish (ISO 8601 UTC). Nil where the server sends no window.
    public var finishWindowStartAt: String?
    public var finishWindowEndAt: String?
    /// The live ETA is built on a stale ping (server `degraded`): show it, marked stale.
    public var liveEtaStale: Bool

    public init(
        status: TrackStatus,
        statusLabel: String,
        progressFraction: Double,
        progressLabel: String,
        percentLabel: String,
        totalMilesLabel: String,
        currentMileLabel: String,
        elapsedLabel: String,
        averagePaceLabel: String,
        lastPingLabel: String?,
        pingState: RunnerPingState = .none,
        pingLabel: String = RaceDayReadouts.noPingLabel,
        finishEtaAt: String? = nil,
        finishWindowStartAt: String? = nil,
        finishWindowEndAt: String? = nil,
        liveEtaStale: Bool = false
    ) {
        self.status = status
        self.statusLabel = statusLabel
        self.progressFraction = progressFraction
        self.progressLabel = progressLabel
        self.percentLabel = percentLabel
        self.totalMilesLabel = totalMilesLabel
        self.currentMileLabel = currentMileLabel
        self.elapsedLabel = elapsedLabel
        self.averagePaceLabel = averagePaceLabel
        self.lastPingLabel = lastPingLabel
        self.pingState = pingState
        self.pingLabel = pingLabel
        self.finishEtaAt = finishEtaAt
        self.finishWindowStartAt = finishWindowStartAt
        self.finishWindowEndAt = finishWindowEndAt
        self.liveEtaStale = liveEtaStale
    }

    /// The top bar's course strip on Map and Pace: "12.4 of 31.0 mi", from the runner's pings.
    /// Nil when the race has no course length.
    public var courseStripLabel: String? {
        guard totalMilesLabel != "—" else { return nil }
        return "\(currentMileLabel) of \(totalMilesLabel) mi"
    }

    /// "Course progress, 12.4 of 31.0 miles".
    public var courseStripSpoken: String? {
        guard totalMilesLabel != "—" else { return nil }
        return "Course progress, \(currentMileLabel) of \(totalMilesLabel) miles"
    }
}

public enum CheckpointState: String, Equatable, Sendable {
    case done
    case current
    case projected
}

/// One row of the Pace course timeline.
public struct CheckpointTimelineRow: Equatable, Sendable, Identifiable {
    public var checkpointId: String
    public var state: CheckpointState
    public var kicker: String
    public var title: String
    public var clockArrivalAt: String?
    public var cutoffAt: String?
    public var cutoffStatus: String?
    public var distanceToLabel: String
    public var isFinish: Bool
    /// Server live arrival (ISO 8601 UTC) for a stop still ahead. `clockArrivalAt` stays the plan.
    public var liveArrivalAt: String?
    /// Earliest and latest likely arrival (ISO 8601 UTC). Nil where the server sends no window.
    public var arrivalWindowStartAt: String?
    public var arrivalWindowEndAt: String?
    /// An unpaid race withholds this stop's ETA (`locked` on the schedule): no times, lock copy instead.
    public var locked: Bool

    public var id: String { checkpointId }

    public init(
        checkpointId: String,
        state: CheckpointState,
        kicker: String,
        title: String,
        clockArrivalAt: String?,
        cutoffAt: String?,
        cutoffStatus: String?,
        distanceToLabel: String,
        isFinish: Bool,
        liveArrivalAt: String? = nil,
        arrivalWindowStartAt: String? = nil,
        arrivalWindowEndAt: String? = nil,
        locked: Bool = false
    ) {
        self.checkpointId = checkpointId
        self.state = state
        self.kicker = kicker
        self.title = title
        self.clockArrivalAt = clockArrivalAt
        self.cutoffAt = cutoffAt
        self.cutoffStatus = cutoffStatus
        self.distanceToLabel = distanceToLabel
        self.isFinish = isFinish
        self.liveArrivalAt = liveArrivalAt
        self.arrivalWindowStartAt = arrivalWindowStartAt
        self.arrivalWindowEndAt = arrivalWindowEndAt
        self.locked = locked
    }
}

public enum RaceDayReadouts {
    /// Slack either side of the planned arrival that still counts as on track.
    public static let onTrackToleranceSeconds: Double = 600

    public static let noPingLabel = "NO PING YET"

    /// Readouts from the athlete's latest ping. A stale ping keeps its position but drops the
    /// on-track call, because the runner may have moved on since. A pre-start (test) ping puts the
    /// runner at the start and makes no on-track call: the race has not begun. `live` says where the
    /// finish is on a course with no finish waypoint (`LiveProjection.routeEndMeters`); its ETAs
    /// come in with `withLive`.
    public static func make(
        sheet: CrewScheduleSheet?,
        checkpoints: [AidStationCheckpoint],
        runner: RunnerProgress,
        now: Date,
        live: LiveProjection? = nil
    ) -> RaceDayReadout {
        let state = runner.state(now: now)
        var readout = make(
            sheet: sheet,
            checkpoints: checkpoints,
            progressMeters: runner.progressMeters(checkpoints: checkpoints),
            now: now,
            lastPingAt: runner.ping?.recordedAt,
            live: live
        )
        readout.pingState = state
        if state != .live || runner.ping?.preStart == true {
            readout.status = .unknown
            readout.statusLabel = ""
        }
        return readout
    }

    public static func make(
        sheet: CrewScheduleSheet?,
        checkpoints: [AidStationCheckpoint],
        progressMeters: Double,
        now: Date,
        lastPingAt: Date?,
        live: LiveProjection? = nil
    ) -> RaceDayReadout {
        let progress = progressMeters.isFinite ? max(0, progressMeters) : 0
        let total = max(totalMeters(checkpoints), live?.routeEndMeters ?? 0)
        // The server counts the finish from a little short of the route's end, and tracking stops
        // there: the race is complete wherever the last ping fell.
        let finishedAtRouteEnd = live?.routeEndMeters != nil && live?.finishCrossed == true
        let fraction = total > 0 ? (finishedAtRouteEnd ? 1 : min(1, progress / total)) : 0
        let start = sheet.flatMap { ScheduleFormat.parseISO8601($0.raceStartAt) }
        let elapsed = start.map { now.timeIntervalSince($0) }.flatMap { $0 > 0 ? $0 : nil }
        let status = status(sheet: sheet, checkpoints: checkpoints, progressMeters: progress, now: now, live: live)
        let totalMiles = total / metersPerMile
        let currentMiles = progress / metersPerMile
        // Progress is as of the ping, so pace divides by the time the ping was taken, not now.
        let paceElapsed = lastPingAt.flatMap { at in start.map { at.timeIntervalSince($0) } } ?? elapsed
        let pingAge = lastPingAt.map { lastPingLabel(at: $0, now: now) }
        return RaceDayReadout(
            status: status.status,
            statusLabel: status.label,
            progressFraction: fraction,
            progressLabel: total > 0 ? "MILE \(Int(currentMiles.rounded(.down))) / \(Int(totalMiles.rounded()))" : "—",
            percentLabel: total > 0 ? "\(Int((fraction * 100).rounded()))%" : "—",
            totalMilesLabel: total > 0 ? PortableFormat.oneDecimal(totalMiles) : "—",
            currentMileLabel: PortableFormat.oneDecimal(currentMiles),
            elapsedLabel: elapsed.map(ScheduleFormat.formatDurationSeconds) ?? "—",
            averagePaceLabel: averagePaceLabel(elapsedSeconds: paceElapsed, progressMeters: progress),
            lastPingLabel: pingAge,
            pingState: lastPingAt == nil ? .none : .live,
            pingLabel: pingAge.map { "LAST PING: \($0)" } ?? noPingLabel
        )
    }

    /// Pace timeline: passed stops are done, the next stop is current, later stops are projected.
    ///
    /// `showLocked`: an unpaid race's sheet lists only the start and the finish and names every
    /// checkpoint between them in `locked`. Those come back as rows too, in course order, marked
    /// `locked` and with no times. Off, the timeline lists only the sheet's stops.
    public static func timeline(
        sheet: CrewScheduleSheet?,
        checkpoints: [AidStationCheckpoint],
        progressMeters: Double,
        live: LiveProjection? = nil,
        showLocked: Bool = false
    ) -> [CheckpointTimelineRow] {
        let progress = progressMeters.isFinite ? max(0, progressMeters) : 0
        let byID = Dictionary(uniqueKeysWithValues: checkpoints.map { ($0.id, $0) })
        let stops = sheet?.stops ?? []
        let lockedIDs = showLocked ? (sheet?.locked?.checkpointIds ?? []) : []
        var ids = stops.isEmpty ? checkpoints.map(\.id) : stops.map(\.checkpointId)
        if !lockedIDs.isEmpty {
            ids = withLocked(ids, locked: lockedIDs, course: checkpoints)
        }
        let lockedSet = Set(lockedIDs)
        let stopByID = Dictionary(stops.map { ($0.checkpointId, $0) }, uniquingKeysWith: { first, _ in first })
        var currentAssigned = false
        return ids.enumerated().map { offset, id in
            let checkpoint = byID[id]
            let stop = stopByID[id]
            let atRouteEnd = checkpoint == nil && offset == ids.count - 1 && live?.routeEndMeters != nil
            let distance = atRouteEnd
                ? live?.routeEndMeters
                : checkpoint?.distanceMetersFromStart.flatMap { $0.isFinite ? $0 : nil }
            let state: CheckpointState
            if atRouteEnd && live?.finishCrossed == true {
                // The server's word: it counts the finish from a little short of the route's end.
                state = .done
            } else if progress > 5, let distance, distance <= progress + 5 {
                state = .done
            } else if currentAssigned == false {
                state = .current
                currentAssigned = true
            } else {
                state = .projected
            }
            let miles = distance.map { " — \(PortableFormat.oneDecimal($0 / metersPerMile)) MI" } ?? ""
            let label = offset == 0 && (distance ?? 0) <= 5 ? "CP\(offset + 1) — START" : "CP\(offset + 1)\(miles)"
            let locked = lockedSet.contains(id) && stop == nil
            return CheckpointTimelineRow(
                checkpointId: id,
                state: state,
                kicker: label,
                title: ScheduleFormat.checkpointDisplayTitle(id: id, title: checkpoint?.title),
                clockArrivalAt: stop?.clockArrivalAt,
                cutoffAt: cutoffAt(stop),
                cutoffStatus: stop?.cutoffStatus,
                distanceToLabel: ScheduleFormat.milesRemaining(progressMeters: progress, checkpointDistanceMeters: distance).uppercased(),
                isFinish: offset == ids.count - 1 && ids.count > 1,
                liveArrivalAt: state == .done || locked ? nil : live?.arrivals[id].map(iso8601),
                arrivalWindowStartAt: state == .done || locked ? nil : live?.arrivalWindows[id].map { iso8601($0.lowerBound) },
                arrivalWindowEndAt: state == .done || locked ? nil : live?.arrivalWindows[id].map { iso8601($0.upperBound) },
                locked: locked
            )
        }
    }

    /// The sheet's stops plus the locked checkpoints, in course order (by distance when every
    /// checkpoint has one, else as listed, as the server orders them). Without the course, the
    /// locked ones go after the first stop: the server locks everything between start and finish.
    private static func withLocked(_ ids: [String], locked: [String], course: [AidStationCheckpoint]) -> [String] {
        let wanted = Set(ids).union(locked)
        let known = Set(course.map(\.id))
        guard wanted.isSubset(of: known) else {
            var merged = Array(ids.prefix(1))
            for id in locked + ids.dropFirst() where !merged.contains(id) {
                merged.append(id)
            }
            return merged
        }
        let measured = course.allSatisfy { $0.distanceMetersFromStart?.isFinite == true }
        let ordered = measured
            ? course.enumerated().sorted {
                let a = $0.element.distanceMetersFromStart ?? 0, b = $1.element.distanceMetersFromStart ?? 0
                return a == b ? $0.offset < $1.offset : a < b
            }.map(\.element)
            : course
        var merged: [String] = []
        for checkpoint in ordered where wanted.contains(checkpoint.id) && !merged.contains(checkpoint.id) {
            merged.append(checkpoint.id)
        }
        return merged
    }

    /// Adds the server's live finish ETA (and window, when sent) to a readout.
    public static func withLive(_ readout: RaceDayReadout, live: LiveProjection?) -> RaceDayReadout {
        var next = readout
        next.finishEtaAt = live?.finishEtaAt.map(iso8601)
        next.finishWindowStartAt = live?.finishWindow.map { iso8601($0.lowerBound) }
        next.finishWindowEndAt = live?.finishWindow.map { iso8601($0.upperBound) }
        next.liveEtaStale = live?.degraded ?? false
        return next
    }

    /// ISO 8601 UTC with milliseconds, the format every client-core time field uses.
    public static func iso8601(_ date: Date) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        return formatter.string(from: date)
    }

    public static func elevationLabel(meters: Double?) -> String? {
        guard let meters, meters.isFinite else { return nil }
        return "+\(Int((meters * 3.28084).rounded())) FT"
    }

    public static func averagePaceLabel(elapsedSeconds: Double?, progressMeters: Double) -> String {
        guard let elapsedSeconds, elapsedSeconds > 0, progressMeters > 100 else { return "—" }
        let perMile = Int((elapsedSeconds / (progressMeters / metersPerMile)).rounded())
        guard perMile > 0, perMile < 24 * 3600 else { return "—" }
        return "\(perMile / 60)'\(PortableFormat.zeroPadded(perMile % 60, width: 2))\" / MI"
    }

    public static func lastPingLabel(at date: Date, now: Date) -> String {
        let seconds = max(0, now.timeIntervalSince(date))
        if seconds < 60 { return "JUST NOW" }
        let minutes = Int(seconds / 60)
        if minutes < 60 { return "\(minutes) MIN AGO" }
        return "\(minutes / 60)H \(minutes % 60)M AGO"
    }

    static let metersPerMile = 1609.344

    private static func totalMeters(_ checkpoints: [AidStationCheckpoint]) -> Double {
        checkpoints.compactMap(\.distanceMetersFromStart).filter(\.isFinite).max() ?? 0
    }

    private static func cutoffAt(_ stop: ScheduleStop?) -> String? {
        guard let stop, let margin = stop.cutoffMarginSeconds, margin.isFinite,
              let arrival = ScheduleFormat.parseISO8601(stop.clockArrivalAt) else {
            return nil
        }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        return formatter.string(from: arrival.addingTimeInterval(margin))
    }

    /// Compares now against the planned arrival at the last passed and the next checkpoint.
    private static func status(
        sheet: CrewScheduleSheet?,
        checkpoints: [AidStationCheckpoint],
        progressMeters: Double,
        now: Date,
        live: LiveProjection?
    ) -> (status: TrackStatus, label: String) {
        guard let sheet, sheet.stops.isEmpty == false else { return (.unknown, "") }
        var distances = Dictionary(checkpoints.compactMap { checkpoint -> (String, Double)? in
            guard let distance = checkpoint.distanceMetersFromStart, distance.isFinite else { return nil }
            return (checkpoint.id, distance)
        }, uniquingKeysWith: { first, _ in first })
        // The schedule's finish row at the route's end names no checkpoint. Once the server says the
        // runner finished, it is behind them wherever the last ping fell.
        if let end = live?.routeEndMeters, let last = sheet.stops.last,
           !checkpoints.contains(where: { $0.id == last.checkpointId }) {
            distances[last.checkpointId] = live?.finishCrossed == true ? min(end, progressMeters) : end
        }
        let timed = sheet.stops.compactMap { stop -> (distance: Double, arrival: Date)? in
            guard let distance = distances[stop.checkpointId],
                  let arrival = ScheduleFormat.parseISO8601(stop.clockArrivalAt) else { return nil }
            return (distance, arrival)
        }
        guard timed.isEmpty == false else { return (.unknown, "") }
        if let next = timed.first(where: { $0.distance > progressMeters + 5 }) {
            let late = now.timeIntervalSince(next.arrival)
            if late > onTrackToleranceSeconds {
                return (.behind, "BEHIND \(minutesLabel(late))")
            }
        }
        if let passed = timed.last(where: { $0.distance <= progressMeters + 5 && $0.distance > 5 }) {
            let early = passed.arrival.timeIntervalSince(now)
            if early > onTrackToleranceSeconds {
                return (.ahead, "AHEAD \(minutesLabel(early))")
            }
        }
        return (.onTrack, "ON TRACK")
    }

    private static func minutesLabel(_ seconds: Double) -> String {
        let minutes = max(1, Int((seconds / 60).rounded()))
        if minutes >= 60 {
            let rest = minutes % 60
            return rest > 0 ? "\(minutes / 60)H \(rest)M" : "\(minutes / 60)H"
        }
        return "\(minutes)M"
    }
}
