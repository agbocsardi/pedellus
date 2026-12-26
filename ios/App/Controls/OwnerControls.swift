import Foundation
import Observation
import PedellusCore

/// The owner's command sheet state: the commands the gateway actually advertised, their
/// local run rules, honest receipts, and the thread's model presets. Nothing here talks to
/// a socket: the app injects one request closure and pumps live `model` events in.
///
/// ## Usage brief
///
/// One model per paired session, owned by the app model. The parent supplies the transport
/// and the thread/writability facts; this model supplies the catalogue rules, the sheet and
/// the composer's `/…` handling.
///
/// ```swift
/// // Once, where the app's transport lives:
/// let controls = OwnerControls { request in
///     // Send `request` and return its `ok` body. A refusal, a closed socket or a lost
///     // reply is `nil`; the model words that as an unknown outcome, never a success.
///     await transport.control(request)
/// }
///
/// // After every `hello` (a new connection): the catalogue is advertised, never hardcoded.
/// controls.apply(hello)
///
/// // After the replay and on every non-durable `model` push:
/// controls.accept(modelEvent)
///
/// // Whenever the shown thread, connection or turn state changes:
/// controls.focus(model.selectedThreadID)
/// controls.isOnline = connectionIsOpen
/// controls.isWritable = threadIsWritable && !threadIsArchived
/// controls.isRunning = threadIsRunning
///
/// // A stream closes or a reconnect starts: forget in-flight and selection state.
/// controls.disconnected()
///
/// // Composer submit with the raw draft; a `/…` shape is never sent as a message.
/// switch controls.submit(draft) {
/// case .notACommand:             sendMessage(draft)
/// case .browse:                  showCommands = true
/// case .needsArguments(let fill): updateDraft(fill)          // e.g. "/model "
/// case .confirming:              showCommands = true          // the sheet asks first
/// case .sent:                    updateDraft("")
/// case .refused(let reason):     showComposerHint(reason)      // keep the draft
/// }
///
/// // The composer's Stop button, only while a turn is live:
/// stopTapped = controls.requestStop()   // true: the sheet now holds the confirmation
///
/// // Present `OwnerCommandSheet(controls:onFillComposer:)`; it owns the confirmation
/// // dialog. If the sheet is not what is open, present your own alert from
/// // `controls.confirmation` and call `confirm()` / `cancelConfirmation()`.
/// ```
///
/// Rules this model keeps, matching `pwa/app/src/ui/chat-shared.ts` and `Sheets.tsx`:
///
/// - Only `hello.commands` are offered. Hiding or adding authority is never local.
/// - A command sends only online, in a writable thread, with arguments within the wire's
///   1 000-character bound; one command is in flight at a time.
/// - The PWA asks before `/new` only; this sheet also asks before `/restart` and
///   `/abort`/`/stop`, as the parity inventory requires. Command names typed into the
///   composer must match an advertised name exactly; prefix matching stays in the sheet's
///   search.
/// - `abort`/`stop` only offers itself while this thread is actually running.
/// - A preset switch waits for the `model` push carrying this control's own request id.
///   A snapshot, an accepted reply or another device's switch never confirms it; after
///   `timeout` the pending state ends with an honest "not confirmed" receipt.
/// - A nil reply is an unknown outcome, never a success or a failure.
@MainActor
@Observable
final class OwnerControls {
    // MARK: - Nested types

    /// What the gateway last said about a thread's model. `unstated` means no `model`
    /// push has arrived yet; `custom` means the thread runs outside the listed presets.
    enum PresetSelection: Equatable, Sendable {
        case unstated
        case custom
        case preset(String)
    }

    /// One short owner-facing line: the result of a control, or of a preset switch.
    struct Receipt: Equatable, Sendable {
        enum Tone: Equatable, Sendable {
            case done
            case refused
            case unknown
        }

        let text: String
        let tone: Tone
    }

    /// A command waiting for the owner to confirm it. The sheet asks; nothing is sent yet.
    struct Confirmation: Equatable, Sendable, Identifiable {
        let command: CommandInfo
        let args: String?

        var id: String { command.name }

        var title: String {
            switch command.name {
            case "new": return "Start a new context?"
            case "restart": return "Restart the gateway?"
            case "abort", "stop": return "Stop this turn?"
            default: return "Run /\(command.name)?"
            }
        }

        var message: String {
            switch command.name {
            case "new":
                return "The agent starts fresh. Earlier messages stay above a divider."
            case "restart":
                return "The gateway restarts once any active work finishes (waiting up to 10 minutes), "
                    + "and this app reconnects. Send /restart cancel to cancel a pending restart."
            case "abort", "stop":
                return "The running turn stops and messages queued behind it are withdrawn."
            default:
                return command.summary
            }
        }

