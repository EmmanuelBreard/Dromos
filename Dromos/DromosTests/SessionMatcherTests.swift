// SessionMatcherTests.swift
import XCTest
@testable import Dromos

private func makeActivity(
    externalId: Int, sport: String?, startDateLocal: Date, movingTime: Int = 3600
) -> WorkoutActivity {
    let local = ISO8601DateFormatter()
    local.timeZone = .current
    return WorkoutActivity(
        id: UUID(), userId: UUID(), externalId: String(externalId), activityType: sport ?? "Activity",
        normalizedSport: sport, startDate: startDateLocal, endDate: startDateLocal,
        startDateLocal: local.string(from: startDateLocal), durationSeconds: movingTime, elapsedSeconds: movingTime
    )
}

private func makeSession(
    sport: String,
    day: String,
    weekId: UUID = UUID(),
    durationMinutes: Int = 60
) -> PlanSession {
    PlanSession(
        id: UUID(),
        weekId: weekId,
        day: day,
        sport: sport,
        type: "Easy",
        templateId: "t1",
        durationMinutes: durationMinutes,
        isBrick: false,
        notes: nil,
        orderInDay: 0,
        feedback: nil,
        matchedActivityId: nil,
        structure: nil
    )
}

// MARK: - Calendar Helper

/// Returns a specific date at midnight local time for deterministic tests.
private func makeDate(year: Int, month: Int, day: Int) -> Date {
    var comps = DateComponents()
    comps.year = year
    comps.month = month
    comps.day = day
    comps.hour = 0
    comps.minute = 0
    comps.second = 0
    return Calendar.current.date(from: comps)!
}

// MARK: - matchWithUnscheduled Tests

final class SessionMatcher_MatchWithUnscheduledTests: XCTestCase {

    func test_noPlan_surfacesAsUnscheduled() {
        let activityDate = makeDate(year: 2026, month: 3, day: 10)
        let activity = makeActivity(externalId: 1, sport: "run", startDateLocal: activityDate)

        // No planned sessions — nothing to consume anything.
        let result = SessionMatcher.matchWithUnscheduled(
            sessions: [],
            activities: [activity],
            today: makeDate(year: 2026, month: 3, day: 11)
        )

        let dayKey = Calendar.current.startOfDay(for: activityDate)
        XCTAssertNotNil(result.unscheduledByDay[dayKey], "Run should appear in unscheduledByDay")
        XCTAssertEqual(result.unscheduledByDay[dayKey]?.count, 1)
        XCTAssertEqual(result.unscheduledByDay[dayKey]?.first?.externalId, "1")
    }

    // MARK: Matched activity is NOT in unscheduled

    /// An auto activity that was consumed by a planned session match must NOT appear in
    /// unscheduledByDay — double-surfacing a completed session as both planned and unscheduled
    /// would be incorrect and confusing.
    func test_matchedActivity_notInUnscheduled() {
        let sessionDate = makeDate(year: 2026, month: 3, day: 10)
        let session = makeSession(sport: "run", day: "Tuesday", durationMinutes: 60)
        let activity = makeActivity(externalId: 42, sport: "run", startDateLocal: sessionDate, movingTime: 3600)

        let result = SessionMatcher.matchWithUnscheduled(
            sessions: [(session: session, date: sessionDate)],
            activities: [activity],
            today: makeDate(year: 2026, month: 3, day: 11)
        )

        // Verify the session was actually matched (so the consumed-ID path was exercised).
        if case .completed(let matched) = result.statuses[session.id] {
            XCTAssertEqual(matched.externalId, "42")
        } else {
            XCTFail("Session should be .completed — test precondition failed")
        }

        // The consumed activity must NOT appear in unscheduledByDay.
        let dayKey = Calendar.current.startOfDay(for: sessionDate)
        let unscheduled = result.unscheduledByDay[dayKey] ?? []
        XCTAssertFalse(
            unscheduled.contains(where: { $0.externalId == "42" }),
            "Consumed activity must not appear in unscheduledByDay"
        )
    }

    // MARK: Two different sports on the same day group correctly

    /// A swim and a bike on the same calendar day — with no planned sessions — must both
    /// appear in `unscheduledByDay` under the same day key.
    func test_twoDifferentSports_sameDay_groupedUnderSameDayKey() {
        let activityDate = makeDate(year: 2026, month: 3, day: 15)
        let swim = makeActivity(externalId: 100, sport: "swim", startDateLocal: activityDate)
        // Give the bike a slightly later time on the same day (1 hour later) to confirm
        // grouping is purely calendar-day based, not timestamp-equality based.
        let bikeDate = Calendar.current.date(byAdding: .hour, value: 5, to: activityDate)!
        let bike = makeActivity(externalId: 101, sport: "bike", startDateLocal: bikeDate)

        let result = SessionMatcher.matchWithUnscheduled(
            sessions: [],
            activities: [swim, bike],
            today: makeDate(year: 2026, month: 3, day: 16)
        )

        let dayKey = Calendar.current.startOfDay(for: activityDate)
        guard let group = result.unscheduledByDay[dayKey] else {
            XCTFail("Expected unscheduled activities on the day key \(dayKey)"); return
        }
        XCTAssertEqual(group.count, 2, "Both swim and bike should be grouped under the same day")
        let ids = Set(group.map(\.externalId))
        XCTAssertTrue(ids.contains("100"), "Swim should be in the group")
        XCTAssertTrue(ids.contains("101"), "Bike should be in the group")
    }


