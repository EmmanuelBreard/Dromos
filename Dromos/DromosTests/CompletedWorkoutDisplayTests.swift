import XCTest
@testable import Dromos

final class CompletedWorkoutDisplayTests: XCTestCase {
    private let activityId = UUID()

    private func lap(_ index: Int, meters: Double?) -> WorkoutLap {
        WorkoutLap(
            id: UUID(), activityId: activityId, lapIndex: index, elapsedTime: 90, movingTime: 80,
            distance: meters, averageSpeed: nil, averageCadence: nil, averageWatts: nil,
            averageHeartrate: nil, maxHeartrate: nil
        )
    }

    @MainActor
    func testTwoRecordedPartsWinWithOrWithoutLapsForEverySport() throws {
        for source in ["workout_activities", "segment_events", "marker_events", "manual_laps"] {
            let segments = [0, 1].map {
                RecordedSegment(metrics: lap($0, meters: nil), source: source, startOffset: Double($0 * 90), label: nil)
            }
            for sport in ["run", "bike", "swim", "brick", "other", nil] {
                for laps in [[], [lap(0, meters: 3500)]] {
                    let display = try XCTUnwrap(CompletedWorkoutDisplay.resolve(
                        laps: laps, segments: segments, sport: sport
                    ))
                    XCTAssertTrue(display.usesRecordedSegments)
                    XCTAssertEqual(display.laps.map(\.id), segments.map(\.id))
                }
            }
        }
    }

    @MainActor
    func testInferredGapDoesNotTurnOneRecordingIntoTwo() {
        let segments = [nil, "Gap"].enumerated().map { index, label in
            RecordedSegment(metrics: lap(index, meters: nil), source: "workout_activities",
                            startOffset: Double(index * 90), label: label)
        }
        XCTAssertNil(CompletedWorkoutDisplay.resolve(laps: [], segments: segments, sport: "run"))
        let display = CompletedWorkoutDisplay.resolve(laps: [lap(0, meters: 1500)], segments: segments, sport: "run")
        XCTAssertEqual(display?.laps.map(\.distance), [1000, 500])
    }

    @MainActor
    func testOnlyDisplayableKilometersCount() throws {
        for sport in ["run", "bike", "swim", "brick", "other", nil] {
            let short = [lap(0, meters: 600), lap(1, meters: 400), lap(2, meters: 0), lap(3, meters: nil)]
            XCTAssertNil(CompletedWorkoutDisplay.resolve(laps: short, segments: [], sport: sport))
            let display = try XCTUnwrap(CompletedWorkoutDisplay.resolve(
                laps: short + [lap(4, meters: 250)], segments: [], sport: sport
            ))
            XCTAssertTrue(display.usesKilometers)
            XCTAssertEqual(display.laps.map(\.distance), [1000, 250])
        }
    }
}
