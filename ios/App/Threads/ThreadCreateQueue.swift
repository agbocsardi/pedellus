import Foundation
import PedellusCore

/// One `thread.create` this iPhone has saved but not seen acknowledged.
///
/// The key is minted once and never changes, so every attempt — before a relaunch, offline, or
/// after a reply that never arrived — is the same request to the gateway rather than a second
/// thread. Nothing here carries an upload, a token or any message text.
struct QueuedThreadCreate: Codable, Identifiable, Equatable, Sendable {
    /// The protocol's idempotency key for this create, `[A-Za-z0-9_-]{1,64}`.
    let key: String
    /// The title the owner asked for. Nil means the gateway names the thread itself.
    var title: String?
    /// The exact committed message this create forked at, when it forked at all.
    var fromThread: String?
    var fromMessage: String?
    /// A request actually left this device for this key. A row that was only saved does not say
    /// it did.
    var attempted: Bool
    /// The gateway refused this create; the row stays visible and is never resent by itself.
    var failed: Bool
    var createdAt: Date

    var id: String { key }

    /// The fork point to send, or nil for an empty side thread. Both halves must be present: a
    /// half-written origin is not a fork point the gateway could accept.
    var origin: ThreadOrigin? {
        guard let fromThread, let fromMessage, !fromMessage.isEmpty else { return nil }
        return ThreadOrigin(thread: fromThread, messageId: fromMessage)
    }
}

/// The queued creates for one pairing, as one small JSON file inside that pairing's own store
/// directory. The file is owner-only and carries the same data-protection class as the store, so
/// it is unreadable while the device is locked — and it is deleted with the directory on unpair.
struct ThreadCreateStore: Sendable {
    static let fileName = "queued-thread-creates.json"

    private let file: URL

    init(directory: URL) {
        file = directory.appendingPathComponent(Self.fileName, isDirectory: false)
    }

    /// The rows this pairing saved. An unreadable file means nothing can be proven about those
    /// creates, so the queue starts empty rather than guessing at what it held.
    func load() -> [QueuedThreadCreate] {
        guard let data = try? Data(contentsOf: file) else { return [] }
        guard let rows = try? JSONDecoder().decode([QueuedThreadCreate].self, from: data) else {
            return []
        }
        // A key the protocol would refuse could never be sent; a half-written one is dropped
        // here instead of failing on every reconnect.
        return rows.filter { Wire.validId($0.key) }
    }

    /// Replace the saved queue. The write is atomic, so a create is either entirely saved or not
    /// saved at all; a caller that sees this throw keeps its own in-memory rows unchanged.
    func save(_ creates: [QueuedThreadCreate]) throws {
        let data = try JSONEncoder().encode(creates)
        try data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        try? FileManager.default.setAttributes(
            [
                .posixPermissions: 0o600,
                .protectionKey: FileProtectionType.completeUntilFirstUserAuthentication,
            ],
            ofItemAtPath: file.path
        )
    }
}
