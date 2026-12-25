import Foundation

public struct JoinPreviewEnvelope: Codable, Sendable {
    public var preview: RaceRoomJoinPreview
}

public struct RoomEnvelope: Codable, Sendable {
    public var room: RaceRoom
    public var assignedRole: String?
}

public struct AttachEnvelope: Codable, Sendable {
    public var roomId: String
    public var pacingEstimateId: String
    public var estimate: PacingEstimate
}

public struct IncidentEnvelope: Codable, Sendable {
    public var incident: IncidentEvent
}

public struct IncidentListEnvelope: Codable, Sendable {
    public var incidents: [IncidentEvent]
}

public struct StravaStart: Codable, Sendable {
    public var authorizeUrl: String
    public var state: String
    public var redirectUri: String
}

public struct StravaConnection: Codable, Sendable {
    public var connected: Bool?
    public var athleteId: String?
}

public struct ChatPreference: Codable, Sendable {
    public var preference: String
    public var updatedAt: String?
}

enum TransportFailure {
    static func isOffline(_ error: Error) -> Bool {
        offlineCodes.contains(urlErrorCode(error) ?? 0)
    }

    /// `.unknown` (-1) is how Foundation on Android reports a host it could not connect to or
    /// resolve (airplane mode included); Apple platforms use the specific codes.
    private static let offlineCodes: Set<Int> = [
        URLError.notConnectedToInternet, .networkConnectionLost, .timedOut, .cannotFindHost,
        .cannotConnectToHost, .dnsLookupFailed, .dataNotAllowed, .internationalRoamingOff,
        .cannotLoadFromNetwork, .unknown
    ].reduce(into: []) { codes, code in codes.insert(code.rawValue) }

    /// Off Apple platforms an `NSError` in `NSURLErrorDomain` does not bridge to `URLError`,
    /// so the Android build reads the domain and code instead.
    private static func urlErrorCode(_ error: Error) -> Int? {
        if let urlError = error as? URLError { return urlError.code.rawValue }
        let nsError = error as NSError
        return nsError.domain == NSURLErrorDomain ? nsError.code : nil
    }
}

public struct ScheduleLoadResult: Sendable {
    public var sheet: CrewScheduleSheet
    public var offline: Bool

    public init(sheet: CrewScheduleSheet, offline: Bool) {
        self.sheet = sheet
        self.offline = offline
    }
}

public struct ScheduleCache {
    public static func file(directory: URL) -> URL {
        directory.appendingPathComponent("schedule.json")
    }

    public static func save(_ sheet: CrewScheduleSheet, directory: URL) throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try JSONEncoder().encode(sheet).write(to: file(directory: directory), options: .atomic)
    }

    public static func load(directory: URL) throws -> CrewScheduleSheet? {
        let url = file(directory: directory)
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        return try JSONDecoder().decode(CrewScheduleSheet.self, from: Data(contentsOf: url))
    }
}

public struct EstimateCache {
    public static func file(directory: URL) -> URL {
        directory.appendingPathComponent("estimate.json")
    }

    public static func save(_ estimate: PacingEstimate, directory: URL) throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try JSONEncoder().encode(estimate).write(to: file(directory: directory), options: .atomic)
    }

    public static func load(directory: URL) throws -> PacingEstimate? {
        let url = file(directory: directory)
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        return try JSONDecoder().decode(PacingEstimate.self, from: Data(contentsOf: url))
    }
}

public enum RaceDayAPI {
    public static func previewJoin(graph: ClientGraph, code: String) async throws -> RaceRoomJoinPreview {
        let envelope: JoinPreviewEnvelope = try await get(graph, "/race-rooms/join-preview/\(code)", token: false)
        return envelope.preview
    }

