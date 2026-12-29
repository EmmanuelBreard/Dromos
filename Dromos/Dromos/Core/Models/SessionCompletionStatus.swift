// SessionCompletionStatus.swift
import Foundation

enum SessionCompletionStatus {
    case planned
    case completed(activity: WorkoutActivity)
    case missed
}

struct SessionMatchResult {
    let statuses: [UUID: SessionCompletionStatus]
    let unscheduledByDay: [Date: [WorkoutActivity]]
}

enum SessionMatcher {
    static func match(
        sessions: [(session: PlanSession, date: Date)],
        activities: [WorkoutActivity],
        today: Date = Date()
    ) -> [UUID: SessionCompletionStatus] {
        matchWithUnscheduled(sessions: sessions, activities: activities, today: today).statuses
    }

    static func matchWithUnscheduled(
        sessions: [(session: PlanSession, date: Date)],
        activities: [WorkoutActivity],
        today: Date = Date()
    ) -> SessionMatchResult {
        let calendar = Calendar.current
        var seen = Set<String>()
        var remaining: [Date: [WorkoutActivity]] = [:]
        for activity in activities where !activity.isDeleted && !activity.isDuplicate {
            guard let date = activity.localDay, seen.insert(activity.externalId).inserted else { continue }
            remaining[calendar.startOfDay(for: date), default: []].append(activity)
        }

        // Reserve persisted matches first so a second session cannot steal a workout's feedback.
        var statuses: [UUID: SessionCompletionStatus] = [:]
        let ordered = sessions.filter { $0.session.matchedWorkoutId != nil }
            + sessions.filter { $0.session.matchedWorkoutId == nil }
        for (session, date) in ordered {
            let day = calendar.startOfDay(for: date)
            let candidates = remaining[day, default: []].filter {
                ["run", "bike", "swim"].contains(session.sport) && $0.normalizedSport == session.sport
            }
            let target = session.durationMinutes * 60
            let closest = candidates.min { abs($0.durationSeconds - target) < abs($1.durationSeconds - target) }
            if let best = candidates.first(where: { $0.id == session.matchedWorkoutId }) ?? closest {
                remaining[day]?.removeAll { $0.id == best.id }
                statuses[session.id] = .completed(activity: best)
            } else {
                statuses[session.id] = day < calendar.startOfDay(for: today) ? .missed : .planned
            }
        }
        return SessionMatchResult(statuses: statuses, unscheduledByDay: remaining.filter { !$0.value.isEmpty })
    }
}
