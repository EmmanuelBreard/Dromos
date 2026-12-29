import Foundation

/// The bars to count and render for one activity, in the repository's recorded order.
struct WorkoutSplits {
    let sport: String?
    let laps: [WorkoutLap]
    private let segmentLabels: [String?]
    var usesRecordedSegments: Bool { !segmentLabels.isEmpty }
    var usesKilometers: Bool { !usesRecordedSegments }

    init(segments: [RecordedSegment], sport: String?) {
        self.sport = sport
        // A standing recovery may have no distance samples at all.
        segmentLabels = segments.map(\.label)
        laps = segments.map(\.metrics)
    }

    init(laps: [WorkoutLap], sport: String?) {
        self.sport = sport
        segmentLabels = []
        self.laps = Self.kilometerSplits(laps.filter {
            guard let distance = $0.distance else { return false }
            return distance.isFinite && distance > 0 && $0.elapsedTime > 0
        })
    }

    func title(at index: Int) -> String {
        if usesRecordedSegments {
            let label = segmentLabels[index].map { " · \($0)" } ?? ""
            return "SEGMENT \(index + 1)\(label)"
        }
        return "KM \(index + 1)"
    }

    /// Use one time scale for all performed intervals, including standing recoveries.
    /// Use distance for kilometer splits.
    var axisValues: [Double] {
        laps.map { usesRecordedSegments ? Double($0.elapsedTime) : ($0.distance ?? 0) }
    }

    func barWidths(availableWidth: CGFloat) -> [CGFloat] {
        let weights = axisValues
        let total = weights.reduce(0, +)
        let widths = weights.map { weight in
            let share = total > 0 ? weight / total : 1 / Double(weights.count)
            return max(CGFloat(share) * availableWidth, usesRecordedSegments ? 4 : 2)
        }
        // Fit any short bars that hit the visibility floor back inside the graph.
        let scale = availableWidth / max(widths.reduce(0, +), 1)
        return widths.map { $0 * scale }
    }

    private static func kilometerSplits(_ laps: [WorkoutLap]) -> [WorkoutLap] {
        let kilometer = 1_000.0
        // Accept recorded boundaries within 1% without moving time between adjacent splits.
        let tolerance = 10.0
        guard let last = laps.last, let lastDistance = last.distance else { return [] }
        if lastDistance <= kilometer + tolerance, (laps.count == 1 || lastDistance > tolerance),
           laps.dropLast().allSatisfy({ abs(($0.distance ?? 0) - kilometer) <= tolerance }) {
            return laps
        }

        var result: [WorkoutLap] = []
        var split = Split()
        for lap in laps {
            guard let distance = lap.distance else { continue }
            var remaining = distance
            while remaining > 0 {
                // Wait for the next piece before closing a near-km split, so e.g.
                // 998 m followed by 2 m doesn't produce a second bar.
                let fits = split.distance + remaining <= kilometer + tolerance
                if !fits && split.distance >= kilometer - tolerance {
                    result.append(split.lap(activityId: lap.activityId, index: result.count))
                    split = Split()
                    continue
                }
                let meters = fits ? remaining : kilometer - split.distance
                split.add(lap, meters: meters, distance: distance, remaining: remaining)
                remaining -= meters
            }
        }
        result.append(split.lap(activityId: last.activityId, index: result.count))
        return result
    }

    private struct Split {
        var distance = 0.0
        var elapsed = 0
        var moving = 0
        var preciseMoving = 0.0
        var heartRate = WeightedMean()
        var watts = WeightedMean()
        var cadence = WeightedMean()
        var maxHeartRate: Double?

        mutating func add(_ lap: WorkoutLap, meters: Double, distance: Double, remaining: Double) {
            // Round at the cut points so integer seconds across pieces add up to the source lap.
            func seconds(_ total: Int) -> Int {
                let before = Double(total) * (remaining / distance)
                let after = Double(total) * ((remaining - meters) / distance)
                return Int(before.rounded()) - Int(after.rounded())
            }

            let fraction = meters / distance
            let duration = Double(lap.elapsedTime) * fraction
            self.distance += meters
            elapsed += seconds(lap.elapsedTime)
            moving += seconds(lap.movingTime)
            preciseMoving += Double(lap.movingTime) * fraction
            heartRate.add(lap.averageHeartrate, duration: duration)
            watts.add(lap.averageWatts, duration: duration)
            cadence.add(lap.averageCadence, duration: duration)
            if let peak = lap.maxHeartrate { maxHeartRate = max(maxHeartRate ?? peak, peak) }
        }

        func lap(activityId: UUID, index: Int) -> WorkoutLap {
            WorkoutLap(
                id: UUID(), activityId: activityId, lapIndex: index,
                elapsedTime: elapsed, movingTime: moving, distance: distance,
                averageSpeed: preciseMoving > 0 ? distance / preciseMoving : nil,
                averageCadence: cadence.value, averageWatts: watts.value,
                averageHeartrate: heartRate.value, maxHeartrate: maxHeartRate
            )
        }
    }

    private struct WeightedMean {
        var sum = 0.0
        var weight = 0.0
        var value: Double? { weight > 0 ? sum / weight : nil }

        mutating func add(_ value: Double?, duration: Double) {
            guard let value else { return }
            sum += value * duration
            weight += duration
        }
    }
}
