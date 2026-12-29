import XCTest
@testable import Dromos

final class CompletedWorkoutDisplayTests: XCTestCase {
    @MainActor
    func testSingleLeafWaitsForLapsBeforeShowingDisclosureOrSplits() {
        let structure = SessionStructure(segments: [StructureSegment(label: "work")])
        XCTAssertEqual(
            CompletedWorkoutDisplay.resolve(structure: structure, template: nil, lapCount: nil),
            .loading
        )
        let template = WorkoutTemplate(templateId: "run", segments: [WorkoutSegment(label: "work")])
        XCTAssertEqual(
            CompletedWorkoutDisplay.resolve(structure: nil, template: template, lapCount: nil),
            .loading
        )
    }

    @MainActor
    func testSingleLeafShowsSplitsAtTwoLaps() {
        let structure = SessionStructure(segments: [StructureSegment(label: "work")])
        XCTAssertEqual(
            CompletedWorkoutDisplay.resolve(structure: structure, template: nil, lapCount: 2),
            .splits
        )
    }

    @MainActor
    func testNoStructureShowsSplits() {
        XCTAssertEqual(
            CompletedWorkoutDisplay.resolve(structure: nil, template: nil, lapCount: 3),
            .splits
        )
    }

    @MainActor
    func testWarmupAndCooldownCountAsSegmentsEvenWithoutLaps() {
        let structure = SessionStructure(segments: [
            StructureSegment(label: "warmup"),
            StructureSegment(label: "work"),
            StructureSegment(label: "cooldown")
        ])
        for lapCount in [nil, 0, 3] {
            XCTAssertEqual(
                CompletedWorkoutDisplay.resolve(structure: structure, template: nil, lapCount: lapCount),
                .segments
            )
        }
    }

    @MainActor
    func testSingleRepeatBlockShowsSegments() {
        let block = StructureSegment(label: "repeat", repeats: 4, segments: [StructureSegment(label: "work")])
        let structure = SessionStructure(segments: [block])
        XCTAssertEqual(
            CompletedWorkoutDisplay.resolve(structure: structure, template: nil, lapCount: 4),
            .segments
        )
    }

    @MainActor
    func testRepeatWithoutNestedSegmentsShowsSegments() {
        let structure = SessionStructure(segments: [
            StructureSegment(label: "repeat", repeats: 4, recovery: StructureSegment(label: "recovery"))
        ])
        let template = WorkoutTemplate(templateId: "intervals", segments: [
            WorkoutSegment(label: "repeat", restSeconds: 30, repeats: 4)
        ])
        for lapCount in [nil, 4] {
            XCTAssertEqual(
                CompletedWorkoutDisplay.resolve(structure: structure, template: nil, lapCount: lapCount),
                .segments
            )
            XCTAssertEqual(
                CompletedWorkoutDisplay.resolve(structure: nil, template: template, lapCount: lapCount),
                .segments
            )
        }
    }

    @MainActor
    func testNestedSegmentsWithoutRepeatCountShowSegments() {
        let structure = SessionStructure(segments: [
            StructureSegment(label: "repeat", segments: [StructureSegment(label: "work")])
        ])
        let template = WorkoutTemplate(templateId: "intervals", segments: [
            WorkoutSegment(label: "repeat", segments: [WorkoutSegment(label: "work")])
        ])
        XCTAssertEqual(
            CompletedWorkoutDisplay.resolve(structure: structure, template: nil, lapCount: 2),
            .segments
        )
        XCTAssertEqual(
            CompletedWorkoutDisplay.resolve(structure: nil, template: template, lapCount: 2),
            .segments
        )
    }

    @MainActor
    func testSingleLeafFallsBackToDisclosureForTooFewLapsOrTodayBrick() {
        let structure = SessionStructure(segments: [StructureSegment(label: "work")])
        for lapCount in [0, 1] {
            XCTAssertEqual(
                CompletedWorkoutDisplay.resolve(structure: structure, template: nil, lapCount: lapCount),
                .plannedDisclosure
            )
        }
        XCTAssertEqual(
            CompletedWorkoutDisplay.resolve(structure: structure, template: nil, lapCount: 3, allowsSplits: false),
            .plannedDisclosure
        )
    }

    @MainActor
    func testTemplateIsUsedOnlyWhenStructureIsNil() {
        let template = WorkoutTemplate(templateId: "run", segments: [
            WorkoutSegment(label: "warmup"), WorkoutSegment(label: "work")
        ])
        XCTAssertEqual(
            CompletedWorkoutDisplay.resolve(structure: nil, template: template, lapCount: 2),
            .segments
        )
        for structure in [
            SessionStructure(segments: [StructureSegment(label: "work")]),
            SessionStructure(segments: [])
        ] {
            XCTAssertEqual(
                CompletedWorkoutDisplay.resolve(structure: structure, template: template, lapCount: 2),
                .splits
            )
        }
    }

    @MainActor
    func testSingleTemplateRepeatBlockShowsSegments() {
        let block = WorkoutSegment(label: "repeat", repeats: 3, segments: [WorkoutSegment(label: "work")])
        let template = WorkoutTemplate(templateId: "intervals", segments: [block])
        XCTAssertEqual(
            CompletedWorkoutDisplay.resolve(structure: nil, template: template, lapCount: 3),
            .segments
        )
    }
}