        var action: String {
            switch command.name {
            case "new": return "Start new context"
            case "restart": return "Restart gateway"
            case "abort", "stop": return "Stop"
            default: return "Run /\(command.name)"
            }
        }

        var isDestructive: Bool { command.name == "restart" }
    }

    /// A dispatched `model` control the gateway has not confirmed yet.
    struct PendingSwitch: Equatable, Sendable {
        let thread: ThreadId
        let preset: String
        /// This device's own request id; only a push carrying it confirms the switch.
        let request: String
    }

    /// What a sheet row or a confirmation did.
    enum Outcome: Equatable, Sendable {
        /// The command takes arguments and none were given; the parent should fill
        /// the composer with this text, e.g. `/model `.
        case needsArguments(String)
        /// A confirmation is pending in `confirmation`.
        case confirming
        /// Dispatched; the receipt follows.
        case sent
        case refused(String)
    }

    /// What a `/…` submission from the composer did.
    enum ComposerOutcome: Equatable, Sendable {
        case notACommand
        /// A bare `/`: browse the sheet, never guess a command.
        case browse
        case needsArguments(String)
        case confirming
        case sent
        case refused(String)
    }

    /// Why one command cannot run now. The sheet explains rows from these; nothing here
    /// is a gateway answer.
    enum Refusal: Equatable, Sendable {
        case offline
        case readOnly
        case unavailableThread
        case notAdvertised(String)
        case busy
        case notRunning

        var message: String {
            switch self {
            case .offline: return "Reconnect to use commands."
            case .readOnly: return "This thread is read-only right now."
            case .unavailableThread: return "This thread cannot take commands right now."
            case .notAdvertised(let name): return "This gateway does not offer /\(name)."
            case .busy: return "Another command is still being sent."
            case .notRunning: return "Nothing is running in this thread."
            }
        }

        /// A reason worth showing on the row itself, rather than once for the whole list.
        var isRowSpecific: Bool {
            switch self {
            case .busy, .notRunning: return true
            case .offline, .readOnly, .unavailableThread, .notAdvertised: return false
            }
        }
    }

    // MARK: - Owner facts (set by the app)

    /// The thread the sheet and the composer are acting in.
    private(set) var thread: ThreadId = Wire.mainThread

    /// The stream is open.
    var showingModels = false
    var isOnline = false
    /// The thread accepts writes: this device may write, and it is not archived.
    var isWritable = false
    /// The thread has live or queued work, so `abort`/`stop` is offerable.
    var isRunning = false

    // MARK: - Advertised catalogue

    /// Exactly the commands the gateway advertised, in its order, de-duplicated. Never a
    /// local fallback list: an older host that advertises fewer commands offers fewer.
    private(set) var commands: [CommandInfo] = []
    /// The gateway's listed model presets, in its order.
    private(set) var presets: [PresetInfo] = []

    // MARK: - Live owner state

    /// The one receipt from the last control or preset switch, until it is cleared.
    private(set) var receipt: Receipt?
    /// The command being sent now, if any.
    private(set) var pendingCommand: String?
    /// The preset switch waiting for its own confirmation.
    private(set) var pendingSwitch: PendingSwitch?
    /// The command waiting for the owner's confirmation.
    private(set) var confirmation: Confirmation?

    private var selections: [ThreadId: PresetSelection] = [:]
    private var commandTask: Task<Void, Never>?
    private var switchTask: Task<Void, Never>?
    private var timeoutTask: Task<Void, Never>?
    /// Bumped when the thread or connection changes: a reply from before must not land.
    private var generation = 0

    private let request: @MainActor (ClientRequest) async -> ResponseBody?
    private let timeout: Duration

    // MARK: - Local policy

    /// Commands that change something the owner cannot take back silently.
    private static let confirms: Set<String> = ["new", "restart", "abort", "stop"]
    /// Commands that only make sense while this thread is working.
    private static let stops: Set<String> = ["abort", "stop"]

    private static let argumentsText = "Arguments are limited to 1,000 characters."
    private static let sentText = "Sent. Its result appears in the conversation."

    /// Argument text after validation.
    private enum Arguments: Equatable {
        case none
        case text(String)
        case tooLong
    }

