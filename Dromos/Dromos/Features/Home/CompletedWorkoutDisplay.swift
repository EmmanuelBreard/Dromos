/// Chooses one workout breakdown for a completed session, before repeats are flattened.
enum CompletedWorkoutDisplay: Equatable {
    case loading
    case splits
    case segments
    case plannedDisclosure

    /// A nil lap count means the current activity's fetch hasn't finished.
    static func resolve(
        structure: SessionStructure?,
        template: WorkoutTemplate?,
        lapCount: Int?,
        allowsSplits: Bool = true
    ) -> Self {
        // A single repeat block still describes a structured workout.
        if let structure {
            let first = structure.segments.first
            if structure.segments.count > 1 || first?.repeats != nil || first?.segments?.isEmpty == false {
                return .segments
            }
        } else if let template {
            let first = template.segments.first
            if template.segments.count > 1 || first?.repeats != nil || first?.segments?.isEmpty == false {
                return .segments
            }
        }

        guard let lapCount else { return .loading }
        return allowsSplits && lapCount >= 2 ? .splits : .plannedDisclosure
    }
}
