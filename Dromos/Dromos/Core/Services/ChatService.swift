// ChatService.swift
import Combine
import Foundation
import Supabase

@MainActor
final class ChatService: ObservableObject {
    @Published private(set) var messages: [ChatMessage] = []
    @Published private(set) var proposals: [UUID: PlanProposal] = [:]
    @Published private(set) var resolving: UUID?
    @Published private(set) var isLoading = false
    @Published private(set) var errorMessage: String?
    @Published private(set) var streamingMessage: String?
    @Published private(set) var statusMessage: String? = nil

    private struct StreamRequest: Encodable {
        let message: String?
        let intake: Bool?
        let supportsStatus = true
    }

    private struct StreamStatus: Decodable {
        let phase: String
    }

    private struct StreamChunk: Decodable {
        let choices: [Choice]
        struct Choice: Decodable {
            let delta: Delta
            struct Delta: Decodable { let content: String? }
        }
    }

    private let client = SupabaseClientProvider.client

    func fetchMessages() async {
        guard !isLoading, let id = client.auth.currentUser?.id else { return }
        isLoading = true
        defer { isLoading = false }
        do {
            let fetched: [ChatMessage] = try await client.from("chat_messages").select()
                .eq("user_id", value: id.uuidString).order("created_at", ascending: false)
                .limit(500).execute().value
            let cards: [PlanProposal] = try await client.from("plan_proposals")
                .select("proposal_id:id,chat_message_id,kind,summary,changes,status,resolved_at")
                .eq("user_id", value: id.uuidString).not("chat_message_id", operator: .is, value: "null")
                .order("created_at", ascending: false).limit(500).execute().value
            messages = Array(fetched.reversed())
            proposals = Dictionary(cards.map { ($0.chatMessageId, $0) }, uniquingKeysWith: { first, _ in first })
            errorMessage = nil
        } catch {
            errorMessage = "Unable to load chat history. Please try again."
        }
    }

    /// An empty intake request starts a conversation without inventing a user message.
    func sendMessage(_ text: String, intake: Bool = false) async {
        guard !isLoading, resolving == nil else { return }
        isLoading = true
        errorMessage = nil
        defer {
            isLoading = false
            streamingMessage = nil
            statusMessage = nil
        }

        guard let session = try? await client.auth.session,
              let url = URL(string: "\(Configuration.supabaseURL)/functions/v1/chat-adjust") else {
            errorMessage = "Unable to send message. Please sign in again."
            return
        }
        let optimistic = ChatMessage(id: UUID(), userId: session.user.id, role: "user", content: text, createdAt: Date())
        if !intake { messages.append(optimistic) }
        do {
            var request = URLRequest(url: url, timeoutInterval: 180)
            request.httpMethod = "POST"
            request.setValue("Bearer \(session.accessToken)", forHTTPHeaderField: "Authorization")
            request.setValue(Configuration.supabaseAnonKey, forHTTPHeaderField: "apikey")
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
            request.setValue("2", forHTTPHeaderField: "X-Dromos-Stream-Version")
            let encoder = JSONEncoder()
            encoder.keyEncodingStrategy = .convertToSnakeCase
            let body = StreamRequest(message: intake ? nil : text, intake: intake ? true : nil)
            request.httpBody = try encoder.encode(body)
            let (bytes, response) = try await URLSession.shared.bytes(for: request)
            let status = (response as? HTTPURLResponse)?.statusCode
            if status == 429 {
                struct Limit: Decodable { let error: String }
                errorMessage = "You've reached today's Coach limit. Try again tomorrow."
                for try await line in bytes.lines {
                    if let limit = try? JSONDecoder().decode(Limit.self, from: Data(line.utf8)) {
                        errorMessage = limit.error
                    }
                }
            }
            guard status == 200 else { throw URLError(.badServerResponse) }
            let decoder = JSONDecoder()
            decoder.keyDecodingStrategy = .convertFromSnakeCase
            var card: PlanProposal?
            var event = ""
            var finished = false
            streamingMessage = ""
            for try await line in bytes.lines {
                if line.hasPrefix("event: ") {
                    event = String(line.dropFirst(7))
                    continue
                }
                guard line.hasPrefix("data: ") else { continue }
                let payload = line.dropFirst(6)
                if payload == "[DONE]" { finished = true; break }
                let data = Data(payload.utf8)
                switch event {
                case "proposal":
                    card = try decoder.decode(PlanProposal.self, from: data)
                case "status":
                    let status = try decoder.decode(StreamStatus.self, from: data)
                    if status.phase == "preparing_plan" && (streamingMessage?.isEmpty ?? true) {
                        statusMessage = "Preparing your plan..."
                    }
                case "":
                    let chunk = try decoder.decode(StreamChunk.self, from: data)
                    if let content = chunk.choices.first?.delta.content, !content.isEmpty {
                        statusMessage = nil
                        streamingMessage?.append(content)
                    }
                default:
                    break
                }
                event = ""
            }
            guard finished, let final = streamingMessage, !final.isEmpty else { throw URLError(.cannotParseResponse) }
            if var card {
                for key in Array(proposals.keys) where proposals[key]?.status == "pending" {
                    proposals[key]?.status = "superseded"
                }
                card.status = "pending"
                proposals[card.chatMessageId] = card
            }
            messages.append(ChatMessage(id: card?.chatMessageId ?? UUID(), userId: session.user.id,
                                        role: "assistant", content: final, createdAt: Date()))
        } catch {
            messages.removeAll { $0.id == optimistic.id }
            if errorMessage == nil { errorMessage = "The Coach couldn't finish. Please try again." }
        }
    }

    func resolve(_ proposal: PlanProposal, action: ProposalAction) async -> Bool {
        guard resolving == nil, !isLoading else { return false }
        resolving = proposal.id
        defer { resolving = nil }
        errorMessage = nil
        do {
            struct Resolution: Decodable { let status: String }
            let result: Resolution = try await client.functions.invoke("apply-plan-proposal",
                options: FunctionInvokeOptions(body: ["proposal_id": proposal.id.uuidString, "action": action.rawValue]))
            proposals[proposal.chatMessageId]?.status = result.status
            proposals[proposal.chatMessageId]?.resolvedAt = Date()
            return action != .dismiss
        } catch {
            if let failure = error as? FunctionsError, case .httpError(409, _) = failure {
                proposals[proposal.chatMessageId]?.status = "stale"
                errorMessage = "Plan changed. Ask the Coach again."
                return true
            }
            errorMessage = "Unable to update this proposal. Try again."
            return false
        }
    }

    func clearHistory() async {
        guard let id = client.auth.currentUser?.id, !isLoading, resolving == nil else { return }
        do {
            try await client.from("chat_messages").delete().eq("user_id", value: id.uuidString).execute()
            messages = []
            proposals = [:]
        } catch {
            errorMessage = "Unable to clear chat history. Please try again."
        }
    }
}
