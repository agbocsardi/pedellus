import SwiftUI
import PedellusCore

/// The shell's thread hooks, in one place.
///
/// Attach `threadLiveHooks()` once, on the chat screen: it binds the shared thread center to the
/// pairing that is actually open, sends the queued `thread.create` rows whenever the stream comes
/// back, and opens a thread this device just created as soon as its durable row arrives. No view
/// owns the queue, and no view has to remember to flush it.
@MainActor
struct ThreadLiveHooks: ViewModifier {
    @Environment(AppModel.self) private var model

    private var center: ThreadsCenter { model.threadCenter }

    func body(content: Content) -> some View {
        content
            .task(id: model.store.map(ObjectIdentifier.init)) {
                center.attach(model)
            }
            .task(id: model.liveStatus) {
                center.attach(model)
                guard model.liveStatus == .online else { return }
                await center.resume(model)
            }
            .task(id: model.liveStatus) {
                guard model.liveStatus == .online else { return }
                await model.resumeQueuedMediaSends()
            }
            .onChange(of: model.threads.filter(\.isArchived).map(\.id)) { old, new in
                if !Set(old).isSubset(of: new) {
                    Task { await model.resumeQueuedMediaSends() }
                }
            }
            .onChange(of: center.pendingFollow) {
                if let created = center.takeFollow(model) { model.selectThread(created) }
            }
            .onChange(of: model.threads.map(\.id), initial: true) { _, _ in
                guard let created = center.takeFollow(model), created != model.selectedThreadID else {
                    return
                }
                model.selectThread(created)
            }
    }
}

extension View {
    /// The thread queue and creation navigation follow the live session without the parent owning
    /// either. Safe to attach once; the work itself is idempotent.
    @MainActor
    func threadLiveHooks() -> some View {
        modifier(ThreadLiveHooks())
    }
}
