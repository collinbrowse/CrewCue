import Foundation

public struct StoredOperation: Codable, Equatable, Sendable, Identifiable {
    public var id: String
    public var type: String
    public var status: String
    public var conflictKey: String
    public var roomId: String
    public var payloadJSON: String
    public var idempotencyKey: String
    public var clientMessageId: String
    public var recordedAt: String?
    public var role: String

    public init(
        id: String,
        type: String,
        status: String = "pending",
        conflictKey: String,
        roomId: String,
        payloadJSON: String,
        idempotencyKey: String,
        clientMessageId: String,
        recordedAt: String? = nil,
        role: String
    ) {
        self.id = id
        self.type = type
        self.status = status
        self.conflictKey = conflictKey
        self.roomId = roomId
        self.payloadJSON = payloadJSON
        self.idempotencyKey = idempotencyKey
        self.clientMessageId = clientMessageId
        self.recordedAt = recordedAt
        self.role = role
    }
}

public enum CheckInEnqueue: Equatable, Sendable {
    case queued(StoredOperation)
    case rejected(String)
}

public enum PingEnqueue: Equatable, Sendable {
    case queued(StoredOperation)
    case rejected(String)
}

public struct FlushReport: Equatable, Sendable {
    public var accepted: [String]
    public var dropped: [String]
    public var rejected: [String]
    public var pending: [String]
    /// The server answered 401. The flush stopped and left the rest queued for the session wipe.
    public var sessionExpired: Bool

    public init(
        accepted: [String] = [],
        dropped: [String] = [],
        rejected: [String] = [],
        pending: [String] = [],
        sessionExpired: Bool = false
    ) {
        self.accepted = accepted
        self.dropped = dropped
        self.rejected = rejected
        self.pending = pending
        self.sessionExpired = sessionExpired
    }
}

public enum OutboxStoreError: Error, Equatable, Sendable {
    /// The store was wiped (sign-out or session expiry). A stale reference can't write again.
    case closed
}

