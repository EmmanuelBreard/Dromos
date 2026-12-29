// WorkoutLap.swift
import Foundation

nonisolated struct WorkoutLap: Codable, Identifiable, Sendable {
    let id: UUID
    let activityId: UUID
    let lapIndex: Int
    let elapsedTime: Int
    let movingTime: Int
    let distance: Double?
    let averageSpeed: Double?
    let averageCadence: Double?
    let averageWatts: Double?
    let averageHeartrate: Double?
    let maxHeartrate: Double?
}
