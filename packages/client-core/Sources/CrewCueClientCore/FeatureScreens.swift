import Foundation

public enum FeatureState: String, Sendable, Codable, Hashable {
    case success
    case empty
    case error
    case offline
}

public struct FeatureScreen: Equatable, Sendable, Codable {
    public var featureId: String
    public var accessibilityIdentifier: String
    public var title: String
    public var body: String

    public init(featureId: String, accessibilityIdentifier: String, title: String, body: String) {
        self.featureId = featureId
        self.accessibilityIdentifier = accessibilityIdentifier
        self.title = title
        self.body = body
    }
}

public enum CrewCueClientCore {
    public static func helloStamp() -> String {
        "CrewCue"
    }

    public static func featureScreen(id: String, state: FeatureState) -> FeatureScreen {
        let copy = FeatureCopy.resolve(id: id, state: state)
        return FeatureScreen(
            featureId: id,
            accessibilityIdentifier: copy.accessibilityIdentifier,
            title: copy.title,
            body: copy.body
        )
    }

    public static func featureScreenJSON(featureId: String, state: String) -> String {
        let parsed = FeatureState(rawValue: state) ?? .success
        return encode(featureScreen(id: featureId, state: parsed))
    }

    public static func featureScreenJSON(forCrewCueURL urlString: String) -> String {
        guard let screen = featureScreen(forCrewCueURL: urlString) else {
            return featureScreenJSON(featureId: "hello", state: "success")
        }
        return encode(screen)
    }

    private static func encode(_ screen: FeatureScreen) -> String {
        // Sorted keys match JSONEncoder. Built by hand so the Android JNI
        // library does not call through a synthesized Encodable witness.
        let pairs = [
            jsonField("accessibilityIdentifier", screen.accessibilityIdentifier),
            jsonField("body", screen.body),
            jsonField("featureId", screen.featureId),
            jsonField("title", screen.title)
        ]
        return "{\(pairs.joined(separator: ","))}"
    }

    private static func jsonField(_ key: String, _ value: String) -> String {
        "\"\(key)\":\"\(jsonEscaped(value))\""
    }

    private static func jsonEscaped(_ value: String) -> String {
        var escaped = ""
        for scalar in value.unicodeScalars {
            switch scalar {
            case "\\":
                escaped += "\\\\"
            case "\"":
                escaped += "\\\""
            case "\n":
                escaped += "\\n"
            case "\r":
                escaped += "\\r"
            case "\t":
                escaped += "\\t"
            default:
                if scalar.value < 0x20 {
                    escaped += "\\u\(PortableFormat.hex4(scalar.value))"
                } else {
                    escaped.unicodeScalars.append(scalar)
                }
            }
        }
        return escaped
    }

    public static func featureScreen(forCrewCueURL urlString: String) -> FeatureScreen? {
        guard let route = Route.parse(urlString) else { return nil }
        return featureScreen(id: route.featureId, state: route.state)
    }
}

private struct FeatureCopy {
    var accessibilityIdentifier: String
    var title: String
    var body: String