/// File-backed outbox, one actor per file per process (`shared`).
///
/// Every mutation re-reads the file inside the actor and writes back only the rows it owns,
/// so no writer saves a list it read earlier. "In flight" is memory-only: a relaunch finds
/// those rows still pending and sends them again with the same ids and idempotency keys.
public actor OutboxStore: UserDataStore {
    public let userId: String
    public nonisolated let fileURL: URL
    /// Shared with course import so a queued GPX upload and a newer import cannot overlap.
    /// Starts from the tickets of the uploads still queued in the file: the gate's count lives in
    /// memory, and a relaunch that began again at 0 would hold every queued upload as superseded,
    /// then let it replace the first newer import once the count caught up with its ticket.
    public nonisolated let courseUploads: CourseUploadGate
    private nonisolated let file: OutboxFile
    private var inFlight: Set<String> = []
    /// Course uploads the server throttled (429). The server counts unpaid course saves per user
    /// across all their races, and this store is one user's, so one backoff holds every queued
    /// upload, whatever its room: none is sent again before `until`. Memory only, like
    /// `inFlight`: a relaunch tries once more.
    private var courseUploadBackoff: (until: Date, failures: Int)?
    /// `maxPendingPingsPerRoom`, smaller in tests.
    private let pendingPingCap: Int

    /// The process-wide store for `directory`. Two callers on the same file always share one
    /// actor, so their mutations queue behind each other instead of racing on disk.
    public static func shared(userId: String, directory: URL) throws -> OutboxStore {
        try SharedOutboxStores.instance.store(userId: userId, directory: directory)
    }

    /// Closes and deletes every shared store under `directory`. Used before a user directory is removed.
    static func wipeShared(inside directory: URL) throws {
        for store in SharedOutboxStores.instance.remove(inside: directory) {
            try store.wipe()
        }
    }

    /// Simulates a relaunch for one directory: the next `shared` call opens a fresh actor with no
    /// memory of in-flight sends. The file is untouched.
    static func forgetSharedStoreForTesting(directory: URL) {
        _ = SharedOutboxStores.instance.remove(inside: directory)
    }

    init(userId: String, directory: URL, pendingPingCap: Int = OutboxStore.maxPendingPingsPerRoom) throws {
        self.userId = userId
        self.pendingPingCap = pendingPingCap
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let fileURL = directory.appendingPathComponent("outbox.json")
        let file = OutboxFile(
            outbox: fileURL,
            watermarks: directory.appendingPathComponent("ping-watermarks.json")
        )
        try file.reclaimSending()
        self.fileURL = fileURL
        self.file = file
        self.courseUploads = CourseUploadGate(generations: Self.queuedCourseUploadTickets(try file.read()))
    }

    /// The newest ticket among each room's queued course uploads.
    nonisolated static func queuedCourseUploadTickets(_ operations: [StoredOperation]) -> [String: Int] {
        var tickets: [String: Int] = [:]
        for operation in operations where operation.type == "gpx" && operation.status == "pending" {
            guard let ticket = courseUploadTicket(in: operation.payloadJSON) else { continue }
            tickets[operation.roomId] = max(tickets[operation.roomId] ?? 0, ticket)
        }
        return tickets
    }

    /// Deletes the queue and closes this store. Later writes through any reference throw `closed`.
    public nonisolated func wipe() throws {
        try file.close()
        SharedOutboxStores.instance.forget(self)
    }

    public func operations() throws -> [StoredOperation] {
        try load()
    }

    /// Room list mutations (chat) re-read the file inside the actor before writing. The body is
    /// synchronous, so nothing else can run between the read and the write.
    public func mutate(roomId: String, type: String = "chat", _ body: (inout [StoredOperation]) -> Void) throws {
        var all = try load()
        var mine = all.filter { $0.roomId == roomId && $0.type == type }
        body(&mine)
        all.removeAll { $0.roomId == roomId && $0.type == type }
        all.append(contentsOf: mine)
        try save(all)
    }

    /// Queues a chat message under its stable client message id. Re-queueing the same id replaces it.
    /// The flush posts it to `/chat/rooms/:roomId/messages`; the server stores one copy per id.
    public func enqueueChat(
        roomId: String,
        text: String,
        clientMessageId: String,
        role: String,
        photoKey: String? = nil
    ) throws -> StoredOperation {
        var fields = ["text": text, "clientMessageId": clientMessageId]
        if let photoKey, !photoKey.isEmpty { fields["photoKey"] = photoKey }
        let payload = try Self.json(fields)
        let operation = StoredOperation(
            id: clientMessageId,
            type: "chat",
            conflictKey: "chat:\(clientMessageId)",
            roomId: roomId,
            payloadJSON: payload,
            idempotencyKey: IdempotencyKey.hashPayload(payload),
            clientMessageId: clientMessageId,
            role: role
        )
        try mutate(roomId: roomId, type: "chat") { operations in
            if let index = operations.firstIndex(where: { $0.clientMessageId == clientMessageId }) {
                operations[index] = operation
            } else {
                operations.append(operation)
            }
        }
        return operation
    }

    /// Most location samples one room keeps while offline (a 3-minute interval covers 100 hours).
    /// Past this, the oldest pending samples go first: the newest position matters most to crew.
    public static let maxPendingPingsPerRoom = 2000

    /// Athlete sessions only. `recordedAt` must be after every ping this store ever queued for the
    /// room, not just the ones still pending, so a flush can't reopen an older timestamp. Every
    /// sample is its own row (the whole offline path is the backlog), sent as one batch by `flush`.
    public func enqueuePing(
        roomId: String,
        role: String,
        latitude: Double,
        longitude: Double,
        recordedAt: String,
        horizontalAccuracyMeters: Double? = nil
    ) throws -> PingEnqueue {
        guard PingPolicy.mayUpload(role: role) else {
            return .rejected("Only the athlete uploads location.")
        }
        guard let next = ScheduleFormat.parseISO8601(recordedAt) else {
            return .rejected("Couldn't read recordedAt.")
        }
        var all = try load()
        var watermarks = try file.readWatermarks()
        let pending = all.compactMap { op -> Date? in
            guard op.roomId == roomId, op.type == "ping", let recorded = op.recordedAt else { return nil }
            return ScheduleFormat.parseISO8601(recorded)
        }
        let queuedBefore = watermarks[roomId].flatMap(ScheduleFormat.parseISO8601)
        if let latest = (pending + [queuedBefore].compactMap { $0 }).max(), next <= latest {
            return .rejected("recordedAt must increase.")
        }
        var object: [String: Any] = [
            "latitude": latitude,
            "longitude": longitude,
            "recordedAt": recordedAt
        ]
        if let horizontalAccuracyMeters {
            object["horizontalAccuracyMeters"] = horizontalAccuracyMeters
        }
        let json = try Self.json(object)
        let operation = StoredOperation(
            id: "ping-\(recordedAt)",
            type: "ping",
            conflictKey: "ping:\(roomId)",
            roomId: roomId,
            payloadJSON: json,
            idempotencyKey: IdempotencyKey.hashPayload(json),
            clientMessageId: "ping-\(roomId)-\(recordedAt)",
            recordedAt: recordedAt,
            role: role
        )
        all.append(operation)
        let roomPending = all.indices.filter {
            all[$0].roomId == roomId && all[$0].type == "ping" && all[$0].status == "pending" && !inFlight.contains(all[$0].id)
        }
        if roomPending.count > pendingPingCap {
            // Rows are appended in recordedAt order, so the first ones are the oldest.
            let drop = Set(roomPending.prefix(roomPending.count - pendingPingCap))
            all = all.enumerated().filter { !drop.contains($0.offset) }.map(\.element)
        }
        try save(all)
        watermarks[roomId] = recordedAt
        try file.writeWatermarks(watermarks)
        return .queued(operation)
    }

    public func enqueueCheckIn(
        roomId: String,
        checkpointId: String,
        arrivalAt: String,
        departureAt: String,
        role: String
    ) throws -> CheckInEnqueue {
        switch CheckIn.validate(arrivalAt: arrivalAt, departureAt: departureAt) {
        case .invalid(let message):
            return .rejected(message)
        case .ok(let arrival, let departure):
            let payload = #"{"arrivalAt":"\#(arrival)","departureAt":"\#(departure)","checkpointId":"\#(checkpointId)"}"#
            let clientMessageId = "check-in-\(roomId)-\(checkpointId)-\(arrival)"
            let operation = StoredOperation(
                id: clientMessageId,
                type: "check-in",
                conflictKey: "check-in:\(roomId):\(checkpointId):\(clientMessageId)",
                roomId: roomId,
                payloadJSON: payload,
                idempotencyKey: IdempotencyKey.hashPayload(payload),
                clientMessageId: clientMessageId,
                role: role
            )
            var all = try load()
            all.append(operation)
            try save(all)
            return .queued(operation)
        }
    }

    /// `apnsEnvironment` is "development" for iOS debug builds, "production" otherwise; nil off iOS.
    public func enqueuePush(
        deviceId: String,
        platform: String,
        token: String,
        role: String,
        apnsEnvironment: String? = nil
    ) throws -> StoredOperation {
        var fields = ["deviceId": deviceId, "platform": platform, "token": token]
        if let apnsEnvironment, !apnsEnvironment.isEmpty { fields["apnsEnvironment"] = apnsEnvironment }
        let payload = try Self.json(fields)
        let operation = StoredOperation(
            id: "push-\(deviceId)",
            type: "push",
            conflictKey: "push:\(deviceId)",
            roomId: "",
            payloadJSON: payload,
            idempotencyKey: IdempotencyKey.hashPayload(payload),
            clientMessageId: "push-\(deviceId)",
            role: role
        )
        var all = try load()
        if let index = all.firstIndex(where: { $0.conflictKey == operation.conflictKey && $0.status == "pending" }) {
            all[index] = operation
        } else {
            all.append(operation)
        }
        try save(all)
        return operation
    }

    public func enqueueGpx(roomId: String, fileName: String, gpxXml: String, raceStartAt: String, plannedPaceSecondsPerKm: Double, role: String) async throws -> StoredOperation {
        let ticket = await courseUploads.bump(roomId: roomId)
        let payload: [String: Any] = [
            "fileName": fileName,
            "gpxXml": gpxXml,
            "raceStartAt": raceStartAt,
            "plannedPaceSecondsPerKm": plannedPaceSecondsPerKm,
            "courseUploadTicket": ticket
        ]
        do {
            let data = try JSONSerialization.data(withJSONObject: payload)
            let json = String(decoding: data, as: UTF8.self)
            let operation = StoredOperation(
                id: "gpx-\(roomId)-\(fileName)",
                type: "gpx",
                conflictKey: "gpx:\(roomId)",
                roomId: roomId,
                payloadJSON: json,
                idempotencyKey: IdempotencyKey.hashPayload(json),
                clientMessageId: "gpx-\(roomId)-\(fileName)",
                role: role
            )
            var all = try load()
            if let index = all.firstIndex(where: { $0.conflictKey == operation.conflictKey && $0.status == "pending" }) {
                all[index] = operation
            } else {
                all.append(operation)
            }
            try save(all)
            return operation
        } catch {
            await courseUploads.abandon(roomId: roomId, ticket: ticket)
            throw error
        }
    }

    /// Remember the clock and pace a queued GPX upload resolved, without changing its idempotency key.
    ///
    /// An empty `raceStartAt` is filled with the device clock at send time. Doing that again on
    /// retry builds a different PUT body for the same key, so the server answers 409 and the
    /// route file can be dropped before it is stored.
    public func rememberGpxAnchors(
        id: String,
        idempotencyKey: String,
        raceStartAt: String,
        plannedPaceSecondsPerKm: Double
    ) throws {
        var all = try load()
        guard let index = all.firstIndex(where: { $0.id == id && $0.idempotencyKey == idempotencyKey }) else {
            return
        }
        guard let data = all[index].payloadJSON.data(using: .utf8),
              var object = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return
        }
        let storedStart = (object["raceStartAt"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let storedPace = (object["plannedPaceSecondsPerKm"] as? NSNumber)?.doubleValue ?? 0
        if storedStart == raceStartAt && storedPace == plannedPaceSecondsPerKm {
            return
        }
        object["raceStartAt"] = raceStartAt
        object["plannedPaceSecondsPerKm"] = plannedPaceSecondsPerKm
        all[index].payloadJSON = String(decoding: try JSONSerialization.data(withJSONObject: object), as: UTF8.self)
        try save(all)
    }

    /// Drop queued route files this successful import replaced. A newer ticket stays queued.
    public func removePendingGpx(roomId: String, beforeTicket: Int) throws {
        var all = try load()
        let original = all.count
        all.removeAll { operation in
            guard operation.roomId == roomId, operation.type == "gpx", operation.status == "pending" else {
                return false
            }
            guard let ticket = Self.courseUploadTicket(in: operation.payloadJSON) else {
                return true
            }
            return ticket < beforeTicket
        }
        if all.count != original {
            try save(all)
        }
    }

    public nonisolated static func courseUploadTicket(in payloadJSON: String) -> Int? {
        guard let data = payloadJSON.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return nil
        }
        if let number = object["courseUploadTicket"] as? Int {
            return number
        }
        if let number = object["courseUploadTicket"] as? NSNumber {
            return number.intValue
        }
        return nil
    }

    /// Most samples per batch request (the server's limit).
    public static let maxPingsPerBatch = 500

    /// Sends the pending snapshot. Each result is merged into the file as it is now: only the exact
    /// version that was sent (same id and idempotency key) is removed or marked, so anything queued
    /// or replaced during the send survives. Chat goes out in the order it was queued.
    ///
    /// With `pingBatch`, a room's pending pings go out oldest first in batches of up to
    /// `maxPingsPerBatch`, and each sample settles from its own result. The closure returns one
    /// resolution per sample, in order; a whole-request failure repeats the same one for all.
    ///
    /// A queued course upload the server answered 429 waits out
    /// `OutboxPolicy.courseUploadBackoffSeconds` (counted from `now`) and stays pending meanwhile,
    /// so frequent flushes (chat, tracking) don't resend it into the limit. The limit is the
    /// user's, so every other race's queued course upload waits too, from the same flush on.
    public func flush(
        _ sender: @Sendable (StoredOperation) async -> OutboxFailureResolution,
        pingBatch: (@Sendable (_ roomId: String, _ pings: [StoredOperation]) async -> [OutboxFailureResolution])? = nil,
        now: Date = Date()
    ) async throws -> FlushReport {
        var report = FlushReport()
        let all = try load()
        let backingOff = Set(all.filter { operation in
            operation.type == "gpx" && operation.status == "pending" && !inFlight.contains(operation.id)
                && courseUploadsBackingOff(now)
        }.map(\.id))
        report.pending.append(contentsOf: all.filter { backingOff.contains($0.id) }.map(\.id))
        // The server drops any sample at or before the room's last accepted one. While another
        // flush is still sending a room's older samples, a newer one sent here could land first
        // and turn that whole backlog stale, so it waits for the next flush.
        let busyPingRooms = Set(all.filter { $0.type == "ping" && inFlight.contains($0.id) }.map(\.roomId))
        let waiting = all.filter {
            $0.status == "pending" && !inFlight.contains($0.id) && $0.type == "ping" && busyPingRooms.contains($0.roomId)
        }
        report.pending.append(contentsOf: waiting.map(\.id))
        let pending = all.filter {
            $0.status == "pending" && !inFlight.contains($0.id) && !backingOff.contains($0.id)
                && !($0.type == "ping" && busyPingRooms.contains($0.roomId))
        }
        let snapshot = pending
        let ids = Set(snapshot.map(\.id))
        inFlight.formUnion(ids)
        defer { inFlight.subtract(ids) }
        do {
            if let pingBatch {
                // A room whose older batch did not settle sends no newer batch this flush: the
                // server would accept the newer samples and then drop the older ones as stale.
                var heldRooms: Set<String> = []
                for (roomId, pings) in Self.pingBatches(snapshot) {
                    if heldRooms.contains(roomId) {
                        report.pending.append(contentsOf: pings.map(\.id))
                        continue
                    }
                    var mayUpload: [StoredOperation] = []
                    for operation in pings {
                        if PingPolicy.mayUpload(role: operation.role) {
                            mayUpload.append(operation)
                        } else {
                            let resolution = OutboxFailureResolution(status: "dropped", retryable: false, feedback: "Only the athlete uploads location.")
                            try settle(operation, resolution, into: &report)
                        }
                    }
                    guard !mayUpload.isEmpty else { continue }
                    let resolutions = await pingBatch(roomId, mayUpload)
                    if resolutions.contains(where: { $0.status == "expired" }) {
                        report.sessionExpired = true
                        return report
                    }
                    for (operation, resolution) in zip(mayUpload, resolutions) {
                        try settle(operation, resolution, into: &report)
                    }
                    // A short answer leaves the rest pending for the next flush.
                    report.pending.append(contentsOf: mayUpload.dropFirst(resolutions.count).map(\.id))
                    let settled: Set<String> = ["accepted", "dropped", "rejected", "conflict"]
                    if resolutions.count < mayUpload.count || resolutions.contains(where: { !settled.contains($0.status) }) {
                        heldRooms.insert(roomId)
                    }
                }
            }
            for operation in snapshot where pingBatch == nil || operation.type != "ping" {
                if operation.type == "gpx", courseUploadsBackingOff(now) {
                    // Another race's upload was just throttled: this one would count against the same limit.
                    report.pending.append(operation.id)
                    continue
                }
                let resolution: OutboxFailureResolution
                if operation.type == "ping" && !PingPolicy.mayUpload(role: operation.role) {
                    resolution = OutboxFailureResolution(status: "dropped", retryable: false, feedback: "Only the athlete uploads location.")
                } else {
                    resolution = await sender(operation)
                }
                if resolution.status == "expired" {
                    report.sessionExpired = true
                    break
                }
                if operation.type == "gpx" {
                    noteCourseUpload(resolution, now: now)
                }
                try settle(operation, resolution, into: &report)
            }
        } catch OutboxStoreError.closed {
            return report
        }
        return report
    }

    private func courseUploadsBackingOff(_ now: Date) -> Bool {
        courseUploadBackoff.map { now < $0.until } ?? false
    }

    /// A 429 starts or lengthens the user's course upload backoff; any other answer ends it.
    private func noteCourseUpload(_ resolution: OutboxFailureResolution, now: Date) {
        guard resolution.throttled else {
            courseUploadBackoff = nil
            return
        }
        let failures = (courseUploadBackoff?.failures ?? 0) + 1
        courseUploadBackoff = (now.addingTimeInterval(OutboxPolicy.courseUploadBackoffSeconds(failures: failures)), failures)
    }

    private func settle(_ operation: StoredOperation, _ resolution: OutboxFailureResolution, into report: inout FlushReport) throws {
        var current = try load()
        guard let index = current.firstIndex(where: {
            $0.id == operation.id && $0.idempotencyKey == operation.idempotencyKey
        }) else {
            // Replaced or removed while it was in flight. The newer version stays queued.
            switch resolution.status {
            case "accepted": report.accepted.append(operation.id)
            case "dropped": report.dropped.append(operation.id)
            default: break
            }
            return
        }
        switch resolution.status {
        case "accepted":
            let superseded = Self.olderCheckIns(before: index, in: current)
            for older in superseded.reversed() {
                if let reported = report.pending.firstIndex(of: current[older].id) {
                    report.pending.remove(at: reported)
                }
                current.remove(at: older)
            }
            current.remove(at: index - superseded.count)
            report.accepted.append(operation.id)
        case "dropped":
            current.remove(at: index)
            report.dropped.append(operation.id)
        case "rejected", "conflict":
            current[index].status = resolution.status
            report.rejected.append(operation.id)
        default:
            report.pending.append(operation.id)
            return
        }
        try save(current)
    }

    /// Pending check-ins queued before the one at `index` for the same aid station. The server keeps
    /// the last one it receives, so once a newer check-in lands, resending an older one that failed
    /// would replace it.
    private nonisolated static func olderCheckIns(before index: Int, in operations: [StoredOperation]) -> [Int] {
        let newer = operations[index]
        guard newer.type == "check-in", let checkpoint = checkpointId(in: newer.payloadJSON) else { return [] }
        return operations[..<index].indices.filter {
            let older = operations[$0]
            return older.type == "check-in" && older.status == "pending" && older.roomId == newer.roomId
                && checkpointId(in: older.payloadJSON) == checkpoint
        }
    }

    /// Pending pings grouped by room, oldest first, split into server-sized batches.
    nonisolated static func pingBatches(_ operations: [StoredOperation]) -> [(roomId: String, pings: [StoredOperation])] {
        var rooms: [String] = []
        var byRoom: [String: [StoredOperation]] = [:]
        for operation in operations where operation.type == "ping" {
            if byRoom[operation.roomId] == nil {
                rooms.append(operation.roomId)
            }
            byRoom[operation.roomId, default: []].append(operation)
        }
        var batches: [(roomId: String, pings: [StoredOperation])] = []
        for roomId in rooms {
            // Compare instants, not strings: "…:00Z" and "…:00.000Z" sort wrong as text.
            let time = { (op: StoredOperation) in op.recordedAt.flatMap(ScheduleFormat.parseISO8601) ?? .distantPast }
            let sorted = byRoom[roomId, default: []].sorted { time($0) < time($1) }
            var start = 0
            while start < sorted.count {
                let end = min(sorted.count, start + maxPingsPerBatch)
                batches.append((roomId, Array(sorted[start..<end])))
                start = end
            }
        }
        return batches
    }

    public func complete(id: String) throws {
        inFlight.remove(id)
        var all = try load()
        all.removeAll { $0.id == id }
        try save(all)
    }

    public nonisolated func path(for operation: StoredOperation) -> String? {
        switch operation.type {
        case "ping":
            return "/race-rooms/\(operation.roomId)/pings"
        case "check-in":
            guard let checkpoint = Self.checkpointId(in: operation.payloadJSON) else { return nil }
            return "/race-rooms/\(operation.roomId)/checkpoints/\(checkpoint)/manual-stop"
        case "push":
            return "/chat/push/tokens"
        case "chat":
            return "/chat/rooms/\(operation.roomId)/messages"
        default:
            return nil
        }
    }

    private nonisolated static func checkpointId(in payload: String) -> String? {
        guard let data = payload.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let id = object["checkpointId"] as? String else {
            return nil
        }
        return id
    }

    private func load() throws -> [StoredOperation] {
        try file.read()
    }

    private func save(_ operations: [StoredOperation]) throws {
        try file.write(operations)
    }

    nonisolated static func json(_ object: [String: Any]) throws -> String {
        String(decoding: try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]), as: UTF8.self)
    }

    fileprivate nonisolated static func encodeOperations(_ operations: [StoredOperation]) throws -> Data {
        let objects: [[String: Any]] = operations.map { operation in
            var object: [String: Any] = [
                "clientMessageId": operation.clientMessageId,
                "conflictKey": operation.conflictKey,
                "id": operation.id,
                "idempotencyKey": operation.idempotencyKey,
                "payloadJSON": operation.payloadJSON,
                "role": operation.role,
                "roomId": operation.roomId,
                "status": operation.status,
                "type": operation.type
            ]
            if let recordedAt = operation.recordedAt {
                object["recordedAt"] = recordedAt
            }
            return object
        }
        return try JSONSerialization.data(withJSONObject: objects)
    }

    fileprivate nonisolated static func decodeOperations(_ data: Data) throws -> [StoredOperation] {
        if data.isEmpty { return [] }
        let raw = try JSONSerialization.jsonObject(with: data)
        guard let rows = raw as? [Any] else {
            throw DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "Couldn't read the outbox."))
        }
        return try rows.map { row in
            guard let object = dictionary(row), let operation = operation(from: object) else {
                throw DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "Couldn't read the outbox."))
            }
            return operation
        }
    }

    private nonisolated static func dictionary(_ row: Any) -> [String: Any]? {
        if let object = row as? [String: Any] {
            return object
        }
        guard let dictionary = row as? NSDictionary else { return nil }
        var object: [String: Any] = [:]
        for (key, value) in dictionary {
            guard let key = key as? String else { continue }
            object[key] = value
        }
        return object
    }

    private nonisolated static func operation(from object: [String: Any]) -> StoredOperation? {
        guard let id = object["id"] as? String,
              let type = object["type"] as? String,
              let status = object["status"] as? String,
              let conflictKey = object["conflictKey"] as? String,
              let roomId = object["roomId"] as? String,
              let payloadJSON = object["payloadJSON"] as? String,
              let idempotencyKey = object["idempotencyKey"] as? String,
              let clientMessageId = object["clientMessageId"] as? String,
              let role = object["role"] as? String else {
            return nil
        }
        return StoredOperation(
            id: id,
            type: type,
            status: status,
            conflictKey: conflictKey,
            roomId: roomId,
            payloadJSON: payloadJSON,
            idempotencyKey: idempotencyKey,
            clientMessageId: clientMessageId,
            recordedAt: object["recordedAt"] as? String,
            role: role
        )
    }
}

