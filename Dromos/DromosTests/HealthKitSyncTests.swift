import Foundation
import XCTest
@testable import Dromos

final class HealthKitSyncTests: XCTestCase {
    func testPostgRESTUploadAndSegmentRowRoundTrip() throws {
        let start = Date(timeIntervalSince1970: 0)
        let workout = WorkoutActivity(
            id: UUID(), userId: UUID(), externalId: "hk", activityType: "running", normalizedSport: "run",
            startDate: start, endDate: start.addingTimeInterval(300), startDateLocal: "1970-01-01T00:00:00",
            durationSeconds: 300, elapsedSeconds: 300
        )
        let lap = WorkoutLap(
            id: UUID(), activityId: workout.id, lapIndex: 1, elapsedTime: 125, movingTime: 120,
            distance: 400, averageSpeed: 3.33, averageCadence: 160, averageWatts: 200,
            averageHeartrate: 145, maxHeartrate: 155
        )
        let segment = RecordedSegment(metrics: lap, source: "workout_activities", startOffset: 12.25, label: nil)
        let structure = HealthKitStructure(
            activityCount: 1,
            activities: [.init(start: 0, end: nil, duration: 300, activityType: 37, metadata: nil)],
            eventCounts: ["lap": 1], eventIntervals: ["lap": [[12.25, 137.25]]],
            lapCount: 1, hasWorkoutPlan: false, workoutPlan: nil, chosenSource: segment.source
        )
        let upload = HealthKitUpload(
            pWorkout: workout, pLaps: [lap], pDelete: false, pSegments: [segment], pStructure: structure
        )
        let encoder = JSONEncoder()
        encoder.keyEncodingStrategy = .convertToSnakeCase
        let object = try JSONSerialization.jsonObject(with: encoder.encode(upload))
        let params = try XCTUnwrap(object as? [String: Any])
        XCTAssertEqual(Set(params.keys), ["p_workout", "p_laps", "p_delete", "p_segments", "p_structure"])
        let diagnostic = try XCTUnwrap(params["p_structure"] as? [String: Any])
        XCTAssertEqual(diagnostic["chosen_source"] as? String, "workout_activities")
        XCTAssertEqual(diagnostic["activity_count"] as? Int, 1)
        XCTAssertEqual(diagnostic["has_workout_plan"] as? Bool, false)
        XCTAssertEqual((diagnostic["activities"] as? [[String: Any]])?.first?["activity_type"] as? Int, 37)
        XCTAssertEqual(diagnostic["event_intervals"] as? [String: [[Double]]], ["lap": [[12.25, 137.25]]])
        var row = try XCTUnwrap((params["p_segments"] as? [[String: Any]])?.first)
        XCTAssertEqual(row["segment_index"] as? Int, 1)
        XCTAssertEqual(row["start_offset"] as? Double, 12.25)
        XCTAssertEqual(row["average_heartrate"] as? Double, 145)
        let databaseId = UUID()
        row["activity_id"] = databaseId.uuidString
        row["label"] = NSNull()
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let result = try decoder.decode([RecordedSegment].self, from: JSONSerialization.data(withJSONObject: [row]))
        let decoded = try XCTUnwrap(result.first)
        XCTAssertEqual(decoded.activityId, databaseId)
        XCTAssertEqual(decoded.startOffset, 12.25)
        XCTAssertEqual(decoded.metrics.lapIndex, 1)
        XCTAssertEqual(decoded.metrics.movingTime, 120)
        XCTAssertEqual(decoded.metrics.maxHeartrate, 155)
        XCTAssertNil(decoded.label)
    }

    @MainActor
    func testFailedReplayRetriesOriginalWindowAndOnlySuccessAdvancesVersion() async throws {
        enum UploadFailure: Error { case offline }
        let userId = UUID()
        let suite = "HealthKitSyncTests.\(userId)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let key = "health.anchor.\(userId)"
        let start = Date(timeIntervalSince1970: 12345)
        defaults.set(start, forKey: key + ".start")
        defaults.set(Data([0]), forKey: key)

        let failed = HealthKitSyncCheckpoint(userId: userId, defaults: defaults)
        XCTAssertNil(failed.anchor)
        XCTAssertNil(defaults.data(forKey: key))
        XCTAssertEqual(failed.start, start)
        do {
            _ = try await failed.run {
                failed.uploadedPage(anchor: Data([1]))
                throw UploadFailure.offline
            }
            XCTFail("Expected upload to fail")
        } catch UploadFailure.offline {}
        XCTAssertNil(defaults.object(forKey: key + ".version"))
        XCTAssertNil(defaults.data(forKey: key))
        XCTAssertEqual(defaults.object(forKey: key + ".start") as? Date, start)

        let retry = HealthKitSyncCheckpoint(userId: userId, defaults: defaults)
        XCTAssertNil(retry.anchor)
        XCTAssertEqual(retry.start, start)
        _ = try await retry.run {
            retry.uploadedPage(anchor: Data([1]))
            retry.uploadedPage(anchor: Data([2]))
            XCTAssertNil(defaults.object(forKey: key + ".version"))
            return true
        }
        XCTAssertEqual(defaults.integer(forKey: key + ".version"), 2)
        let incremental = HealthKitSyncCheckpoint(userId: userId, defaults: defaults)
        XCTAssertEqual(incremental.anchor, Data([2]))
        incremental.uploadedPage(anchor: Data([3]))
        XCTAssertEqual(defaults.data(forKey: key), Data([3]))
    }

    @MainActor
    func testVersionOneReplaysAndAdvancesToVersionTwoOnSuccess() async throws {
        let userId = UUID()
        let suite = "HealthKitSyncTests.\(userId)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let key = "health.anchor.\(userId)"
        defaults.set(1, forKey: key + ".version")
        defaults.set(Data([1]), forKey: key)

        let replay = HealthKitSyncCheckpoint(userId: userId, defaults: defaults)
        XCTAssertNil(replay.anchor)
        _ = try await replay.run {
            replay.uploadedPage(anchor: Data([2]))
            XCTAssertNil(defaults.data(forKey: key))
            XCTAssertEqual(defaults.integer(forKey: key + ".version"), 1)
            return true
        }
        XCTAssertEqual(defaults.integer(forKey: key + ".version"), 2)
        XCTAssertEqual(HealthKitSyncCheckpoint(userId: userId, defaults: defaults).anchor, Data([2]))
    }
}
