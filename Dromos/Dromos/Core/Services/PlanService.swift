//
//  PlanService.swift
//  Dromos
//
//  Created by Emmanuel Breard on 01/02/2026.
//

import Combine
import Foundation
import Supabase

/// Loads the active plan and coordinates rescheduling and feedback.
@MainActor
final class PlanService: ObservableObject {

    // MARK: - Published Properties

    @Published private(set) var revision = 0
    @Published var errorMessage: String?

    /// Current training plan, nil if not loaded.
    @Published private(set) var trainingPlan: TrainingPlan?

    /// Whether plan data is currently being fetched.
    @Published private(set) var isLoadingPlan: Bool = false

    /// Whether a session move is in flight (prevents concurrent move races).
    @Published private(set) var isMovingSession: Bool = false

    /// True while `generatePendingFeedback` is in flight. Guards against concurrent
    /// runs when multiple sync completions overlap (DRO-278).
    @Published private(set) var isGeneratingFeedback: Bool = false

    // MARK: - Private Properties

    private let client = SupabaseClientProvider.client

    // MARK: - Public Methods

    /// Fetch the full training plan for a user.
    /// Performs a nested query to fetch training_plans → plan_weeks → plan_sessions.
    /// - Parameter userId: The user's ID
    /// - Throws: Error if fetch fails
    func fetchFullPlan(userId: UUID) async throws {
        isLoadingPlan = true
        errorMessage = nil

        defer { isLoadingPlan = false }

        do {
            try await loadPlan(userId: userId)
        } catch {
            errorMessage = "Failed to load training plan"
            throw error
        }
    }

    private func loadPlan(userId: UUID) async throws {
        let plans: [TrainingPlan] = try await client.from("training_plans")
            .select("*, plan_weeks(*, plan_sessions(*))")
            .eq("user_id", value: userId.uuidString)
            .eq("status", value: "active")
            .execute().value
        if var plan = plans.first {
            sortPlan(&plan)
            trainingPlan = plan
        } else {
            trainingPlan = nil
        }
        revision += 1
    }

    func clearPlan() {
        trainingPlan = nil
        errorMessage = nil
    }

    /// Move a session to a new day/week at a specific index, with optimistic local mutation and Supabase persistence.
    /// Handles both cross-day moves and same-day reorders.
    /// On RPC failure, restores the previous state and sets `errorMessage`.
    /// - Parameters:
    ///   - sessionId: The ID of the session to move
    ///   - toDay: Destination weekday
    ///   - toWeekId: The UUID of the destination week
    ///   - atIndex: The position in the destination day's session list to insert at
    func moveSession(sessionId: UUID, toDay: Weekday, toWeekId: UUID, atIndex: Int) async {
        guard !isMovingSession else { return }
        guard var plan = trainingPlan else { return }

        isMovingSession = true
        defer { isMovingSession = false }

        // Snapshot for rollback
        let snapshot = plan
        let toDayName = toDay.fullName

        // --- Locate source session ---
        guard
            let srcWeekIndex = plan.planWeeks.firstIndex(where: { $0.planSessions.contains(where: { $0.id == sessionId }) }),
            let srcSessionIndex = plan.planWeeks[srcWeekIndex].planSessions.firstIndex(where: { $0.id == sessionId })
        else { return }

        // --- Validate destination week exists before any mutation ---
        guard let dstWeekIndex = plan.planWeeks.firstIndex(where: { $0.id == toWeekId }) else {
            assertionFailure("moveSession: destination week \(toWeekId) not found in plan")
            return
        }

        // --- Extract and update the session ---
        var session = plan.planWeeks[srcWeekIndex].planSessions[srcSessionIndex]
        let srcDay = session.day
        let srcWeekId = session.weekId
        let isSameDay = srcDay == toDayName && srcWeekId == toWeekId

        // No-op check: same day, same position
        if isSameDay {
            let currentOrder = session.orderInDay
            let dayCount = plan.planWeeks[srcWeekIndex].planSessions.filter { $0.day == srcDay }.count
            let clamped = max(0, min(atIndex, dayCount - 1))
            if clamped == currentOrder { return }
        }

        session.day = toDayName
        session.weekId = toWeekId

        // --- Mutate source week ---
        plan.planWeeks[srcWeekIndex].planSessions.remove(at: srcSessionIndex)

        // Recalculate orderInDay for source day after removal (skip if same day — handled below)
        if !isSameDay {
            let srcDaySessions = plan.planWeeks[srcWeekIndex].planSessions
                .filter { $0.day == srcDay }
                .sorted { $0.orderInDay < $1.orderInDay }

            for (i, s) in srcDaySessions.enumerated() {
                if let idx = plan.planWeeks[srcWeekIndex].planSessions.firstIndex(where: { $0.id == s.id }) {
                    plan.planWeeks[srcWeekIndex].planSessions[idx].orderInDay = i
                }
            }
        }

        // --- Insert session into destination day at requested index ---
        var dstDaySessions = plan.planWeeks[dstWeekIndex].planSessions
            .filter { $0.day == toDayName }
            .sorted { $0.orderInDay < $1.orderInDay }

        let clampedIndex = max(0, min(atIndex, dstDaySessions.count))
        dstDaySessions.insert(session, at: clampedIndex)

        // Recalculate orderInDay sequentially for the entire destination day
        for (i, s) in dstDaySessions.enumerated() {
            if s.id == session.id {
                var updated = s
                updated.orderInDay = i
                plan.planWeeks[dstWeekIndex].planSessions.append(updated)
            } else if let idx = plan.planWeeks[dstWeekIndex].planSessions.firstIndex(where: { $0.id == s.id }) {
                plan.planWeeks[dstWeekIndex].planSessions[idx].orderInDay = i
            }
        }

        // Re-sort affected weeks to maintain the array order invariant from fetchFullPlan
        sortWeekSessions(&plan.planWeeks[dstWeekIndex])
        if !isSameDay {
            sortWeekSessions(&plan.planWeeks[srcWeekIndex])
        }

        // --- Apply optimistic update ---
        trainingPlan = plan

        // --- Build RPC payload ---
        var affectedSessions: [PlanSession] = []

        if !isSameDay {
            let srcDayUpdated = plan.planWeeks[srcWeekIndex].planSessions.filter { $0.day == srcDay }
            affectedSessions.append(contentsOf: srcDayUpdated)
        }

        let dstDayUpdated = plan.planWeeks[dstWeekIndex].planSessions.filter { $0.day == toDayName }
        affectedSessions.append(contentsOf: dstDayUpdated)

        // Deduplicate by ID
        var seen = Set<UUID>()
        affectedSessions = affectedSessions.filter { seen.insert($0.id).inserted }

        let sessionUpdates: [SessionReorderItem] = affectedSessions.map { s in
            SessionReorderItem(id: s.id.uuidString, day: s.day, weekId: s.weekId.uuidString, orderInDay: s.orderInDay)
        }

        // --- Persist to Supabase ---
        do {
            try await client.rpc("reorder_sessions", params: ["session_updates": sessionUpdates]).execute()
            revision += 1
        } catch {
            trainingPlan = snapshot
            errorMessage = "Failed to save session order. Please try again."
        }
    }