    static func resolve(id: String, state: FeatureState) -> FeatureCopy {
        switch id {
        case "hello":
            return FeatureCopy(accessibilityIdentifier: "crewcue.hello", title: "CrewCue", body: helloBody(state))
        case "schedule-sheet":
            return FeatureCopy(accessibilityIdentifier: "crewcue.schedule-sheet", title: "Schedule", body: scheduleBody(state))
        case "cold-start":
            return FeatureCopy(accessibilityIdentifier: "crewcue.cold-start", title: "Cold start", body: coldStartBody(state))
        case "pace-estimate":
            return FeatureCopy(accessibilityIdentifier: "crewcue.pace-estimate", title: "Pace estimate", body: coldStartBody(state))
        case "crew-sheet-export":
            return FeatureCopy(accessibilityIdentifier: "crewcue.crew-sheet-export", title: "Crew sheet", body: exportBody(state))
        case "outbox-status":
            return FeatureCopy(accessibilityIdentifier: "crewcue.outbox", title: "Outbox", body: outboxBody(state))
        case "auth-sign-in":
            return FeatureCopy(accessibilityIdentifier: "crewcue.auth-signed-out", title: "Sign in", body: authBody(state))
        case "join-crew":
            return FeatureCopy(accessibilityIdentifier: "crewcue.join-crew", title: "Join crew", body: joinBody(state))
        case "athlete-setup":
            return FeatureCopy(accessibilityIdentifier: "crewcue.athlete-setup", title: "Athlete setup", body: athleteBody(state))
        case "onboarding-notifications":
            return FeatureCopy(accessibilityIdentifier: "crewcue.onboarding-notifications", title: "Notifications", body: notifyBody(state))
        case "check-in":
            return FeatureCopy(accessibilityIdentifier: "crewcue.check-in", title: "Check in", body: checkInBody(state))
        case "course-settings":
            return FeatureCopy(accessibilityIdentifier: "crewcue.course-settings", title: "Course settings", body: courseSettingsBody(state))
        case "pace-stop-edit":
            return FeatureCopy(accessibilityIdentifier: "crewcue.pace-stop-edit", title: "Planned stops", body: stopEditBody(state))
        case "readouts-incidents":
            return FeatureCopy(accessibilityIdentifier: "crewcue.readouts-incidents", title: "Incidents", body: incidentsBody(state))
        case "gpx-import":
            return FeatureCopy(accessibilityIdentifier: "crewcue.gpx-import", title: "GPX import", body: gpxBody(state))
        case "map-track":
            return FeatureCopy(accessibilityIdentifier: "crewcue.map", title: "Map", body: mapBody(state))
        case "map-checkpoint-pick":
            return FeatureCopy(accessibilityIdentifier: "crewcue.map-checkpoint-pick", title: "Pick checkpoint", body: pickBody(state))
        case "map-navigate":
            return FeatureCopy(accessibilityIdentifier: "crewcue.map-navigate", title: "Navigate", body: navigateBody(state))
        case "location-heartbeat":
            return FeatureCopy(accessibilityIdentifier: "crewcue.location-heartbeat", title: "Location", body: locationBody(state))
        case "runner-track":
            return FeatureCopy(accessibilityIdentifier: "crewcue.runner-track", title: "Runner path", body: runnerTrackBody(state))
        case "live-eta":
            return FeatureCopy(accessibilityIdentifier: "crewcue.live-eta", title: "Live ETAs", body: liveEtaBody(state))
        case "chat-thread":
            return FeatureCopy(accessibilityIdentifier: "crewcue.chat", title: "Chat", body: chatBody(state))
        case "chat-notification-prefs":
            return FeatureCopy(accessibilityIdentifier: "crewcue.chat-notification-prefs", title: "Chat alerts", body: chatPrefsBody(state))
        case "push-registration":
            return FeatureCopy(accessibilityIdentifier: "crewcue.push-registration", title: "Push", body: pushBody(state))
        case "profile":
            return FeatureCopy(accessibilityIdentifier: "crewcue.profile", title: "Profile", body: profileBody(state))
        case "room-members":
            return FeatureCopy(accessibilityIdentifier: "crewcue.room-members", title: "Room members", body: membersBody(state))
        case "activity-import":
            return FeatureCopy(accessibilityIdentifier: "crewcue.activity-import", title: "Past runs", body: activityImportBody(state))
        case "run-share-import":
            return FeatureCopy(accessibilityIdentifier: "crewcue.run-share-import", title: "Import runs", body: runShareImportBody(state))
        case "strava":
            return FeatureCopy(accessibilityIdentifier: "crewcue.strava", title: "Strava", body: stravaBody(state))
        case "account-deletion":
            return FeatureCopy(accessibilityIdentifier: "crewcue.account-deletion", title: AccountDeletion.rowTitle, body: accountDeletionBody(state))
        case "race-delete":
            return FeatureCopy(accessibilityIdentifier: "crewcue.race-delete", title: RaceDeletion.rowTitle, body: raceDeleteBody(state))
        case "app-shell":
            return FeatureCopy(accessibilityIdentifier: "crewcue.app-shell", title: "CrewCue", body: shellBody(state))
        case "brand-loader":
            return FeatureCopy(accessibilityIdentifier: "crewcue.loader", title: "Loading", body: loaderBody(state))
        case "billing-purchase":
            return FeatureCopy(accessibilityIdentifier: "crewcue.billing-purchase", title: "Race Pass", body: billingPurchaseBody(state))
        case "billing-upgrade":
            return FeatureCopy(accessibilityIdentifier: "crewcue.billing-upgrade", title: "Full Crew", body: billingUpgradeBody(state))
        case "billing-web-checkout":
            return FeatureCopy(accessibilityIdentifier: "crewcue.billing-web-checkout", title: "Race Pass", body: billingWebCheckoutBody(state))
        case "billing-redeem":
            return FeatureCopy(accessibilityIdentifier: "crewcue.billing-redeem", title: "Redeem code", body: billingRedeemBody(state))
        case "onboarding-runner-setup":
            return FeatureCopy(accessibilityIdentifier: "crewcue.onboarding-runner-setup", title: "Set up your race", body: onboardingRunnerSetupBody(state))
        case "onboarding-race-preview":
            return FeatureCopy(accessibilityIdentifier: "crewcue.onboarding-race-preview", title: "Race day preview", body: onboardingRacePreviewBody(state))
        case "onboarding-runner-tour":
            return FeatureCopy(accessibilityIdentifier: "crewcue.onboarding-runner-tour", title: "Race tour", body: onboardingTourBody(state, role: .runner))
        case "onboarding-crew":
            return FeatureCopy(accessibilityIdentifier: "crewcue.onboarding-crew", title: "Crew tour", body: onboardingTourBody(state, role: .crew))
        case "race-rename":
            return FeatureCopy(accessibilityIdentifier: "crewcue.race-rename", title: "Rename race", body: raceRenameBody(state))
        case "course-locked":
            return FeatureCopy(accessibilityIdentifier: "crewcue.course-locked", title: "Course locked", body: courseLockedBody(state))
        case "invite-share":
            return FeatureCopy(accessibilityIdentifier: "crewcue.invite-share", title: InviteCopy.shareTitle, body: inviteShareBody(state))
        case "join-link":
            return FeatureCopy(accessibilityIdentifier: "crewcue.join-link", title: InviteCopy.joinLinkTitle, body: joinLinkBody(state))
        default:
            return FeatureCopy(accessibilityIdentifier: "crewcue.unknown", title: "CrewCue", body: "Unknown fixture.")
        }
    }
}

