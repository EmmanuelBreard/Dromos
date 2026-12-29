import Foundation
import XCTest
@testable import Dromos

final class SegmentSelectionTests: XCTestCase {
    private func interval(_ start: Double, _ end: Double) -> DateInterval {
        DateInterval(start: Date(timeIntervalSince1970: start), end: Date(timeIntervalSince1970: end))
    }

    private func select(
        activities: [DateInterval] = [], events: [DateInterval] = [],
        markers: [Double] = [], distances: [Double?] = []
    ) -> SegmentSelection {
        let eventsForLaps = distances.indices.map { index in
            let duration = 300 / Double(distances.count)
            return interval(Double(index) * duration, Double(index + 1) * duration)
        }
        let laps = build(eventsForLaps, distances).recorded
        return SegmentSelection.select(
            workout: interval(0, 300), activities: activities, segmentEvents: events,
            markerEvents: markers.map { interval($0, $0) }, laps: laps
        )
    }

    private func build(
        _ events: [DateInterval], _ distances: [Double?]
    ) -> (splits: [WorkoutLap], recorded: [SegmentSelection.Lap]) {
        let id = UUID()
        return SegmentSelection.buildLaps(workout: interval(0, 300), events: events) { part, index in
            WorkoutLap(
                id: UUID(), activityId: id, lapIndex: index, elapsedTime: Int(part.duration),
                movingTime: Int(part.duration), distance: distances[index], averageSpeed: nil,
                averageCadence: nil, averageWatts: nil, averageHeartrate: nil, maxHeartrate: nil
            )
        }
    }

    func testOpenActivitiesUseNextStartOrWorkoutEnd() {
        let parts = SegmentSelection.activityIntervals([
            (interval(180, 300).start, nil), (interval(0, 180).start, nil)
        ], workoutEnd: interval(0, 300).end)
        let result = select(activities: parts)
        XCTAssertEqual(result.source, .workoutActivities)
        XCTAssertEqual(result.parts.map(\.interval), [interval(0, 180), interval(180, 300)])
    }

    func testDecemberWatchMarkersPartitionRunsAndStrength() {
        let overlappingSplits = [interval(0, 300), interval(0, 480)]
        let workouts: [(end: Double, markers: [Double], splits: [DateInterval])] = [
            (2927.8, [917.88, 1393.202, 1513.508, 1972.125, 2092.548, 2559.959], overlappingSplits),
            (2774.8, [1068.888, 1552.381, 1673.895, 2155.534], overlappingSplits),
            (299.468, [16.906, 60.859, 121.175, 159.827, 221.549, 262.507], [])
        ]
        for (end, markers, splits) in workouts {
            let result = SegmentSelection.select(
                workout: interval(0, end), activities: [], segmentEvents: splits,
                markerEvents: markers.reversed().map { interval($0, $0) }, laps: []
            )
            XCTAssertEqual(result.source, .markerEvents)
            let boundaries = [0] + markers + [end]
            XCTAssertEqual(result.parts.map(\.interval), zip(boundaries, boundaries.dropFirst()).map(interval))
        }
    }

    func testDecember8TrailingMarkerFallsBackToSplits() {
        let result = SegmentSelection.select(
            workout: interval(0, 2442.722), activities: [], segmentEvents: [interval(0, 300), interval(0, 480)],
            markerEvents: [interval(2440.119, 2440.119)], laps: []
        )
        XCTAssertEqual(result.source, .none)
        XCTAssertTrue(result.parts.isEmpty)
    }

    func testMarkersMustBeMoreThanFiveSecondsFromLastKeptBoundaryAndEnd() {
        let result = select(markers: [2, 5, 6, 6, 9, 11, 12, 295])
        XCTAssertEqual(result.source, .markerEvents)
        XCTAssertEqual(result.parts.map(\.interval), [interval(0, 6), interval(6, 12), interval(12, 300)])
    }

    func testRecordedSourcePriority() {
        let parts = [interval(0, 100), interval(100, 300)]
        let laps: [Double?] = [400, 200]
        XCTAssertEqual(select(activities: parts, events: parts, markers: [80], distances: laps).source, .workoutActivities)
        XCTAssertEqual(select(events: parts, markers: [80], distances: laps).source, .segmentEvents)
        XCTAssertEqual(select(markers: [80], distances: laps).source, .markerEvents)
        XCTAssertEqual(select(markers: [5, 295], distances: laps).source, .manualLaps)
    }

    func testManualTapsKeepUntappedCooldownAndIgnoreDuplicateMarkers() {
        let events = [interval(200, 200), interval(0, 0), interval(80, 80), interval(80, 80)]
        let (splits, recorded) = build(events, [400, 200, 350])
        XCTAssertEqual(splits.map(\.elapsedTime), [80, 120, 100])
        let result = SegmentSelection.select(workout: interval(0, 300), activities: [], segmentEvents: [], laps: recorded)
        XCTAssertEqual(result.source, .manualLaps)
        XCTAssertEqual(result.parts.map(\.interval), [interval(0, 80), interval(80, 200), interval(200, 300)])
        XCTAssertEqual(result.parts.compactMap { $0.lap?.id }, splits.map(\.id))
    }