    /// Returns per-sport (done, total) totals in minutes for a single week.
    ///
    /// - `total` = sum of `session.durationMinutes` grouped by `lower(session.sport)`.
    /// - `done`  = sum of `Int(activity.durationSeconds / 60)` for sessions matched to a HealthKit
    ///   activity via `SessionMatcher.matchWithUnscheduled()`, PLUS unscheduled activity
    ///   minutes for any swim / bike / run activity not consumed by a planned session match.
    ///   Unscheduled minutes add to `done` only — `total` (the plan denominator) is unchanged.
    ///   Overshoot (done > total) is intentional and already handled by `SportProgressStrip`
    ///   (bar clamps to 100%, numbers display honestly as e.g. "0:30 / 0:00").
    ///
    /// Brick sessions count toward their single `sport` field (no double-counting).
    /// Sports outside swim/bike/run (e.g. strength, race) are intentionally ignored — the
    /// strip only renders SWIM / BIKE / RUN columns. Result keys are always present (zeros
    /// when no planned sessions of that sport exist).
    ///
    /// An activity is either matched (planned `.completed`) OR unscheduled — never both.
    /// `matchWithUnscheduled` guarantees this via the consume/dedup loop; we don't re-add
    /// matched activities.
    ///
    /// Pure function: no published-state mutation, no I/O.
    // TODO(follow-up): Promote (done, total) to a shared `SportTotals` struct returned directly,
    // once a 2nd caller appears. The view currently re-wraps in SportProgressStrip.SportTotals.
    func weeklySportTotals(
        for week: PlanWeek,
        with activities: [WorkoutActivity]
    ) -> [String: (done: Int, total: Int)] {

        var result: [String: (done: Int, total: Int)] = [
            "swim": (0, 0), "bike": (0, 0), "run": (0, 0)
        ]

        // SessionMatcher needs each session paired with its resolved calendar date so it can
        // group by (sport, day). Resolve via Weekday(fullName:).date(relativeTo: weekStart).
        // Sessions whose `day` doesn't parse or whose week has no startDate are skipped from
        // matching but still counted in `total` — matching only affects the `done` numerator.
        let weekStart = week.startDateAsDate
        var sessionsForMatcher: [(session: PlanSession, date: Date)] = []
        sessionsForMatcher.reserveCapacity(week.planSessions.count)
        if let weekStart {
            for session in week.planSessions {
                guard let weekday = Weekday(fullName: session.day) else { continue }
                sessionsForMatcher.append((session, weekday.date(relativeTo: weekStart)))
            }
        }

        // DRO-305 (Phase 6): switch to matchWithUnscheduled so we can fold unscheduled
        // activity minutes into the `done` numerator without a second matching pass.
        let matchResult = SessionMatcher.matchWithUnscheduled(
            sessions: sessionsForMatcher,
            activities: activities
        )

        // Planned sessions: accumulate total minutes and done minutes for completed ones.
        for session in week.planSessions {
            let key = session.sport.lowercased()
            // Explicit allowlist: strip only renders SWIM / BIKE / RUN. Skips strength, race, etc.
            guard ["swim", "bike", "run"].contains(key) else { continue }
            result[key, default: (0, 0)].total += session.durationMinutes
            if case .completed(let activity) = matchResult.statuses[session.id] ?? .planned {
                result[key, default: (0, 0)].done += Int((Double(activity.durationSeconds) / 60.0).rounded())
            }
        }

        // Only triathlon workouts contribute to the three progress bars.
        let trackedSports: Set<String> = ["swim", "bike", "run"]
        for activity in matchResult.unscheduledByDay.values.flatMap({ $0 }) {
            guard let sport = activity.normalizedSport?.lowercased(),
                  trackedSports.contains(sport) else { continue }
            result[sport, default: (0, 0)].done += Int((Double(activity.durationSeconds) / 60.0).rounded())
        }

        return result
    }

