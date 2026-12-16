import Foundation
import PedellusCore

/// Sending from the live session.
///
/// Ordinary text and files go through the session's durable outbox: the row is stored before
/// the send is attempted, keeps one idempotency key for its whole life, and waits for the
/// next open stream when this iPhone is offline. Files need one step first, because a send is
/// never queued with attachments the gateway does not have: when that upload cannot start,
/// the exact text and the picks are frozen as one queued send (see `QueuedMediaSend.swift`)
/// under one key, and the owner keeps composing. A pasted MCP callback is the one exception
/// (it must not be persisted, so it is sent as one storable-free request and never retried).
extension AppModel {
    /// Send the selected thread's draft with whatever files the composer holds for it.
    ///
    /// Returns whether a send started; the rows, receipts and failures follow from the store
    /// and the session's own events. One send per thread at a time, so a double tap cannot
    /// queue the same text twice.
    @discardableResult
    func sendLiveDraft() -> Bool {
        guard session == .live, gateway != nil, store != nil else { return false }
        let thread = selectedThreadID
        guard Wire.validThreadId(thread) else { return false }

        let text = draft(for: thread).trimmingCharacters(in: .whitespacesAndNewlines)
        let picks = mediaComposer?.picks(thread: thread) ?? []
        guard !text.isEmpty || !picks.isEmpty else { return false }
        guard !sendingThreads.contains(thread) else { return false }

        guard threads.first(where: { $0.id == thread })?.isArchived != true else {
            setLiveNotice("This thread is archived, so it is read-only.")
            Haptics.warning()
            return false
        }
        guard text.utf16.count <= Wire.Limit.sendTextChars else {
            setLiveNotice("That message is too long to send.")
            Haptics.warning()
            return false
        }
        // A pasted sign-in callback is never persisted, so it can never be the text of an
        // outbox row: files would have to be queued with it.
        let isCallback = LiveState.callbackShaped(text)
        guard !(isCallback && !picks.isEmpty) else {
            setLiveNotice("A pasted sign-in callback cannot be sent with files.")
            Haptics.warning()
            return false
        }

        sendingThreads.insert(thread)
        liveNotice = nil
        Haptics.light()

        if isCallback {
            sendLiveCallback(text, thread: thread)
        } else {
            // The upload and the enqueue both take a moment; the shell shows one honest
            // pending row from the outbox in the meantime.
            let generation = live.generation
            Task { @MainActor [weak self] in
                guard self?.isSameLiveSend(generation) == true else { return }
                await self?.performLiveSend(text: text, thread: thread, picks: picks)
            }
        }
        return true
    }

    // MARK: Ordinary sends

    /// Upload the picks, queue the send durably, then hand the ids to the composer.
    ///
    /// A file is uploaded before the message exists, so the outbox never carries a send whose
    /// files are still missing. Every failure keeps the draft and the picks where they are.
    private func performLiveSend(text: String, thread: String, picks: [MediaPick]) async {
        let generation = live.generation
        defer { if isSameLiveSend(generation) { sendingThreads.remove(thread) } }

        var uploadIDs: [String] = []
        if !picks.isEmpty {
            guard let composer = mediaComposer else {
                setLiveNotice("Files are not available on this device right now.")
                return
            }
            guard liveStatus == .online else {
                await freezeLiveSend(text: text, thread: thread, picks: picks)
                return
            }
            do {
                uploadIDs = try await composer.uploadIDs(thread: thread)
            } catch let error as MediaError {
                guard isSameLiveSend(generation) else { return }
                // Nothing reached the gateway, so this becomes one frozen send: the exact
                // text and the picks the composer already holds, under one key. A refusal
                // (a file the gateway will not take) stays a pick instead: retrying it would
                // just fail again, and the owner should see why in the draft.
                if error.mayRetry {
                    await freezeLiveSend(text: text, thread: thread, picks: picks)
                } else {
                    setLiveNotice(error.ownerMessage())
                }
                return
            } catch {
                guard isSameLiveSend(generation) else { return }
                setLiveNotice("The attached file could not be uploaded.")
                return
            }
            guard isSameLiveSend(generation) else { return }
            guard !uploadIDs.isEmpty else { return }
        }

        // The session is the only writer of the outbox: `enqueue` is durable before it
        // returns, and the send itself continues on the open stream, or waits for one.
        guard isSameLiveSend(generation), let gateway, session == .live else { return }
        do {
            try await gateway.enqueue(
                text: text, thread: thread, attachments: uploadIDs.isEmpty ? nil : uploadIDs
            )
        } catch let error as GatewaySessionError {
            guard isSameLiveSend(generation) else { return }
            setLiveNotice(
                error == .readOnly
                    ? "This thread is archived, so it is read-only."
                    : "The message was not queued."
            )
            return
        } catch {
            guard isSameLiveSend(generation) else { return }
            setLiveNotice("The message could not be saved on this device, so nothing was sent.")
            return
        }
        guard isSameLiveSend(generation) else { return }

        // The send owns those ids from here on: the picks and their private copies go.
        if !uploadIDs.isEmpty { mediaComposer?.didEnqueue(thread: thread, uploadIDs: uploadIDs) }
        clearLiveDraft(thread: thread, ifStill: text)
        refreshLive()
    }