    public static func createRoom(
        graph: ClientGraph,
        name: String,
        athleteId: String,
        teamId: String,
        creatorName: String?
    ) async throws -> RaceRoom {
        var object: [String: Any] = [
            "name": name,
            "athleteId": athleteId,
            "teamId": teamId,
            "creatorRole": "athlete"
        ]
        if let creatorName {
            let trimmed = creatorName.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                object["creatorName"] = trimmed
            }
        }
        let data = try await sendJSON(graph, "/race-rooms", method: .post, object: object)
        return try JSONDecoder().decode(RaceRoom.self, from: data)
    }

    public static func join(graph: ClientGraph, code: String) async throws -> RoomEnvelope {
        try await send(graph, "/race-rooms/join-by-code", method: .post, body: #"{"roomCode":"\#(code)"}"#)
    }

    /// Every race room the user belongs to, newest server order kept.
    public static func myRaces(graph: ClientGraph, userId: String) async throws -> [RaceSummary] {
        try await myRaceRooms(graph: graph).map { RaceSummary(room: $0, userId: userId) }
    }

    /// `GET /race-rooms/mine` as the server sends it (role, entitlement and course per race).
    public static func myRaceRooms(graph: ClientGraph) async throws -> [RaceRoom] {
        let envelope: RaceListEnvelope = try await get(graph, "/race-rooms/mine")
        return envelope.rooms
    }

    public static func loadRoom(graph: ClientGraph, roomId: String) async throws -> RoomEnvelope {
        try await get(graph, "/race-rooms/\(roomId)")
    }

    /// `GET /race-rooms/:roomId` exactly as the server sent it, for `DemoRace.session(roomData:)`.
    /// Decoding to `RoomEnvelope` drops the map workspace the replay draws its course line from.
    public static func loadRoomData(graph: ClientGraph, roomId: String) async throws -> Data {
        try await sendData(graph, "/race-rooms/\(roomId)", method: .get, body: nil)
    }

    /// The signed-in athlete's activity history, used to decide whether the estimate needs a recompute.
    public static func activityHistory(graph: ClientGraph) async throws -> [ActivityHistoryRef] {
        let payload: ActivityHistoryList = try await get(graph, "/activity-history")
        return payload.items.map { item in
            ActivityHistoryRef(
                id: item.id,
                distanceMeters: item.distanceMeters,
                elapsedSeconds: item.elapsedSeconds,
                elevationGainMeters: item.elevationGainMeters
            )
        }
    }

    /// The athlete's pacing history for display, newest first.
    public static func activityHistoryItems(graph: ClientGraph) async throws -> [ActivityHistoryItem] {
        let payload: ActivityHistoryList = try await get(graph, "/activity-history")
        return payload.items.map(\.displayItem).sorted { $0.recordedAt > $1.recordedAt }
    }

    /// `DELETE /activity-history/:id`: the athlete removes one run from pacing history. The server
    /// answers 404 for an unknown id or another athlete's run; a run already gone counts as removed.
    public static func deleteActivity(graph: ClientGraph, id: String) async throws {
        let path = "/activity-history/\(id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id)"
        do {
            _ = try await sendData(graph, path, method: .delete, body: nil)
        } catch let failure as ClientHTTPError where failure.status == 404 {
            return
        }
    }

    /// `DELETE /chat/devices/:deviceId`: sign-out removes this account's push row for this phone.
    /// The server answers 404 when the account has none for it; that counts as removed.
    public static func unregisterPushDevice(graph: ClientGraph, deviceId: String) async throws {
        let segment = CharacterSet.urlPathAllowed.subtracting(CharacterSet(charactersIn: "/"))
        let path = "/chat/devices/\(deviceId.addingPercentEncoding(withAllowedCharacters: segment) ?? deviceId)"
        do {
            _ = try await sendData(graph, path, method: .delete, body: nil)
        } catch let failure as ClientHTTPError where failure.status == 404 {
            return
        }
    }

    /// Upload an exported watch file (.gpx, .fit, .tcx) into pacing history (#652).
    /// A file already imported returns `.duplicate` with the stored row.
    public static func importActivityFile(graph: ClientGraph, fileName: String, data: Data) async throws -> ActivityImportResult {
        guard let baseURL = graph.baseURL, let url = APIClient.endpoint(baseURL, "/activity-history/file") else {
            throw ClientHTTPError(status: 0, message: "API base URL is not set.")
        }
        let token = await graph.tokenProvider?.accessToken()
        let body = try JSONSerialization.data(withJSONObject: [
            "fileName": fileName,
            "contentBase64": data.base64EncodedString()
        ])
        let request = APIClient.authorized(url: url, method: .post, token: token, body: body)
        let response = try await APIClient.send(request, transport: graph.transport)
        let item = try JSONDecoder().decode(ActivityHistoryList.Item.self, from: response.body)
        return ActivityImportResult(status: response.status == 201 ? .saved : .duplicate, item: item.displayItem)
    }

    /// What a shared file (one run, or a .zip up to a whole watch-app export) holds. Saves nothing.
    /// Sent raw to `POST /activity-history/upload?mode=preview`, then polled until the server is done.
    public static func previewActivityUpload(
        graph: ClientGraph, fileName: String, data: Data, poll: UploadPoll = .standard
    ) async throws -> ActivityUploadPreview {
        let response = try await runUpload(graph, mode: "preview", fileName: fileName, data: data, poll: poll)
        return try JSONDecoder().decode(ActivityUploadPreview.self, from: response.body)
    }

    /// Import every run in a shared file (`mode=import`). Already imported runs count as duplicates.
    public static func importActivityUpload(
        graph: ClientGraph, fileName: String, data: Data, poll: UploadPoll = .standard
    ) async throws -> ActivityUploadResult {
        let response = try await runUpload(graph, mode: "import", fileName: fileName, data: data, poll: poll)
        return try JSONDecoder().decode(ActivityUploadResult.self, from: response.body)
    }

    /// How often, and how long, the app waits on a bulk upload job.
    public struct UploadPoll: Sendable {
        public var intervalSeconds: Double
        public var maxWaitSeconds: Double
        public init(intervalSeconds: Double, maxWaitSeconds: Double) {
            self.intervalSeconds = intervalSeconds
            self.maxWaitSeconds = maxWaitSeconds
        }
        /// Every 1.5 s for up to 10 minutes (the server keeps a finished result that long).
        public static let standard = UploadPoll(intervalSeconds: 1.5, maxWaitSeconds: 600)
    }

    /// The upload returns 202 `{jobId}` at once; the result comes from
    /// `GET /activity-history/upload-jobs/:jobId` (202 while running). A server that answers the
    /// upload directly (an older API) is taken as the result.
    private static func runUpload(
        _ graph: ClientGraph, mode: String, fileName: String, data: Data, poll: UploadPoll
    ) async throws -> HTTPResponse {
        guard let baseURL = graph.baseURL,
              let url = APIClient.endpoint(baseURL, "/activity-history/upload", query: ["mode": mode, "fileName": fileName]) else {
            throw ClientHTTPError(status: 0, message: "API base URL is not set.")
        }
        var request = APIClient.authorized(url: url, method: .post, token: await graph.tokenProvider?.accessToken(), body: data)
        request.headers["Content-Type"] = "application/octet-stream"
        let started = try await APIClient.send(request, transport: graph.transport)
        guard started.status == 202 else { return started }
        struct Job: Decodable { var jobId: String }
        let job = try JSONDecoder().decode(Job.self, from: started.body)
        guard let jobURL = APIClient.endpoint(baseURL, "/activity-history/upload-jobs/\(job.jobId)") else {
            throw ClientHTTPError(status: 0, message: "API base URL is not set.")
        }
        var waited = 0.0
        while waited < poll.maxWaitSeconds {
            try await Task.sleep(nanoseconds: UInt64(max(poll.intervalSeconds, 0) * 1_000_000_000))
            waited += poll.intervalSeconds
            let check = APIClient.authorized(url: jobURL, method: .get, token: await graph.tokenProvider?.accessToken())
            let response = try await APIClient.send(check, transport: graph.transport)
            if response.status != 202 { return response }
        }
        throw ClientHTTPError(status: 504, message: "Upload timed out", bodyError: nil, decision: "upload_timeout", reason: "upload_timeout", serverMessage: nil)
    }

    public static func updateDisplayName(graph: ClientGraph, roomId: String, userId: String, displayName: String) async throws -> RoomEnvelope {
        let body = #"{"displayName":"\#(jsonEscape(displayName))"}"#
        return try await send(graph, "/race-rooms/\(roomId)/members/\(userId)", method: .patch, body: body)
    }

    public static func removeMember(graph: ClientGraph, roomId: String, userId: String) async throws {
        _ = try await sendData(graph, "/race-rooms/\(roomId)/members/\(userId)", method: .delete, body: nil)
    }

    /// `DELETE /race-rooms/:roomId`: the owner deletes the race for the whole crew. The server
    /// answers 403 for anyone else and 404 once the race is gone. Cannot be undone.
    public static func deleteRace(graph: ClientGraph, roomId: String) async throws {
        _ = try await sendData(graph, "/race-rooms/\(roomId)", method: .delete, body: nil)
    }

    /// Network sheet, or the on-device sheet when the transport is offline.
    public static func loadScheduleResult(graph: ClientGraph, roomId: String, cacheDirectory: URL?) async throws -> ScheduleLoadResult {
        do {
            let sheet: CrewScheduleSheet = try await get(graph, "/race-rooms/\(roomId)/schedule")
            if let cacheDirectory {
                try? ScheduleCache.save(sheet, directory: cacheDirectory)
            }
            return ScheduleLoadResult(sheet: sheet, offline: false)
        } catch let failure as ClientHTTPError where failure.status == 400 {
            // The API answers 400 only while the room has no schedule yet: no course, fewer than
            // two checkpoints, no start time, or no planned pace. That is an empty sheet, not an error.
            let sheet = CrewScheduleSheet(roomId: roomId, raceStartAt: "", stops: [])
            if let cacheDirectory {
                try? ScheduleCache.save(sheet, directory: cacheDirectory)
            }
            return ScheduleLoadResult(sheet: sheet, offline: false)
        } catch {
            if TransportFailure.isOffline(error),
               let cacheDirectory,
               let cached = try? ScheduleCache.load(directory: cacheDirectory) {
                return ScheduleLoadResult(sheet: cached, offline: true)
            }
            throw error
        }
    }

    public static func loadSchedule(graph: ClientGraph, roomId: String, cacheDirectory: URL?) async throws -> CrewScheduleSheet {
        do {
            return try await loadScheduleResult(graph: graph, roomId: roomId, cacheDirectory: cacheDirectory).sheet
        } catch {
            if let cacheDirectory, let cached = try? ScheduleCache.load(directory: cacheDirectory) {
                return cached
            }
            throw error
        }
    }

    /// The athlete's latest accepted ping. Race progress readouts come from this on every crew
    /// phone, never from the viewing device's GPS.
    public static func latestPing(graph: ClientGraph, roomId: String) async throws -> RunnerProgress {
        let response: RaceRoomLatestPingResponse = try await get(graph, "/race-rooms/\(roomId)/pings/latest")
        return RunnerProgress(response: response)
    }

    /// One page of the runner's path after `after` (exclusive), oldest first.
    public static func pingTrack(graph: ClientGraph, roomId: String, after: String?, limit: Int = 1000) async throws -> RaceRoomPingTrackResponse {
        guard let baseURL = graph.baseURL else {
            throw ClientHTTPError(status: 0, message: "API base URL is not set.")
        }
        var query = ["limit": String(limit)]
        if let after {
            query["after"] = after
        }
        guard let url = APIClient.endpoint(baseURL, "/race-rooms/\(roomId)/pings/track", query: query) else {
            throw ClientHTTPError(status: 0, message: "API base URL is not set.")
        }
        let token = await graph.tokenProvider?.accessToken()
        return try await APIClient.send(APIClient.authorized(url: url, method: .get, token: token), transport: graph.transport)
    }

    /// Brings `track` up to date, reading at most `maxPages` pages (a long dead zone can leave
    /// thousands of new points); the next refresh continues from the cursor. When the start moved
    /// since the last read, the track is read again from the beginning.
    public static func refreshTrack(graph: ClientGraph, roomId: String, track: RunnerTrack, maxPages: Int = 5) async throws -> RunnerTrack {
        var next = track
        for _ in 0..<maxPages {
            var page = try await pingTrack(graph: graph, roomId: roomId, after: next.cursor)
            if next.isReadUnderAnotherStart(page) {
                next = .empty
                page = try await pingTrack(graph: graph, roomId: roomId, after: nil)
            }
            next.append(page)
            if page.nextCursor == nil || page.points.isEmpty {
                break
            }
        }
        return next
    }

    /// The server's live projection for crew ETAs. Nil when the room has none yet (no plan,
    /// start time, or route line).
    public static func liveProjection(graph: ClientGraph, roomId: String) async throws -> LiveProjection? {
        let data: Data
        do {
            data = try await sendData(graph, "/race-rooms/\(roomId)/projection", method: .get, body: nil)
        } catch let error as ClientHTTPError where error.status == 404 {
            return nil
        }
        let decoder = JSONDecoder()
        let core = try decoder.decode(RaceRoomProjectionCore.self, from: data)
        return LiveProjection(core: core, timeliness: try? decoder.decode(ProjectionTimeliness.self, from: data))
    }

    public static func computeEstimate(graph: ClientGraph, roomId: String) async throws -> PacingEstimate {
        try await send(graph, "/pacing-estimates", method: .post, body: #"{"roomId":"\#(roomId)"}"#)
    }

    public static func attachEstimate(graph: ClientGraph, roomId: String, estimateId: String) async throws -> PacingEstimate {
        let envelope: AttachEnvelope = try await send(
            graph,
            "/race-rooms/\(roomId)/pacing-estimate",
            method: .put,
            body: #"{"pacingEstimateId":"\#(estimateId)"}"#
        )
        return envelope.estimate
    }

    public static func decideAutoRecompute(role: String, input: EstimateRecomputeInput) -> EstimateRecomputeDecision {
        EstimateRecompute.decide(role: role, input)
    }

    public static func importGpx(
        graph: ClientGraph,
        roomId: String,
        fileName: String,
        gpxXml: String,
        raceStartAt: String,
        plannedPaceSecondsPerKm: Double,
        idempotencyKey: String? = nil
    ) async throws -> Data {
        guard let gate = graph.outbox?.courseUploads else {
            return try await uploadCourse(
                graph: graph,
                roomId: roomId,
                fileName: fileName,
                gpxXml: gpxXml,
                raceStartAt: raceStartAt,
                plannedPaceSecondsPerKm: plannedPaceSecondsPerKm,
                idempotencyKey: idempotencyKey
            )
        }
        let ticket = await gate.bump(roomId: roomId)
        do {
            let data = try await gate.perform(roomId: roomId, ticket: ticket) {
                try await uploadCourse(
                    graph: graph,
                    roomId: roomId,
                    fileName: fileName,
                    gpxXml: gpxXml,
                    raceStartAt: raceStartAt,
                    plannedPaceSecondsPerKm: plannedPaceSecondsPerKm,
                    idempotencyKey: idempotencyKey
                )
            }
            try await graph.outbox?.removePendingGpx(roomId: roomId, beforeTicket: ticket)
            return data
        } catch is CourseUploadSuperseded {
            throw CourseUploadSuperseded()
        } catch {
            await gate.abandon(roomId: roomId, ticket: ticket)
            throw error
        }
    }

    /// `PATCH /race-rooms/:roomId/race-start`: the start alone, without sending the course again.
    /// The attached estimate's clocks (finish, bands, aid ETAs) move with the start, where a course
    /// save (`PUT /course`) drops the estimate. On an unpaid race it counts toward the same hourly
    /// save budget as a course save (429). Answers the room shaped for the caller.
    public static func updateRaceStart(
        graph: ClientGraph,
        roomId: String,
        raceStartAt: String,
        idempotencyKey: String? = nil
    ) async throws -> RaceRoom {
        let data = try await sendJSON(
            graph,
            "/race-rooms/\(roomId)/race-start",
            method: .patch,
            object: ["raceStartAt": raceStartAt],
            idempotencyKey: idempotencyKey
        )
        return try JSONDecoder().decode(RaceRoom.self, from: data)
    }

    /// #250: save planned stop minutes. Sends only the changed checkpoints; the server applies all
    /// of them or none and recomputes the schedule without resetting crew task state.
    public static func updatePlannedStops(graph: ClientGraph, roomId: String, edits: [PlannedStopEdit]) async throws -> RaceRoom {
        let stops: [[String: Any]] = edits.map { ["checkpointId": $0.checkpointId, "plannedStopSeconds": $0.plannedStopSeconds] }
        let data = try await sendJSON(graph, "/race-rooms/\(roomId)/checkpoint-stops", method: .patch, object: ["stops": stops])
        return try JSONDecoder().decode(RaceRoom.self, from: data)
    }

    public static func placeCheckpoint(graph: ClientGraph, roomId: String, id: String, title: String, latitude: Double, longitude: Double) async throws -> Data {
        let body: [String: Any] = ["id": id, "title": title, "latitude": latitude, "longitude": longitude]
        return try await sendJSON(graph, "/race-rooms/\(roomId)/checkpoints", method: .post, object: body)
    }

    public static func route(graph: ClientGraph, roomId: String, mode: String, checkpointIds: [String]) async throws -> Data {
        let body: [String: Any] = ["mode": mode, "checkpointIds": checkpointIds]
        return try await sendJSON(graph, "/race-rooms/\(roomId)/routing/route", method: .post, object: body)
    }

    /// `GET /chat/rooms/:roomId/messages`. With `after` and `waitSeconds` it long-polls.
    public static func chatMessages(
        graph: ClientGraph,
        roomId: String,
        after: String? = nil,
        before: String? = nil,
        limit: Int? = nil,
        waitSeconds: Int? = nil
    ) async throws -> ChatMessagePage {
        guard let baseURL = graph.baseURL else {
            throw ClientHTTPError(status: 0, message: "API base URL is not set.")
        }
        var query: [String: String] = [:]
        if let after { query["after"] = after }
        if let before { query["before"] = before }
        if let limit { query["limit"] = String(limit) }
        if let waitSeconds, waitSeconds > 0 { query["wait"] = String(waitSeconds) }
        guard let url = APIClient.endpoint(baseURL, "/chat/rooms/\(roomId)/messages", query: query) else {
            throw ClientHTTPError(status: 0, message: "Couldn't build the request.")
        }
        let token = await graph.tokenProvider?.accessToken()
        return try await APIClient.send(APIClient.authorized(url: url, method: .get, token: token), transport: graph.transport)
    }

    /// `POST /chat/rooms/:roomId/photos` with the raw image bytes.
    public static func uploadChatPhoto(
        graph: ClientGraph,
        roomId: String,
        data: Data,
        contentType: String
    ) async throws -> ChatPhotoUploadResponse {
        guard let baseURL = graph.baseURL, let url = APIClient.endpoint(baseURL, "/chat/rooms/\(roomId)/photos") else {
            throw ClientHTTPError(status: 0, message: "API base URL is not set.")
        }
        let token = await graph.tokenProvider?.accessToken()
        var request = APIClient.authorized(url: url, method: .post, token: token, body: data)
        request.headers["Content-Type"] = contentType
        return try await APIClient.send(request, transport: graph.transport)
    }

    public static func notificationPreference(graph: ClientGraph, roomId: String) async throws -> ChatPreference {
        try await get(graph, "/chat/rooms/\(roomId)/notification-prefs")
    }

    public static func saveNotificationPreference(graph: ClientGraph, roomId: String, preference: String) async throws -> ChatPreference {
        try await send(graph, "/chat/rooms/\(roomId)/notification-prefs", method: .post, body: #"{"preference":"\#(preference)"}"#)
    }

    public static func incidents(graph: ClientGraph, roomId: String) async throws -> [IncidentEvent] {
        let envelope: IncidentListEnvelope = try await get(graph, "/race-rooms/\(roomId)/incidents")
        return envelope.incidents
    }

    public static func createIncident(
        graph: ClientGraph,
        roomId: String,
        category: String,
        severity: String,
        summary: String,
        checkpointId: String? = nil
    ) async throws -> IncidentEvent {
        var object: [String: Any] = ["category": category, "severity": severity, "summary": summary]
        if let checkpointId { object["checkpointId"] = checkpointId }
        let data = try await sendJSON(graph, "/race-rooms/\(roomId)/incidents", method: .post, object: object)
        return try JSONDecoder().decode(IncidentEnvelope.self, from: data).incident
    }

    public static func stravaStart(graph: ClientGraph) async throws -> StravaStart {
        try await get(graph, "/strava/oauth/start")
    }

    public static func stravaConnection(graph: ClientGraph) async throws -> StravaConnection {
        let data = try await sendData(graph, "/strava/connection", method: .get, body: nil)
        return try JSONDecoder().decode(StravaConnection.self, from: data)
    }

    public static func stravaDisconnect(graph: ClientGraph) async throws {
        _ = try await sendData(graph, "/strava/connection", method: .delete, body: nil)
    }

    /// `DELETE /me` (#560). Deletes the signed-in account server-side; see `AccountDeletion`.
    public static func deleteAccount(graph: ClientGraph) async throws -> AccountDeletionResult {
        try await send(graph, "/me", method: .delete, body: nil)
    }

    /// How long one ping batch, check-in, chat or push-token send may take during a flush. A
    /// connection that dies without a reset never answers (`Deadline`), and the outbox holds a
    /// request's rows, and the room's newer pings, until it returns. Past this the rows are pending
    /// again. Resending is safe: the server answers a stored sample `duplicate`, and chat and
    /// check-ins keep their ids and idempotency keys.
    public static let flushRequestDeadlineSeconds: Double = 90

    /// Sends the outbox. Location samples go to `POST /pings/batch`, one request per room per 500,
    /// with `uploadIntervalSeconds` so the server can judge staleness from the runner's setting.
    /// A queued course upload answered 429 backs off (`OutboxStore.flush`), timed by `graph.clock`.
    /// Course uploads have no deadline: an abandoned PUT could land after a newer course.
    public static func flushOutbox(
        graph: ClientGraph,
        uploadIntervalSeconds: Int? = nil,
        deadlineSeconds: Double = RaceDayAPI.flushRequestDeadlineSeconds
    ) async throws -> FlushReport {
        guard let outbox = graph.outbox, let baseURL = graph.baseURL else {
            throw ClientHTTPError(status: 0, message: "Outbox is not configured.")
        }
        let token = await graph.tokenProvider?.accessToken()
        let pingBatch: @Sendable (String, [StoredOperation]) async -> [OutboxFailureResolution] = { roomId, pings in
            let whole = { (resolution: OutboxFailureResolution) in Array(repeating: resolution, count: pings.count) }
            guard let url = APIClient.endpoint(baseURL, "/race-rooms/\(roomId)/pings/batch") else {
                return whole(OutboxFailureResolution(status: "rejected", retryable: false, feedback: "Couldn't build the request."))
            }
            let points = pings.compactMap { ping -> Any? in
                ping.payloadJSON.data(using: .utf8).flatMap { try? JSONSerialization.jsonObject(with: $0) }
            }
            var object: [String: Any] = ["points": points]
            if let uploadIntervalSeconds {
                object["uploadIntervalSeconds"] = uploadIntervalSeconds
            }
            guard points.count == pings.count, let body = try? JSONSerialization.data(withJSONObject: object) else {
                return whole(OutboxFailureResolution(status: "rejected", retryable: false, feedback: "Couldn't read a queued sample."))
            }
            let request = APIClient.authorized(url: url, method: .post, token: token, body: body)
            do {
                let response: AthletePingBatchResponse = try await Deadline.run(seconds: deadlineSeconds) {
                    try await APIClient.send(request, transport: graph.transport)
                }
                return PingBatchPolicy.resolutions(for: pings, response: response)
            } catch {
                return whole(OutboxPolicy.resolve(error))
            }
        }
        return try await outbox.flush({ operation in
            if operation.type == "gpx" {
                do {
                    _ = try await importQueuedGpx(graph, operation)
                    return OutboxFailureResolution(status: "accepted", retryable: false, feedback: "Route uploaded.")
                } catch let error as ClientHTTPError {
                    return OutboxPolicy.resolve(error)
                } catch {
                    return OutboxPolicy.resolve(error)
                }
            }
            guard let path = outbox.path(for: operation), let url = APIClient.endpoint(baseURL, path) else {
                return OutboxFailureResolution(status: "rejected", retryable: false, feedback: "Couldn't build the request.")
            }
            let request = APIClient.authorized(
                url: url,
                method: .post,
                token: token,
                body: operation.payloadJSON.data(using: .utf8),
                idempotencyKey: operation.idempotencyKey
            )
            do {
                _ = try await Deadline.run(seconds: deadlineSeconds) {
                    try await APIClient.send(request, transport: graph.transport)
                }
                return OutboxFailureResolution(status: "accepted", retryable: false, feedback: "Sent.")
            } catch let error as ClientHTTPError {
                return OutboxPolicy.resolve(error)
            } catch {
                return OutboxPolicy.resolve(error)
            }
        }, pingBatch: pingBatch, now: graph.clock.now())
    }

    static func get<T: Decodable>(_ graph: ClientGraph, _ path: String, token: Bool = true) async throws -> T {
        try await send(graph, path, method: .get, body: nil, authorize: token)
    }

    private static func send<T: Decodable>(
        _ graph: ClientGraph,
        _ path: String,
        method: HTTPMethod,
        body: String?,
        authorize: Bool = true
    ) async throws -> T {
        guard let baseURL = graph.baseURL, let url = APIClient.endpoint(baseURL, path) else {
            throw ClientHTTPError(status: 0, message: "API base URL is not set.")
        }
        let token = authorize ? await graph.tokenProvider?.accessToken() : nil
        let request = APIClient.authorized(url: url, method: method, token: token, body: body?.data(using: .utf8))
        return try await APIClient.send(request, transport: graph.transport)
    }

    private static func sendJSON(
        _ graph: ClientGraph,
        _ path: String,
        method: HTTPMethod,
        object: [String: Any],
        idempotencyKey: String? = nil
    ) async throws -> Data {
        guard let baseURL = graph.baseURL, let url = APIClient.endpoint(baseURL, path) else {
            throw ClientHTTPError(status: 0, message: "API base URL is not set.")
        }
        let token = await graph.tokenProvider?.accessToken()
        let body = object.isEmpty ? nil : try JSONSerialization.data(withJSONObject: object)
        let request = APIClient.authorized(
            url: url,
            method: method,
            token: token,
            body: body,
            idempotencyKey: idempotencyKey
        )
        return try await APIClient.send(request, transport: graph.transport).body
    }

    static func sendData(_ graph: ClientGraph, _ path: String, method: HTTPMethod, body: String?) async throws -> Data {
        guard let baseURL = graph.baseURL, let url = APIClient.endpoint(baseURL, path) else {
            throw ClientHTTPError(status: 0, message: "API base URL is not set.")
        }
        let token = await graph.tokenProvider?.accessToken()
        let request = APIClient.authorized(url: url, method: method, token: token, body: body?.data(using: .utf8))
        return try await APIClient.send(request, transport: graph.transport).body
    }

    /// A caller that has not loaded the room yet passes an empty start or a non-positive pace.
    /// Those must not replace the race clock or plan already stored on the room. A first import,
    /// where the room has neither, still supplies a clock and the default pace.
    private static func courseImportAnchors(
        graph: ClientGraph,
        roomId: String,
        raceStartAt: String,
        plannedPaceSecondsPerKm: Double
    ) async throws -> (start: String, pace: Double) {
        var start = raceStartAt.trimmingCharacters(in: .whitespacesAndNewlines)
        var pace = plannedPaceSecondsPerKm
        if start.isEmpty || pace <= 0 {
            let room = try await loadRoom(graph: graph, roomId: roomId).room
            if start.isEmpty {
                start = room.raceStartAt?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            }
            if pace <= 0, let existing = room.plannedPaceSecondsPerKm, existing > 0 {
                pace = existing
            }
        }
        if start.isEmpty {
            start = iso8601(graph.clock.now())
        }
        if pace <= 0 {
            pace = 360
        }
        return (start, pace)
    }

    private static func iso8601(_ date: Date) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        return formatter.string(from: date)
    }

    private static func importQueuedGpx(_ graph: ClientGraph, _ operation: StoredOperation) async throws -> Data {
        guard let data = operation.payloadJSON.data(using: .utf8),
              let object = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let fileName = object["fileName"] as? String,
              let gpxXml = object["gpxXml"] as? String,
              let raceStartAt = object["raceStartAt"] as? String,
              let pace = (object["plannedPaceSecondsPerKm"] as? NSNumber)?.doubleValue else {
            throw ClientHTTPError(status: 0, message: "Couldn't read the route file.")
        }
        let roomId = operation.roomId
        let idempotencyKey = operation.idempotencyKey
        let operationId = operation.id
        // Resolve the clock once and store it on this row before the PUT. A retry must send
        // the same body under the same Idempotency-Key or the server will not replay the first try.
        let anchors = try await courseImportAnchors(
            graph: graph,
            roomId: roomId,
            raceStartAt: raceStartAt,
            plannedPaceSecondsPerKm: pace
        )
        try await graph.outbox?.rememberGpxAnchors(
            id: operationId,
            idempotencyKey: idempotencyKey,
            raceStartAt: anchors.start,
            plannedPaceSecondsPerKm: anchors.pace
        )
        let anchoredStart = anchors.start
        let anchoredPace = anchors.pace
        let upload: @Sendable () async throws -> Data = {
            try await uploadCourse(
                graph: graph,
                roomId: roomId,
                fileName: fileName,
                gpxXml: gpxXml,
                raceStartAt: anchoredStart,
                plannedPaceSecondsPerKm: anchoredPace,
                idempotencyKey: idempotencyKey
            )
        }
        guard let gate = graph.outbox?.courseUploads else {
            return try await upload()
        }
        let ticket = OutboxStore.courseUploadTicket(in: operation.payloadJSON) ?? 0
        return try await gate.perform(roomId: operation.roomId, ticket: ticket, upload)
    }

    /// `POST /race-rooms/:roomId/course/gpx-preview`: the server's parse of a GPX file (`course`,
    /// `plannedPaceSecondsPerKm`, `routeOverlayLayer`, `courseFileName`). Saves nothing.
    public static func previewCourse(graph: ClientGraph, roomId: String, fileName: String, gpxXml: String) async throws -> Data {
        let body: [String: Any] = ["gpxXml": gpxXml, "courseFileName": fileName]
        return try await sendJSON(graph, "/race-rooms/\(roomId)/course/gpx-preview", method: .post, object: body)
    }

    private static func uploadCourse(
        graph: ClientGraph,
        roomId: String,
        fileName: String,
        gpxXml: String,
        raceStartAt: String,
        plannedPaceSecondsPerKm: Double,
        idempotencyKey: String?
    ) async throws -> Data {
        let preview = try await previewCourse(graph: graph, roomId: roomId, fileName: fileName, gpxXml: gpxXml)
        guard var object = try JSONSerialization.jsonObject(with: preview) as? [String: Any] else {
            throw ClientHTTPError(status: 0, message: "Couldn't read the route file.")
        }
        let anchors = try await courseImportAnchors(
            graph: graph,
            roomId: roomId,
            raceStartAt: raceStartAt,
            plannedPaceSecondsPerKm: plannedPaceSecondsPerKm
        )
        object["plannedPaceSecondsPerKm"] = anchors.pace
        object["raceStartAt"] = anchors.start
        object["courseGpxXml"] = gpxXml
        object["courseFileName"] = fileName
        return try await sendJSON(
            graph,
            "/race-rooms/\(roomId)/course",
            method: .put,
            object: object,
            idempotencyKey: idempotencyKey
        )
    }

    private static func jsonEscape(_ value: String) -> String {
        value.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"")
    }

    private static func jsonNumber(_ value: Any?) -> Double? {
        JSONNumber.double(value)
    }
}

private struct ActivityHistoryList: Decodable {
    var items: [Item]

    struct Item: Decodable {
        var id: String
        var source: String?
        var recordedAt: String?
        var distanceMeters: Double?
        var elapsedSeconds: Double?
        var elevationGainMeters: Double?
        var name: String?

        var displayItem: ActivityHistoryItem {
            ActivityHistoryItem(
                id: id,
                source: source ?? "",
                recordedAt: recordedAt ?? "",
                distanceMeters: distanceMeters,
                elapsedSeconds: elapsedSeconds,
                name: name
            )
        }
    }
}