    /// Silently refreshes the training plan without showing a loading spinner.
    /// Used for background updates (e.g. feedback generation) that should not disrupt the UI.
    func refreshPlan(userId: UUID) async {
        try? await loadPlan(userId: userId)
    }

    func generatePendingFeedback(repository: ActivityRepository) async {
        guard let plan = trainingPlan else { return }
        guard !isGeneratingFeedback else { return }
        isGeneratingFeedback = true
        defer { isGeneratingFeedback = false }

        let sessionsWithDates: [(session: PlanSession, date: Date)] = plan.planWeeks
            .flatMap { week -> [(session: PlanSession, date: Date)] in
                guard let weekStart = week.startDateAsDate else { return [] }
                return week.planSessions.compactMap { session in
                    guard let weekday = Weekday(fullName: session.day) else { return nil }
                    return (session, weekday.date(relativeTo: weekStart))
                }
            }

        let dates = sessionsWithDates.map(\.date)
        guard let minDate = dates.min(), let maxDate = dates.max() else { return }
        let endDate = Calendar.current.date(byAdding: .day, value: 1, to: maxDate) ?? maxDate

        let activities = await repository.fetchActivities(from: minDate, to: endDate)
        let statuses = SessionMatcher.match(sessions: sessionsWithDates, activities: activities)

        // Build a sessionId → (session, date) lookup once so we can sort + skip the
        // linear scan inside the loop.
        let sessionsById: [UUID: (session: PlanSession, date: Date)] = Dictionary(
            sessionsWithDates.map { ($0.session.id, $0) },
            uniquingKeysWith: { first, _ in first }
        )

        // Most-recent-first so newly completed sessions get feedback before older backfill.
        let pending: [(sessionId: UUID, activityId: UUID, date: Date)] = statuses.compactMap { (sessionId, status) in
            guard case .completed(let activity) = status else { return nil }
            guard let pair = sessionsById[sessionId], pair.session.feedback == nil || pair.session.matchedWorkoutId != activity.id else { return nil }
            return (sessionId, activity.id, pair.date)
        }
        .sorted { $0.date > $1.date }

        var didGenerate = false
        for item in pending {
            guard !Task.isCancelled, client.auth.currentUser?.id == plan.userId else { break }
            do {
                try await repository.generateSessionFeedback(sessionId: item.sessionId, activityId: item.activityId)
                didGenerate = true
            } catch {
                if let failure = error as? FunctionsError, case .httpError(429, _) = failure { break }
            }
        }
        if didGenerate { await refreshPlan(userId: plan.userId) }
    }

    // MARK: - Private Helpers

    /// Sorts a plan's weeks by weekNumber, and each week's sessions by day order then orderInDay.
    private func sortPlan(_ plan: inout TrainingPlan) {
        plan.planWeeks.sort { $0.weekNumber < $1.weekNumber }
        for i in plan.planWeeks.indices {
            sortWeekSessions(&plan.planWeeks[i])
        }
    }

    /// Sorts a week's sessions by day order then orderInDay.
    private func sortWeekSessions(_ week: inout PlanWeek) {
        let weekdayOrder: [String: Int] = [
            "Monday": 0, "Tuesday": 1, "Wednesday": 2, "Thursday": 3,
            "Friday": 4, "Saturday": 5, "Sunday": 6
        ]
        week.planSessions.sort { a, b in
            let da = weekdayOrder[a.day] ?? 99
            let db = weekdayOrder[b.day] ?? 99
            return da != db ? da < db : a.orderInDay < b.orderInDay
        }
    }
}

// MARK: - RPC Payload Types

/// Encodable payload item for the `reorder_sessions` RPC.
/// Uses snake_case keys to match the expected JSONB schema.
/// `nonisolated encode(to:)` opts out of @MainActor isolation inferred from
/// being in the same file as PlanService, satisfying `Sendable & Encodable`.
private struct SessionReorderItem: Sendable, Encodable {
    let id: String
    let day: String
    let weekId: String
    let orderInDay: Int

    private enum CodingKeys: String, CodingKey {
        case id, day
        case weekId = "week_id"
        case orderInDay = "order_in_day"
    }

    nonisolated func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encode(day, forKey: .day)
        try container.encode(weekId, forKey: .weekId)
        try container.encode(orderInDay, forKey: .orderInDay)
    }
}
