// ConnectHealthView.swift
import SwiftUI

struct ConnectHealthView: View {
    let saving: Bool
    let error: String?
    let finish: (Bool) -> Void

    var body: some View {
        ScrollView {
            VStack(spacing: 24) {
                Image(systemName: "heart.text.square.fill")
                    .font(.system(size: 72))
                    .foregroundStyle(.pink)
                    .padding(.top, 64)
                Text("Connect Apple Health")
                    .font(.largeTitle.bold())
                Text("Bring in your last 90 days of workouts and keep new ones in sync, including workouts recorded on Apple Watch.")
                Text("With your permission, Dromos reads workouts, heart rate, energy, distance, power, cadence, swims and available routes. We store them in Supabase and share workout metrics and splits with OpenAI for coaching. Routes stay out of chat.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                Text("You can skip this step and connect later in Profile.")
                    .font(.subheadline)
                if let error { Text(error).foregroundStyle(.red) }
                DromosButton(title: "Connect Apple Health", isLoading: saving) { finish(true) }
                Button("Not now") { finish(false) }
                    .padding(.bottom)
            }
            .disabled(saving)
            .multilineTextAlignment(.center)
            .padding(24)
        }
    }
}

#Preview {
    ConnectHealthView(saving: false, error: nil) { _ in }
}