public enum PingPolicy {
    /// Race progress comes from the runner's phone. No other session uploads location.
    public static func mayUpload(role: String) -> Bool {
        role == "athlete"
    }
}

/// The outbox and ping-watermark files behind one lock. Closing deletes both and refuses
/// every later read-modify-write, so a wipe can't be undone by a writer that was mid-flight.
private final class OutboxFile: @unchecked Sendable {
    private let lock = NSLock()
    private let outbox: URL
    private let watermarks: URL
    private var closed = false

    init(outbox: URL, watermarks: URL) {
        self.outbox = outbox
        self.watermarks = watermarks
    }

    func read() throws -> [StoredOperation] {
        try locked {
            guard FileManager.default.fileExists(atPath: outbox.path) else { return [] }
            return try OutboxStore.decodeOperations(Data(contentsOf: outbox))
        }
    }

    func write(_ operations: [StoredOperation]) throws {
        try locked {
            // Hand-built JSON. JSONEncoder's synthesized StoredOperation witness segfaults on Android.
            try OutboxStore.encodeOperations(operations).write(to: outbox, options: .atomic)
        }
    }

    func readWatermarks() throws -> [String: String] {
        try locked {
            guard FileManager.default.fileExists(atPath: watermarks.path) else { return [:] }
            let data = try Data(contentsOf: watermarks)
            guard !data.isEmpty else { return [:] }
            return (try JSONSerialization.jsonObject(with: data) as? [String: String]) ?? [:]
        }
    }

