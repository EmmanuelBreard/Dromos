import Foundation

/// One performed interval. WorkoutSegment is already the planned template model.
nonisolated struct RecordedSegment: Codable, Sendable {
    static let gapLabel = "Gap"

    let id: UUID
    let activityId: UUID
    let segmentIndex: Int
    let source: String
    let startOffset: TimeInterval
    let label: String?
    let elapsedTime: Int
    let movingTime: Int
    let distance: Double?
    let averageSpeed: Double?
    let averageCadence: Double?
    let averageWatts: Double?
    let averageHeartrate: Double?
    let maxHeartrate: Double?

    init(metrics: WorkoutLap, source: String, startOffset: TimeInterval, label: String?) {
        id = metrics.id
        activityId = metrics.activityId
        segmentIndex = metrics.lapIndex
        self.source = source
        self.startOffset = startOffset
        self.label = label
        elapsedTime = metrics.elapsedTime
        movingTime = metrics.movingTime
        distance = metrics.distance
        averageSpeed = metrics.averageSpeed
        averageCadence = metrics.averageCadence
        averageWatts = metrics.averageWatts
        averageHeartrate = metrics.averageHeartrate
        maxHeartrate = metrics.maxHeartrate
    }

    /// Preserve the recorded order and metrics for the existing intensity calculator.
    var metrics: WorkoutLap {
        WorkoutLap(
            id: id, activityId: activityId, lapIndex: segmentIndex,
            elapsedTime: elapsedTime, movingTime: movingTime, distance: distance,
            averageSpeed: averageSpeed, averageCadence: averageCadence, averageWatts: averageWatts,
            averageHeartrate: averageHeartrate, maxHeartrate: maxHeartrate
        )
    }
}
