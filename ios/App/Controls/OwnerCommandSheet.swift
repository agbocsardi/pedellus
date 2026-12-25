import SwiftUI
import PedellusCore

/// The command sheet: the commands this gateway advertised, the thread's model presets,
/// and the owner's receipts. It never invents authority: an older host lists fewer
/// commands, and offline or in a read-only thread each row says why it cannot run.
///
/// The sheet owns the confirmation dialog for `new`, `restart` and `abort`/`stop`, so a
/// tap never changes the conversation before the owner agrees. The parent presents it:
///
/// ```swift
/// .sheet(isPresented: $showCommands) {
///     OwnerCommandSheet(controls: controls) { fill in
///         updateDraft(fill)               // e.g. "/model "
///     }
/// }
/// ```
///
/// Search filters both sections. A command that takes arguments hands the composer
/// `/name ` and closes, exactly as the PWA does; a preset shows "Switching…" until the
/// gateway's own `model` push confirms it, then "Now on …".
struct OwnerCommandSheet: View {
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss

    @State private var query = ""

    let controls: OwnerControls
    /// Fills the composer with `/name ` when a command documents arguments.
    var onFillComposer: (String) -> Void = { _ in }

    init(controls: OwnerControls, onFillComposer: @escaping (String) -> Void = { _ in }) {
        self.controls = controls
        self.onFillComposer = onFillComposer
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            header
            if !controls.presets.isEmpty {
                Picker("Controls", selection: Binding(
                    get: { controls.showingModels }, set: { controls.showingModels = $0; query = "" }
                )) {
                    Text("Commands").tag(false)
                    Text("Model").tag(true)
                }
                .pickerStyle(.segmented)
            }
            searchField
            if let receipt = controls.receipt {
                receiptBand(receipt)
            }
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    if controls.showingModels { modelSection } else { commandsSection }
                    if let status = statusMessage {
                        help(status)
                    }
                }
                .padding(.bottom, 8)
            }
            .scrollDismissesKeyboard(.interactively)
        }
        .padding(.horizontal, 20)
        .padding(.top, 18)
        .padding(.bottom, 12)
        .background(palette.background)
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationBackground(palette.background)
        .confirmationDialog(
            controls.confirmation?.title ?? "Run command?",
            isPresented: confirmationBinding,
            titleVisibility: .visible,
            presenting: controls.confirmation
        ) { pending in
            Button(pending.action, role: pending.isDestructive ? ButtonRole.destructive : nil) {
                controls.confirm()
                dismiss()
            }
            Button("Keep", role: .cancel) {
                controls.cancelConfirmation()
            }
        } message: { pending in
            Text(pending.message)
        }
        .onChange(of: controls.receipt) { _, receipt in
            guard let receipt else { return }
            AccessibilityNotification.Announcement(receipt.text).post()
        }
        .onDisappear { query = "" }
    }

    // MARK: - Header

    private var header: some View {
        HStack(spacing: 12) {
            Text(controls.showingModels ? "Model" : "Commands")
                .font(Typography.sheetTitle)
                .foregroundStyle(palette.ink)
                .accessibilityAddTraits(.isHeader)
            Spacer(minLength: 8)
            Button("Done") { dismiss() }
                .font(.body.weight(.medium))
                .foregroundStyle(palette.accent)
                .frame(minWidth: 44, minHeight: 44)
                .buttonStyle(.plain)
        }
    }

    private var searchField: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .foregroundStyle(palette.secondaryInk)
            TextField(controls.showingModels ? "Search models" : "Search commands", text: $query)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.done)
                .accessibilityLabel(controls.showingModels ? "Search models" : "Search commands")
            if !query.isEmpty {
                Button {
                    query = ""
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .foregroundStyle(palette.secondaryInk)
                        .frame(width: 44, height: 32)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Clear command search")
            }
        }
        .font(.subheadline)
        .padding(.leading, 12)
        .padding(.trailing, 4)
        .padding(.vertical, 10)
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(palette.muted)
        )
    }

    // MARK: - Sections

    @ViewBuilder
    private var commandsSection: some View {
        let commands = filteredCommands
        if !commands.isEmpty {
            VStack(alignment: .leading, spacing: 2) {
                heading("Commands")
                ForEach(commands, id: \.name) { command in
                    commandRow(command)
                }
            }
        }
    }

    @ViewBuilder
    private var modelSection: some View {
        let presets = filteredPresets
        if !presets.isEmpty {
            VStack(alignment: .leading, spacing: 2) {
                heading("Model")
                ForEach(presets, id: \.name) { preset in
                    presetRow(preset)
                }
                if controls.currentSelection == .custom {
                    help("This thread uses a model outside the presets.")
                }
            }
        } else if controls.presets.isEmpty, controls.currentSelection == .custom {
            help("This thread uses a model outside the presets.")
        }
    }

    private func heading(_ title: String) -> some View {
        Text(title)
            .font(.caption.weight(.semibold))
            .tracking(0.6)
            .textCase(.uppercase)
            .foregroundStyle(palette.secondaryInk)
            .padding(.horizontal, 2)
            .padding(.bottom, 2)
            .accessibilityAddTraits(.isHeader)
    }

    private func help(_ text: String) -> some View {
        Text(text)
            .font(.footnote)
            .foregroundStyle(palette.secondaryInk)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    // MARK: - Rows

    private func commandRow(_ command: CommandInfo) -> some View {
        let refusal = controls.refusal(for: command)
        let sending = controls.pendingCommand == command.name
        let enabled = refusal == nil
        return Button {
            act(command)
        } label: {
            HStack(alignment: .center, spacing: 12) {
                symbolDisc(Self.symbol(for: command.name))
                VStack(alignment: .leading, spacing: 3) {
                    commandTitle(command)
                    Text(subtitle(for: command))
                        .font(.caption)
                        .foregroundStyle(palette.secondaryInk)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                if sending {
                    progressLabel("Sending…")
                }
            }
            .padding(.vertical, 10)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .opacity(enabled ? 1 : 0.55)
        .accessibilityLabel(commandLabel(command))
        .accessibilityValue(sending ? "Sending" : "")
        .accessibilityHint(enabled ? command.usage : (refusal?.message ?? ""))
    }

    private func presetRow(_ preset: PresetInfo) -> some View {
        let current = controls.currentSelection == .preset(preset.name)
        let pending = controls.pendingSwitch?.preset == preset.name
        let enabled = controls.canSelectPreset
        let dimmed = !enabled && !pending && !current
        return Button {
            Haptics.light()
            controls.select(preset)
        } label: {
            HStack(alignment: .center, spacing: 12) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(controls.presetLabel(preset.name))
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(palette.ink)
                        .multilineTextAlignment(.leading)
                    Text(detail(preset))
                        .font(.caption)
                        .foregroundStyle(palette.secondaryInk)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                if pending {
                    progressLabel("Switching…")
                } else if current {
                    Image(systemName: "checkmark")
                        .font(.body.weight(.semibold))
                        .foregroundStyle(palette.accent)
                        .accessibilityHidden(true)
                }
            }
            .padding(.vertical, 10)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .opacity(dimmed ? 0.55 : 1)
        .accessibilityLabel(presetAccessibilityLabel(preset))
        .accessibilityValue(pending ? "Switching" : current ? "Current" : "")
        .accessibilityHint("Switches this thread's model")
    }

    private func commandTitle(_ command: CommandInfo) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Text("/" + command.name)
                .font(.system(.subheadline, design: .monospaced, weight: .semibold))
                .foregroundStyle(palette.ink)
            if let args = command.args, !args.isEmpty {
                Text(args)
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(palette.secondaryInk)
            }
        }
    }

    private func symbolDisc(_ symbol: String) -> some View {
        Image(systemName: symbol)
            .font(.system(size: 15, weight: .medium))
            .foregroundStyle(palette.accent)
            .frame(width: 38, height: 38)
            .background(
                Circle().fill(palette.accent.opacity(0.12))
            )
            .accessibilityHidden(true)
    }

    private func progressLabel(_ text: String) -> some View {
        HStack(spacing: 6) {
            ProgressView()
                .controlSize(.mini)
                .accessibilityHidden(true)
            Text(text)
                .font(.caption2.weight(.medium))
                .foregroundStyle(palette.secondaryInk)
        }
    }

    private func receiptBand(_ receipt: OwnerControls.Receipt) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: Self.symbol(for: receipt.tone))
                .font(.caption.weight(.semibold))
                .foregroundStyle(tint(for: receipt.tone))
                .accessibilityHidden(true)
            Text(receipt.text)
                .font(.caption)
                .foregroundStyle(palette.ink)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(palette.card)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .stroke(palette.border, lineWidth: 0.5)
        )
        .accessibilityElement(children: .combine)
    }

    // MARK: - Actions

    private func act(_ command: CommandInfo) {
        if command.name == "model", !controls.presets.isEmpty {
            query = ""
            controls.showingModels = true
            return
        }
        switch controls.run(command) {
        case .needsArguments(let fill):
            onFillComposer(fill)
            dismiss()
        case .sent:
            Haptics.light()
        case .confirming, .refused:
            // The dialog asks first; a refusal is already in the receipt band.
            break
        }
    }

    private var confirmationBinding: Binding<Bool> {
        Binding(
            get: { controls.confirmation != nil },
            set: { presented in
                if !presented { controls.cancelConfirmation() }
            }
        )
    }

    // MARK: - Filtering

    private var trimmedQuery: String {
        query.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var filteredCommands: [CommandInfo] {
        let needle = trimmedQuery
        guard !needle.isEmpty else { return controls.commands }
        return controls.commands.filter { command in
            matches(needle, ["/" + command.name, command.name, command.summary, command.usage,
                             command.args ?? ""])
        }
    }

    private var filteredPresets: [PresetInfo] {
        let needle = trimmedQuery
        guard !needle.isEmpty else { return controls.presets }
        return controls.presets.filter { preset in
            matches(needle, [controls.presetLabel(preset.name), preset.name, preset.model,
                             preset.thinking ?? ""])
        }
    }

    private func matches(_ needle: String, _ candidates: [String]) -> Bool {
        candidates.contains { $0.localizedCaseInsensitiveContains(needle) }
    }

    // MARK: - Copy

    private var statusMessage: String? {
        if let problem = controls.threadProblem { return problem.message }
        if controls.commands.isEmpty, controls.presets.isEmpty {
            return "This gateway has not advertised any commands."
        }
        if controls.showingModels {
            return filteredPresets.isEmpty ? "No matching models." : nil
        }
        if filteredCommands.isEmpty, !trimmedQuery.isEmpty {
            return "No commands match “\(trimmedQuery)”."
        }
        return nil
    }

    private func subtitle(for command: CommandInfo) -> String {
        guard let refusal = controls.refusal(for: command), refusal.isRowSpecific else {
            return command.summary
        }
        return refusal.message
    }

    private func commandLabel(_ command: CommandInfo) -> String {
        "/" + command.name + (command.args.map { " \($0)" } ?? "") + ". " + command.summary
    }

    private func presetAccessibilityLabel(_ preset: PresetInfo) -> String {
        var parts = [controls.presetLabel(preset.name), preset.model]
        if let thinking = preset.thinking, !thinking.isEmpty {
            parts.append("thinking \(thinking)")
        }
        return parts.joined(separator: ", ")
    }

    private func detail(_ preset: PresetInfo) -> String {
        guard let thinking = preset.thinking, !thinking.isEmpty else { return preset.model }
        return "\(preset.model) · thinking \(thinking)"
    }

    private func tint(for tone: OwnerControls.Receipt.Tone) -> Color {
        switch tone {
        case .done: return palette.accent
        case .refused: return palette.destructive
        case .unknown: return palette.amber
        }
    }

    /// Quiet, recognizable symbols per advertised command; anything unlisted gets a
    /// neutral terminal mark rather than a guessed identity.
    private static func symbol(for command: String) -> String {
        switch command {
        case "new": return "plus.circle"
        case "status": return "waveform.path.ecg"
        case "abort", "stop": return "stop.circle"
        case "restart": return "arrow.triangle.2.circlepath"
        case "model": return "slider.horizontal.3"
        case "digest": return "doc.text.magnifyingglass"
        case "mcp": return "server.rack"
        case "help": return "questionmark.circle"
        default: return "terminal"
        }
    }

    private static func symbol(for tone: OwnerControls.Receipt.Tone) -> String {
        switch tone {
        case .done: return "checkmark.circle"
        case .refused: return "exclamationmark.circle"
        case .unknown: return "questionmark.circle"
        }
    }
}
