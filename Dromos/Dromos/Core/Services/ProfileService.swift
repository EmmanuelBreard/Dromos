//
//  ProfileService.swift
//  Dromos
//
//  Created by Emmanuel Breard on 25/01/2026.
//

import Combine
import Foundation
import Supabase

/// Service for fetching and updating user profile data.
@MainActor
final class ProfileService: ObservableObject {

    // MARK: - Published Properties

    /// Current user profile, nil if not loaded.
    @Published private(set) var user: User?

    /// Whether a profile operation is in progress.
    @Published private(set) var isLoading = false

    /// Last error message from a profile operation.
    @Published var errorMessage: String?

    // MARK: - Private Properties

    private let client = SupabaseClientProvider.client

    // MARK: - Public Methods

    /// Fetch the current user's profile.
    /// - Parameter userId: The user's ID (from auth session)
    /// - Returns: The user profile
    /// - Throws: Error if fetch fails
    @discardableResult
    func fetchProfile(userId: UUID) async throws -> User {
        isLoading = true
        errorMessage = nil

        defer { isLoading = false }

        do {
            let user: User = try await client
                .from("users")
                .select()
                .eq("id", value: userId.uuidString)
                .single()
                .execute()
                .value

            self.user = user
            return user
        } catch {
            errorMessage = "Failed to load profile"
            throw error
        }
    }

    /// Update the current user's profile.
    /// - Parameters:
    ///   - userId: The user's ID
    ///   - name: New name value (optional)
    ///   - raceObjective: Target triathlon race distance (optional)
    ///   - raceDate: Target race date (optional)
    ///   - timeObjectiveMinutes: Target finish time in total minutes (optional)
    ///   - vma: VMA in km/h (optional)
    ///   - cssSecondsPer100m: CSS in total seconds per 100m (optional)
    ///   - ftp: FTP in watts (optional)
    ///   - experienceYears: Years of triathlon experience (optional)
    /// - Returns: The updated user profile
    /// - Throws: Error if update fails
    @discardableResult
    func updateProfile(
        userId: UUID,
        name: String? = nil,
        raceObjective: RaceObjective? = nil,
        raceDate: Date? = nil,
        timeObjectiveMinutes: Int? = nil,
        vma: Double? = nil,
        cssSecondsPer100m: Int? = nil,
        ftp: Int? = nil,
        experienceYears: Int? = nil,
        maxHr: Int? = nil,
        birthYear: Int? = nil
    ) async throws -> User {
        isLoading = true
        errorMessage = nil

        defer { isLoading = false }

        do {
            let update = UserUpdate(
                name: name,
                raceObjective: raceObjective,
                raceDate: raceDate,
                timeObjectiveMinutes: timeObjectiveMinutes,
                vma: vma,
                cssSecondsPer100m: cssSecondsPer100m,
                ftp: ftp,
                experienceYears: experienceYears,
                onboardingCompleted: nil,
                maxHr: maxHr,
                birthYear: birthYear
            )

            let user: User = try await client
                .from("users")
                .update(update)
                .eq("id", value: userId.uuidString)
                .select()
                .single()
                .execute()
                .value

            self.user = user
            return user
        } catch {
            errorMessage = "Failed to update profile"
            throw error
        }
    }

    func saveHealthPreferences(userId: UUID, connected: Bool) async throws {
        struct Preferences: Encodable {
            let onboardingCompleted = true
            let timezone = TimeZone.current.identifier
            let healthkitConnectedAt: Date?
        }
        errorMessage = nil
        do {
            let preferences = Preferences(healthkitConnectedAt: connected ? Date() : nil)
            user = try await client.from("users").update(preferences)
                .eq("id", value: userId.uuidString).select().single().execute().value
        } catch {
            errorMessage = "Unable to save your preferences. Check your connection and try again."
            throw error
        }
    }

    func saveTimezone(userId: UUID) async {
        do {
            let zone = TimeZone.current.identifier
            try await client.from("users").update(["timezone": zone]).eq("id", value: userId.uuidString).execute()
            user?.timezone = zone
        } catch {
            errorMessage = "Unable to update your time zone."
        }
    }

    /// Clear the cached user profile (e.g., on sign out).
    func clearProfile() {
        user = nil
        errorMessage = nil
    }
}
