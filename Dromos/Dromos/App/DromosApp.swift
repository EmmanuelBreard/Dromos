//
//  DromosApp.swift
//  Dromos
//
//  Created by Emmanuel Breard on 25/01/2026.
//

import SwiftUI

/// Main entry point for the Dromos app.
/// Manages the root view based on authentication state.
@main
struct DromosApp: App {
    private let health = HealthKitService()

    var body: some Scene {
        WindowGroup {
            RootView(health: health)
        }
    }
}