    func test_nilNormalizedSport_included() {
        let activityDate = makeDate(year: 2026, month: 3, day: 20)
        let unknown = makeActivity(externalId: 200, sport: nil, startDateLocal: activityDate)

        let result = SessionMatcher.matchWithUnscheduled(
            sessions: [],
            activities: [unknown],
            today: makeDate(year: 2026, month: 3, day: 21)
        )

        XCTAssertEqual(result.unscheduledByDay[activityDate]?.count, 1)
    }


    func test_nonTriathlonSport_included() {
        let activityDate = makeDate(year: 2026, month: 3, day: 22)
        let strength = makeActivity(externalId: 300, sport: "strength", startDateLocal: activityDate)
        let yoga    = makeActivity(externalId: 301, sport: "yoga",     startDateLocal: activityDate)

        let result = SessionMatcher.matchWithUnscheduled(
            sessions: [],
            activities: [strength, yoga],
            today: makeDate(year: 2026, month: 3, day: 23)
        )

        XCTAssertEqual(result.unscheduledByDay[activityDate]?.count, 2)
    }
}

// MARK: - Back-compat: match() wrapper returns identical statuses

final class SessionMatcher_WrapperTests: XCTestCase {

    /// Verifies that the `match(...)` thin wrapper over `matchCore` returns the exact same
    /// statuses as calling `matchWithUnscheduled(...).statuses` — ensuring zero behaviour
    /// change for the three existing call sites.
    func test_matchWrapper_returnsSameStatusesAsFullResult() {
        let sessionDate = makeDate(year: 2026, month: 4, day: 1)
        let session = makeSession(sport: "bike", day: "Wednesday", durationMinutes: 90)
        let activity = makeActivity(externalId: 55, sport: "bike", startDateLocal: sessionDate, movingTime: 5400)
        let today = makeDate(year: 2026, month: 4, day: 2)

        let legacyStatuses = SessionMatcher.match(
            sessions: [(session: session, date: sessionDate)],
            activities: [activity],
            today: today
        )

        let fullResult = SessionMatcher.matchWithUnscheduled(
            sessions: [(session: session, date: sessionDate)],
            activities: [activity],
            today: today
        )

        XCTAssertEqual(legacyStatuses.count, fullResult.statuses.count)
        for (uuid, legacyStatus) in legacyStatuses {
            guard let fullStatus = fullResult.statuses[uuid] else {
                XCTFail("UUID \(uuid) missing from fullResult.statuses"); continue
            }
            // Compare the underlying externalId for .completed, or verify enum shape.
            switch (legacyStatus, fullStatus) {
            case (.completed(let a1), .completed(let a2)):
                XCTAssertEqual(a1.externalId, a2.externalId)
            case (.missed, .missed), (.planned, .planned):
                break // shapes match
            default:
                XCTFail("Status mismatch for UUID \(uuid): \(legacyStatus) vs \(fullStatus)")
            }
        }
    }
}


final class WorkoutActivityTests: XCTestCase {
    func testClosestDurationAndNoDuplicateCredit() {
        let day = Date()
        let run = makeSession(sport: "run", day: "Monday")
        let long = makeActivity(externalId: 1, sport: "run", startDateLocal: day, movingTime: 5400)
        let close = makeActivity(externalId: 2, sport: "run", startDateLocal: day, movingTime: 3500)
        var hidden = makeActivity(externalId: 3, sport: "run", startDateLocal: day)
        hidden.isDuplicate = true
        var deleted = makeActivity(externalId: 4, sport: "run", startDateLocal: day)
        deleted.isDeleted = true
        let result = SessionMatcher.matchWithUnscheduled(
            sessions: [(run, day)], activities: [long, close, close, deleted, hidden]
        )
        guard case .completed(let match) = result.statuses[run.id] else { return XCTFail() }
        XCTAssertEqual(match.id, close.id)
        XCTAssertEqual(result.unscheduledByDay.values.flatMap { $0 }.map(\.id), [long.id])
    }

    func testStrengthNeverMatchesPlannedSession() {
        let day = Date()
        let session = makeSession(sport: "strength", day: "Monday")
        let activity = makeActivity(externalId: 5, sport: "strength", startDateLocal: day)
        let result = SessionMatcher.matchWithUnscheduled(sessions: [(session, day)], activities: [activity])
        XCTAssertEqual(result.unscheduledByDay.count, 1)
        XCTAssertEqual(activity.sportIcon, "figure.strengthtraining.traditional")
        XCTAssertEqual(activity.displayName, "Strength")
    }

    func testDisplayNamePreservesCaseAndTrimsWhitespace() {
        var activity = makeActivity(externalId: 1, sport: "run", startDateLocal: Date())
        XCTAssertEqual(activity.displayName, "Run")
        activity.name = " VO2max 10K "
        XCTAssertEqual(activity.displayName, "VO2max 10K")
    }
}
