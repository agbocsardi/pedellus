import Foundation

/// What one recovery attempt changed in the outbox. Recovery only ever touches a `failed`
/// row, so every other state (and a row an earlier attempt already recovered) comes back
/// `.stale` with nothing written: a stale tap is a no-op, never a store failure.
public enum SendRecoveryOutcome: Sendable, Equatable {
    /// A failed row was replaced by this fresh queued row under its new key (retry).
    case queued(StoredSend)
    /// A failed row was deleted (discard).
    case discarded
    /// Nothing was written: no such row, or it is not `failed`.
    case stale
}

/// Transactional local storage for one paired device: durable events keyed by cursor,
/// materialised projections, the persistent send outbox, per-thread drafts, and the
/// resume checkpoint. One actor owns the connection, so every read sees a committed
/// snapshot and every write is a single transaction.
///
/// The checkpoint only advances in the same successful transaction as the events,
/// projections and outbox receipts it covers, and only to a cursor the caller names as
/// safe (`commit(_:safeCheckpoint:)`) and the store actually holds. Cursors need not be
/// contiguous, so the store never infers a resume point from the newest event.
public actor DurableStore {
    private let db: SQLiteDatabase
    private let retention: StoreRetention
    /// Fail closed: after one failed write, writes are refused until the store is reopened.
    private var failed = false

    private static let schemaVersion = 2

    public init(path: String, retention: StoreRetention = .default) throws {
        guard retention.totalEvents > 0, retention.messagesPerThread > 0 else {
            throw StoreError.invalidArgument("retention")
        }
        db = try SQLiteDatabase(path: path)
        self.retention = retention
        do {
            try Self.migrate(db)
        } catch {
            db.close()
            throw error
        }
    }

    /// A previous write failed, so writes stay refused. Reads keep the last committed state.
    public var isFailedClosed: Bool { failed }

    public func close() {
        db.close()
    }

    // -- Writes ------------------------------------------------------------------------------

    /// Store durable events and their derived state in one transaction.
    ///
    /// The resume checkpoint does **not** follow the highest stored cursor by itself: a
    /// transport can legitimately store cursor 9 while refusing an unknown or malformed
    /// cursor 8, and resuming from 9 would then skip 8 forever. The caller therefore
    /// passes `safeCheckpoint`: the highest cursor it may resume from, i.e. the greatest
    /// stored cursor below any refused frame. Storing and checkpointing are one
    /// transaction, so a crash cannot leave a checkpoint above its data. Omitting the
    /// argument stores the events and leaves the checkpoint where it was.
    ///
    /// Non-contiguous stored cursors are normal (a batch may skip a cursor that arrived
    /// already stored or was never sent); a refused frame is the caller's to track, and
    /// the store refuses to checkpoint a cursor it never stored.
    public func commit(_ events: [DurableEvent], safeCheckpoint: Int64? = nil) throws -> CommitOutcome {
        if events.isEmpty, safeCheckpoint == nil {
            return CommitOutcome(checkpoint: try currentCheckpoint(), stored: [], duplicates: [], outboxUpdates: [])
        }
        return try write {
            var stored: [Int64] = []
            var duplicates: [Int64] = []
            var updates: [StoredSend] = []
            for event in events {
                if try exists(cursor: event.cursor) {
                    duplicates.append(event.cursor)
                    continue
                }
                try insert(event)
                if let updated = try reconcileOutbox(with: event) { updates.append(updated) }
                stored.append(event.cursor)
            }
            var checkpoint = try checkpointValue()
            if let safeCheckpoint, safeCheckpoint > checkpoint {
                // A checkpoint may only name an event this store actually has.
                guard try exists(cursor: safeCheckpoint) else {
                    throw StoreError.invalidArgument("safeCheckpoint")
                }
                checkpoint = safeCheckpoint
                try setCheckpoint(safeCheckpoint)
            }
            if !stored.isEmpty {
                _ = try pruneLocked(checkpoint: checkpoint)
            }
            return CommitOutcome(
                checkpoint: checkpoint, stored: stored, duplicates: duplicates, outboxUpdates: updates
            )
        }
    }

    /// Advance the resume checkpoint without storing events, for a caller that learns its
    /// ack ceiling after the fact. Only rises, and only to a stored cursor.
    @discardableResult
    public func advanceSafeCheckpoint(to cursor: Int64) throws -> Int64 {
        guard Wire.isCursor(cursor) else { throw StoreError.invalidArgument("safeCheckpoint") }
        return try write {
            let checkpoint = try checkpointValue()
            guard cursor > checkpoint else { return checkpoint }
            guard try exists(cursor: cursor) else { throw StoreError.invalidArgument("safeCheckpoint") }
            try setCheckpoint(cursor)
            return cursor
        }
    }

    /// Enqueue an owner send. The key is the idempotency key for its whole life: enqueuing
    /// an existing key returns the stored row unchanged.
    @discardableResult
    public func enqueueSend(
        key: String, thread: ThreadId, text: String, attachments: [String]? = nil,
        createdAt: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) throws -> StoredSend {
        guard Wire.validId(key) else { throw StoreError.invalidArgument("key") }
        guard Wire.validThreadId(thread) else { throw StoreError.invalidArgument("thread") }
        guard text.utf16.count <= Wire.Limit.sendTextChars else { throw StoreError.tooLarge("text") }
        if let attachments {
            guard !attachments.isEmpty, attachments.count <= Wire.Limit.maxAttachments,
                  attachments.allSatisfy(Wire.validUploadId) else {
                throw StoreError.invalidArgument("attachments")
            }
        }
        guard !text.isEmpty || attachments != nil else { throw StoreError.invalidArgument("text") }
        return try write {
            try db.run(
                """
                INSERT OR IGNORE INTO outbox(send_key, thread, text, state, created_at, attachments, failure_reason)
                VALUES(?, ?, ?, ?, ?, ?, NULL)
                """,
                [.text(key), .text(thread), .text(text), .text(StoredSend.State.queued.rawValue), .int(createdAt),
                 Self.sqlText(attachments.map { Self.encodeStringArray($0) })]
            )
            return try loadSend(key) ?? StoredSend(
                key: key, thread: thread, text: text, state: .queued, createdAt: createdAt,
                attachments: attachments, failureReason: nil
            )
        }
    }

    /// Mark a queued send as written to a socket. Never moves a delivered row backwards.
    public func markSendSent(key: String) throws {
        guard Wire.validId(key) else { throw StoreError.invalidArgument("key") }
        try write {
            try db.run(
                "UPDATE outbox SET state = 'sent' WHERE send_key = ? AND state = 'queued'",
                [.text(key)]
            )
        }
    }

    func markSendAdmitted(key: String) throws {
        try write {
            try db.run(
                "UPDATE outbox SET state = 'admitted' WHERE send_key = ? AND state IN ('queued', 'sent')",
                [.text(key)]
            )
        }
    }

    public func deleteSend(key: String) throws {
        guard Wire.validId(key) else { throw StoreError.invalidArgument("key") }
        try write {
            try db.run("DELETE FROM outbox WHERE send_key = ?", [.text(key)])
        }
    }

    /// Mark a queued, sent or admitted send refused by the gateway (a `!ok` reply). Final: a
    /// refused send is never resent, and a row a durable event already ended is left alone.
    public func failSend(key: String) throws {
        guard Wire.validId(key) else { throw StoreError.invalidArgument("key") }
        try write {
            try db.run(
                "UPDATE outbox SET state = 'failed' WHERE send_key = ? AND state IN ('queued', 'sent')",
                [.text(key)]
            )
        }
    }

    /// Retry one failed send: replace it with a fresh queued row under a new idempotency key,
    /// atomically, so the two rows never both exist.
    ///
    /// Handles both kinds of failed sends:
    /// - A refused send (never echoed): keeps the old text and upload ids, because the gateway
    ///   never admitted or consumed them, and removes the failed outbox row.
    /// - An admitted send whose turn settled `failed` (model death): only retriable when it has
    ///   no attachments (admitted uploads are spent once), marks its durable settlement
    ///   `superseded` so the old bubble's failure card clears cleanly instead of reverting to
    ///   "Received by gateway" or stacking, and removes any local outbox row for the old key.
    ///
    /// A row written with no reply (`.sent`), an already-retried failure (`superseded`), or an
    /// answered/aborted row returns `.stale` and writes nothing. The owner's draft and composer
    /// picks are never touched.
    public func retrySend(
        key: String, newKey: String,
        createdAt: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) throws -> SendRecoveryOutcome {
        guard Wire.validId(key), Wire.validId(newKey), key != newKey else {
            throw StoreError.invalidArgument("key")
        }
        return try write { () -> SendRecoveryOutcome in
            let outboxRow = try loadSend(key)
            let settlement = try loadSettlement(key: key)
            let echoed = try loadEchoedOwnerMessage(key: key, thread: outboxRow?.thread ?? settlement?.thread)

            if let echoed {
                // Admitted-then-failed turn: must actually be failed and not already retried.
                let isFailed = (settlement?.outcome == .failed && settlement?.superseded == false)
                    || (settlement == nil && outboxRow?.state == .failed)
                guard isFailed else { return .stale }
                // Admitted uploads are consumed once by the gateway and cannot be retried as-is.
                guard !echoed.hasAttachments, outboxRow?.attachments?.isEmpty ?? true else { return .stale }
                let text = outboxRow?.text ?? echoed.text
                guard !text.isEmpty else { return .stale }

                try db.run(
                    """
                    INSERT OR IGNORE INTO outbox(send_key, thread, text, state, created_at, attachments, failure_reason)
                    VALUES(?, ?, ?, ?, ?, NULL, NULL)
                    """,
                    [.text(newKey), .text(echoed.thread), .text(text),
                     .text(StoredSend.State.queued.rawValue), .int(createdAt)]
                )
                guard db.changes > 0 else { return .stale }
                try db.run("DELETE FROM outbox WHERE send_key = ?", [.text(key)])
                if settlement != nil {
                    try db.run(
                        "UPDATE settlements SET superseded = 1 WHERE thread = ? AND send_key = ?",
                        [.text(echoed.thread), .text(key)]
                    )
                } else {
                    try db.run(
                        """
                        INSERT INTO settlements(thread, send_key, cursor, outcome, failure_reason, superseded)
                        VALUES(?, ?, ?, 'failed', ?, 1)
                        ON CONFLICT(thread, send_key) DO UPDATE SET superseded = 1
                        """,
                        [.text(echoed.thread), .text(key), .int(echoed.cursor),
                         Self.sqlText(outboxRow?.failureReason?.rawValue)]
                    )
                }
                guard let retried = try loadSend(newKey) else { return .stale }
                return .queued(retried)
            }

            // Un-echoed refused send: only a row still `failed` in the outbox is replaced.
            guard let failed = outboxRow, failed.state == .failed else { return .stale }
            try db.run(
                """
                INSERT OR IGNORE INTO outbox(send_key, thread, text, state, created_at, attachments, failure_reason)
                VALUES(?, ?, ?, ?, ?, ?, NULL)
                """,
                [.text(newKey), .text(failed.thread), .text(failed.text),
                 .text(StoredSend.State.queued.rawValue), .int(createdAt),
                 Self.sqlText(failed.attachments.map { Self.encodeStringArray($0) })]
            )
            // The newest key already names another send: that row is that send's, so this retry
            // changes nothing rather than overwriting it.
            guard db.changes > 0 else { return .stale }
            try db.run("DELETE FROM outbox WHERE send_key = ? AND state = 'failed'", [.text(key)])
            guard let retried = try loadSend(newKey) else { return .stale }
            return .queued(retried)
        }
    }

    /// Discard one refused (un-echoed) send from this device.
    ///
    /// Only a failed row that was never echoed into durable `messages` can be discarded here:
    /// an echoed message already belongs to the gateway's transcript, so deleting its outbox row
    /// would not remove the message and would falsely erase its settled state.
    public func discardSend(key: String) throws -> SendRecoveryOutcome {
        guard Wire.validId(key) else { throw StoreError.invalidArgument("key") }
        return try write { () -> SendRecoveryOutcome in
            guard let failed = try loadSend(key), failed.state == .failed else { return .stale }
            if try loadEchoedOwnerMessage(key: key, thread: failed.thread) != nil {
                return .stale
            }
            try db.run("DELETE FROM outbox WHERE send_key = ? AND state = 'failed'", [.text(key)])
            return db.changes > 0 ? .discarded : .stale
        }
    }

    /// Upsert thread metadata from a `threads` reply. The reply is a snapshot, not a durable
    /// event, so a known row keeps its own event cursor and `lastAt` only moves forward. `main`
    /// is virtual: it is never stored from a listing.
    @discardableResult
    public func mergeThreads(_ list: [ThreadInfo]) throws -> Int {
        let valid = list.filter { $0.id != Wire.mainThread && Wire.validThreadId($0.id) }
        guard !valid.isEmpty else { return 0 }
        return try write {
            var merged = 0
            for info in valid {
                let existingCursor = try db.scalar(
                    "SELECT cursor FROM threads WHERE id = ?", [.text(info.id)]
                ) { $0.int64(0) }
                let existingLastAt = try db.scalar(
                    "SELECT last_at FROM threads WHERE id = ?", [.text(info.id)]
                ) { $0.text(0) }
                try db.run(
                    """
                    INSERT INTO threads(id, cursor, title, archived, archived_reason, badge_emoji, badge_verb,
                                        origin_thread, origin_message_id, created_at, last_at)
                    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(id) DO UPDATE SET
                        title = excluded.title, archived = excluded.archived,
                        archived_reason = excluded.archived_reason,
                        badge_emoji = excluded.badge_emoji, badge_verb = excluded.badge_verb,
                        origin_thread = excluded.origin_thread, origin_message_id = excluded.origin_message_id,
                        created_at = excluded.created_at, last_at = excluded.last_at
                    """,
                    [
                        .text(info.id), .int(existingCursor ?? 0), .text(info.title),
                        .int(info.archived ? 1 : 0), Self.sqlText(info.archivedReason?.rawValue),
                        Self.sqlText(info.badge?.emoji), Self.sqlText(info.badge?.verb),
                        Self.sqlText(info.origin?.thread), Self.sqlText(info.origin?.messageId),
                        .text(info.createdAt), .text(Self.laterISO(existingLastAt, info.lastAt)),
                    ]
                )
                merged += 1
            }
            return merged
        }
    }

    /// Store a thread draft. Empty text removes the draft. Bounded so a runaway paste
    /// cannot grow the database without limit.
    public func setDraft(thread: ThreadId, text: String, updatedAt: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) throws {
        guard Wire.validThreadId(thread) else { throw StoreError.invalidArgument("thread") }
        guard text.utf16.count <= Self.maxDraftChars else { throw StoreError.tooLarge("draft") }
        try write {
            if text.isEmpty {
                try db.run("DELETE FROM drafts WHERE thread = ?", [.text(thread)])
            } else {
                try db.run(
                    """
                    INSERT INTO drafts(thread, text, updated_at) VALUES(?, ?, ?)
                    ON CONFLICT(thread) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at
                    """,
                    [.text(thread), .text(text), .int(updatedAt)]
                )
            }
        }
    }

    public func clearDraft(thread: ThreadId) throws {
        guard Wire.validThreadId(thread) else { throw StoreError.invalidArgument("thread") }
        try write {
            try db.run("DELETE FROM drafts WHERE thread = ?", [.text(thread)])
        }
    }

    /// Remember the last `hello` so the shell can show the agent name and advertised
    /// commands before a fresh connection (never authority; just display metadata).
    public func cacheHello(_ hello: HelloResult) throws {
        guard let data = try? JSON.encode(hello.wireObject) else { throw StoreError.invalidArgument("hello") }
        let text = String(decoding: data, as: UTF8.self)
        try write {
            try db.run(
                "INSERT INTO meta(key, value) VALUES('hello', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                [.text(text)]
            )
        }
    }

    /// A device-local read mark per thread. Only ever rises.
    public func setViewMark(thread: ThreadId, cursor: Int64) throws {
        guard Wire.validThreadId(thread), Wire.isCursor(cursor) else {
            throw StoreError.invalidArgument("view mark")
        }
        try write {
            try db.run(
                """
                INSERT INTO view_marks(thread, cursor) VALUES(?, ?)
                ON CONFLICT(thread) DO UPDATE SET cursor = MAX(view_marks.cursor, excluded.cursor)
                """,
                [.text(thread), .int(cursor)]
            )
        }
    }

    /// Apply bounded retention now (a commit does the same). Returns what was dropped.
    @discardableResult
    public func prune() throws -> PruneOutcome {
        try write { try pruneLocked(checkpoint: try checkpointValue()) }
    }

    /// Forget everything: a new pairing must not inherit another device's or origin's
    /// events, cursor, outbox, settlements or drafts. The schema stays.
    public func resetAll() throws {
        try write {
            for table in [
                "durable_events", "messages", "message_parts", "threads", "questions", "reactions",
                "reads", "view_marks", "outbox", "drafts", "settlements",
            ] {
                try db.run("DELETE FROM \(table)")
            }
            try db.run("DELETE FROM meta WHERE key IN ('checkpoint', 'hello')")
        }
    }

    // -- Reads -------------------------------------------------------------------------------

    /// The resume cursor: the highest cursor this store covers, 0 when it has none.
    public func checkpoint() throws -> Int64 {
        try currentCheckpoint()
    }

    /// The newest `limit` messages of one thread, oldest first, with split parts joined.
    public func messages(thread: ThreadId, limit: Int = 200) throws -> [StoredMessage] {
        guard Wire.validThreadId(thread) else { return [] }
        guard limit > 0 else { return [] }
        let rows = try db.query(
            """
            WITH picked AS (
                SELECT thread, message_id FROM messages WHERE thread = ?
                ORDER BY first_cursor DESC LIMIT ?
            )
            SELECT m.thread, m.message_id, m.first_cursor, m.role, m.message_at, m.send_key,
                   m.attachments, m.steps, m.omitted, mp.part_index, mp.part_count, mp.text
            FROM picked
            JOIN messages m ON m.thread = picked.thread AND m.message_id = picked.message_id
            JOIN message_parts mp ON mp.thread = m.thread AND mp.message_id = m.message_id
            ORDER BY m.first_cursor ASC, mp.part_index ASC
            """,
            [.text(thread), .int(Int64(limit))]
        ) { row in
            (
                thread: row.text(0), messageId: row.text(1), cursor: row.int64(2), role: row.text(3),
                at: row.text(4), key: row.optionalText(5), attachments: row.optionalText(6),
                steps: row.optionalText(7), omitted: row.isNull(8) ? nil : row.int(8),
                partIndex: row.int(9), partCount: row.int(10), text: row.text(11)
            )
        }
        var out: [StoredMessage] = []
        var current: (thread: ThreadId, id: String, cursor: Int64, role: String, at: String, key: String?,
                      attachments: String?, steps: String?, omitted: Int?, expected: Int, indexes: Set<Int>,
                      texts: [Int: String])?
        func flush() {
            guard let group = current else { return }
            guard let role = MessageRole(rawValue: group.role) else { return }
            let text = (0..<group.expected).compactMap { group.texts[$0] }.joined()
            out.append(StoredMessage(
                thread: group.thread, id: group.id, cursor: group.cursor, role: role, text: text,
                at: group.at, key: group.key,
                attachments: Self.decodeAttachments(group.attachments),
                steps: Self.decodeSteps(group.steps), omitted: group.omitted,
                complete: group.indexes.count >= group.expected,
                partCount: group.expected, receivedParts: group.indexes.count
            ))
        }
        for row in rows {
            if current == nil || current!.thread != row.thread || current!.id != row.messageId {
                flush()
                current = (row.thread, row.messageId, row.cursor, row.role,
                           row.at, row.key, row.attachments, row.steps, row.omitted, row.partCount, [], [:])
            }
            current!.expected = max(current!.expected, row.partCount)
            current!.indexes.insert(row.partIndex)
            current!.texts[row.partIndex] = row.text
        }
        flush()
        return out
    }

    public func thread(id: ThreadId) throws -> ThreadInfo? {
        guard Wire.validThreadId(id) else { return nil }
        let stored = try db.query("SELECT \(Self.threadColumns) FROM threads WHERE id = ?", [.text(id)]) {
            Self.decodeThread($0)
        }.first
        // `main` always exists; the gateway never sends a `thread` event for it.
        if stored == nil, id == Wire.mainThread { return .main }
        return stored
    }

    /// Every known thread, `main` first, then newest activity first.
    public func threads() throws -> [ThreadInfo] {
        var list = try db.query(
            "SELECT \(Self.threadColumns) FROM threads ORDER BY (id = 'main') DESC, last_at DESC, id ASC"
        ) { Self.decodeThread($0) }
        if !list.contains(where: { $0.id == Wire.mainThread }) {
            list.insert(.main, at: 0)
        }
        return list
    }

    /// The latest event per question id for a thread, oldest first.
    public func questions(thread: ThreadId, openOnly: Bool = false) throws -> [QuestionEvent] {
        guard Wire.validThreadId(thread) else { return [] }
        let sql = """
            SELECT cursor, thread, question_id, prompt, options, expires_at, state, answer
            FROM questions WHERE thread = ?\(openOnly ? " AND state = 'open'" : "") ORDER BY cursor ASC
            """
        return try db.query(sql, [.text(thread)], Self.decodeQuestion)
    }

    public func question(thread: ThreadId, id: String) throws -> QuestionEvent? {
        guard Wire.validThreadId(thread), Wire.validQuestionId(id) else { return nil }
        return try db.query(
            """
            SELECT cursor, thread, question_id, prompt, options, expires_at, state, answer
            FROM questions WHERE thread = ? AND question_id = ?
            """,
            [.text(thread), .text(id)], Self.decodeQuestion
        ).first
    }

    public func reaction(thread: ThreadId, message: String) throws -> StoredReaction? {
        guard Wire.validThreadId(thread) else { return nil }
        return try db.query(
            "SELECT thread, message_id, cursor, emoji FROM reactions WHERE thread = ? AND message_id = ?",
            [.text(thread), .text(message)]
        ) { row in
            StoredReaction(thread: row.text(0), messageId: row.text(1), emoji: row.optionalText(3), cursor: row.int64(2))
        }.first
    }

    /// Reactions and unread state outlive the page of raw events being rendered.
    public func transcriptMetadata(thread: ThreadId) throws -> (latest: Int64, reactions: [String: String]) {
        guard Wire.validThreadId(thread) else { return (0, [:]) }
        let latest = try db.scalar(
            "SELECT cursor FROM durable_events WHERE thread = ? AND event IN ('message','divider','question','thread') ORDER BY cursor DESC LIMIT 1",
            [.text(thread)]
        ) { $0.int64(0) } ?? 0
        let rows = try db.query(
            "SELECT message_id, emoji FROM reactions WHERE thread = ? AND emoji IS NOT NULL",
            [.text(thread)]
        ) { ($0.text(0), $0.text(1)) }
        return (latest, Dictionary(uniqueKeysWithValues: rows))
    }

    /// The owner's shared read cursor for a thread: the highest `read.upTo` the gateway sent.
    public func readCursor(thread: ThreadId) throws -> Int64? {
        guard Wire.validThreadId(thread) else { return nil }
        return try db.scalar("SELECT up_to FROM reads WHERE thread = ?", [.text(thread)]) { $0.int64(0) }
    }

    public func viewMark(thread: ThreadId) throws -> Int64? {
        guard Wire.validThreadId(thread) else { return nil }
        return try db.scalar("SELECT cursor FROM view_marks WHERE thread = ?", [.text(thread)]) { $0.int64(0) }
    }

    /// The outbox, oldest first: every thread, or one thread.
    public func outbox(thread: ThreadId? = nil) throws -> [StoredSend] {
        if let thread {
            guard Wire.validThreadId(thread) else { return [] }
            return try db.query(
                "SELECT \(Self.outboxColumns) FROM outbox WHERE thread = ? ORDER BY created_at ASC",
                [.text(thread)], Self.decodeSend
            )
        }
        return try db.query(
            "SELECT \(Self.outboxColumns) FROM outbox ORDER BY created_at ASC", [], Self.decodeSend
        )
    }

    public func send(key: String) throws -> StoredSend? {
        guard Wire.validId(key) else { return nil }
        return try loadSend(key)
    }

    /// Durable settlements for one thread, keyed by each owner send's idempotency key.
    public func settlements(thread: ThreadId) throws -> [StoredSettlement] {
        guard Wire.validThreadId(thread) else { return [] }
        return try db.query(
            """
            SELECT thread, send_key, cursor, outcome, failure_reason, superseded
            FROM settlements WHERE thread = ?
            """,
            [.text(thread)], Self.decodeSettlement
        )
    }

    /// Thread of a failed send that can still be retried (either a local outbox failure or an
    /// unsuperseded durable failed settlement). `nil` when the key is stale or not failed.
    public func recoverableSendThread(key: String) throws -> ThreadId? {
        guard Wire.validId(key) else { return nil }
        if let row = try loadSend(key), row.state == .failed { return row.thread }
        if let settlement = try loadSettlement(key: key),
           settlement.outcome == .failed, !settlement.superseded {
            return settlement.thread
        }
        return nil
    }

    public func draft(thread: ThreadId) throws -> String? {
        guard Wire.validThreadId(thread) else { return nil }
        return try db.scalar("SELECT text FROM drafts WHERE thread = ?", [.text(thread)]) { $0.text(0) }
    }

    public func cachedHello() throws -> HelloResult? {
        let value = try db.scalar("SELECT value FROM meta WHERE key = 'hello'", []) { $0.text(0) }
        guard let text = value,
              let data = text.data(using: .utf8),
              let object = try? JSON.object(data) else { return nil }
        return try? WireDecoder.decodeHello(object)
    }

    /// Find a call anchor across all retained history without materializing the transcript.
    /// After a reset, a delayed answer is eligible only with a matching fresh user echo.
    public func callForkPoint(thread: ThreadId) throws -> CallForkPoint {
        guard Wire.validThreadId(thread) else { throw StoreError.invalidArgument("thread") }
        let reset = try db.scalar(
            """
            SELECT cursor FROM durable_events
            WHERE thread = ? AND event = 'divider' AND json_extract(json, '$.reason') = 'new'
            ORDER BY cursor DESC LIMIT 1
            """, [.text(thread)]) { $0.int64(0) }
        let cutoff = reset ?? 0
        let answer = try db.scalar(
            """
            SELECT a.message_id FROM messages a
            WHERE a.thread = ? AND a.role = 'assistant' AND a.send_key IS NOT NULL
              AND a.first_cursor > ? AND (? = 0 OR EXISTS (
                SELECT 1 FROM messages u WHERE u.thread = a.thread AND u.role = 'user'
                  AND u.send_key = a.send_key AND u.first_cursor > ?
              ))
            ORDER BY a.first_cursor DESC LIMIT 1
            """, [.text(thread), .int(cutoff), .int(cutoff), .int(cutoff)]) { $0.text(0) }
        if let answer { return .fork(ThreadOrigin(thread: thread, messageId: answer)) }
        return reset == nil ? .plainThread : .noAnswerAfterNewContext
    }

    /// The newest `limit` durable events of a thread, oldest first, decoded from storage.
    public func events(thread: ThreadId, limit: Int = 200) throws -> [DurableEvent] {
        guard Wire.validThreadId(thread), limit > 0 else { return [] }
        let rows = try db.query(
            "SELECT json FROM durable_events WHERE thread = ? ORDER BY cursor DESC LIMIT ?",
            [.text(thread), .int(Int64(limit))]
        ) { $0.text(0) }
        return rows.reversed().compactMap { text in
            guard let data = text.data(using: .utf8), let object = try? JSON.object(data) else { return nil }
            return DurableEvent.parse(object)
        }
    }

    public func eventCount() throws -> Int {
        try db.scalar("SELECT COUNT(*) FROM durable_events", []) { $0.int(0) } ?? 0
    }

    /// A split message's stored text and whether every part is present.
    public func message(thread: ThreadId, id: String) throws -> (text: String, complete: Bool)? {
        guard Wire.validThreadId(thread) else { return nil }
        let expected = try db.scalar(
            "SELECT MAX(part_count) FROM message_parts WHERE thread = ? AND message_id = ?",
            [.text(thread), .text(id)]
        ) { $0.int(0) }
        guard let expected else { return nil }
        let rows = try db.query(
            """
            SELECT part_index, text FROM message_parts
            WHERE thread = ? AND message_id = ? ORDER BY part_index ASC
            """,
            [.text(thread), .text(id)]
        ) { (index: $0.int(0), text: $0.text(1)) }
        return (rows.map(\.text).joined(), rows.count >= expected)
    }

    // -- Schema ------------------------------------------------------------------------------

    private static func migrate(_ db: SQLiteDatabase) throws {
        try db.exec(
            """
            CREATE TABLE IF NOT EXISTS meta (
                key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS durable_events (
                cursor INTEGER PRIMARY KEY NOT NULL CHECK (cursor > 0),
                event TEXT NOT NULL, thread TEXT, message_id TEXT, part_count INTEGER, json TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS durable_events_thread ON durable_events(thread, cursor);
            CREATE TABLE IF NOT EXISTS messages (
                thread TEXT NOT NULL, message_id TEXT NOT NULL, first_cursor INTEGER NOT NULL,
                role TEXT NOT NULL, message_at TEXT NOT NULL, send_key TEXT, attachments TEXT,
                steps TEXT, omitted INTEGER, PRIMARY KEY (thread, message_id)
            );
            CREATE INDEX IF NOT EXISTS messages_order ON messages(thread, first_cursor);
            CREATE TABLE IF NOT EXISTS message_parts (
                cursor INTEGER PRIMARY KEY NOT NULL, thread TEXT NOT NULL, message_id TEXT NOT NULL,
                part_index INTEGER NOT NULL, part_count INTEGER NOT NULL, text TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS message_parts_group ON message_parts(thread, message_id);
            CREATE TABLE IF NOT EXISTS threads (
                id TEXT PRIMARY KEY NOT NULL, cursor INTEGER NOT NULL, title TEXT NOT NULL,
                archived INTEGER NOT NULL, archived_reason TEXT, badge_emoji TEXT, badge_verb TEXT,
                origin_thread TEXT, origin_message_id TEXT, created_at TEXT NOT NULL, last_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS questions (
                thread TEXT NOT NULL, question_id TEXT NOT NULL, cursor INTEGER NOT NULL,
                prompt TEXT NOT NULL, options TEXT NOT NULL, expires_at TEXT NOT NULL,
                state TEXT NOT NULL, answer TEXT, PRIMARY KEY (thread, question_id)
            );
            CREATE TABLE IF NOT EXISTS reactions (
                thread TEXT NOT NULL, message_id TEXT NOT NULL, cursor INTEGER NOT NULL, emoji TEXT,
                PRIMARY KEY (thread, message_id)
            );
            CREATE TABLE IF NOT EXISTS reads (
                thread TEXT PRIMARY KEY NOT NULL, up_to INTEGER NOT NULL, cursor INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS view_marks (
                thread TEXT PRIMARY KEY NOT NULL, cursor INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS outbox (
                send_key TEXT PRIMARY KEY NOT NULL, thread TEXT NOT NULL, text TEXT NOT NULL,
                state TEXT NOT NULL, created_at INTEGER NOT NULL, attachments TEXT, failure_reason TEXT
            );
            CREATE TABLE IF NOT EXISTS drafts (
                thread TEXT PRIMARY KEY NOT NULL, text TEXT NOT NULL, updated_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS settlements (
                thread TEXT NOT NULL, send_key TEXT NOT NULL, cursor INTEGER NOT NULL,
                outcome TEXT NOT NULL, failure_reason TEXT, superseded INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (thread, send_key)
            );
            """
        )
        let currentVersion = try db.scalar("SELECT value FROM meta WHERE key = 'schema_version'", [], { $0.int(0) })
        if currentVersion == nil {
            try db.run(
                "INSERT INTO meta(key, value) VALUES('schema_version', ?)",
                [.text(String(schemaVersion))]
            )
        } else if let currentVersion, currentVersion < schemaVersion {
            try db.transaction {
                if currentVersion < 2 {
                    let rows = try db.query(
                        "SELECT json FROM durable_events WHERE event = 'settled' ORDER BY cursor ASC", []
                    ) { $0.text(0) }
                    for text in rows {
                        guard let data = text.data(using: .utf8),
                              let object = try? JSON.object(data),
                              case .settled(let settled) = DurableEvent.parse(object) else { continue }
                        try db.run(
                            """
                            INSERT INTO settlements(thread, send_key, cursor, outcome, failure_reason, superseded)
                            VALUES(?, ?, ?, ?, ?, 0)
                            ON CONFLICT(thread, send_key) DO UPDATE SET
                                cursor = excluded.cursor,
                                outcome = excluded.outcome,
                                failure_reason = excluded.failure_reason
                            WHERE excluded.cursor >= settlements.cursor
                            """,
                            [
                                .text(settled.thread), .text(settled.key), .int(settled.cursor),
                                .text(settled.outcome.rawValue), Self.sqlText(settled.reason?.rawValue),
                            ]
                        )
                    }
                }
                try db.run(
                    "UPDATE meta SET value = ? WHERE key = 'schema_version'",
                    [.text(String(schemaVersion))]
                )
            }
        }
    }

    private static let maxDraftChars = 65_536

    private static func sqlText(_ value: String?) -> SQLValue {
        if let value { return .text(value) }
        return .null
    }

    private static func sqlInt(_ value: Int?) -> SQLValue {
        if let value { return .int(Int64(value)) }
        return .null
    }

    // -- Write helpers -----------------------------------------------------------------------

    private func write<T>(_ body: () throws -> T) throws -> T {
        guard !failed else { throw StoreError.unavailable }
        guard !db.isClosed else { throw StoreError.closed }
        do {
            return try db.transaction(body)
        } catch {
            failed = true
            throw error
        }
    }

    private func checkpointValue() throws -> Int64 {
        guard let text = try db.scalar("SELECT value FROM meta WHERE key = 'checkpoint'", [], { $0.text(0) }),
              let value = Int64(text) else { return 0 }
        return value
    }

    private func currentCheckpoint() throws -> Int64 { try checkpointValue() }

    private func setCheckpoint(_ cursor: Int64) throws {
        try db.run(
            "INSERT INTO meta(key, value) VALUES('checkpoint', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            [.text(String(cursor))]
        )
    }

    private func exists(cursor: Int64) throws -> Bool {
        try db.scalar("SELECT 1 FROM durable_events WHERE cursor = ?", [.int(cursor)]) { _ in true } ?? false
    }

    private func insert(_ event: DurableEvent) throws {
        let data = try JSON.encode(event.wireObject)
        let json = String(decoding: data, as: UTF8.self)
        var messageId: SQLValue = .null
        var partCount: SQLValue = .null
        if case .message(let message) = event, let part = message.part {
            messageId = .text(message.id)
            partCount = .int(Int64(part.count))
        }
        try db.run(
            """
            INSERT INTO durable_events(cursor, event, thread, message_id, part_count, json)
            VALUES(?, ?, ?, ?, ?, ?)
            """,
            [.int(event.cursor), .text(event.kind), .text(event.thread), messageId, partCount, .text(json)]
        )
        switch event {
        case .message(let message):
            try project(message)
        case .thread(let thread):
            try project(thread)
        case .question(let question):
            try project(question)
        case .reaction(let reaction):
            try project(reaction)
        case .read(let read):
            try project(read)
        case .settled(let settled):
            try project(settled)
        case .divider:
            break
        }
    }

    private func project(_ message: MessageEvent) throws {
        let partIndex = message.part?.index ?? 0
        let partCount = message.part?.count ?? 1
        let attachments = Self.sqlText(message.attachments.map { Self.encodeStringArray($0.map(\.wireObject)) })
        let steps = Self.sqlText(message.steps.map { Self.encodeStringArray($0.map(\.wireObject)) })
        try db.run(
            """
            INSERT INTO messages(thread, message_id, first_cursor, role, message_at, send_key, attachments, steps, omitted)
            VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(thread, message_id) DO UPDATE SET
                first_cursor = MIN(messages.first_cursor, excluded.first_cursor),
                role = excluded.role,
                message_at = excluded.message_at,
                send_key = COALESCE(excluded.send_key, messages.send_key),
                attachments = COALESCE(excluded.attachments, messages.attachments),
                steps = COALESCE(excluded.steps, messages.steps),
                omitted = COALESCE(excluded.omitted, messages.omitted)
            """,
            [
                .text(message.thread), .text(message.id), .int(message.cursor), .text(message.role.rawValue),
                .text(message.at), Self.sqlText(message.key), attachments, steps, Self.sqlInt(message.omitted),
            ]
        )
        try db.run(
            """
            INSERT OR IGNORE INTO message_parts(cursor, thread, message_id, part_index, part_count, text)
            VALUES(?, ?, ?, ?, ?, ?)
            """,
            [.int(message.cursor), .text(message.thread), .text(message.id), .int(Int64(partIndex)),
             .int(Int64(partCount)), .text(message.text)]
        )
    }

    private func project(_ event: ThreadEvent) throws {
        let existingCursor = try db.scalar(
            "SELECT cursor FROM threads WHERE id = ?", [.text(event.thread.id)]
        ) { $0.int64(0) }
        if let existingCursor, event.cursor <= existingCursor { return }
        let existingLastAt = try db.scalar(
            "SELECT last_at FROM threads WHERE id = ?", [.text(event.thread.id)]
        ) { $0.text(0) }
        let info = event.thread
        let lastAt = Self.laterISO(existingLastAt, info.lastAt)
        try db.run(
            """
            INSERT INTO threads(id, cursor, title, archived, archived_reason, badge_emoji, badge_verb,
                                origin_thread, origin_message_id, created_at, last_at)
            VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                cursor = excluded.cursor, title = excluded.title, archived = excluded.archived,
                archived_reason = excluded.archived_reason, badge_emoji = excluded.badge_emoji,
                badge_verb = excluded.badge_verb, origin_thread = excluded.origin_thread,
                origin_message_id = excluded.origin_message_id, created_at = excluded.created_at,
                last_at = excluded.last_at
            """,
            [
                .text(info.id), .int(event.cursor), .text(info.title), .int(info.archived ? 1 : 0),
                Self.sqlText(info.archivedReason?.rawValue),
                Self.sqlText(info.badge?.emoji), Self.sqlText(info.badge?.verb),
                Self.sqlText(info.origin?.thread), Self.sqlText(info.origin?.messageId),
                .text(info.createdAt), .text(lastAt),
            ]
        )
    }

    private func project(_ event: QuestionEvent) throws {
        let existing = try db.scalar(
            "SELECT cursor FROM questions WHERE thread = ? AND question_id = ?",
            [.text(event.thread), .text(event.id)]
        ) { $0.int64(0) }
        if let existing, event.cursor <= existing { return }
        let options = Self.encodeStringArray(event.options.map(\.wireObject))
        try db.run(
            """
            INSERT INTO questions(thread, question_id, cursor, prompt, options, expires_at, state, answer)
            VALUES(?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(thread, question_id) DO UPDATE SET
                cursor = excluded.cursor, prompt = excluded.prompt, options = excluded.options,
                expires_at = excluded.expires_at, state = excluded.state, answer = excluded.answer
            """,
            [
                .text(event.thread), .text(event.id), .int(event.cursor), .text(event.prompt), .text(options),
                .text(event.expiresAt), .text(event.state.rawValue), Self.sqlText(event.answer?.rawValue),
            ]
        )
    }

    private func project(_ event: ReactionEvent) throws {
        let existing = try db.scalar(
            "SELECT cursor FROM reactions WHERE thread = ? AND message_id = ?",
            [.text(event.thread), .text(event.message)]
        ) { $0.int64(0) }
        if let existing, event.cursor <= existing { return }
        try db.run(
            """
            INSERT INTO reactions(thread, message_id, cursor, emoji) VALUES(?, ?, ?, ?)
            ON CONFLICT(thread, message_id) DO UPDATE SET cursor = excluded.cursor, emoji = excluded.emoji
            """,
            [.text(event.thread), .text(event.message), .int(event.cursor), Self.sqlText(event.emoji)]
        )
    }

    private func project(_ event: ReadEvent) throws {
        try db.run(
            """
            INSERT INTO reads(thread, up_to, cursor) VALUES(?, ?, ?)
            ON CONFLICT(thread) DO UPDATE SET up_to = excluded.up_to, cursor = excluded.cursor
            WHERE excluded.up_to > reads.up_to
            """,
            [.text(event.thread), .int(event.upTo), .int(event.cursor)]
        )
    }

    private func project(_ event: SettledEvent) throws {
        try db.run(
            """
            INSERT INTO settlements(thread, send_key, cursor, outcome, failure_reason, superseded)
            VALUES(?, ?, ?, ?, ?, 0)
            ON CONFLICT(thread, send_key) DO UPDATE SET
                cursor = excluded.cursor,
                outcome = excluded.outcome,
                failure_reason = excluded.failure_reason
            WHERE excluded.cursor >= settlements.cursor
            """,
            [
                .text(event.thread), .text(event.key), .int(event.cursor),
                .text(event.outcome.rawValue), Self.sqlText(event.reason?.rawValue),
            ]
        )
    }

    /// Move the outbox row this event changes, returning the stored row when it changed.
    private func reconcileOutbox(with event: DurableEvent) throws -> StoredSend? {
        if let echo = event.userEcho {
            try db.run(
                """
                UPDATE outbox SET state = 'admitted'
                WHERE send_key = ? AND thread = ? AND state IN ('queued', 'sent')
                """,
                [.text(echo.key), .text(echo.thread)]
            )
            guard db.changes > 0 else { return nil }
            return try loadSend(echo.key)
        }
        if case .settled(let settled) = event {
            let reason = Self.sqlText(settled.reason?.rawValue)
            try db.run(
                """
                UPDATE outbox SET state = ?, failure_reason = ?
                WHERE send_key = ? AND thread = ? AND state IN ('queued', 'sent', 'admitted')
                """,
                [.text(settled.outcome.rawValue), reason, .text(settled.key), .text(settled.thread)]
            )
            guard db.changes > 0 else { return nil }
            return try loadSend(settled.key)
        }
        return nil
    }

    // -- Retention ---------------------------------------------------------------------------

    private func pruneLocked(checkpoint: Int64) throws -> PruneOutcome {
        guard checkpoint > 0 else { return PruneOutcome(events: 0, messages: 0) }
        var messagesDropped = 0
        let threads = try db.query("SELECT DISTINCT thread FROM messages", []) { $0.text(0) }
        for thread in threads {
            var count = try db.scalar("SELECT COUNT(*) FROM messages WHERE thread = ?", [.text(thread)]) { $0.int(0) } ?? 0
            guard count > retention.messagesPerThread else { continue }
            let candidates = try db.query(
                """
                SELECT message_id FROM messages WHERE thread = ? AND first_cursor <= ?
                ORDER BY first_cursor ASC
                """,
                [.text(thread), .int(checkpoint)]
            ) { $0.text(0) }
            for messageId in candidates {
                guard count > retention.messagesPerThread else { break }
                // Never split a message: an incomplete split stays so a replay can complete it.
                guard try isMessageComplete(thread: thread, id: messageId) else { continue }
                let sendKey = try db.scalar(
                    "SELECT send_key FROM messages WHERE thread = ? AND message_id = ?",
                    [.text(thread), .text(messageId)]
                ) { $0.optionalText(0) } ?? nil
                try db.run("DELETE FROM message_parts WHERE thread = ? AND message_id = ?",
                           [.text(thread), .text(messageId)])
                try db.run("DELETE FROM messages WHERE thread = ? AND message_id = ?",
                           [.text(thread), .text(messageId)])
                if let sendKey {
                    try db.run("DELETE FROM settlements WHERE thread = ? AND send_key = ?",
                               [.text(thread), .text(sendKey)])
                }
                count -= 1
                messagesDropped += 1
            }
        }

        let keepLatest = Set(try db.query(
            "SELECT MAX(cursor) FROM durable_events GROUP BY thread", []
        ) { $0.int64(0) })

        var total = try db.scalar("SELECT COUNT(*) FROM durable_events", []) { $0.int(0) } ?? 0
        var eventsDropped = 0
        guard total > retention.totalEvents else {
            return PruneOutcome(events: eventsDropped, messages: messagesDropped)
        }
        let candidates = try db.query(
            """
            SELECT cursor, event, thread, message_id, part_count FROM durable_events
            WHERE cursor <= ? ORDER BY cursor ASC
            """,
            [.int(checkpoint)]
        ) { row in
            (
                cursor: row.int64(0), event: row.text(1), thread: row.text(2),
                messageId: row.optionalText(3), partCount: row.isNull(4) ? nil : row.int(4)
            )
        }
        for row in candidates {
            guard total > retention.totalEvents else { break }
            if keepLatest.contains(row.cursor) { continue }
            if row.event == "message", let messageId = row.messageId, let partCount = row.partCount {
                let parts = try db.scalar(
                    "SELECT COUNT(*) FROM message_parts WHERE thread = ? AND message_id = ?",
                    [.text(row.thread), .text(messageId)]
                ) { $0.int(0) } ?? 0
                // A group whose projection is already gone is prunable; a partly received
                // one stays so a later replay can still complete it.
                if parts > 0 && parts < partCount { continue }
            }
            try db.run("DELETE FROM durable_events WHERE cursor = ?", [.int(row.cursor)])
            total -= 1
            eventsDropped += 1
        }
        return PruneOutcome(events: eventsDropped, messages: messagesDropped)
    }

    private func isMessageComplete(thread: ThreadId, id: String) throws -> Bool {
        let expected = try db.scalar(
            "SELECT MAX(part_count) FROM message_parts WHERE thread = ? AND message_id = ?",
            [.text(thread), .text(id)]
        ) { $0.int(0) }
        guard let expected else { return false }
        let received = try db.scalar(
            "SELECT COUNT(*) FROM message_parts WHERE thread = ? AND message_id = ?",
            [.text(thread), .text(id)]
        ) { $0.int(0) } ?? 0
        return received >= expected
    }

    // -- Row helpers -------------------------------------------------------------------------

    private func loadSend(_ key: String) throws -> StoredSend? {
        try db.query(
            "SELECT \(Self.outboxColumns) FROM outbox WHERE send_key = ?", [.text(key)], Self.decodeSend
        ).first
    }

    private func loadSettlement(key: String) throws -> StoredSettlement? {
        try db.query(
            """
            SELECT thread, send_key, cursor, outcome, failure_reason, superseded
            FROM settlements WHERE send_key = ? ORDER BY cursor DESC LIMIT 1
            """,
            [.text(key)], Self.decodeSettlement
        ).first
    }

    private func loadEchoedOwnerMessage(key: String, thread: ThreadId?) throws -> (thread: ThreadId, cursor: Int64, text: String, hasAttachments: Bool)? {
        let sql: String
        let args: [SQLValue]
        if let thread {
            sql = """
                SELECT thread, message_id, first_cursor, attachments FROM messages
                WHERE thread = ? AND role = 'user' AND send_key = ? LIMIT 1
                """
            args = [.text(thread), .text(key)]
        } else {
            sql = """
                SELECT thread, message_id, first_cursor, attachments FROM messages
                WHERE role = 'user' AND send_key = ? ORDER BY first_cursor DESC LIMIT 1
                """
            args = [.text(key)]
        }
        guard let found = try db.query(sql, args, { (
            thread: $0.text(0), id: $0.text(1), cursor: $0.int64(2), attachments: $0.optionalText(3)
        ) }).first else { return nil }
        let parts = try db.query(
            "SELECT text FROM message_parts WHERE thread = ? AND message_id = ? ORDER BY part_index ASC",
            [.text(found.thread), .text(found.id)]
        ) { $0.text(0) }
        let hasAttachments = !(Self.decodeAttachments(found.attachments)?.isEmpty ?? true)
        return (found.thread, found.cursor, parts.joined(), hasAttachments)
    }

    private static func decodeSettlement(_ row: SQLiteStatement) -> StoredSettlement {
        StoredSettlement(
            thread: row.text(0),
            key: row.text(1),
            cursor: row.int64(2),
            outcome: SettledOutcome(rawValue: row.text(3)) ?? .failed,
            failureReason: row.optionalText(4).flatMap(ModelFailureReason.init(rawValue:)),
            superseded: row.int(5) != 0
        )
    }

    private static let threadColumns = """
        id, title, archived, archived_reason, badge_emoji, badge_verb, origin_thread, origin_message_id, \
        created_at, last_at
        """
    private static let outboxColumns = "send_key, thread, text, state, created_at, attachments, failure_reason"

    private static func decodeThread(_ row: SQLiteStatement) -> ThreadInfo {
        let id = row.text(0)
        let archivedReason = row.optionalText(3).flatMap(ThreadInfo.ArchivedReason.init(rawValue:))
        var badge: ThreadBadge?
        if let emoji = row.optionalText(4), let verb = row.optionalText(5) {
            badge = ThreadBadge(emoji: emoji, verb: verb)
        }
        var origin: ThreadOrigin?
        if let thread = row.optionalText(6), let messageId = row.optionalText(7) {
            origin = ThreadOrigin(thread: thread, messageId: messageId)
        }
        return ThreadInfo(
            id: id, title: row.text(1), archived: row.int(2) != 0, archivedReason: archivedReason,
            badge: badge, origin: origin, createdAt: row.text(8), lastAt: row.text(9)
        )
    }

    private static func decodeSend(_ row: SQLiteStatement) -> StoredSend {
        StoredSend(
            key: row.text(0), thread: row.text(1), text: row.text(2),
            state: StoredSend.State(rawValue: row.text(3)) ?? .queued,
            createdAt: row.int64(4),
            attachments: row.optionalText(5).flatMap(decodeStringArray),
            failureReason: row.optionalText(6).flatMap(ModelFailureReason.init(rawValue:))
        )
    }

    private static func decodeQuestion(_ row: SQLiteStatement) -> QuestionEvent {
        let options = decodeObjects(row.optionalText(4)).compactMap { item -> QuestionOption? in
            guard let fields = JSON.object(item),
                  let id = fields.string("id").flatMap(QuestionOptionId.init(rawValue:)),
                  let label = fields.string("label") else { return nil }
            return QuestionOption(id: id, label: label, description: fields.string("description"))
        }
        return QuestionEvent(
            cursor: row.int64(0), thread: row.text(1), id: row.text(2), prompt: row.text(3),
            options: options, expiresAt: row.text(5),
            state: QuestionEvent.State(rawValue: row.text(6)) ?? .unknown,
            answer: row.optionalText(7).flatMap(QuestionOptionId.init(rawValue:))
        )
    }

    private static func decodeAttachments(_ text: String?) -> [AttachmentInfo]? {
        guard let text else { return nil }
        let objects = decodeObjects(text)
        return AttachmentInfo.parseList(objects)
    }

    private static func decodeSteps(_ text: String?) -> [ActivityStep]? {
        guard let text else { return nil }
        let parsed = ActivityStep.parseList(decodeObjects(text))
        return parsed.isEmpty ? nil : parsed
    }

    private static func decodeObjects(_ text: String?) -> [Any] {
        guard let text, let data = text.data(using: .utf8), let value = try? JSONSerialization.jsonObject(with: data)
        else { return [] }
        return value as? [Any] ?? []
    }

    private static func encodeStringArray(_ objects: [[String: Any]]) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: objects, options: [.sortedKeys]) else {
            return "[]"
        }
        return String(decoding: data, as: UTF8.self)
    }

    private static func encodeStringArray(_ strings: [String]) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: strings, options: []) else { return "[]" }
        return String(decoding: data, as: UTF8.self)
    }

    private static func decodeStringArray(_ text: String) -> [String]? {
        guard let data = text.data(using: .utf8), let value = try? JSONSerialization.jsonObject(with: data),
              let array = value as? [String], !array.isEmpty else { return nil }
        return array
    }

    /// Later of two ISO 8601 strings, keeping the stored one when it is newer (or when
    /// either side does not parse, the incoming value wins, as `Date.parse` comparisons do).
    static func laterISO(_ stored: String?, _ incoming: String) -> String {
        guard let stored, let storedDate = parseISO(stored), let incomingDate = parseISO(incoming) else {
            return incoming
        }
        return storedDate > incomingDate ? stored : incoming
    }

    static func parseISO(_ text: String) -> Date? {
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = fractional.date(from: text) { return date }
        let plain = ISO8601DateFormatter()
        plain.formatOptions = [.withInternetDateTime]
        return plain.date(from: text)
    }
}

/// `hello` as stored, so the shell can render the agent name before connecting.
extension HelloResult {
    var wireObject: [String: Any] {
        var object: [String: Any] = [
            "v": 2, "commands": commands.map(\.wireObject), "presets": presets.map(\.wireObject),
            "uploads": uploads, "voice": voice,
        ]
        if let device { object["device"] = device }
        if let agent { object["agent"] = agent }
        if let head { object["head"] = head }
        if let voicePreset { object["voicePreset"] = voicePreset }
        return object
    }
}

extension CommandInfo {
    var wireObject: [String: Any] {
        var object: [String: Any] = ["name": name, "summary": summary, "usage": usage]
        if let args { object["args"] = args }
        return object
    }
}

extension PresetInfo {
    var wireObject: [String: Any] {
        var object: [String: Any] = ["name": name, "model": model]
        if let label { object["label"] = label }
        if let thinking { object["thinking"] = thinking }
        return object
    }
}

public enum CallForkPoint: Sendable, Equatable {
    case plainThread
    case fork(ThreadOrigin)
    case noAnswerAfterNewContext
}
