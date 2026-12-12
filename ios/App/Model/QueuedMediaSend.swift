import Foundation
import PedellusCore

/// Sends the owner froze by tapping Send while this iPhone could not upload.
///
/// A file is uploaded before its message exists, so a send whose upload cannot start has
/// nothing durable behind it. This extension closes that gap without inventing a second kind
/// of send: one tap freezes the exact text and the picks the composer already holds under one
/// key (`MediaComposer.queueSend(key:thread:text:localIDs:)`), nothing else is cleared, and
/// the owner keeps composing. Finishing it is the same path as an ordinary send — upload the
/// picks, write the outbox row *under that same key* through `DurableStore.enqueueSend`, and
/// let `GatewaySession.drainOutbox` write it on the open stream.
///
/// Nothing here starts by itself. Every attempt follows one of three explicit triggers — the
/// stream opened, this iPhone came to the foreground, the chat is on screen — plus the owner's
/// own Retry. A send that fails for a retryable reason waits for the next trigger instead of
/// looping, a refused one waits for the owner, and the thread's read-only state holds it as
/// it is. Text the owner did not freeze is never sent from here.
extension AppModel {
    // MARK: Freezing

    /// Freeze one message for a later send: the exact text and the picks that were on screen.
    ///
    /// Returns whether it is stored. Nothing is cleared on false: the text and the picks stay
    /// in the composer, so the caller's own notice is the only thing that changes.
    func queueLiveSend(text: String, thread: String, picks: [MediaPick]) async -> Bool {
        guard session == .live, let composer = mediaComposer else { return false }
        // A pasted sign-in callback is never persisted, with or without files.
        guard !LiveState.callbackShaped(text) else { return false }
        // A launch-time pass may still be restoring the index: freeze into the same snapshot
        // it reads, never next to it.
        await composer.awaitLoaded()
        guard session == .live, mediaComposer === composer else { return false }
        let offline = liveStatus != .online
        guard await composer.queueSend(
            key: newLiveSendKey(), thread: thread, text: text, localIDs: picks.map(\.localID)
        ) else { return false }
        if offline && liveStatus == .online {
            Task { await self.resumeQueuedMediaSends() }
        }
        Haptics.light()
        return true
    }

    // MARK: Resuming

    /// Try every frozen send again, oldest first.
    ///
    /// The one call the shell makes for this feature, from its three triggers: the stream
    /// reaching `.open`, the app returning to the foreground, and the chat appearing. One pass
    /// per trigger and one attempt per send. Frozen sends are the owner's own explicit intent,
    /// so this is the only automatic work they cause; a draft, a pick the owner did not freeze
    /// and a refused send are all left exactly alone.
    func resumeQueuedMediaSends() async {
        guard session == .live, liveStatus == .online, let composer = mediaComposer, gateway != nil, store != nil else {
            return
        }
        // The gateway advertised uploads on `hello`: before that a file send would fail for a
        // reason that says nothing about the files, so the pass waits for the next trigger.
        guard uploadsAvailable else {
            // A gateway that takes no files at all is a refusal the owner has to see, not a
            // connection that is still coming.
            if gateway?.hello?.uploads == false {
                for send in composer.queuedSends() where send.state == .waiting {
                    composer.setQueuedState(
                        send.key, state: .failed, note: "This gateway does not accept files."
                    )
                }
            }
            return
        }
        let generation = live.generation
        await composer.awaitLoaded()
        for send in composer.queuedSends() {
            guard session == .live, live.generation == generation,
                  mediaComposer === composer, !Task.isCancelled else { return }
            switch send.state {
            case .failed:
                // The owner has to act: nothing here sends it again.
                continue
            case .held:
                // Read-only is a thread state, not a failure. A thread restored since the last
                // pass goes back to waiting and is attempted like any other send.
                guard !threadIsArchived(send.thread) else { continue }
                composer.setQueuedState(send.key, state: .waiting, note: nil)
            case .waiting:
                break
            }
            await attemptQueuedMediaSend(key: send.key, thread: send.thread)
        }
    }

    /// The owner's own Retry on one refused send, or "Send now" on a waiting one: re-arm it
    /// and try it immediately instead of waiting for the next trigger.
    @discardableResult
    func retryQueuedMediaSend(key: String) async -> Bool {
        guard session == .live, let composer = mediaComposer,
              composer.retryQueued(key: key),
              let send = composer.queuedSends().first(where: { $0.key == key })
        else { return false }
        Haptics.light()
        await attemptQueuedMediaSend(key: key, thread: send.thread)
        return true
    }

