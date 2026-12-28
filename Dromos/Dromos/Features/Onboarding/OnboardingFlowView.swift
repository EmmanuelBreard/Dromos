// OnboardingFlowView.swift
import SwiftUI

struct OnboardingFlowView: View {
    @ObservedObject var authService: AuthService
    @ObservedObject var health: HealthKitService
    @StateObject private var profile = ProfileService()
    @State private var saving = false

    var body: some View {
        ConnectHealthView(saving: saving, error: profile.errorMessage) { connect in
            guard let id = authService.currentUserId, !saving else { return }
            saving = true
            Task {
                defer { saving = false }
                let requested = connect ? await health.requestAccess(userId: id) : false
                do {
                    try await profile.saveHealthPreferences(userId: id, connected: requested)
                    authService.markOnboardingCompleteLocally()
                } catch {
                    // ProfileService provides the retry message.
                }
            }
        }
    }
}

#Preview {
    OnboardingFlowView(authService: AuthService(), health: HealthKitService())
}