private func helloBody(_ state: FeatureState) -> String {
    switch state {
    case .success: CrewCueClientCore.helloStamp()
    case .empty: "No message yet."
    case .error: "Hello failed."
    case .offline: "Offline."
    }
}

private func scheduleBody(_ state: FeatureState) -> String {
    switch state {
    case .success: ScheduleFixture.sheetText()
    case .empty: "No stops on this sheet."
    case .error: "Couldn't load the schedule."
    case .offline: "Offline. Schedule not updated."
    }
}

private func coldStartBody(_ state: FeatureState) -> String {
    switch state {
    case .success:
        return "Cold start: no history yet. Coarse estimate only."
    case .empty:
        return "No estimate yet."
    case .error:
        return "Couldn't load the pace estimate."
    case .offline:
        return "Offline. Estimate not updated."
    }
}

private func exportBody(_ state: FeatureState) -> String {
    switch state {
    case .success: ScheduleFixture.exportText()
    case .empty: "No schedule yet. Import the course file to build one."
    case .error: "Couldn't build the crew sheet."
    case .offline: "Offline. Crew sheet is ready to share from this device."
    }
}

private func outboxBody(_ state: FeatureState) -> String {
    switch state {
    case .success:
        let pending = OutboxOperation(id: "op-1", type: "ping", status: "pending", conflictKey: "ping:room")
        return "\(OutboxPolicy.countPending([pending])) waiting: \(RaceToolsCopy.outboxLabel(type: pending.type))."
    case .empty:
        return RaceToolsCopy.outboxEmpty
    case .error:
        return RaceToolsCopy.outboxRejected
    case .offline:
        return RaceToolsCopy.outboxOffline
    }
}

private func authBody(_ state: FeatureState) -> String {
    switch state {
    case .success: "Signed out. Auth0 is the sign-in pocket."
    case .empty: "No session."
    case .error: "Sign-in failed."
    case .offline: "Offline. Can't reach Auth0."
    }
}

private func joinBody(_ state: FeatureState) -> String {
    switch state {
    case .success: "Invite code ready for preview."
    case .empty: "Enter an invite code."
    case .error: "That invite code was not found."
    case .offline: "Offline. Invite preview needs the network."
    }
}

