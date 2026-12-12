import PedellusCore

/// Where a call forks the thread it was started from.
///
/// The contract is the PWA's `store.callForkPoint` (`pwa/app/src/store.ts`) and
/// "The call thread" in `docs/VOICE.md`: a call never runs on the thread the
/// button was pressed in. It forks that thread's newest answer to a send (an
/// assistant message carrying a `key`), so the fork point is a committed entry
/// and never a notice, an agent-sent file or an unfinished input. A thread with
/// no answer and no New context divider gets a plain new side thread instead.
public enum CallForkPoint: Sendable, Equatable {
    /// The loaded episode has neither an answer nor a New context divider: the call
    /// gets a plain new side thread and no `from` (the gateway picks its own origin).
    case plainThread
    /// The newest answer to a send in the current episode: the call's side thread
    /// forks from it, with `requireActiveContext`.
    case fork(ThreadOrigin)
    /// New context landed and no answer has arrived in that episode yet: the owner is
    /// told to send a message and wait for an answer before calling, so a call can
    /// never fall back to a fork from an older episode.
    case noAnswerAfterNewContext

    /// A thread's fork point, computed from its durable events in cursor order.
    ///
    /// The host may call this with the event log it already holds instead of
    /// feeding events to `CallCoordinator.accept(_:)`; both compute the same
    /// answer. Only `message` and `divider` events matter; everything else is
    /// ignored here.
    public static func of(_ events: some Sequence<DurableEvent>) -> CallForkPoint {
        var tracker = CallForkTracker()
        var source: ThreadId?
        for event in events {
            if let source, event.thread != source { return .noAnswerAfterNewContext }
            source = event.thread
            tracker.accept(event)
        }
        return source.map(tracker.forkPoint) ?? .plainThread
    }
}

/// The incremental form of `CallForkPoint.of`: one durable event at a time, from
/// the same stream that fills the chat.
///
/// After a New context divider an answer only anchors a fork when its own input
/// echo arrived on this side of that divider as well: an older answer's app
/// delivery can lag behind a native reset, and a late reply is not fresh.
struct CallForkTracker {
    /// The newest owner-echo keys kept per episode. Past it the oldest are forgotten,
    /// so a call from an episode with more owner sends than this can conservatively
    /// lose its anchor (it then reports `noAnswerAfterNewContext` and opens no
    /// thread). Nothing is guessed from a missing key.
    static let maxEchoKeys = 2_000

    private struct Episode {
        /// A `divider` with reason `new` has been seen in this thread.
        var afterNewContext = false
        /// The newest assistant message that may anchor a fork.
        var anchor: ThreadOrigin?
        /// `send.key`s of owner echoes seen after the newest New context divider, and
        /// the same keys in arrival order so the bound can forget the oldest.
        var echoKeys: Set<String> = []
        var echoOrder: [String] = []
    }

    private var episodes: [ThreadId: Episode] = [:]

    mutating func accept(_ event: DurableEvent) {
        switch event {
        case .message(let message):
            guard let key = message.key else { return }
            switch message.role {
            case .user:
                // Only echoes after a reset matter; before one they cannot make an
                // answer fresh, so keeping them would be unbounded memory for nothing.
                guard episodes[message.thread]?.afterNewContext == true else { return }
                recordEcho(key, in: message.thread)
            case .assistant:
                var episode = episodes[message.thread] ?? Episode()
                if episode.afterNewContext, !episode.echoKeys.contains(key) { return }
                episode.anchor = ThreadOrigin(thread: message.thread, messageId: message.id)
                episodes[message.thread] = episode
            case .notice:
                return
            }
        case .divider(let divider):
            // An `idle` divider is not a context reset.
            guard divider.reason == .new else { return }
            episodes[divider.thread] = Episode(afterNewContext: true)
        case .settled, .thread, .question, .reaction, .read:
            return
        }
    }

    func forkPoint(_ thread: ThreadId) -> CallForkPoint {
        guard let episode = episodes[thread] else { return .plainThread }
        if let anchor = episode.anchor { return .fork(anchor) }
        return episode.afterNewContext ? .noAnswerAfterNewContext : .plainThread
    }

    private mutating func recordEcho(_ key: String, in thread: ThreadId) {
        var episode = episodes[thread] ?? Episode(afterNewContext: true)
        guard !episode.echoKeys.contains(key) else { return }
        episode.echoKeys.insert(key)
        episode.echoOrder.append(key)
        if episode.echoOrder.count > Self.maxEchoKeys {
            _ = episode.echoKeys.remove(episode.echoOrder.removeFirst())
        }
        episodes[thread] = episode
    }
}
