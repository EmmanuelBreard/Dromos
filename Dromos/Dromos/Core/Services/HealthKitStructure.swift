import Foundation
import HealthKit
import WorkoutKit

extension HealthKitStructure {
    @MainActor
    init(workout: HKWorkout, source: SegmentSelection.Source) async {
        func seconds(_ duration: TimeInterval) -> Double { (duration * 1_000).rounded() / 1_000 }
        func offset(_ date: Date) -> Double { seconds(date.timeIntervalSince(workout.startDate)) }
        let activities = workout.workoutActivities.map { activity in
            let metadata = activity.metadata?.compactMapValues { value -> String? in
                switch value {
                case let text as String: return String(text.prefix(128))
                case let number as NSNumber: return number.stringValue
                case let date as Date: return date.ISO8601Format()
                case let uuid as UUID: return uuid.uuidString
                default: return nil
                }
            }
            return Activity(
                start: offset(activity.startDate), end: activity.endDate.map(offset),
                duration: seconds(activity.duration), activityType: activity.workoutConfiguration.activityType.rawValue,
                metadata: metadata?.isEmpty == false ? metadata : nil
            )
        }
        var intervals: [String: [[Double]]] = [:]
        for event in workout.workoutEvents ?? [] {
            let interval = event.dateInterval
            intervals[Self.name(event.type), default: []].append([offset(interval.start), offset(interval.end)])
        }

        // Keep a failed lookup distinct from a successful read with no plan.
        let hasWorkoutPlan: Bool?
        let workoutPlan: String?
        do {
            let plan = try await workout.workoutPlan
            hasWorkoutPlan = plan != nil
            workoutPlan = plan.map(Self.summary)
        } catch {
            hasWorkoutPlan = nil
            workoutPlan = "unavailable"
        }
        self.init(
            activityCount: activities.count, activities: activities,
            eventCounts: intervals.mapValues(\.count), eventIntervals: intervals,
            lapCount: intervals["lap"]?.count ?? 0, hasWorkoutPlan: hasWorkoutPlan,
            workoutPlan: workoutPlan, chosenSource: source.rawValue
        )
    }

    private static func name(_ type: HKWorkoutEventType) -> String {
        switch type {
        case .lap: return "lap"
        case .segment: return "segment"
        case .marker: return "marker"
        case .pause: return "pause"
        case .resume: return "resume"
        case .motionPaused: return "motionPaused"
        case .motionResumed: return "motionResumed"
        case .pauseOrResumeRequest: return "pauseOrResumeRequest"
        @unknown default: return "event_\(type.rawValue)"
        }
    }

    private static func summary(_ plan: WorkoutPlan) -> String {
        func goal(_ goal: WorkoutGoal) -> String {
            switch goal {
            case .open: return "open"
            case let .time(value, unit): return "\(value) \(unit.symbol)"
            case let .distance(value, unit): return "\(value) \(unit.symbol)"
            case let .energy(value, unit): return "\(value) \(unit.symbol)"
            case let .poolSwimDistanceWithTime(distance, time): return "\(distance) in \(time)"
            @unknown default: return "unknown"
            }
        }
        switch plan.workout {
        case .custom(let custom):
            var parts = ["custom"]
            if let warmup = custom.warmup { parts.append("warmup \(goal(warmup.goal))") }
            for block in custom.blocks {
                let steps = block.steps.map { "\($0.purpose) \(goal($0.step.goal))" }
                parts.append("\(block.iterations)x [\(steps.joined(separator: ", "))]")
            }
            if let cooldown = custom.cooldown { parts.append("cooldown \(goal(cooldown.goal))") }
            return parts.joined(separator: " · ")
        case .goal(let single): return "goal \(goal(single.goal))"
        case .pacer(let pacer): return "pacer \(pacer.distance) in \(pacer.time)"
        case .swimBikeRun(let multi): return "multisport \(multi.activities)"
        @unknown default: return "unknown"
        }
    }
}
