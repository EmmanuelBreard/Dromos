// MainTabView.swift
import SwiftUI

enum AppTab: Hashable {
    case home, calendar, coach, profile
}

struct MainTabView: View {
    @ObservedObject var authService: AuthService
    @ObservedObject var health: HealthKitService
    @StateObject private var planService = PlanService()
    @StateObject private var profileService = ProfileService()
    @StateObject private var chatService = ChatService()
    @State private var selectedTab: AppTab
    @State private var calendarReset = false
    @State private var homeReset = false
    @State private var ready = false
    @Environment(\.scenePhase) private var scenePhase

    init(authService: AuthService, health: HealthKitService) {
        self.authService = authService
        self.health = health
        _selectedTab = State(initialValue: authService.hasPlan ? .home : .coach)
    }

    private var tabSelection: Binding<AppTab> {
        Binding(get: { selectedTab }, set: { tab in
            if tab == .calendar { calendarReset.toggle() }
            if tab == .home { homeReset.toggle() }
            selectedTab = tab
        })
    }

    var body: some View {
        TabView(selection: tabSelection) {
            Tab("Today", systemImage: "figure.run", value: .home) {
                HomeView(authService: authService, planService: planService, profileService: profileService,
                         repository: health.repository, homeReset: $homeReset,
                         openCoach: { selectedTab = .coach }, refresh: sync)
            }
            Tab("Calendar", systemImage: "calendar", value: .calendar) {
                CalendarView(authService: authService, planService: planService, profileService: profileService,
                             repository: health.repository, calendarReset: $calendarReset)
            }
            Tab("Coach", systemImage: "bubble.left.fill", value: .coach) {
                ChatView(chatService: chatService, hasPlan: planService.trainingPlan != nil,
                         ready: ready, refreshPlan: reloadPlan)
            }
            Tab("Profile", systemImage: "person", value: .profile) {
                ProfileView(authService: authService, profileService: profileService, health: health)
            }
        }
        .task {
            guard let id = authService.currentUserId else { return }
            health.feedbackPlan = planService
            async let history: Void = chatService.fetchMessages()
            async let load: Void = reloadPlan()
            async let profile = profileService.fetchProfile(userId: id)
            await sync()
            _ = await (history, load)
            _ = try? await profile
            if profileService.user?.timezone != TimeZone.current.identifier {
                await profileService.saveTimezone(userId: id)
            }
            guard !Task.isCancelled else { return }
            ready = true
            if planService.trainingPlan == nil, planService.errorMessage == nil,
               chatService.messages.isEmpty, chatService.errorMessage == nil {
                await chatService.sendMessage("", intake: true)
            }
            await planService.generatePendingFeedback(repository: health.repository)
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active && ready {
                Task {
                    if let id = authService.currentUserId, profileService.user?.timezone != TimeZone.current.identifier {
                        await profileService.saveTimezone(userId: id)
                    }
                    await sync()
                }
            }
        }
        .onChange(of: health.isSyncing) { wasSyncing, syncing in
            if ready && wasSyncing && !syncing {
                Task { await planService.generatePendingFeedback(repository: health.repository) }
            }
        }
    }

    private func sync() async {
        guard let id = authService.currentUserId else { return }
        await health.sync(userId: id)
    }

    private func reloadPlan() async {
        guard let id = authService.currentUserId else { return }
        try? await planService.fetchFullPlan(userId: id)
        try? await authService.checkPlanStatus()
    }
}

#Preview {
    MainTabView(authService: AuthService(), health: HealthKitService())
}