    /// `request` sends one control and returns its `ok` body. A refusal, a closed
    /// connection or a lost reply is `nil`: an unknown outcome, never a success.
    /// `timeout` bounds the wait for a preset switch's own `model` confirmation.
    init(
        timeout: Duration = .seconds(15),
        request: @escaping @MainActor (ClientRequest) async -> ResponseBody?
    ) {
        self.timeout = timeout
        self.request = request
    }

    // MARK: - Gateway input

    /// Point the sheet and the composer at a thread. Switching threads drops whatever
    /// belonged to the last one: a switch, receipt or confirmation is never carried over.
    func focus(_ next: ThreadId) {
        guard next != thread else { return }
        thread = next
        abandonThreadWork()
    }

    /// A fresh `hello`. Its advertised catalogue replaces the last one, and the previous
    /// connection's live selection state is forgotten: the gateway resends each thread's
    /// selection after the replay.
    func apply(_ hello: HelloResult) {
        abandonThreadWork()
        selections.removeAll()
        commands = Self.usable(hello.commands)
        presets = Self.usable(hello.presets)
    }

    /// The advertised catalogue, without a `hello` result.
    func setAdvertised(commands: [CommandInfo], presets: [PresetInfo]) {
        self.commands = Self.usable(commands)
        self.presets = Self.usable(presets)
    }

    /// One non-durable `model` push. The current selection always follows it; only a push
    /// carrying this device's own request id finishes a pending switch.
    func accept(_ event: ModelEvent) {
        let next: PresetSelection = event.preset.map(PresetSelection.preset) ?? .custom
        selections[event.thread] = next
        guard event.thread == thread, let pending = pendingSwitch else { return }
        guard event.request == pending.request, next == .preset(pending.preset) else { return }
        pendingSwitch = nil
        endSwitchTimeout()
        receipt = Receipt(text: "Now on \(presetLabel(pending.preset)).", tone: .done)
    }

    /// The stream closed or a reconnect started: nothing in flight survives, and no
    /// selection is claimed until a new `hello` says what the gateway holds.
    func disconnected() {
        abandonThreadWork()
        selections.removeAll()
    }

    // MARK: - Reads

    /// What the gateway last said about one thread's model.
    func selection(for thread: ThreadId) -> PresetSelection {
        selections[thread] ?? .unstated
    }

    /// The shown thread's selection.
    var currentSelection: PresetSelection { selection(for: thread) }

    /// A preset's owner-facing name: its label, else its wire name.
    func presetLabel(_ name: String) -> String {
        guard let label = presets.first(where: { $0.name == name })?.label else { return name }
        let trimmed = label.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? name : trimmed
    }

    /// Why tapping a command would do nothing, or `nil` when it may run.
    func refusal(for command: CommandInfo) -> Refusal? {
        guard commands.contains(where: { $0.name == command.name }) else {
            return .notAdvertised(command.name)
        }
        if let problem = threadProblem { return problem }
        if pendingCommand != nil { return .busy }
        if Self.stops.contains(command.name), !isRunning { return .notRunning }
        return nil
    }

    /// Why no command may run at all, or `nil` when the thread can take one.
    var threadProblem: Refusal? {
        guard isOnline else { return .offline }
        guard isWritable else { return .readOnly }
        guard Wire.validThreadId(thread) else { return .unavailableThread }
        return nil
    }

    /// Presets may be switched online, in a writable thread, one switch at a time.
    var canSelectPreset: Bool {
        threadProblem == nil && pendingSwitch == nil
    }

    /// The command that stops this thread, when the gateway advertises one.
    var stopCommand: CommandInfo? {
        commands.first { $0.name == "abort" || $0.name == "stop" }
    }

    // MARK: - Owner input

    /// The composer's Stop button. Returns `true` when a confirmation is now pending, so
    /// the parent presents the sheet (or its own alert bound to `confirmation`).
    @discardableResult
    func requestStop() -> Bool {
        guard confirmation == nil else { return false }
        guard let stop = stopCommand else {
            receipt = Receipt(
                text: "This gateway does not offer stopping from the app.",
                tone: .refused
            )
            return false
        }
        if let reason = refusal(for: stop) {
            receipt = Receipt(text: reason.message, tone: .refused)
            return false
        }
        confirmation = Confirmation(command: stop, args: nil)
        return true
    }