    /// The owner's own Cancel: the picks come back to this thread's draft strip and the frozen
    /// text goes back into the draft unless the owner has typed something newer there.
    @discardableResult
    func cancelQueuedMediaSend(key: String) -> Bool {
        guard session == .live, let composer = mediaComposer,
              let send = composer.queuedSends().first(where: { $0.key == key }),
              let text = composer.cancelQueued(key: key) else { return false }
        let current = draft(for: send.thread)
        if current.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            updateDraft(text, for: send.thread)
        } else {
            // Never overwrite what the owner typed after queuing: say what was kept instead.
            setLiveNotice("Cancelled. This thread's newer draft was kept, so the cancelled text was not put back.")
        }
        Haptics.light()
        return true
    }

    // MARK: One attempt

    /// One pass at one frozen send: upload its picks, write its outbox row under its own key,
    /// then hand it to the session.
    ///
    /// Every early end leaves the entry with an honest state and the picks where they are, so
    /// the next trigger or the owner can try again. Nothing here retries on its own.
    private func attemptQueuedMediaSend(key: String, thread: String) async {
        guard session == .live, let composer = mediaComposer, let store, let gateway else {
            return
        }
        guard composer.queuedSends().contains(where: { $0.key == key }),
              !composer.isQueuedAttemptRunning(key) else { return }
        let generation = live.generation
        // A read-only thread holds the send exactly as it is, whatever the connection does.
        guard await gateway.canWrite(thread: thread), isSameQueuedAttempt(generation, composer) else {
            composer.setQueuedState(key, state: .held, note: "Held until this thread is restored.")
            return
        }
        // The outbox may already hold this key (a crash between the row and the cleanup). It
        // owns the send then: nothing is uploaded again and nothing is queued twice.
        if (try? await store.send(key: key)) != nil {
            composer.didEnqueueQueued(key: key)
            scheduleProjection(full: false, threads: [thread])
            await gateway.drainOutbox(thread: thread)
            return
        }
        guard composer.beginQueuedAttempt(key) else { return }
        defer { composer.endQueuedAttempt(key) }

        var uploadIDs: [String] = []
        do {
            uploadIDs = try await composer.queuedUploadIDs(key: key)
        } catch let error as MediaError {
            guard isSameQueuedAttempt(generation, composer) else { return }
            if error.mayRetry {
                // The bytes are still local: this waits for a connection, not an owner.
                composer.setQueuedState(
                    key, state: .waiting, note: "Waiting for the connection to come back."
                )
            } else {
                composer.setQueuedState(key, state: .failed, note: error.ownerMessage())
            }
            return
        } catch {
            guard isSameQueuedAttempt(generation, composer) else { return }
            composer.setQueuedState(
                key, state: .waiting, note: "Waiting for the connection to come back."
            )
            return
        }

        guard isSameQueuedAttempt(generation, composer),
              let current = composer.queuedSends().first(where: { $0.key == key }) else { return }
        // The thread may have been archived while the files uploaded.
        guard await gateway.canWrite(thread: thread), isSameQueuedAttempt(generation, composer) else {
            composer.setQueuedState(key, state: .held, note: "Held until this thread is restored.")
            return
        }
        // From here the message is the thread's own: a cancel can no longer return its files.
        guard composer.beginQueuedCommit(key) else { return }
        do {
            try await store.enqueueSend(
                key: key,
                thread: thread,
                text: current.text,
                attachments: uploadIDs.isEmpty ? nil : uploadIDs
            )
        } catch let error as StoreError {
            composer.abandonQueuedCommit(key)
            switch error {
            case .tooLarge:
                composer.setQueuedState(key, state: .failed, note: "That message is too long to send.")
            case .invalidArgument:
                composer.setQueuedState(key, state: .failed, note: "This message could not be queued.")
            default:
                composer.setQueuedState(
                    key, state: .waiting, note: "Waiting to be saved on this device."
                )
            }
            return
        } catch {
            composer.abandonQueuedCommit(key)
            composer.setQueuedState(
                key, state: .waiting, note: "Waiting to be saved on this device."
            )
            return
        }

        composer.didEnqueueQueued(key: key)
        scheduleProjection(full: false, threads: [thread])
        Haptics.light()
        // The row is durable: it goes out now if the stream is open, and on the next open
        // otherwise. This is the same drain every ordinary send relies on.
        await gateway.drainOutbox(thread: thread)
    }

    /// Still the same foreground session and the same composer: not stopped, replaced or
    /// unpaired while a file uploaded. A stale attempt writes nothing.
    private func isSameQueuedAttempt(_ generation: Int, _ composer: MediaComposer) -> Bool {
        session == .live && live.generation == generation && mediaComposer === composer
    }
}
