// ActivityRepository.swift
import Combine
import Foundation
import Supabase

@MainActor
final class ActivityRepository: ObservableObject {
    @Published private(set) var revision = 0
    @Published private(set) var errorMessage: String?
    @Published private(set) var feedbackMessage: String?
    private let client = SupabaseClientProvider.client

    private nonisolated struct Upload: Encodable, Sendable {
        let pWorkout: WorkoutActivity
        let pLaps: [WorkoutLap]
        let pDelete: Bool
    }

    func upload(_ workout: WorkoutActivity, laps: [WorkoutLap]) async throws {
        let params = Upload(pWorkout: workout, pLaps: laps, pDelete: workout.isDeleted)
        try await client.rpc("sync_health_workout", params: params).execute()
    }

    func delete(userId: UUID, externalId: UUID) async throws {
        nonisolated struct Deletion: Encodable, Sendable {
            let pWorkout: [String: String]
            let pLaps: [WorkoutLap] = []
            let pDelete = true
        }
        let params = Deletion(pWorkout: ["user_id": userId.uuidString, "external_id": externalId.uuidString])
        try await client.rpc("sync_health_workout", params: params).execute()
    }

    func didSync() { revision += 1 }

    func fetchActivities(from start: Date, to end: Date) async -> [WorkoutActivity] {
        errorMessage = nil
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withFullDate]
        formatter.timeZone = .current
        do {
            return try await client.from("activities").select()
                .eq("is_deleted", value: false).eq("is_duplicate", value: false)
                .gte("start_date_local", value: formatter.string(from: start))
                .lt("start_date_local", value: formatter.string(from: end))
                .order("start_date_local").execute().value
        } catch {
            errorMessage = "Unable to load workouts. Please try again."
            return []
        }
    }

    func fetchLaps(activityId: UUID) async -> [WorkoutLap] {
        do {
            return try await client.from("activity_laps").select()
                .eq("activity_id", value: activityId.uuidString)
                .order("lap_index").execute().value
        } catch {
            errorMessage = "Unable to load splits."
            return []
        }
    }

    func generateSessionFeedback(sessionId: UUID, activityId: UUID) async throws {
        do {
            try await client.functions.invoke("session-feedback", options: FunctionInvokeOptions(body: [
                "plan_session_id": sessionId.uuidString, "activity_id": activityId.uuidString
            ]))
            feedbackMessage = nil
        } catch {
            if let failure = error as? FunctionsError, case .httpError(429, _) = failure {
                feedbackMessage = "You've reached today's feedback limit. Try again tomorrow."
            } else {
                feedbackMessage = "Feedback will retry on the next sync."
            }
            throw error
        }
    }
}
