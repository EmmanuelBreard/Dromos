//
//  CalendarView.swift
//  Dromos
//
//  Created by Emmanuel Breard on 25/01/2026.
//

import SwiftUI

/// Calendar tab view displaying a single week's training sessions.
/// Navigation between weeks via chevron buttons or horizontal swipe (paged TabView).
/// Shares plan data with the rest of the app via the passed PlanService.
/// Receives repository to fetch activities and compute per-session completion status.
struct CalendarView: View {
    @ObservedObject var authService: AuthService
    @ObservedObject var planService: PlanService
    /// Shared profile service — provides athlete metrics (FTP, VMA, CSS) for session card details.
    @ObservedObject var profileService: ProfileService
    /// HealthKit service used to fetch activities for the displayed week and compute completion status.
    @ObservedObject var repository: ActivityRepository
    /// Toggled by `MainTabView` each time the Calendar tab is re-selected.
    /// Triggers a cache purge for the current week + snap-back to current week + HealthKit completion refetch.
    /// Using @Binding ensures the change propagates via Combine even when the tab is inactive.
    @Binding var calendarReset: Bool

    /// Reference to the workout library for swim distance lookups.
    private let workoutLibrary = WorkoutLibraryService.shared

    /// Cached calendar instance to avoid repeated allocations.
    private let calendar = Calendar.current

    /// Reusable date formatter for day headers (e.g., "1 February").
    private static let dayDateFormatter: DateFormatter = {
        let f = DateFormatter()
        f.dateFormat = "d MMMM"
        return f
    }()

    // MARK: - State

    /// Index of the currently displayed week in plan.planWeeks.
    @State private var currentWeekIndex: Int = 0

    /// Whether edit mode is active (shows move arrows on session cards).
    @State private var isEditMode: Bool = false

    /// Per-week completion status cache. Key = week index, value = session-UUID → status map.
    /// Populated by `loadIfNeeded(weekIndex:plan:)`. Purged on HealthKit sync completion.
    @State private var completionCacheByWeek: [Int: [UUID: SessionCompletionStatus]] = [:]

    /// Per-week unscheduled activities cache. Key = week index, value = startOfDay → activities map.
    /// Always populated in lockstep with `completionCacheByWeek` — both are set in the same
    /// `loadIfNeeded` pass and purged together so they never diverge.
    @State private var unscheduledCacheByWeek: [Int: [Date: [WorkoutActivity]]] = [:]

    /// Set of week indices whose HealthKit fetch is currently in flight (drives skeleton).
    @State private var loadingWeeks: Set<Int> = []

    /// Guards the one-time initialisation of `currentWeekIndex` to avoid re-running on every appear.
    @State private var didInitializeWeekIndex: Bool = false

    // MARK: - Body