    /// Still the same foreground session: not stopped, replaced or unpaired while a file
    /// uploaded. A stale send writes nothing and sends nothing.
    private func isSameLiveSend(_ generation: Int) -> Bool {
        session == .live && live.generation == generation
    }

    /// The upload could not start, so this message is frozen as the owner's queued intent:
    /// the exact text and the picks that were on screen, under one key that never changes.
    /// Nothing is cleared unless the freeze is stored.
    private func freezeLiveSend(text: String, thread: String, picks: [MediaPick]) async {
        guard mediaComposer?.canQueueSend ?? false else {
            setLiveNotice("Too many messages are already waiting to send. Cancel one first.")
            return
        }
        let composer = mediaComposer
        let saved = await queueLiveSend(text: text, thread: thread, picks: picks)
        guard session == .live, composer === mediaComposer else { return }
        guard saved else {
            setLiveNotice("This message could not be saved on this device, so it was not sent.")
            return
        }
        clearLiveDraft(thread: thread, ifStill: text)
    }

    // MARK: Pasted callback

    /// One pasted MCP callback.
    ///
    /// The gateway consumes it before admission and stores only its own fixed notice, so this
    /// app keeps it out of the durable outbox entirely. Nothing is retried on an unknown
    /// outcome: an authorization code is used once, and the gateway's notice is the receipt.
    private func sendLiveCallback(_ text: String, thread: String) {
        let generation = live.generation
        Task { @MainActor [weak self] in
            guard let self, self.isSameLiveSend(generation) else { return }
            defer { if self.isSameLiveSend(generation) { self.sendingThreads.remove(thread) } }
            guard let gateway = self.gateway else { return }
            let request = ClientRequest.send(
                id: newLiveRequestID(), key: newLiveSendKey(), text: text, thread: thread, attachments: nil
            )
            let outcome = await gateway.request(request)
            guard self.isSameLiveSend(generation) else { return }
            switch outcome {
            case .ok:
                self.clearLiveDraft(thread: thread, ifStill: text)
            case .failed:
                // The lifecycle's own fixed notice explains this in the thread.
                self.clearLiveDraft(thread: thread, ifStill: text)
            case .notSent:
                // Nothing was written: the text stays on screen, unpersisted, to paste again.
                self.setLiveNotice("The callback was not sent. Paste it again when the connection is back.")
            case .unknown:
                self.setLiveNotice("The callback's outcome is unknown. Check this thread before pasting it again.")
                self.clearLiveDraft(thread: thread, ifStill: text)
            }
        }
    }

    // MARK: Requests

    /// One owner request on the live stream.
    ///
    /// The outcome is exactly this request's own: `.failed` is a refusal, `.notSent` wrote
    /// nothing, and `.unknown` was written with no reply and is never resent by this app on
    /// that basis. Read marks additionally settle locally when the gateway refuses them.
    func requestLive(_ request: ClientRequest) async -> RequestOutcome {
        guard session == .live, let gateway else { return .notSent }
        let outcome = await gateway.request(request)
        if case .read(_, let thread, let upTo) = request, live.readsInFlight[thread] == upTo {
            live.readsInFlight[thread] = nil
            if case .failed(.badRequest) = outcome { settleSharedRead(thread: thread, upTo: upTo) }
        }
        return outcome
    }

    // MARK: Notices and drafts

    /// One honest owner-facing line about the live work. The parent decides where it shows;
    /// it is replaced by the next one and cleared by the next send or pairing change.
    func setLiveNotice(_ text: String?) {
        liveNotice = text
    }

    /// Clear the draft this send took, unless the owner typed more while it uploaded.
    private func clearLiveDraft(thread: String, ifStill sent: String) {
        let current = draft(for: thread)
        guard current.trimmingCharacters(in: .whitespacesAndNewlines) == sent else { return }
        // One path for memory and the stored copy, so they can never disagree.
        updateDraft("", for: thread)
    }
}

// MARK: Identifiers

/// A request id in the protocol's alphabet. The session matches a reply by this id and the
/// request's op, so a reply shaped for another op can never be read as this one's success.
func newLiveRequestID() -> String {
    UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
}

/// An idempotency key for one non-outbox send: 32 hex characters, inside the protocol's id
/// pattern, and used exactly once.
func newLiveSendKey() -> String {
    newLiveRequestID()
}