    func testSingleManualTapReturnsBothSegments() {
        let (_, recorded) = build([interval(150, 150)], [1350, 1350])
        let result = SegmentSelection.select(
            workout: interval(0, 300), activities: [], segmentEvents: [], laps: recorded
        )
        XCTAssertEqual(result.source, .manualLaps)
        XCTAssertEqual(result.parts.map(\.interval), [interval(0, 150), interval(150, 300)])
        XCTAssertEqual(result.parts.map { $0.lap?.distance }, [1350, 1350])
    }

    func testSingleAutomaticMarkerWithPartialFinishIsRejected() {
        for distance in [1000.0, 1609.344] {
            let (_, recorded) = build([interval(200, 200)], [distance, 500])
            XCTAssertEqual(recorded.count, 2)
            let result = SegmentSelection.select(
                workout: interval(0, 300), activities: [], segmentEvents: [], laps: recorded
            )
            XCTAssertEqual(result.source, .none)
        }
    }

    func testClippedEventInvalidatesRecordedLaps() {
        let clipped = build([interval(0, 120), interval(100, 300)], [400, 200])
        XCTAssertEqual(clipped.splits.count, 2)
        XCTAssertTrue(clipped.recorded.isEmpty)
    }

    func testOrderedActivitiesWinAndIncludeOnlySignificantGaps() {
        let result = select(
            activities: [interval(155, 280), interval(10, 100), interval(120, 150)],
            events: [interval(0, 100), interval(100, 300)], distances: [400, 200]
        )
        XCTAssertEqual(result.source, .workoutActivities)
        XCTAssertEqual(result.parts.map(\.interval), [
            interval(0, 10), interval(10, 100), interval(100, 120), interval(120, 150),
            interval(155, 280), interval(280, 300)
        ])
        XCTAssertEqual(result.parts.map(\.label), ["Gap", nil, "Gap", nil, nil, "Gap"])
    }

    func testActivitiesDoNotRequireAnyEvents() {
        let result = select(activities: [interval(0, 200), interval(200, 300)])
        XCTAssertEqual(result.source, .workoutActivities)
        XCTAssertEqual(result.parts.count, 2)
    }

    func testSegmentEventsWinOverLapsWithoutFillingUnrecordedTime() {
        let events = [interval(190, 300), interval(10, 80), interval(80, 120)]
        for laps: [Double?] in [[1000, 609, 391, 58], [360, 240]] {
            let result = select(activities: [interval(0, 300)], events: events, distances: laps)
            XCTAssertEqual(result.source, .segmentEvents)
            XCTAssertEqual(result.parts.map(\.interval), [events[1], events[2], events[0]])
        }
    }

    func testOverlappingNestedAndEmptyEventsAreRejectedAsASet() {
        for events in [
            [interval(0, 120), interval(100, 300)],
            [interval(0, 300), interval(60, 120), interval(120, 180)],
            [interval(0, 120), interval(120, 120)],
            [interval(0, 140), interval(140, 301)]
        ] {
            XCTAssertEqual(select(events: events).source, .none)
            XCTAssertEqual(select(events: events, distances: [420, 160, 400]).source, .manualLaps)
        }
    }

    func testSingleActivityOrSegmentIsInsufficient() {
        let result = select(activities: [interval(10, 180)], events: [interval(20, 200)])
        XCTAssertEqual(result.source, .none)
        XCTAssertTrue(result.parts.isEmpty)
    }

    func testDecemberRunsAreAutomaticEvenWithPartialFinishAndZeroTail() {
        let december27: [Double?] = [1000, 609, 391, 1219, 781, 828, 172, 1437, 563, 1047, 953, 656, 344, 1057, 0]
        let december28: [Double?] = [1006, 609, 391, 1219, 781, 828, 172, 1437, 563, 1047, 953, 656, 344, 676, 0]
        for run in [december27, december28] {
            XCTAssertEqual(select(distances: run).source, .none)
            XCTAssertEqual(select(distances: Array(run.dropLast())).source, .none)
            // The same recording as point events, with a duplicate marker and
            // the partial finish supplied by the lap builder instead of HealthKit.
            let points = (1...13).map { interval(Double($0 * 20), Double($0 * 20)) }
            let (splits, recorded) = build(points + [points[3]], Array(run.dropLast()))
            XCTAssertEqual(splits.map(\.distance), Array(run.dropLast()))
            XCTAssertEqual(recorded.count, points.count + 1)
            let selection = SegmentSelection.select(
                workout: interval(0, 300), activities: [], segmentEvents: [], laps: recorded
            )
            XCTAssertEqual(selection.source, .none)

            let events = [interval(0, 40), interval(40, 300)]
            XCTAssertEqual(select(events: events, distances: run).source, .segmentEvents)
        }
    }

    func testNoisyAutomaticAndUncertainLapsStayLaps() {
        for distances: [Double?] in [
            [998, 1003, 1000, 275], [1605, 1612, 345], [1000, 412, 588, 400],
            [1000, 520, 0], [400, nil, 250], [400, 0, 300], [400, 0], [400], []
        ] {
            XCTAssertEqual(select(distances: distances).source, .none, "\(distances)")
        }
    }

    func testManualLapsAllowCoincidentalGridMatchAndOmitEmptyTail() {
        let result = select(distances: [400, 200, 400, 150, 0])
        XCTAssertEqual(result.source, .manualLaps)
        XCTAssertEqual(result.parts.map(\.interval), [
            interval(0, 60), interval(60, 120), interval(120, 180), interval(180, 240)
        ])
    }
}
