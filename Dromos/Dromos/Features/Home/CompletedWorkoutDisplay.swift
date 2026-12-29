/// The only graph decision for completed activities. The plan has no role here.
enum CompletedWorkoutDisplay {
    static func resolve(laps: [WorkoutLap], segments: [RecordedSegment], sport: String?) -> WorkoutSplits? {
        // Gaps are inferred rests. Keep them in the graph, but don't count them as recorded parts.
        if segments.count(where: { $0.label != RecordedSegment.gapLabel }) >= 2 {
            return WorkoutSplits(segments: segments, sport: sport)
        }
        let splits = WorkoutSplits(laps: laps, sport: sport)
        return splits.laps.count >= 2 ? splits : nil
    }
}