private func athleteBody(_ state: FeatureState) -> String {
    switch state {
    case .success: "Athlete profile saved on this device."
    case .empty: "Name is required."
    case .error: "Couldn't save athlete setup."
    case .offline: "Offline. Setup will sync when the network returns."
    }
}

private func notifyBody(_ state: FeatureState) -> String {
    switch state {
    case .success: "Notification permission is the platform prompt."
    case .empty: "Notifications are off."
    case .error: "Notification permission was denied."
    case .offline: "Offline. Permission is decided on this device."
    }
}

private func checkInBody(_ state: FeatureState) -> String {
    switch state {
    case .success:
        let result = CheckIn.validate(arrivalAt: "2026-08-15T14:10:00.000Z", departureAt: "2026-08-15T14:16:00.000Z")
        if case .ok = result { return "Check-in queued." }
        return "Check-in queued."
    case .empty:
        if case .invalid(let message) = CheckIn.validate(arrivalAt: "", departureAt: "") { return message }
        return "Arrival and departure are required."
    case .error:
        if case .invalid(let message) = CheckIn.validate(arrivalAt: "2026-08-15T14:16:00.000Z", departureAt: "2026-08-15T14:10:00.000Z") {
            return message
        }
        return "Departure must be after arrival."
    case .offline:
        return "Offline. Check-in queued in the outbox."
    }
}

private func courseSettingsBody(_ state: FeatureState) -> String {
    switch state {
    case .success: "2 min planned at each of the 3 aid stations. Use Edit planned stops on Pace to change it."
    case .empty, .error: "No schedule yet. Import the course file to build one."
    case .offline: "Offline. From the last schedule saved on this phone."
    }
}

private func stopEditBody(_ state: FeatureState) -> String {
    switch state {
    case .success: StopPlanCopy.saved
    case .empty: StopPlanCopy.empty
    case .error: StopPlanCopy.failed
    case .offline: StopPlanCopy.offline
    }
}

private func incidentsBody(_ state: FeatureState) -> String {
    switch state {
    case .success: "No open incidents."
    case .empty: "No incidents."
    case .error: "Couldn't load incidents."
    case .offline: "Offline. Incidents not updated."
    }
}

private func gpxBody(_ state: FeatureState) -> String {
    switch state {
    case .success: CourseImportStage.calculating.message
    case .empty: RaceToolsCopy.courseFileHint
    case .error: "Couldn't read the route file."
    case .offline: "Offline. The file stays on this device until upload."
    }
}

private func mapBody(_ state: FeatureState) -> String {
    let title = ScheduleFormat.checkpointDisplayTitle(id: "aid-1", title: "Aid 1")
    switch state {
    case .success: return "MapLibre pocket. \(title)."
    case .empty: return "No course on the map."
    case .error: return "Couldn't load the map style."
    case .offline: return "Offline. Map tiles are unavailable."
    }
}

private func pickBody(_ state: FeatureState) -> String {
    switch state {
    case .success: "Tap the map to place a checkpoint."
    case .empty: "No checkpoint selected."
    case .error: "Couldn't save the checkpoint."
    case .offline: "Offline. Checkpoint placement needs the network."
    }
}

private func navigateBody(_ state: FeatureState) -> String {
    let miles = ScheduleFormat.milesRemaining(progressMeters: 1000, checkpointDistanceMeters: 2609.344)
    switch state {
    case .success: return "Navigate. \(miles) to the next aid."
    case .empty: return "No destination."
    case .error: return "Couldn't start navigation."
    case .offline: return "Offline. Navigation needs a route."
    }
}

private func locationBody(_ state: FeatureState) -> String {
    let sample = OutboxOperation(id: "loc-1", type: "ping", status: "pending", conflictKey: "ping:room")
    let merged = OutboxPolicy.merge([], sample, conflictKey: sample.conflictKey)
    switch state {
    case .success: return "Tracking. A sample every 3 min. Pending \(OutboxPolicy.countPending(merged))."
    case .empty: return "No location sample yet."
    case .error: return "Location permission was denied. Turn it on in Settings to share your position."
    case .offline: return "Offline. Sample queued in the outbox."
    }
}

