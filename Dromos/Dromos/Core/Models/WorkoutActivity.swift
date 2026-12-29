// WorkoutActivity.swift
import Foundation

/// The database UUID identifies a match. The HealthKit UUID identifies an upload across retries.
nonisolated struct WorkoutActivity: Codable, Identifiable, Sendable {
    let id: UUID
    let userId: UUID
    let externalId: String
    let activityType: String
    let normalizedSport: String?
    var name: String?
    let startDate: Date
    let endDate: Date
    let startDateLocal: String
    let durationSeconds: Int
    let elapsedSeconds: Int
    var tzOffsetMinutes: Int?
    var distanceMeters: Double?
    var activeEnergyKcal: Double?
    var averageHeartrate: Double?
    var maxHeartrate: Double?
    var averageSpeed: Double?
    var averageWatts: Double?
    var averageCadence: Double?
    var swimmingStrokes: Int?
    var elevationGainMeters: Double?
    var isIndoor: Bool?
    var sourceBundleId: String?
    var sourceName: String?
    var routePolyline: String?
    var isAppleWatch = false
    var isDeleted = false
    var isDuplicate = false
    var updatedAt: Date?

    // A replay can replace the intervals while keeping the same database UUID.
    struct BreakdownKey: Equatable {
        let id: UUID
        let updatedAt: Date?
    }

    var breakdownKey: BreakdownKey { BreakdownKey(id: id, updatedAt: updatedAt) }

    // Postgres timestamp without time zone represents the day at the workout location.
    var localDay: Date? {
        let parts = startDateLocal.prefix(10).split(separator: "-").compactMap { Int($0) }
        guard parts.count == 3 else { return nil }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .current
        return calendar.date(from: DateComponents(year: parts[0], month: parts[1], day: parts[2]))
    }

    var sportIcon: String {
        switch normalizedSport {
        case "swim": return "figure.pool.swim"
        case "bike": return "bicycle"
        case "run": return "figure.run"
        case "strength": return "figure.strengthtraining.traditional"
        default: return "figure.mixed.cardio"
        }
    }

    var displayName: String {
        if let text = name?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty { return text }
        switch normalizedSport {
        case "swim": return "Swim"
        case "bike": return "Bike"
        case "run": return "Run"
        case "strength": return "Strength"
        default: return activityType.capitalized
        }
    }
}