    /// Run one advertised command now, or ask first. `args` is the text after `/name`,
    /// or `nil` when it was picked from the sheet.
    @discardableResult
    func run(_ command: CommandInfo, args: String? = nil) -> Outcome {
        guard confirmation == nil else { return .confirming }
        guard let advertised = commands.first(where: { $0.name == command.name }) else {
            let text = "This gateway does not offer /\(command.name)."
            receipt = Receipt(text: text, tone: .refused)
            return .refused(text)
        }
        if let reason = refusal(for: advertised) {
            receipt = Receipt(text: reason.message, tone: .refused)
            return .refused(reason.message)
        }

        let argument = Self.arguments(args)
        if argument == .tooLong {
            receipt = Receipt(text: Self.argumentsText, tone: .refused)
            return .refused(Self.argumentsText)
        }
        var text: String?
        if case .text(let value) = argument { text = value }

        // A command that documents arguments goes through the composer, with its usage
        // shown, exactly as the PWA fills `/name ` instead of running it bare. `/restart`
        // keeps `[cancel]` optional so tapping it in the sheet still runs directly.
        if let placeholder = advertised.args, !placeholder.isEmpty, text == nil, advertised.name != "restart" {
            return .needsArguments("/\(advertised.name) ")
        }
        let isRestartCancel = advertised.name == "restart" && text?.lowercased() == "cancel"
        if Self.confirms.contains(advertised.name), !isRestartCancel {
            confirmation = Confirmation(command: advertised, args: text)
            return .confirming
        }
        dispatch(advertised, args: text)
        return .sent
    }

    /// A `/…` draft from the composer. It is never sent as a message: a bare `/` browses,
    /// an unknown name is refused, and a command that needs arguments hands the composer
    /// `/name ` back.
    @discardableResult
    func submit(_ draft: String) -> ComposerOutcome {
        guard let (name, args) = Self.slash(in: draft) else { return .notACommand }
        guard !name.isEmpty else { return .browse }
        guard let command = commands.first(where: { $0.name == name }) else {
            let text = "Unknown command /\(name)."
            receipt = Receipt(text: text, tone: .refused)
            return .refused(text)
        }
        if name == "model", !presets.isEmpty {
            showingModels = true
            guard let args else { return .browse }
            guard let preset = presets.first(where: { $0.name == args }) else {
                return .refused("Choose a model listed by this gateway.")
            }
            guard canSelectPreset else { return .refused(threadProblem?.message ?? Refusal.busy.message) }
            select(preset)
            return .sent
        }
        switch run(command, args: args) {
        case .needsArguments(let fill): return .needsArguments(fill)
        case .confirming: return .confirming
        case .sent: return .sent
        case .refused(let reason): return .refused(reason)
        }
    }

    /// The owner confirmed; send what was waiting.
    func confirm() {
        guard let pending = confirmation else { return }
        confirmation = nil
        if let reason = refusal(for: pending.command) {
            receipt = Receipt(text: reason.message, tone: .refused)
            return
        }
        dispatch(pending.command, args: pending.args)
    }

    /// The owner kept things as they are.
    func cancelConfirmation() {
        confirmation = nil
    }

    /// Forget the last receipt, e.g. when the sheet opens again.
    func clearReceipt() {
        receipt = nil
    }

    // MARK: - Presets

    /// Switch this thread to one listed preset. The receipt only claims the switch after
    /// this control's own `model` push; a reply alone is not an applied effect.
    func select(_ preset: PresetInfo) {
        guard presets.contains(where: { $0.name == preset.name }) else {
            receipt = Receipt(text: "This gateway does not list that preset.", tone: .refused)
            return
        }
        guard isOnline else {
            receipt = Receipt(text: Refusal.offline.message, tone: .refused)
            return
        }
        guard isWritable else {
            receipt = Receipt(text: Refusal.readOnly.message, tone: .refused)
            return
        }
        guard Wire.validThreadId(thread) else {
            receipt = Receipt(text: Refusal.unavailableThread.message, tone: .refused)
            return
        }
        guard pendingSwitch == nil else { return }
        guard currentSelection != .preset(preset.name) else {
            receipt = Receipt(text: "Already on \(presetLabel(preset.name)).", tone: .done)
            return
        }

        let pending = PendingSwitch(thread: thread, preset: preset.name, request: Self.requestID())
        pendingSwitch = pending
        receipt = nil
        let mine = generation

        switchTask?.cancel()
        switchTask = Task { [weak self] in
            guard let self else { return }
            await self.awaitSwitch(pending, generation: mine)
        }

        endSwitchTimeout()
        let deadline = timeout
        let requestID = pending.request
        // Bounded: the task is cancelled by a confirmation, a switch or a reset, and lives
        // at most `timeout`.
        timeoutTask = Task { @MainActor in
            try? await Task.sleep(for: deadline)
            guard !Task.isCancelled else { return }
            self.expireSwitch(requestID)
        }
    }