private func runnerTrackBody(_ state: FeatureState) -> String {
    switch state {
    case .success: return "PATH · 12 POINTS"
    case .empty: return "NO PATH YET"
    case .error: return "The last path stays drawn and the ping chip ages to stale."
    case .offline: return "The last path stays drawn; new points appear after the connection returns."
    }
}

private func liveEtaBody(_ state: FeatureState) -> String {
    switch state {
    case .success: return "Finish ETA 14:20"
    case .empty: return "No Finish ETA row; the timeline shows planned times only."
    case .error: return "The last ETAs stay visible."
    case .offline: return "The last ETAs stay visible, marked old ping once the server's projection is stale."
    }
}

private func chatBody(_ state: FeatureState) -> String {
    let tokens = Mentions.parse("See @Ada at aid 1", members: [MentionMember(userId: "u1", displayName: "Ada")])
    let mentioned = tokens.contains { if case .mention(let name, _) = $0 { return name == "Ada" }; return false }
    switch state {
    case .success: return mentioned ? "Crew chat. Mentioned Ada." : "Crew chat."
    case .empty: return ChatCopy.empty
    case .error: return ChatCopy.error
    case .offline: return ChatCopy.offline
    }
}

private func chatPrefsBody(_ state: FeatureState) -> String {
    switch state {
    case .success: "Only messages that @mention you, and check-ins."
    case .empty: "Crew chat won't notify you. Check-ins still do."
    case .error: "Couldn't save alert settings."
    case .offline: "Offline. Alert settings stay on this device."
    }
}

private func pushBody(_ state: FeatureState) -> String {
    switch state {
    case .success: "On. Check-ins, ETA changes and crew chat reach you, even with the app closed."
    case .empty: "This phone couldn't set up alerts. Try again."
    case .error: "Notifications are off for CrewCue. Turn them on in Settings."
    case .offline: "Offline. Token queued."
    }
}

private func profileBody(_ state: FeatureState) -> String {
    switch state {
    case .success: "Signed-in profile."
    case .empty: "Display name is empty."
    case .error: "Couldn't load profile."
    case .offline: "Offline. Profile not updated."
    }
}

private func membersBody(_ state: FeatureState) -> String {
    switch state {
    case .success: "1 member on the roster."
    case .empty: "No members yet."
    case .error: "Couldn't update members."
    case .offline: "Offline. Roster not updated."
    }
}

private func inviteShareBody(_ state: FeatureState) -> String {
    switch state {
    case .success: InviteCopy.shareReady
    case .empty: InviteCopy.shareEmpty
    case .error: InviteCopy.shareError
    case .offline: InviteCopy.shareOffline
    }
}

private func joinLinkBody(_ state: FeatureState) -> String {
    switch state {
    case .success: InviteCopy.joiningRace(runner: "Sam")
    case .empty: InviteCopy.linkWithoutCode
    case .error: PendingJoinOutcome.invalidCodeMessage
    case .offline: PendingJoinOutcome.offlineMessage
    }
}

private func activityImportBody(_ state: FeatureState) -> String {
    switch state {
    case .success: ActivityImport.successMessage
    case .empty: ActivityImport.emptyMessage
    case .error: ActivityImport.errorMessage
    case .offline: ActivityImport.offlineMessage
    }
}

private func runShareImportBody(_ state: FeatureState) -> String {
    switch state {
    case .success: SharedRunImport.doneOne
    case .empty: SharedRunImport.tip
    case .error: SharedRunImport.unreadableMessage
    case .offline: ActivityImport.offlineMessage
    }
}

private func stravaBody(_ state: FeatureState) -> String {
    switch state {
    case .success: "Strava disconnected."
    case .empty: "Strava is not connected."
    case .error: "Strava connection failed."
    case .offline: "Offline. Can't reach Strava."
    }
}

private func accountDeletionBody(_ state: FeatureState) -> String {
    switch state {
    case .success: "Account deleted. You are signed out."
    case .empty: AccountDeletion.confirmBody
    case .error: AccountDeletion.genericFailureMessage
    case .offline: AccountDeletion.offlineMessage
    }
}

private func raceDeleteBody(_ state: FeatureState) -> String {
    switch state {
    case .success: RaceDeletion.deletedMessage
    case .empty: RaceDeletion.confirmBody(paid: true)
    case .error: RaceDeletion.genericFailureMessage
    case .offline: RaceDeletion.offlineMessage
    }
}