    var body: some View {
        NavigationStack {
            Group {
                if planService.isLoadingPlan {
                    loadingView
                } else if let errorMessage = planService.errorMessage {
                    errorView(errorMessage: errorMessage)
                } else if let plan = planService.trainingPlan, !plan.planWeeks.isEmpty {
                    contentView(plan: plan)
                } else {
                    emptyStateView
                }
            }
            .onChange(of: planService.trainingPlan?.id) { _, _ in
                currentWeekIndex = planService.trainingPlan?.currentWeekIndex() ?? 0
                didInitializeWeekIndex = false
                isEditMode = false
            }
            .navigationTitle("Plan")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    if planService.trainingPlan != nil {
                        Button(isEditMode ? "Done" : "Edit") {
                            withAnimation(.easeInOut(duration: 0.25)) { isEditMode.toggle() }
                        }
                    }
                }
            }
        }
    }

    // MARK: - Loading View

    /// Loading state with progress indicator.
    private var loadingView: some View {
        VStack(spacing: 16) {
            ProgressView()
                .scaleEffect(1.5)
            Text("Loading your training plan...")
                .font(.subheadline)
                .foregroundColor(.secondary)
        }
    }

    // MARK: - Content View

    /// Main content view: CalendarWeekHeader + paged TabView (one page per plan week).
    @ViewBuilder
    private func contentView(plan: TrainingPlan) -> some View {
        if plan.planWeeks.indices.contains(currentWeekIndex),
           let weekStart = plan.planWeeks[currentWeekIndex].startDateAsDate {
            let currentWeek = plan.planWeeks[currentWeekIndex]
            contentBody(plan: plan, currentWeek: currentWeek, weekStart: weekStart)
        } else {
            emptyStateView
        }
    }

    /// Inner content body, extracted to allow the bounds/date guard in contentView.
    @ViewBuilder
    private func contentBody(plan: TrainingPlan, currentWeek: PlanWeek, weekStart: Date) -> some View {
        VStack(spacing: 0) {
            // Gate the header + week content on first-paint initialisation. Without this gate
            // the view renders at index 0, then `.task` snaps it to the current week, and
            // the animation scrubs visibly through every intervening week.
            if didInitializeWeekIndex {
                if plan.isFinished() {
                    HStack(spacing: 8) {
                        Image(systemName: "flag.checkered")
                            .foregroundStyle(.secondary)
                        Text("This plan has ended. Ask your Coach to build your next plan.")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                        Spacer()
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 10)
                    .background(Color.secondary.opacity(0.08))
                }
                CalendarWeekHeader(
                    weekNumber: currentWeek.weekNumber,
                    totalWeeks: plan.planWeeks.count,
                    phase: currentWeek.phase,
                    weekStartDate: weekStart,
                    titleVariant: titleVariant(for: currentWeekIndex, plan: plan),
                    onPrevious: { goToWeek(currentWeekIndex - 1, plan: plan) },
                    onNext:     { goToWeek(currentWeekIndex + 1, plan: plan) },
                    canGoPrevious: currentWeekIndex > 0,
                    canGoNext: currentWeekIndex < plan.planWeeks.count - 1
                )

                // MARK: Week slide — native TabView(.page) for continuous-track-during-drag.
                // QA (Option A): reverted from .id() + .transition() + DragGesture because that
                // pattern only commits on finger lift — no progressive tracking during drag.
                // TabView(.page) provides native UIKit continuous-track behavior.
                //
                // .animation(value:) is intentionally omitted — it's known-unreliable for .page
                // style. Chevron taps animate via withAnimation in goToWeek(_:plan:). Tab-reset
                // snap-back stays instant via withTransaction(disablesAnimations: true) below.
                TabView(selection: $currentWeekIndex) {
                    ForEach(plan.planWeeks.indices, id: \.self) { idx in
                        weekContent(weekIndex: idx, plan: plan)
                            .tag(idx)
                    }
                }
                .tabViewStyle(.page(indexDisplayMode: .never))
            } else {
                ProgressView()
                    .scaleEffect(1.5)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(Color.pageSurface)
        .task {
            if !didInitializeWeekIndex {
                currentWeekIndex = plan.currentWeekIndex()
                didInitializeWeekIndex = true
            }
        }
        .onChange(of: currentWeekIndex) { _, newIdx in
            Task {
                await loadIfNeeded(weekIndex: newIdx, plan: plan)
            }
        }
        // Snap-back on Calendar tab re-tap: intentionally instant (no animation).
        // Animating a slide across many weeks would be jarring — suppress it via
        // a disabled-animation transaction. The refetch is kicked off after the snap.
        .onChange(of: calendarReset) { _, _ in
            let target = plan.currentWeekIndex()
            // Re-tap is the iOS "refresh" gesture — purge both caches for the current
            // week so it refetches. Other cached weeks remain. Both caches are always
            // purged together to keep them in sync.
            completionCacheByWeek.removeValue(forKey: target)
            unscheduledCacheByWeek.removeValue(forKey: target)
            if currentWeekIndex == target {
                // Already on target — onChange(of: currentWeekIndex) won't fire,
                // so trigger the refetch explicitly.
                Task {
                    await loadIfNeeded(weekIndex: target, plan: plan)
                }
            } else {
                // Different week — snap instantly (no slide across many weeks).
                // `.onChange(of: currentWeekIndex)` handles the refetch.
                var transaction = Transaction()
                transaction.disablesAnimations = true
                withTransaction(transaction) {
                    currentWeekIndex = target
                }
            }
        }
        .task(id: [repository.revision, planService.revision]) {
            loadingWeeks.removeAll()
            completionCacheByWeek.removeAll()
            unscheduledCacheByWeek.removeAll()
            await loadIfNeeded(weekIndex: currentWeekIndex, plan: plan)
        }
    }

    // MARK: - Week Content

    /// Scrollable day list for a single week page inside the TabView.
    private func weekContent(weekIndex: Int, plan: TrainingPlan) -> some View {
        ScrollView {
            LazyVStack(spacing: 16) {
                let week = plan.planWeeks[weekIndex]
                let days = plan.daysForWeek(week)
                ForEach(days, id: \.weekday) { dayInfo in
                    daySectionView(
                        dayInfo: dayInfo,
                        plan: plan,
                        weekIndex: weekIndex
                    )
                    .id("\(week.weekNumber)-\(dayInfo.weekday)")
                }
            }
            .padding(.horizontal)
            .padding(.bottom, 20)
        }
    }

    // MARK: - Day Section

    /// A day section with header, session cards, and optional race day indicator.
    /// In edit mode, each session card shows up/down arrows to move between days.
    /// SessionCardView is skeleton-redacted while the week's HealthKit fetch is in flight.
    ///
    /// Unscheduled activities (HealthKit activities with no matching planned session) are
    /// rendered **after** the planned-session loop using `UnscheduledActivityCard`. They are:
    /// - Hidden on race days (seeded race session OR static race-date fallback).
    /// - Shown on rest days below `RestDayCardView` — the rest branch does not early-return.
    /// - Never attached to edit-mode move arrows (they are `WorkoutActivity`, not `PlanSession`).
    private func daySectionView(dayInfo: DayInfo, plan: TrainingPlan, weekIndex: Int) -> some View {
        let week = plan.planWeeks[weekIndex]
        let days = plan.daysForWeek(week)

        // Determine whether this day is a race day:
        // (a) a seeded "race" session exists in the day's sessions, OR
        // (b) the static race-date fallback applies (day matches plan.raceDateAsDate and no seeded session).
        let hasRaceSession = dayInfo.sessions.contains { $0.sport.lowercased() == "race" }
        let isStaticRaceDay: Bool = {
            guard let raceDate = plan.raceDateAsDate else { return false }
            return calendar.isDate(dayInfo.date, inSameDayAs: raceDate)
                && !hasRaceSession
        }()

        // Resolve this day's unscheduled activities from the week cache.
        // Key is `startOfDay(dayInfo.date)` — mirrors the grouping used in `matchWithUnscheduled`.
        let dayStart = calendar.startOfDay(for: dayInfo.date)
        let unscheduledActivities: [WorkoutActivity] = (unscheduledCacheByWeek[weekIndex] ?? [:])[dayStart] ?? []

        return VStack(alignment: .leading, spacing: 12) {
            // Day header with relative label + full date (never redacted)
            Text(dayHeaderLabel(for: dayInfo.date, weekday: dayInfo.weekday))
                .font(.headline)
                .foregroundColor(.primary)

            // Content: session cards or rest day.
            // REST DAY: render RestDayCardView unconditionally (do not early-return) so
            // that unscheduled cards below can still appear on a rest day with activity.
            if dayInfo.sessions.isEmpty {
                RestDayCardView()
            } else {
                let dayIndex = days.firstIndex(where: { $0.weekday == dayInfo.weekday }) ?? 0

                ForEach(Array(dayInfo.sessions.enumerated()), id: \.element.id) { sessionIndex, session in
                    let status = (completionCacheByWeek[weekIndex] ?? [:])[session.id] ?? .planned

                    if session.sport.lowercased() == "race" {
                        // Race sessions render as a rich RaceDayCardView — never redacted.
                        RaceDayCardView(
                            raceObjective: plan.raceObjective,
                            template: workoutLibrary.template(for: session.templateId),
                            notes: session.notes
                        )
                    } else {
                        HStack(spacing: 8) {
                            SessionCardView(
                                session: session,
                                swimDistance: swimDistance(for: session),
                                template: workoutLibrary.template(for: session.templateId),
                                ftp: profileService.user?.ftp,
                                vma: profileService.user?.vma,
                                css: profileService.user?.cssSecondsPer100m,
                                maxHr: profileService.user?.maxHr,
                                completionStatus: status
                            )
                            // Skeleton while HealthKit fetch is in flight (HealthKit-connected users only).
                            .redacted(reason: loadingWeeks.contains(weekIndex) ? .placeholder : [])

                            // Edit mode: hide move arrows for completed sessions (cannot be rescheduled).
                            if isEditMode && !isCompleted(session.id) {
                                VStack(spacing: 12) {
                                    // Up: reorder within day first, then cross to previous day
                                    Button {
                                        moveSessionUp(
                                            session: session, sessionIndex: sessionIndex,
                                            weekId: week.id, dayInfo: dayInfo,
                                            days: days, dayIndex: dayIndex
                                        )
                                    } label: {
                                        Image(systemName: "chevron.up")
                                            .fontWeight(.semibold)
                                    }
                                    .disabled(dayIndex == 0 && sessionIndex == 0)

                                    // Down: reorder within day first, then cross to next day
                                    Button {
                                        moveSessionDown(
                                            session: session, sessionIndex: sessionIndex,
                                            weekId: week.id, dayInfo: dayInfo,
                                            days: days, dayIndex: dayIndex
                                        )
                                    } label: {
                                        Image(systemName: "chevron.down")
                                            .fontWeight(.semibold)
                                    }
                                    .disabled(dayIndex == days.count - 1 && sessionIndex == dayInfo.sessions.count - 1)
                                }
                                .font(.title3)
                                .foregroundColor(.blue)
                                .transition(.move(edge: .trailing).combined(with: .opacity))
                            }
                        }
                    }
                }
            }

            // Race Day card (static fallback): shown only when the day is the race date
            // AND no seeded race session already exists — avoids duplicate race cards.
            if isStaticRaceDay {
                RaceDayCardView(raceObjective: plan.raceObjective)
            }

            // MARK: Unscheduled activity cards
            // Rendered after all planned sessions (and the rest-day card if applicable).
            // Structurally outside the session ForEach so edit-mode move arrows never attach.
            // Applied skeleton redaction while the week's HealthKit fetch is in flight.
            ForEach(unscheduledActivities, id: \.id) { activity in
                UnscheduledActivityCard(
                    activity: activity,
                    ftp: profileService.user?.ftp,
                    vma: profileService.user?.vma,
                    css: profileService.user?.cssSecondsPer100m,
                    maxHr: profileService.user?.maxHr,
                    sequenceContext: nil
                )
                // Skeleton while HealthKit fetch is in flight (mirrors planned-session treatment).
                .redacted(reason: loadingWeeks.contains(weekIndex) ? .placeholder : [])
                // Distinct visual treatment: dashed accent border signals "outside the plan".
                // Placed as an overlay so it sits outside the card's own background clip,
                // matching the same pattern used by `PillState.unscheduled` in WeekDayStrip.
                .overlay(
                    RoundedRectangle(cornerRadius: 24, style: .continuous)
                        .strokeBorder(
                            style: StrokeStyle(lineWidth: 1.5, dash: [6, 4])
                        )
                        .foregroundColor(.accentColor.opacity(0.5))
                )
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(8)
    }

    // MARK: - Empty State

    /// Empty state when no plan is available.
    private var emptyStateView: some View {
        VStack(spacing: 16) {
            Image("DromosLogo")
                .renderingMode(.original)
                .resizable()
                .scaledToFit()
                .frame(width: 80, height: 48)
            Text("No Training Plan")
                .font(.title2)
                .fontWeight(.bold)
            Text("Ask the Coach for a plan. Apply it in chat to see it here.")
                .font(.subheadline)
                .foregroundColor(.secondary)
                .multilineTextAlignment(.center)
        }
        .padding()
    }

    // MARK: - Error View

    /// Error state with retry button.
    private func errorView(errorMessage: String) -> some View {
        VStack(spacing: 24) {
            Image(systemName: "exclamationmark.triangle")
                .font(.system(size: 60))
                .foregroundColor(.red)

            VStack(spacing: 8) {
                Text("Failed to Load Plan")
                    .font(.title2)
                    .fontWeight(.bold)

                Text(errorMessage)
                    .font(.subheadline)
                    .foregroundColor(.secondary)
                    .multilineTextAlignment(.center)
            }

            Button(action: {
                Task {
                    if let userId = authService.currentUserId {
                        try? await planService.fetchFullPlan(userId: userId)
                    }
                }
            }) {
                Text("Retry")
                    .font(.headline)
                    .frame(maxWidth: .infinity)
                    .padding()
                    .background(Color.blue)
                    .foregroundColor(.white)
                    .cornerRadius(10)
            }
            .padding(.horizontal)
        }
        .padding()
    }

    // MARK: - Navigation Helpers

    /// Returns the semantic title variant for a given week index.
    private func titleVariant(for index: Int, plan: TrainingPlan) -> CalendarWeekHeader.TitleVariant {
        let current = plan.currentWeekIndex()
        switch index {
        case current:      return .currentWeek
        case current - 1:  return .lastWeek
        case current + 1:  return .nextWeek
        default:           return .other
        }
    }

    /// Navigates to a week by index (bounds-checked). Wraps the mutation in
    /// `withAnimation` so chevron taps drive a smooth page transition. Native
    /// horizontal swipe doesn't go through here — TabView handles that itself.
    private func goToWeek(_ idx: Int, plan: TrainingPlan) {
        guard idx >= 0, idx < plan.planWeeks.count else { return }
        withAnimation(.easeInOut(duration: 0.25)) {
            currentWeekIndex = idx
        }
    }

    // MARK: - Helper Methods

    /// Creates the day header label: "Today", "Tomorrow", or full date for other days.
    /// Examples: "Today", "Tomorrow", "Monday 3 February"
    private func dayHeaderLabel(for date: Date, weekday: Weekday) -> String {
        if calendar.isDateInToday(date) {
            return "Today"
        } else if calendar.isDateInTomorrow(date) {
            return "Tomorrow"
        } else {
            let dateString = Self.dayDateFormatter.string(from: date)
            return "\(weekday.fullName) \(dateString)"
        }
    }

    /// Gets swim distance for a session from the workout library.
    /// Uses the dual-path entry (structure first, then template) so sessions with a
    /// materialised `structure` JSONB return the correct calculated total rather than
    /// falling back to the raw template — which would agree but is the wrong data path.
    /// Returns nil for non-swim sessions.
    private func swimDistance(for session: PlanSession) -> Int? {
        return workoutLibrary.swimDistance(for: session)
    }

    // MARK: - Completion Status

    /// Returns true when the session has a confirmed HealthKit match.
    /// Reads from the currently displayed week's cache.
    /// Used to suppress edit-mode move arrows on completed sessions.
    private func isCompleted(_ sessionId: UUID) -> Bool {
        if case .completed? = (completionCacheByWeek[currentWeekIndex] ?? [:])[sessionId] { return true }
        return false
    }

    /// Fetches HealthKit activities for the given week and populates the per-week cache.
    ///
    /// - Skips if **both** caches already have an entry for this week (instant backtrack).
    ///   The guard checks `completionCacheByWeek` (the primary cache); since both caches are
    ///   always written together, this is sufficient — they will never diverge.
    /// - Skips if a fetch for this week is already in flight.
    ///
    /// Uses `SessionMatcher.matchWithUnscheduled` so that a single matching pass populates
    /// both `completionCacheByWeek[weekIndex]` (session statuses) and
    /// `unscheduledCacheByWeek[weekIndex]` (leftover activities by calendar day).
    private func loadIfNeeded(weekIndex: Int, plan: TrainingPlan) async {
        guard plan.planWeeks.indices.contains(weekIndex) else { return }
        guard completionCacheByWeek[weekIndex] == nil else { return }
        guard !loadingWeeks.contains(weekIndex) else { return }

        let planRevision = planService.revision
        let workoutRevision = repository.revision
        loadingWeeks.insert(weekIndex)
        defer {
            if planRevision == planService.revision && workoutRevision == repository.revision {
                loadingWeeks.remove(weekIndex)
            }
        }

        let week = plan.planWeeks[weekIndex]
        let days = plan.daysForWeek(week)
        let dates = days.map(\.date)
        guard let from = dates.min(), let to = dates.max() else { return }

        let paddedTo   = calendar.date(byAdding: .day, value:  1, to: to) ?? to
        let activities = await repository.fetchActivities(from: from, to: paddedTo)

        guard !Task.isCancelled, planRevision == planService.revision, workoutRevision == repository.revision else { return }

        // Build (session, resolvedDate) tuples for this week's sessions only.
        var sessionTuples: [(session: PlanSession, date: Date)] = []
        guard let weekStartDate = week.startDateAsDate else { return }
        for dayInfo in days {
            for session in dayInfo.sessions {
                let resolved = Weekday(fullName: session.day)
                    .map { $0.date(relativeTo: weekStartDate) } ?? dayInfo.date
                sessionTuples.append((session, resolved))
            }
        }

        // Single matching pass — statuses for planned sessions + leftover (unscheduled) activities.
        // Both caches are always written together so they are always in sync.
        let result = SessionMatcher.matchWithUnscheduled(
            sessions: sessionTuples,
            activities: activities
        )
        completionCacheByWeek[weekIndex] = result.statuses
        unscheduledCacheByWeek[weekIndex] = result.unscheduledByDay
    }

    // MARK: - Edit Mode Actions

    /// Moves a session up: reorders within the same day first, then crosses to the previous day.
    private func moveSessionUp(session: PlanSession, sessionIndex: Int, weekId: UUID, dayInfo: DayInfo, days: [DayInfo], dayIndex: Int) {
        if sessionIndex > 0 {
            // Reorder within same day — move up one position
            Task {
                await planService.moveSession(
                    sessionId: session.id,
                    toDay: dayInfo.weekday,
                    toWeekId: weekId,
                    atIndex: sessionIndex - 1
                )
            }
        } else if dayIndex > 0 {
            // Already at top of day — move to previous day (append at end,
            // visually close to where it came from).
            let targetDay = days[dayIndex - 1]
            Task {
                await planService.moveSession(
                    sessionId: session.id,
                    toDay: targetDay.weekday,
                    toWeekId: weekId,
                    atIndex: targetDay.sessions.count
                )
            }
        }
    }

    /// Moves a session down: reorders within the same day first, then crosses to the next day.
    private func moveSessionDown(session: PlanSession, sessionIndex: Int, weekId: UUID, dayInfo: DayInfo, days: [DayInfo], dayIndex: Int) {
        if sessionIndex < dayInfo.sessions.count - 1 {
            // Reorder within same day — move down one position
            Task {
                await planService.moveSession(
                    sessionId: session.id,
                    toDay: dayInfo.weekday,
                    toWeekId: weekId,
                    atIndex: sessionIndex + 1
                )
            }
        } else if dayIndex < days.count - 1 {
            // Already at bottom of day — move to next day (insert at start,
            // visually close to where it came from).
            let targetDay = days[dayIndex + 1]
            Task {
                await planService.moveSession(
                    sessionId: session.id,
                    toDay: targetDay.weekday,
                    toWeekId: weekId,
                    atIndex: 0
                )
            }
        }
    }
}

#Preview("Calendar - Content") {
    CalendarView(
        authService: AuthService(),
        planService: PlanService(),
        profileService: ProfileService(),
        repository: ActivityRepository(),
        calendarReset: .constant(false)
    )
}
