import Foundation
import XCTest
@testable import Dromos

final class WorkoutSplitsTests: XCTestCase {
    @MainActor
    func testRecordedIntervalsBypassKilometersAndUseElapsedTimeIncludingStandingRecovery() {
        let laps = makeLaps([2100, 0, 400], elapsed: [180, 90, 90])
        let segments = laps.enumerated().map { index, lap in
            RecordedSegment(metrics: lap, source: "workout_activities", startOffset: [0, 180, 270][index],
                            label: index == 1 ? "Gap" : nil)
        }
        for sport in ["run", "bike"] {
            let splits = WorkoutSplits(segments: segments, sport: sport)
            XCTAssertTrue(splits.usesRecordedSegments)
            XCTAssertFalse(splits.usesKilometers)
            XCTAssertEqual(splits.laps.map(\.id), laps.map(\.id))
            XCTAssertEqual(splits.laps.map(\.distance), [2100, 0, 400])
            XCTAssertEqual(splits.title(at: 0), "SEGMENT 1")
            XCTAssertEqual(splits.title(at: 1), "SEGMENT 2 · Gap")
            XCTAssertEqual(splits.barWidths(availableWidth: 200), [100, 50, 50])
        }
    }

    @MainActor
    func testMissingDistancesAndShortSegmentsStillHavePositiveWidths() {
        let id = UUID()
        let segments = [1200, 1, 0].enumerated().map { index, seconds in
            let lap = WorkoutLap(
                id: UUID(), activityId: id, lapIndex: index, elapsedTime: seconds, movingTime: 0,
                distance: nil, averageSpeed: nil, averageCadence: nil, averageWatts: nil,
                averageHeartrate: nil, maxHeartrate: nil
            )
            return RecordedSegment(metrics: lap, source: "segment_events", startOffset: Double(index * 1200), label: nil)
        }
        let splits = WorkoutSplits(segments: segments, sport: "run")
        XCTAssertEqual(splits.laps.count, 3)
        let widths = splits.barWidths(availableWidth: 300)
        XCTAssertTrue(widths.allSatisfy { $0 > 0 })
        XCTAssertEqual(widths.reduce(0, +), 300, accuracy: 1e-6)
    }

    @MainActor
    func testSingleRecordedSegmentFallsBackToKilometers() throws {
        let laps = makeLaps([2500], elapsed: [750])
        let one = RecordedSegment(metrics: laps[0], source: "segment_events", startOffset: 0, label: nil)
        let splits = try XCTUnwrap(CompletedWorkoutDisplay.resolve(laps: laps, segments: [one], sport: "run"))
        XCTAssertFalse(splits.usesRecordedSegments)
        XCTAssertEqual(splits.laps.count, 3)
        XCTAssertEqual(splits.title(at: 0), "KM 1")
    }

    @MainActor
    func testDecember27Run() {
        let laps = makeLaps(
            [1000, 609, 391, 1219, 781, 828, 172, 1437, 563, 1047, 953, 656, 344, 1057, 0],
            elapsed: [305, 183, 112, 362, 181, 191, 38, 365, 124, 267, 220, 152, 96, 329, 4]
        )
        let splits = WorkoutSplits(laps: laps, sport: "run")
        let distances = splits.laps.compactMap(\.distance)

        XCTAssertTrue(splits.usesKilometers)
        XCTAssertEqual(splits.laps.count, 12)
        XCTAssertEqual(distances, Array(repeating: 1000.0, count: 11) + [57])
        XCTAssertEqual(distances.reduce(0, +), 11057)
        XCTAssertEqual(splits.laps.reduce(0) { $0 + $1.elapsedTime }, 2925)
        XCTAssertEqual(splits.laps.prefix(3).map(\.elapsedTime), [305, 295, 297])
        XCTAssertEqual(splits.laps.last?.elapsedTime, 18)
        XCTAssertEqual(ActivityFormatters.formatDistanceCompact(meters: distances.last ?? 0), "57 m")
    }

    @MainActor
    func testDecember28RunPreservesFirstKilometerAndPause() throws {
        let laps = makeLaps(
            [1006, 609, 391, 1219, 781, 828, 172, 1437, 563, 1047, 953, 656, 344, 676, 0],
            elapsed: [356, 189, 123, 404, 248, 252, 50, 432, 170, 317, 283, 198, 99, 208, 0],
            firstMoving: 315
        )
        let splits = WorkoutSplits(laps: laps, sport: "run").laps
        let distances = splits.compactMap(\.distance)

        XCTAssertEqual(splits.count, 11)
        XCTAssertEqual(distances, [1006.0] + Array(repeating: 1000.0, count: 9) + [676])
        XCTAssertEqual(distances.reduce(0, +), 10682)
        XCTAssertEqual(splits.reduce(0) { $0 + $1.elapsedTime }, 3329)
        XCTAssertEqual(splits.reduce(0) { $0 + $1.movingTime }, 3288)
        let first = try XCTUnwrap(splits.first)
        XCTAssertEqual(first.elapsedTime, 356)
        XCTAssertEqual(first.movingTime, 315)
        XCTAssertEqual(try XCTUnwrap(first.averageSpeed), 1006.0 / 315, accuracy: 1e-9)
        XCTAssertEqual(splits.last?.elapsedTime, 208)
    }