    private func awaitSwitch(_ pending: PendingSwitch, generation mine: Int) async {
        let reply = await request(
            .control(
                id: pending.request,
                command: "model",
                args: pending.preset,
                thread: pending.thread
            )
        )
        guard generation == mine else { return }
        // An accepted control is only an acknowledgement: the confirmation is the
        // `model` push with this request id.
        guard reply == nil, pendingSwitch == pending else { return }
        pendingSwitch = nil
        endSwitchTimeout()
        receipt = Receipt(
            text: "No reply from the gateway. The switch to \(presetLabel(pending.preset)) was not confirmed.",
            tone: .unknown
        )
    }

    private func expireSwitch(_ id: String) {
        guard let pending = pendingSwitch, pending.request == id else { return }
        pendingSwitch = nil
        timeoutTask = nil
        receipt = Receipt(
            text: "The gateway did not confirm the switch to \(presetLabel(pending.preset)). Check the Model list.",
            tone: .unknown
        )
    }

    private func endSwitchTimeout() {
        timeoutTask?.cancel()
        timeoutTask = nil
    }

    // MARK: - Sending

    private func dispatch(_ command: CommandInfo, args: String?) {
        let thread = thread
        let name = command.name
        let mine = generation
        pendingCommand = name
        receipt = nil
        commandTask?.cancel()
        commandTask = Task { [weak self] in
            guard let self else { return }
            await self.awaitCommand(command, args: args, thread: thread, generation: mine)
        }
    }

    private func awaitCommand(
        _ command: CommandInfo,
        args: String?,
        thread: ThreadId,
        generation mine: Int
    ) async {
        let reply = await request(
            .control(
                id: Self.requestID(),
                command: command.name,
                args: args,
                thread: thread
            )
        )
        guard generation == mine else { return }
        pendingCommand = nil
        if reply == nil {
            receipt = Receipt(
                text: "No reply from the gateway. /\(command.name) may not have run.",
                tone: .unknown
            )
        } else {
            receipt = Receipt(text: Self.sentText, tone: .done)
        }
    }

    /// Everything in flight belongs to the thread and connection that started it.
    private func abandonThreadWork() {
        generation &+= 1
        commandTask?.cancel()
        commandTask = nil
        switchTask?.cancel()
        switchTask = nil
        endSwitchTimeout()
        pendingCommand = nil
        pendingSwitch = nil
        confirmation = nil
        receipt = nil
        isRunning = false
    }

    // MARK: - Validation helpers

    /// Trimmed arguments, empty, or over the wire's bound.
    private static func arguments(_ raw: String?) -> Arguments {
        let trimmed = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return .none }
        guard trimmed.utf16.count <= Wire.Limit.controlArgsChars else { return .tooLong }
        return .text(trimmed)
    }

    /// `SLASH` in `pwa/app/src/ui/chat-shared.ts`: `/name` or `/name args`. Anything else is
    /// an ordinary message.
    private static func slash(in text: String) -> (name: String, args: String?)? {
        guard text.hasPrefix("/") else { return nil }
        let rest = text.dropFirst()
        let end = rest.firstIndex { !isNameCharacter($0) } ?? rest.endIndex
        let rawName = rest[rest.startIndex..<end]
        let remainder = rest[end...]
        guard remainder.isEmpty || remainder.first?.isWhitespace == true else { return nil }
        let args = remainder.dropFirst().trimmingCharacters(in: .whitespacesAndNewlines)
        return (rawName.lowercased(), args.isEmpty ? nil : String(args))
    }

    private static func isNameCharacter(_ character: Character) -> Bool {
        guard character.isASCII else { return false }
        return character.isLetter || character.isNumber || character == "-" || character == "_"
    }

    /// One request id no other client will coin, so a confirmation push is ours alone.
    private static func requestID() -> String {
        "v" + UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
    }

    /// Advertised commands, validated and de-duplicated in the gateway's order.
    private static func usable(_ commands: [CommandInfo]) -> [CommandInfo] {
        var seen = Set<String>()
        return commands.filter { command in
            Wire.validCommandName(command.name) && seen.insert(command.name).inserted
        }
    }

    /// Listed presets, validated and de-duplicated in the gateway's order.
    private static func usable(_ presets: [PresetInfo]) -> [PresetInfo] {
        var seen = Set<String>()
        return presets.prefix(Wire.Limit.maxPresets).filter { preset in
            Wire.validPresetToken(preset.name, max: Wire.Limit.presetNameChars)
                && Wire.validPresetToken(preset.model, max: Wire.Limit.presetModelChars)
                && seen.insert(preset.name).inserted
        }
    }
}
