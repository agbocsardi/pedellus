import Foundation
import PedellusCore

/// The one foreground session and everything it reports.
///
/// `AppModel` decides *when* the live work may run (pairing, foreground, scene); this
/// extension owns the session's callbacks, the honest connection caption, the ephemeral
/// values a stream carries and nothing else. It never writes durable history itself and
/// never retries an unknown outcome: the session's own commit-and-ack contract does that.
extension AppModel {
    // MARK: Starting and stopping

    /// Open the one foreground session for this iPhone's pairing.
    ///
    /// Safe to call again after `stopLive()`: a session for the same pairing is restarted
    /// from its committed checkpoint, and only a different pairing replaces it.
    func startLive() {
        guard session == .live, let credential else { return }
        prepareLiveMedia(for: credential)
        restoreCachedHello()
        guard let store else { return }
        let identity = ObjectIdentifier(store)
        if let existing = gateway, live.gatewayIdentity == identity {
            installLiveCallbacks(on: existing)
            refreshLive()
            existing.start()
            return
        }
        // This session belonged to another pairing or store: nothing of it may answer again.
        releaseGateway()
        let created = GatewaySession(credential: credential, store: store)
        installLiveCallbacks(on: created)
        live.gatewayIdentity = identity
        gateway = created
        setLiveStatus(.connecting)
        refreshLive()
        created.start()
    }

    /// Close the foreground session for good: no reconnect, no timer, no ephemeral value
    /// left claiming to be live. Durable state stays exactly where the last commit put it,
    /// and a terminal end keeps its own honest caption.
    func stopLive() {
        closeCall()
        controls.disconnected()
        showCommands = false
        let stopping = gateway
        releaseGatewayCallbacks(stopping)
        stopping?.stop()
        live.cancelWork()
        previews.removeAll()
        statuses.removeAll()
        activities.removeAll()
        models.removeAll()
        logins.removeAll()
        sendingThreads.removeAll()
        // A recording belongs to the foreground: it ends here and its note stays a pick.
        mediaComposer?.appDidEnterBackground()
        if liveStatus.allowsConnection { setLiveStatus(.idle) }
    }

    // MARK: Session ownership

    /// This app owns the callbacks: a session whose closures outlived its shell could paint
    /// another pairing's threads.
    private func installLiveCallbacks(on session: GatewaySession) {
        session.onHello = { [weak self] hello in
            self?.applyLiveHello(hello)
        }
        session.onOutboxChange = { [weak self] thread in
            self?.scheduleProjection(full: false, threads: [thread])
        }
        session.onDurable = { [weak self] events, _ in
            self?.absorbLiveEvents(events)
        }
        session.onEphemeral = { [weak self] event in
            self?.applyLiveEphemeral(event)
        }
        session.onStateChange = { [weak self] state in
            self?.applyLiveConnection(state)
        }
    }

    private func releaseGatewayCallbacks(_ session: GatewaySession?) {
        session?.onHello = nil
        session?.onOutboxChange = nil
        session?.onDurable = nil
        session?.onEphemeral = nil
        session?.onStateChange = nil
    }

    /// Drop a session that belongs to a pairing this iPhone no longer uses.
    private func releaseGateway() {
        guard let current = gateway else { return }
        releaseGatewayCallbacks(current)
        current.stop()
        gateway = nil
        live.cancelWork()
        previews.removeAll()
        statuses.removeAll()
        activities.removeAll()
        models.removeAll()
        logins.removeAll()
        sendingThreads.removeAll()
    }

    // MARK: State and terminal ends

    private func applyLiveConnection(_ state: ConnectionState) {
        switch state {
        case .idle:
            // A stopped stream is not an offline one; a terminal end keeps its own caption.
            if liveStatus.allowsConnection { setLiveStatus(.idle) }
        case .connecting, .replaying:
            setLiveStatus(.connecting)
        case .open:
            setLiveStatus(.online)
            refreshLive()
            Task { @MainActor [weak self] in
                await self?.sharePendingReads()
            }
        case .offline:
            controls.disconnected()
            models.removeAll()
            setLiveStatus(.offline)
            // Nothing from a closed stream can still be shown as current, and a one-time
            // login URL does not outlive the stream that offered it.
            previews.removeAll()
            statuses.removeAll()
            activities.removeAll()
            live.cancelLoginTimers()
            logins.removeAll()
        case .revoked:
            liveConnectionEnded(.revoked)
        case .updateRequired:
            liveConnectionEnded(.updateRequired)
        case .replaced:
            liveConnectionEnded(.replaced)
        }
    }

    /// The one place a connection state becomes the shell's caption and robot.
    private func setLiveStatus(_ status: LiveStatus) {
        liveStatus = status
        liveSubtitle = status.subtitle
        liveAvatarState = status.avatarState
    }

    // MARK: Hello

    /// A `hello` reply arrived: every ephemeral value from the previous stream is stale, and
    /// the advertised identity and capabilities are what this shell may show from now on.
    private func applyLiveHello(_ hello: HelloResult) {
        controls.apply(hello)
        previews.removeAll()
        statuses.removeAll()
        activities.removeAll()
        models.removeAll()
        logins.removeAll()
        live.cancelLoginTimers()
        if let agent = hello.agent { agentName = agent }
        uploadsAvailable = hello.uploads
        if hello.uploads { prepareLiveMedia(for: credential) }
        refreshLive()
    }

