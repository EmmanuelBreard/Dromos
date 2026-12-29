// EmptyHomeHero.swift
import SwiftUI

struct EmptyHomeHero: View {
    var isPlanFinished: Bool = false
    let openCoach: () -> Void

    var body: some View {
        VStack(spacing: 20) {
            Spacer(minLength: 0)

            // Dromos mark — using the asset-catalog logo (light/dark adaptive).
            Image("DromosLogo")
                .resizable()
                .renderingMode(.template)
                .aspectRatio(contentMode: .fit)
                .frame(width: 64, height: 64)
                .foregroundColor(.accentColor)

            // Headline
            Text(isPlanFinished ? "Plan complete" : "Build your first plan")
                .font(.title)
                .fontWeight(.bold)
                .multilineTextAlignment(.center)

            // Body copy
            Text(isPlanFinished
                ? "Your last plan has ended. Talk to your Coach to build a new plan from your recent workouts."
                : "Tell us your race goal and we'll build a tailored plan around the time you have.")
                .font(.body)
                .foregroundColor(.secondary)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 8)

            // Primary CTA — uses DromosButton for visual consistency with Auth.
            DromosButton(title: "Talk to Coach", action: openCoach)
                .padding(.top, 8)

            Spacer(minLength: 0)
        }
        .padding(.horizontal, 24)
        .padding(.vertical, 48)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

// MARK: - Previews

#Preview("EmptyHomeHero") {
    EmptyHomeHero(openCoach: {})
        .background(Color.pageSurface)
}
