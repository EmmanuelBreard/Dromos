import Foundation

/// Only performed intervals are candidates. A WorkoutKit goal has no recorded boundaries.
nonisolated struct SegmentSelection {
    enum Source: String, Sendable {
        case workoutActivities = "workout_activities"
        case segmentEvents = "segment_events"
        case markerEvents = "marker_events"
        case manualLaps = "manual_laps"
        case none
    }

    struct Part {
        let interval: DateInterval
        var label: String?
        var lap: WorkoutLap?
    }

    struct Lap {
        let interval: DateInterval
        let metrics: WorkoutLap
    }

    let source: Source
    let parts: [Part]

    /// HealthKit can leave the last activity open, or omit an end before a new activity.
    static func activityIntervals(
        _ activities: [(start: Date, end: Date?)], workoutEnd: Date
    ) -> [DateInterval] {
        let ordered = activities.sorted { $0.start < $1.start }
        var result: [DateInterval] = []
        for (index, activity) in ordered.enumerated() {
            let end = activity.end ?? (index + 1 < ordered.count ? ordered[index + 1].start : workoutEnd)
            guard end > activity.start else { return [] }
            result.append(DateInterval(start: activity.start, end: end))
        }
        return result
    }

    /// A point marker closes the preceding lap. The workout end closes the final lap.
    static func buildLaps(
        workout: DateInterval, events: [DateInterval], measure: (DateInterval, Int) -> WorkoutLap
    ) -> (splits: [WorkoutLap], recorded: [Lap]) {
        var splits: [WorkoutLap] = []
        var recorded: [Lap] = []
        func appendLap(_ interval: DateInterval) {
            let metrics = measure(interval, splits.count)
            splits.append(metrics)
            recorded.append(Lap(interval: interval, metrics: metrics))
        }

        var cursor = workout.start
        var clipped = false
        for event in events.sorted(by: { $0.start < $1.start }) {
            let start = event.duration > 0 ? max(cursor, event.start) : cursor
            let end = min(event.end, workout.end)
            guard end > start else {
                if event.duration > 0 { clipped = true }
                continue
            }
            appendLap(DateInterval(start: start, end: end))
            if event.end != end || (event.duration > 0 && event.start != start) { clipped = true }
            cursor = end
        }
        if !events.isEmpty, cursor < workout.end {
            appendLap(DateInterval(start: cursor, end: workout.end))
        }
        // Never promote a partition that had to be truncated to remove an overlap.
        return (splits, clipped ? [] : recorded)
    }

    static func select(
        workout: DateInterval, activities: [DateInterval], segmentEvents: [DateInterval],
        markerEvents: [DateInterval] = [], laps: [Lap]
    ) -> Self {
        // Never clip or split overlapping (including nested) segments to make them fit.
        func ordered(_ intervals: [DateInterval]) -> [DateInterval]? {
            guard intervals.count >= 2 else { return nil }
            let sorted = intervals.sorted { $0.start < $1.start }
            var cursor = workout.start
            for interval in sorted {
                guard interval.duration > 0, interval.start >= cursor, interval.end <= workout.end else {
                    return nil
                }
                cursor = interval.end
            }
            return sorted
        }

        if let activities = ordered(activities) {
            var parts: [Part] = []
            var cursor = workout.start
            // HealthKit permits implicit rests between activities. Their purpose is unknown.
            func includeGap(until end: Date) {
                if end.timeIntervalSince(cursor) > 5 {
                    parts.append(Part(interval: DateInterval(start: cursor, end: end), label: RecordedSegment.gapLabel))
                }
            }
            for activity in activities {
                includeGap(until: activity.start)
                parts.append(Part(interval: activity))
                cursor = activity.end
            }
            includeGap(until: workout.end)
            return Self(source: .workoutActivities, parts: parts)
        }
        if let events = ordered(segmentEvents) {
            return Self(source: .segmentEvents, parts: events.map { Part(interval: $0) })
        }
        if let parts = markerParts(markerEvents, workout: workout) {
            return Self(source: .markerEvents, parts: parts)
        }
        if let manual = manualLaps(laps, workout: workout) {
            return Self(source: .manualLaps, parts: manual.map { Part(interval: $0.interval, lap: $0.metrics) })
        }
        return Self(source: .none, parts: [])
    }

    /// Apple Watch records manual segment taps as points, including occasional duplicate taps.
    private static func markerParts(_ events: [DateInterval], workout: DateInterval) -> [Part]? {
        var parts: [Part] = []
        var cursor = workout.start
        for marker in events.map(\.start).sorted() {
            guard marker.timeIntervalSince(cursor) > 5, workout.end.timeIntervalSince(marker) > 5 else { continue }
            parts.append(Part(interval: DateInterval(start: cursor, end: marker)))
            cursor = marker
        }
        guard !parts.isEmpty else { return nil }
        parts.append(Part(interval: DateInterval(start: cursor, end: workout.end)))
        return parts
    }

    /// An actual finish event may be followed by empty markers.
    /// Only interior boundaries of a continuous, measured series are evidence of a tap.
    private static func manualLaps(_ laps: [Lap], workout: DateInterval) -> [Lap]? {
        guard let finish = laps.lastIndex(where: { ($0.metrics.distance ?? 0) > 0 }), finish > 0 else { return nil }
        var cursor = workout.start
        var meters = 0.0
        var offGrid = 0
        for (index, lap) in laps.enumerated() {
            guard lap.interval.start == cursor, lap.interval.duration > 0, lap.interval.end <= workout.end,
                  let distance = lap.metrics.distance, distance.isFinite, distance >= 0 else { return nil }
            cursor = lap.interval.end
            // A stationary interval can be a real recovery but adds no distance evidence.
            guard index < finish, distance > 0 else { continue }
            meters += distance
            // Check individual lengths too, in case small errors accumulate over a long run.
            if !onAutomaticGrid(meters) && !onAutomaticGrid(distance) { offGrid += 1 }
        }
        // A stray noisy mark among automatic splits is insufficient.
        guard offGrid * 2 > finish else { return nil }
        return Array(laps[...finish])
    }

    private static func onAutomaticGrid(_ meters: Double) -> Bool {
        // Check the union of both grids, allowing 1% drift bounded to 30–100 meters.
        let tolerance = min(100, max(30, meters * 0.01))
        return [1_000.0, 1_609.344].contains { unit in
            abs(meters - (meters / unit).rounded() * unit) <= tolerance
        }
    }
}
