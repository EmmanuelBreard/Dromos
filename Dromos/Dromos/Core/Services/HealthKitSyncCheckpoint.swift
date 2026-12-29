import Foundation

/// A schema replay rereads the original window. Only ordinary incremental syncs
/// may resume from a partially uploaded set of pages.
@MainActor
final class HealthKitSyncCheckpoint {
    private static let schemaVersion = 2
    private let defaults: UserDefaults
    private let key: String
    private let replay: Bool
    let start: Date
    private(set) var anchor: Data?

    init(userId: UUID, defaults: UserDefaults) {
        self.defaults = defaults
        key = "health.anchor.\(userId)"
        replay = defaults.integer(forKey: key + ".version") < Self.schemaVersion
        if replay { defaults.removeObject(forKey: key) }
        anchor = defaults.data(forKey: key)
        start = defaults.object(forKey: key + ".start") as? Date ?? Date().addingTimeInterval(-90 * 86_400)
        defaults.set(start, forKey: key + ".start")
    }

    func uploadedPage(anchor: Data) {
        self.anchor = anchor
        if !replay { defaults.set(anchor, forKey: key) }
    }

    func run(_ pull: () async throws -> Bool) async throws -> Bool {
        let hasWorkouts = try await pull()
        try Task.checkCancellation()
        if replay, let anchor {
            defaults.set(anchor, forKey: key)
            defaults.set(Self.schemaVersion, forKey: key + ".version")
        }
        return hasWorkouts
    }
}
