import Foundation

/// PostgREST applies convertToSnakeCase to these RPC parameters and their nested models.
nonisolated struct HealthKitUpload: Encodable, Sendable {
    let pWorkout: WorkoutActivity
    let pLaps: [WorkoutLap]
    let pDelete: Bool
    let pSegments: [RecordedSegment]
    let pStructure: HealthKitStructure
}

/// Upload-only diagnostic. Times are seconds relative to the workout start, rounded to ms.
nonisolated struct HealthKitStructure: Encodable, Sendable {
    struct Activity: Encodable, Sendable {
        let start: Double
        let end: Double?
        let duration: Double
        let activityType: UInt
        let metadata: [String: String]?
    }

    let activityCount: Int
    let activities: [Activity]
    let eventCounts: [String: Int]
    /// Each pair is [start, end], grouped by event type to avoid repeating keys.
    let eventIntervals: [String: [[Double]]]
    let lapCount: Int
    let hasWorkoutPlan: Bool?
    let workoutPlan: String?
    let chosenSource: String
}
