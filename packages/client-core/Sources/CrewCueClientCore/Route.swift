import Foundation

public struct Route: Equatable, Hashable, Sendable {
    public var featureId: String
    public var state: FeatureState

    public init(featureId: String, state: FeatureState) {
        self.featureId = featureId
        self.state = state
    }

    public static func parse(_ urlString: String) -> Route? {
        guard urlString.hasPrefix("crewcue://") else { return nil }
        let rest = urlString.dropFirst("crewcue://".count)
        let pieces = rest.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
        let rawPath = String(pieces[0]).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let featureId = featureId(path: rawPath) else { return nil }
        var state = FeatureState.success
        if pieces.count > 1 {
            for pair in pieces[1].split(separator: "&") {
                let bits = pair.split(separator: "=", maxSplits: 1)
                if bits.first == "state", bits.count == 2, let parsed = FeatureState(rawValue: String(bits[1])) {
                    state = parsed
                }
            }
        }
        return Route(featureId: featureId, state: state)
    }

    static func featureId(path: String) -> String? {
        switch path {
        case "dev/hello": "hello"
        case "dev/schedule-sheet": "schedule-sheet"
        case "dev/cold-start": "cold-start"
        case "dev/pace-estimate": "pace-estimate"
        case "dev/crew-sheet-export": "crew-sheet-export"
        case "dev/outbox": "outbox-status"
        case "dev/auth-signed-out": "auth-sign-in"
        case "dev/join-crew": "join-crew"
        case "dev/athlete-setup": "athlete-setup"
        case "dev/onboarding-notifications": "onboarding-notifications"
        case "dev/check-in": "check-in"
        case "dev/course-settings": "course-settings"
        case "dev/pace-stop-edit": "pace-stop-edit"
        case "dev/readouts-incidents": "readouts-incidents"
        case "dev/gpx-import-progress": "gpx-import"
        case "dev/map": "map-track"
        case "dev/map-checkpoint-pick": "map-checkpoint-pick"
        case "dev/map-navigate": "map-navigate"
        case "dev/location-heartbeat": "location-heartbeat"
        case "dev/runner-track": "runner-track"
        case "dev/live-eta": "live-eta"
        case "dev/chat": "chat-thread"
        case "dev/chat-notification-prefs": "chat-notification-prefs"
        case "dev/push-registration": "push-registration"
        case "dev/profile": "profile"
        case "dev/room-members": "room-members"
        case "dev/activity-import": "activity-import"
        case "dev/run-share-import": "run-share-import"
        case "dev/strava": ClientFeatureFlags.stravaEnabled ? "strava" : nil
        case "dev/account-deletion": "account-deletion"
        case "dev/race-delete": "race-delete"
        case "dev/app-shell": "app-shell"
        case "dev/loader": "brand-loader"
        case "dev/billing-purchase": "billing-purchase"
        case "dev/billing-upgrade": "billing-upgrade"
        case "dev/billing-redeem": "billing-redeem"
        case "dev/billing-web-checkout": "billing-web-checkout"
        case "dev/onboarding-runner-setup": "onboarding-runner-setup"
        case "dev/onboarding-race-preview": "onboarding-race-preview"
        case "dev/onboarding-runner-tour": "onboarding-runner-tour"
        case "dev/onboarding-crew": "onboarding-crew"
        case "dev/race-rename": "race-rename"
        case "dev/course-locked": "course-locked"
        case "dev/invite-share": "invite-share"
        case "dev/join-link": "join-link"
        default: nil
        }
    }
}
