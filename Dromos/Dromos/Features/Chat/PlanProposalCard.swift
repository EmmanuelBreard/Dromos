// PlanProposalCard.swift
import SwiftUI

struct PlanProposalCard: View {
    let proposal: PlanProposal
    let isBusy: Bool
    let action: (ProposalAction) -> Void
    @State private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Label(proposal.kind == "create_plan" ? "Your training plan" : "Proposed changes",
                  systemImage: "calendar.badge.plus")
                .font(.headline)
            Text(proposal.summary)
            if proposal.changes.count > 4 {
                DisclosureGroup("Review all \(proposal.changes.count) changes", isExpanded: $expanded) {
                    if expanded { changes }
                }
            } else {
                changes
            }
            if isBusy {
                ProgressView()
            } else {
                switch proposal.status {
                case "pending":
                    HStack {
                        Button("Apply") { action(.apply) }.buttonStyle(.borderedProminent)
                        Button("Dismiss") { action(.dismiss) }.buttonStyle(.bordered)
                    }
                case "applied":
                    TimelineView(.periodic(from: .now, by: 1)) { context in
                        HStack {
                            Label("Applied", systemImage: "checkmark.circle.fill").foregroundStyle(.green)
                            Spacer()
                            if let date = proposal.resolvedAt, context.date.timeIntervalSince(date) < 300 {
                                Button("Undo") { action(.undo) }.buttonStyle(.bordered)
                            }
                        }
                    }
                case "stale": Text("Plan changed. Ask the Coach again.")
                case "superseded": Text("Replaced by a newer proposal")
                default: Text(proposal.status?.capitalized ?? "Unavailable").foregroundStyle(.secondary)
                }
            }
        }
        .padding()
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 18))
        .overlay(RoundedRectangle(cornerRadius: 18).stroke(Color.accentColor.opacity(0.3)))
        .padding(.horizontal)
    }

    private var changes: some View {
        LazyVStack(alignment: .leading, spacing: 8) {
            ForEach(proposal.changes.indices, id: \.self) { i in
                let change = proposal.changes[i]
                Divider()
                if let before = change.before {
                    Label(before, systemImage: "minus.circle").foregroundStyle(.secondary)
                }
                if let after = change.after {
                    Label(after, systemImage: "plus.circle.fill")
                }
            }
        }
        .font(.subheadline)
    }
}

#Preview {
    PlanProposalCard(proposal: PlanProposal(proposalId: UUID(), chatMessageId: UUID(),
        kind: "modify_sessions", summary: "Move your long ride to Sunday",
        changes: [.init(before: "Saturday · Bike · 90 min", after: "Sunday · Bike · 90 min")],
        status: "pending"), isBusy: false) { _ in }
}
