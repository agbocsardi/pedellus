import Foundation
import PedellusCore

extension AppModel {
    struct ControlContext: Equatable {
        let thread: String
        let online: Bool
        let writable: Bool
        let running: Bool
    }

    var controlContext: ControlContext {
        let state = statuses[selectedThreadID]?.state
        return ControlContext(thread: selectedThreadID, online: liveStatus == .online,
                              writable: canControlThread,
                              running: state == .thinking || state == .tool || state == .queued)
    }

    func syncControls() {
        let context = controlContext
        controls.focus(context.thread)
        controls.isOnline = context.online
        controls.isWritable = context.writable
        controls.isRunning = context.running
    }

    func acceptedBody(_ request: ClientRequest) async -> ResponseBody? {
        guard case .ok(let body) = await requestLive(request) else { return nil }
        return body
    }

    func handleCommand() -> Bool {
        let thread = selectedThreadID
        let text = draft(for: thread).trimmingCharacters(in: .whitespacesAndNewlines)
        guard text.hasPrefix("/") else { return false }
        guard mediaComposer?.hasPicks(thread: thread) != true else {
            liveNotice = "Remove attachments before running a command."
            return true
        }
        syncControls()
        switch controls.submit(text) {
        case .notACommand: return false
        case .browse, .confirming, .sent:
            updateDraft("", for: thread)
            showCommands = true
        case .needsArguments(let fill): updateDraft(fill, for: thread)
        case .refused(let reason): liveNotice = reason
        }
        return true
    }

    func beginCall() {
        guard call == nil, canControlThread, let store, let hello = gateway?.hello,
              hello.voice, mediaComposer?.recording == nil else { return }
        let source = selectedThreadID
        let coordinator = CallCoordinator(
            send: { [weak self] request in await self?.acceptedBody(request) },
            canWrite: { [weak self] id in
                guard let self, self.liveStatus == .online, self.store === store,
                      let info = try? await store.thread(id: id) else { return false }
                return !info.archived
            },
            voiceRequest: { [weak self] in self?.gateway?.voiceRequest() }
        )
        call = coordinator
        Task {
            let history = try? await store.events(thread: source, limit: 2_000)
            guard call === coordinator else { return }
            guard let history, selectedThreadID == source, canControlThread else {
                closeCall()
                liveNotice = "Couldn’t load the conversation for this call."
                return
            }
            coordinator.restoreHistory(history)
            coordinator.start(.init(sourceThread: source, sourceWritable: true, voiceAdvertised: true,
                                    voicePreset: hello.voicePreset,
                                    openSideThreads: threads.filter { !$0.isMain && !$0.isArchived }.count))
        }
    }

    func selectCallThread() {
        if let thread = call?.callThread, selectedThreadID != thread { selectThread(thread) }
    }

    func closeCall() {
        call?.dismiss()
        call = nil
    }
}