private func shellBody(_ state: FeatureState) -> String {
    switch state {
    case .success: "Map Pace Chat Profile"
    case .empty: "Map Pace Chat Profile"
    case .error: "Couldn't open the shell."
    case .offline: "Offline. Shell is available on this device."
    }
}

private func loaderBody(_ state: FeatureState) -> String {
    switch state {
    case .success: "Three stones stack, then the stack clears and repeats."
    case .empty: "Loading."
    case .error: "Couldn't load."
    case .offline: "Offline. Waiting for a connection."
    }
}

/// Copy for clients/behavior/billing-purchase.md.
private func billingPurchaseBody(_ state: FeatureState) -> String {
    switch state {
    case .success: "Unlocked: you plus 1 crew member."
    case .empty: "No Race Pass yet. Buy one to open this race."
    case .error: "Couldn't complete the purchase."
    case .offline: "Offline. Purchases need the network."
    }
}

/// Copy for clients/behavior/billing-upgrade.md.
private func billingUpgradeBody(_ state: FeatureState) -> String {
    switch state {
    case .success: "Unlocked: unlimited crew."
    case .empty: "Race Pass: you plus 1 crew member (1 of 1 joined)."
    case .error: "This race is full. Ask the runner to add Full Crew so more crew can join."
    case .offline: "Offline. Purchases need the network."
    }
}

/// Copy for clients/behavior/billing-web-checkout.md.
private func billingWebCheckoutBody(_ state: FeatureState) -> String {
    switch state {
    case .success: "Unlocked: you plus 1 crew member."
    case .empty: PurchasePhase.awaitingWeb(.racePass).message
    case .error: WebCheckoutErrors.alreadyCovered.message
    case .offline: BillingErrors.offline.message
    }
}

/// Copy for clients/behavior/billing-redeem.md.
private func billingRedeemBody(_ state: FeatureState) -> String {
    switch state {
    case .success: "Code redeemed. Unlocking your race."
    case .empty: "Have a code? Redeem it with the App Store or Google Play."
    case .error: "Couldn't open code redemption."
    case .offline: "Offline. Redeeming a code needs the network."
    }
}

/// Copy for clients/behavior/onboarding-runner-setup.md.
private func onboardingRunnerSetupBody(_ state: FeatureState) -> String {
    switch state {
    case .success: "Your finish time is ready. Aid station times unlock with your race."
    case .empty: "Add your course file to start. Training history is optional."
    case .error: "Couldn't save this step."
    case .offline: "Offline. Setup needs the network. Your answers stay on this phone until you reconnect."
    }
}

/// Copy for clients/behavior/race-rename.md.
private func raceRenameBody(_ state: FeatureState) -> String {
    switch state {
    case .success: RaceRenameCopy.saved
    case .empty: RaceName.invalidMessage
    case .error: RaceRenameCopy.failed
    case .offline: RaceRenameCopy.offline
    }
}

/// Copy for clients/behavior/course-locked.md.
private func courseLockedBody(_ state: FeatureState) -> String {
    switch state {
    case .success: RaceLock.message
    case .empty: "Choose a route file."
    case .error: "Couldn't read the route file."
    case .offline: "Offline. The file stays on this device until upload."
    }
}

/// Copy for clients/behavior/onboarding-race-preview.md.
private func onboardingRacePreviewBody(_ state: FeatureState) -> String {
    switch state {
    case .success: OnboardingCopy.replayCaption(.following)
    case .empty: OnboardingCopy.replayEmpty
    case .error: OnboardingCopy.replayError
    case .offline: OnboardingCopy.replayOffline
    }
}

/// Copy for clients/behavior/onboarding-runner-tour.md and onboarding-crew.md.
private func onboardingTourBody(_ state: FeatureState, role: OnboardingChoice) -> String {
    switch state {
    case .success: OnboardingTourCopy.body(role == .runner ? .invites : .runnerLocation, role: role, demo: .fixture())
    case .empty: role == .runner ? "Unlock your race to start the tour." : "Join your runner's race to start the tour."
    case .error: role == .runner ? LocationTestCopy.failed : "Couldn't load the race. The tour uses an example race."
    case .offline: role == .runner ? LocationTestCopy.offline : "Offline. The tour plays from an example race on this phone."
    }
}
