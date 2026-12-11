import Foundation

/// Transient plumbing for the one live session. Nothing here is durable and nothing here
/// is rendered: the shell's visible state lives on `AppModel` itself. Keeping it in one
/// reference type means a stopped or replaced session can be forgotten in one call, and a
/// late task can be told apart from the one that replaced it.
@MainActor
final class LiveState {
    /// Bumped whenever live work is stopped. A task that resumes with an older value must
    /// not write anything: its session, pairing or foreground window is gone.
    var generation = 0

    // MARK: Projection

    /// Threads whose projection is stale and waiting for the coalescing pass.
    var dirtyThreads: Set<String> = []
    /// A full re-read of the stored thread list is queued.
    var fullRefresh = false
    /// The one projection pass; what makes a burst of durable events cost one store read.
    var refreshTask: Task<Void, Never>?

    // MARK: Session identity and media

    /// The pairing the session was built for (`origin` and device label; never the token).
    var gatewayIdentity: String?
    /// The pairing directory the media composer was built for.
    var pairingDirectory: URL?

    // MARK: Shared reads

    /// The owner's shared read cursor per thread, as the gateway last confirmed it.
    var sharedRead: [String: Int64] = [:]
    /// A `read.upTo` per thread whose reply is still owed: one in flight per thread.
    var readsInFlight: [String: Int64] = [:]

    // MARK: Drafts and login offers

    /// Per-thread draft write order, so a slow write cannot replace newer text. Never reset:
    /// a counter that restarted could let a stale write look current.
    var draftVersions: [String: Int] = [:]
    /// Threads whose persisted draft was already cleared for pasted callback text.
    var callbackDraftsCleared: Set<String> = []
    /// One expiry task per live MCP login offer.
    var loginTasks: [String: Task<Void, Never>] = [:]

    // MARK: Teardown

    /// Stop every timer and waiting pass. Nothing already rendered changes; the caller
    /// decides what a stopped session may still show.
    func cancelWork() {
        generation += 1
        refreshTask?.cancel()
        refreshTask = nil
        fullRefresh = false
        dirtyThreads.removeAll()
        readsInFlight.removeAll()
        cancelLoginTimers()
    }

    /// Forget a pairing entirely: no read marks, offers or directories may reach the next one.
    func forgetSession() {
        cancelWork()
        sharedRead.removeAll()
        pairingDirectory = nil
        gatewayIdentity = nil
        callbackDraftsCleared.removeAll()
    }

    func cancelLogin(_ thread: String) {
        loginTasks.removeValue(forKey: thread)?.cancel()
    }

    func cancelLoginTimers() {
        for task in loginTasks.values { task.cancel() }
        loginTasks.removeAll()
    }

    // MARK: Callback shape

    /// Whether a line is a pasted OAuth callback rather than ordinary chat input.
    ///
    /// The gateway's own rule (`looksLikeOAuthCallback`): an absolute `http(s)` URL carrying
    /// `state` and `code`/`error`, with no whitespace, and at most 8 192 characters. Such a
    /// line is consumed by the MCP login lifecycle before admission, so this app must never
    /// write it to a durable draft or the outbox: it carries a one-time authorization code.
    nonisolated static func callbackShaped(_ text: String) -> Bool {
        guard !text.isEmpty, text.utf16.count <= 8_192 else { return false }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = trimmed.lowercased()
        guard lower.hasPrefix("http://") || lower.hasPrefix("https://") else { return false }
        guard !trimmed.contains(where: \.isWhitespace) else { return false }
        guard URL(string: trimmed) != nil,
              let components = URLComponents(string: trimmed),
              components.host?.isEmpty == false,
              let scheme = components.scheme?.lowercased(),
              scheme == "http" || scheme == "https" else { return false }
        let names = (components.queryItems ?? []).map(\.name)
        guard names.contains("state") else { return false }
        return names.contains("code") || names.contains("error")
    }
}