    /// Show what the last session advertised while this one still connects. The shell's
    /// composer gating and agent name should not be blank for the length of a handshake, and
    /// a fresh `hello` always replaces this.
    private func restoreCachedHello() {
        guard let store else { return }
        Task { @MainActor [weak self] in
            guard let cached = try? await store.cachedHello() else { return }
            guard let self, self.store === store, self.gateway?.hello == nil else { return }
            if let agent = cached.agent { self.agentName = agent }
            self.uploadsAvailable = cached.uploads
            if cached.uploads { self.prepareLiveMedia(for: self.credential) }
        }
    }

    // MARK: Durable events

    /// One committed batch. The store already holds it, so this only decides what is no
    /// longer live and which threads the projection must re-read.
    private func absorbLiveEvents(_ events: [DurableEvent]) {
        var stale: Set<String> = []
        for event in events {
            stale.insert(event.thread)
            switch event {
            case .read(let read):
                applySharedRead(thread: read.thread, upTo: read.upTo)
            case .settled(let settled):
                // The turn is over: its preview, tool steps and transient status are no longer live.
                // Clearing status here prevents a missed or reordered `idle` frame from leaving
                // Retry disabled (`thinking`/`queued`) or the header stuck on `"Something went wrong"`.
                previews.removeValue(forKey: settled.thread)
                activities.removeValue(forKey: settled.thread)
                statuses.removeValue(forKey: settled.thread)
            case .message(let message):
                switch message.role {
                case .assistant:
                    // The durable answer is what the thread shows now; its preview is done.
                    previews.removeValue(forKey: message.thread)
                case .notice:
                    // The login lifecycle answers with one fixed notice: the offer is spent.
                    clearLogin(thread: message.thread)
                case .user:
                    break
                }
            case .divider, .thread, .question, .reaction:
                break
            }
        }
        scheduleProjection(full: false, threads: stale)
    }

    // MARK: Ephemeral events

    private func applyLiveEphemeral(_ event: EphemeralEvent) {
        switch event {
        case .preview(let preview):
            previews[preview.thread] = preview
        case .status(let status):
            statuses[status.thread] = status
            if status.state == .idle || status.state == .error {
                // The turn this preview belonged to has visibly ended.
                previews.removeValue(forKey: status.thread)
            }
        case .activity(let activity):
            activities[activity.thread] = activity
        case .model(let model):
            controls.accept(model)
            call?.accept(model)
            // A request-less snapshot of the same preset must not erase the request id a
            // switch is still waiting to see confirmed.
            let previous = models[model.thread]
            var request = model.request
            if request == nil, let previous, previous.preset == model.preset {
                request = previous.request
            }
            models[model.thread] = ModelEvent(thread: model.thread, preset: model.preset, request: request)
        case .login(let login):
            offerLogin(login)
        }
    }

    /// Keep one live login offer in memory until its own deadline or the thread's next
    /// durable notice. Never stored, never logged, never replayed.
    private func offerLogin(_ login: LoginEvent) {
        clearLogin(thread: login.thread)
        guard login.isOpenable,
              let deadline = Self.instant(login.expiresAt),
              deadline > Date() else { return }
        logins[login.thread] = login
        live.loginTasks[login.thread] = Task { @MainActor [weak self] in
            let remaining = deadline.timeIntervalSinceNow
            if remaining > 0 {
                try? await Task.sleep(for: .seconds(remaining))
            }
            guard !Task.isCancelled, let self, self.logins[login.thread] == login else { return }
            self.logins.removeValue(forKey: login.thread)
            self.live.loginTasks.removeValue(forKey: login.thread)
        }
    }

    private func clearLogin(thread: String) {
        live.cancelLogin(thread)
        logins.removeValue(forKey: thread)
    }

    /// The gateway's instants: ISO 8601 with or without fractional seconds.
    static func instant(_ text: String) -> Date? {
        guard !text.isEmpty else { return nil }
        for fractional in [false, true] {
            if let date = try? Date.ISO8601FormatStyle(includingFractionalSeconds: fractional).parse(text) {
                return date
            }
        }
        return nil
    }

    // MARK: Media

    /// Build this pairing's media pieces once: the media composer, its private pick store,
    /// and the authenticated same-origin request factory they all share.
    func prepareLiveMedia(for credential: PairCredential?) {
        guard let credential, let directory = try? PairingStore.directory(for: credential) else { return }
        if mediaComposer != nil, live.pairingDirectory == directory { return }
        // A new pairing never inherits another session's picks or private copies.
        mediaComposer?.clearAll()
        mediaComposer = nil
        live.pairingDirectory = directory
        do {
            let boundary = try MediaRequestBoundary(origin: credential.origin.url) { path in
                liveMediaRequest(path: path, credential: credential)
            }
            let services = try MediaServices(boundary: boundary, directory: directory)
            mediaComposer = MediaComposer(services: services, pairingDirectory: directory)
        } catch {
            // No trusted boundary means no uploads: the shell keeps them unavailable, and
            // nothing here guesses at one.
            uploadsAvailable = false
            mediaComposer = nil
        }
    }
}

/// One authenticated request at the paired origin, for the media boundary's factory. The
/// device cookie is set on this request and nothing else; the boundary re-checks the origin.
func liveMediaRequest(path: String, credential: PairCredential) -> URLRequest {
    let url = URL(string: path, relativeTo: credential.origin.url)?.absoluteURL ?? credential.origin.url
    var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 60)
    // The one cookie this app has, set explicitly: no ambient store may add or reuse one.
    request.httpShouldHandleCookies = false
    request.setValue("durable_device=\(credential.token)", forHTTPHeaderField: "Cookie")
    return request
}