    func writeWatermarks(_ values: [String: String]) throws {
        try locked {
            try JSONSerialization.data(withJSONObject: values, options: [.sortedKeys]).write(to: watermarks, options: .atomic)
        }
    }

    /// Builds before #538 persisted "sending". In flight is memory-only now, so those rows are pending again.
    func reclaimSending() throws {
        try locked {
            guard FileManager.default.fileExists(atPath: outbox.path) else { return }
            var all = try OutboxStore.decodeOperations(Data(contentsOf: outbox))
            var changed = false
            for index in all.indices where all[index].status == "sending" {
                all[index].status = "pending"
                changed = true
            }
            if changed {
                try OutboxStore.encodeOperations(all).write(to: outbox, options: .atomic)
            }
        }
    }

    func close() throws {
        lock.lock()
        defer { lock.unlock() }
        closed = true
        for url in [outbox, watermarks] where FileManager.default.fileExists(atPath: url.path) {
            try FileManager.default.removeItem(at: url)
        }
    }

    private func locked<T>(_ body: () throws -> T) throws -> T {
        lock.lock()
        defer { lock.unlock() }
        guard !closed else { throw OutboxStoreError.closed }
        return try body()
    }
}

/// One `OutboxStore` per outbox file in this process. The Android bridge opens a store on every
/// call; sharing the actor is what serializes those calls and their in-flight sets.
private final class SharedOutboxStores: @unchecked Sendable {
    static let instance = SharedOutboxStores()

    private let lock = NSLock()
    private var stores: [String: OutboxStore] = [:]

    func store(userId: String, directory: URL) throws -> OutboxStore {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let key = Self.key(directory.appendingPathComponent("outbox.json"))
        lock.lock()
        defer { lock.unlock() }
        if let existing = stores[key] {
            return existing
        }
        let created = try OutboxStore(userId: userId, directory: directory)
        stores[key] = created
        return created
    }

    func forget(_ store: OutboxStore) {
        let key = Self.key(store.fileURL)
        lock.lock()
        if stores[key] === store {
            stores[key] = nil
        }
        lock.unlock()
    }

    func remove(inside directory: URL) -> [OutboxStore] {
        let prefix = Self.key(directory).hasSuffix("/") ? Self.key(directory) : Self.key(directory) + "/"
        lock.lock()
        defer { lock.unlock() }
        let matches = stores.filter { $0.key.hasPrefix(prefix) }
        for key in matches.keys {
            stores[key] = nil
        }
        return Array(matches.values)
    }

    private static func key(_ url: URL) -> String {
        url.standardizedFileURL.resolvingSymlinksInPath().path
    }
}
