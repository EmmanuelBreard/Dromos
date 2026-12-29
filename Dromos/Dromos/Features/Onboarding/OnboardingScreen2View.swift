//
//  OnboardingScreen2View.swift
//  Dromos
//
//  Created by Emmanuel Breard on 25/01/2026.
//

import SwiftUI

/// First onboarding screen collecting race goals.
/// All fields are required: race objective, race date, time objective.
struct OnboardingScreen2View: View {
    @Binding var data: RaceGoalsData
    var onBack: (() -> Void)?
    var onNext: () -> Void

    @State private var showErrors = false

    // Time objective picker state
    @State private var selectedHours: Int = 6
    @State private var selectedMinutes: Int = 0
    @State private var timeObjectiveManuallyEdited = false

    /// Raised while the distance-change handler is programmatically resetting the
    /// hour/minute wheels, so the wheel `.onChange` handlers know not to flip the
    /// `timeObjectiveManuallyEdited` latch in response to those programmatic writes.
    @State private var isApplyingDistanceDefault = false

    // MARK: - Validation

    /// Validates that race objective has been selected
    private var isRaceObjectiveValid: Bool {
        data.raceObjective != nil
    }

    /// Validates that race date is today or in the future
    private var isRaceDateValid: Bool {
        guard let raceDate = data.raceDate else { return false }
        return raceDate >= Calendar.current.startOfDay(for: Date())
    }

    /// Form is valid when all required fields are filled
    private var isFormValid: Bool {
        isRaceObjectiveValid && isRaceDateValid
    }

    // MARK: - Body

    var body: some View {
        ScrollView {
            VStack(spacing: 24) {
                // Progress indicator
                Text("1 of 6")
                    .font(.subheadline)
                    .foregroundColor(.secondary)

                // Title
                VStack(alignment: .leading, spacing: 8) {
                    Text("Your race goal")
                        .font(.largeTitle)
                        .fontWeight(.bold)
                    Text("What are you training for?")
                        .font(.subheadline)
                        .foregroundColor(.secondary)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                // Form
                VStack(alignment: .leading, spacing: 20) {
                    // Race objective
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Race Type")
                            .font(.headline)

                        Picker("Race Type", selection: Binding(
                            get: { data.raceObjective ?? .ironman703 },
                            set: { data.raceObjective = $0 }
                        )) {
                            ForEach(RaceObjective.allCases, id: \.self) { objective in
                                Text(objective.rawValue).tag(objective)
                            }
                        }
                        .pickerStyle(.segmented)
                        .onAppear {
                            if data.raceObjective == nil {
                                data.raceObjective = .ironman703
                            }
                        }

                        if showErrors && !isRaceObjectiveValid {
                            Text("Please select a race type")
                                .font(.caption)
                                .foregroundColor(.red)
                        }
                    }

                    // Race date
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Race Date")
                            .font(.headline)

                        DatePicker(
                            "Race Date",
                            selection: Binding(
                                get: { data.raceDate ?? Date() },
                                set: { data.raceDate = $0 }
                            ),
                            in: Date()...,
                            displayedComponents: .date
                        )
                        .datePickerStyle(.graphical)
                        .labelsHidden()

                        if showErrors && !isRaceDateValid {
                            Text("Race date cannot be in the past")
                                .font(.caption)
                                .foregroundColor(.red)
                        }
                    }

                    // Time objective
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Time Objective")
                            .font(.headline)

                        HStack(spacing: 16) {
                            Picker("Hours", selection: $selectedHours) {
                                ForEach(0...23, id: \.self) { hour in
                                    Text("\(hour) h").tag(hour)
                                }
                            }
                            .pickerStyle(.wheel)
                            .frame(height: 120)
                            .onChange(of: selectedHours) { _, _ in
                                if !isApplyingDistanceDefault {
                                    timeObjectiveManuallyEdited = true
                                }
                                data.timeObjectiveMinutes = selectedHours * 60 + selectedMinutes
                            }

                            Picker("Minutes", selection: $selectedMinutes) {
                                ForEach(0...59, id: \.self) { minute in
                                    Text("\(minute) min").tag(minute)
                                }
                            }
                            .pickerStyle(.wheel)
                            .frame(height: 120)
                            .onChange(of: selectedMinutes) { _, _ in
                                if !isApplyingDistanceDefault {
                                    timeObjectiveManuallyEdited = true
                                }
                                data.timeObjectiveMinutes = selectedHours * 60 + selectedMinutes
                            }
                        }
                    }
                }

                // Navigation buttons
                HStack(spacing: 16) {
                    if let onBack {
                        Button(action: onBack) {
                            Text("Back")
                                .font(.headline)
                                .frame(maxWidth: .infinity)
                                .padding()
                                .background(Color.gray.opacity(0.2))
                                .foregroundColor(.primary)
                                .cornerRadius(10)
                        }
                    }

                    Button(action: {
                        showErrors = true
                        if isFormValid {
                            onNext()
                        }
                    }) {
                        Text("Next")
                            .font(.headline)
                            .frame(maxWidth: .infinity)
                            .padding()
                            .background(Color.blue)
                            .foregroundColor(.white)
                            .cornerRadius(10)
                    }
                }
            }
        }
        .padding()
        .onChange(of: data.raceObjective) { _, newValue in
            guard !timeObjectiveManuallyEdited else { return }
            isApplyingDistanceDefault = true
            defer { isApplyingDistanceDefault = false }
            switch newValue {
            case .olympic:
                selectedHours = 2
                selectedMinutes = 30
                data.timeObjectiveMinutes = 150
            case .ironman703:
                selectedHours = 6
                selectedMinutes = 0
                data.timeObjectiveMinutes = 360
            case .sprint, .ironman, .fiveK, .tenK, .halfMarathon, .marathon, .none:
                break
            }
        }
        .onAppear {
            if let totalMinutes = data.timeObjectiveMinutes {
                selectedHours = totalMinutes / 60
                selectedMinutes = totalMinutes % 60
            } else {
                data.timeObjectiveMinutes = selectedHours * 60 + selectedMinutes
            }
        }
    }
}

#Preview {
    OnboardingScreen2View(
        data: .constant(RaceGoalsData()),
        onNext: { print("Next tapped") }
    )
}