    @MainActor
    func testKilometerLapsPassThroughWithGPSNoiseAndPartialFinish() {
        let laps = makeLaps([998, 1003, 1000, 275], elapsed: [305, 278, 299, 74])
        let splits = WorkoutSplits(laps: laps, sport: "run").laps
        XCTAssertEqual(splits.map(\.id), laps.map(\.id))
        XCTAssertEqual(splits.map(\.distance), laps.map(\.distance))
        XCTAssertEqual(splits.map(\.elapsedTime), laps.map(\.elapsedTime))
        XCTAssertEqual(splits.map(\.averageSpeed), laps.map(\.averageSpeed))
    }

    @MainActor
    func testInvalidLapsAreDroppedBeforeCheckingVisibility() {
        let laps = makeLaps([609, 500, 391, 0], elapsed: [183, 0, 112, 4])
        let splits = WorkoutSplits(laps: laps, sport: "run").laps
        XCTAssertEqual(splits.compactMap(\.distance), [1000])
        XCTAssertEqual(splits.map(\.elapsedTime), [295])
    }

    @MainActor
    func testTinyFragmentAtKilometerBoundaryDoesNotCreateAnotherBar() {
        let laps = makeLaps([998, 2], elapsed: [300, 1])
        let splits = WorkoutSplits(laps: laps, sport: "run").laps
        XCTAssertEqual(splits.compactMap(\.distance), [1000])
        XCTAssertEqual(splits.map(\.elapsedTime), [301])
    }

    @MainActor
    func testOneLongLapCanProduceVisibleSplits() {
        let laps = makeLaps([2500], elapsed: [750])
        let splits = WorkoutSplits(laps: laps, sport: "run").laps
        XCTAssertEqual(splits.compactMap(\.distance), [1000, 1000, 500])
        XCTAssertEqual(splits.map(\.elapsedTime), [300, 300, 150])
    }

    @MainActor
    func testBikeLapCrossingMultipleBoundariesWeightsMetricsByElapsedTime() throws {
        let id = UUID()
        let laps = [
            WorkoutLap(id: UUID(), activityId: id, lapIndex: 0, elapsedTime: 100, movingTime: 50,
                       distance: 400, averageSpeed: 8, averageCadence: 75, averageWatts: 100,
                       averageHeartrate: 120, maxHeartrate: 130),
            WorkoutLap(id: UUID(), activityId: id, lapIndex: 1, elapsedTime: 200, movingTime: 160,
                       distance: 2400, averageSpeed: 15, averageCadence: 90, averageWatts: 250,
                       averageHeartrate: 180, maxHeartrate: 190)
        ]
        let splits = WorkoutSplits(laps: laps, sport: "Bike")
        XCTAssertTrue(splits.usesKilometers)
        XCTAssertEqual(splits.laps.compactMap(\.distance), [1000, 1000, 800])
        XCTAssertEqual(splits.laps.map(\.elapsedTime), [150, 83, 67])
        XCTAssertEqual(splits.laps.map(\.movingTime), [90, 67, 53])
        XCTAssertEqual(splits.laps.map(\.lapIndex), [0, 1, 2])
        XCTAssertTrue(splits.laps.allSatisfy { $0.activityId == id })
        XCTAssertEqual(Set(splits.laps.map(\.id)).count, 3)

        // The first kilometer contains 100 seconds of lap 1 and 50 seconds of lap 2.
        let first = try XCTUnwrap(splits.laps.first)
        XCTAssertEqual(first.averageHeartrate, 140)
        XCTAssertEqual(first.maxHeartrate, 190)
        XCTAssertEqual(first.averageWatts, 150)
        XCTAssertEqual(first.averageCadence, 80)
        XCTAssertEqual(try XCTUnwrap(first.averageSpeed), 1000.0 / 90, accuracy: 1e-9)
    }

    @MainActor
    private func makeLaps(_ distances: [Double], elapsed: [Int], firstMoving: Int? = nil) -> [WorkoutLap] {
        let id = UUID()
        return distances.enumerated().map { index, distance in
            let moving = index == 0 ? (firstMoving ?? elapsed[index]) : elapsed[index]
            return WorkoutLap(
                id: UUID(), activityId: id, lapIndex: index,
                elapsedTime: elapsed[index], movingTime: moving, distance: distance,
                averageSpeed: moving > 0 ? distance / Double(moving) : nil,
                averageCadence: nil, averageWatts: nil, averageHeartrate: nil, maxHeartrate: nil
            )
        }
    }
}
