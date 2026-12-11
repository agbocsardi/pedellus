import SwiftUI

struct ThreadsSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @FocusState private var searchFocused: Bool

    var body: some View {
        @Bindable var model = model

        VStack(alignment: .leading, spacing: 14) {
            Text("Threads")
                .font(Typography.sheetTitle)
                .foregroundStyle(palette.ink)

            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass")
                    .foregroundStyle(palette.secondaryInk)
                TextField("Search threads", text: $model.searchQuery)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .focused($searchFocused)
                    .submitLabel(.done)
                    .onSubmit { searchFocused = false }
                if !model.searchQuery.isEmpty {
                    Button {
                        model.searchQuery = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .foregroundStyle(palette.secondaryInk)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Clear thread search")
                }
            }
            .font(.subheadline)
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .background(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(palette.muted)
            )

            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    let threads = model.visibleThreads
                    ForEach(Array(threads.enumerated()), id: \.element.id) { index, thread in
                        Button {
                            model.selectThread(thread.id)
                            Haptics.light()
                            dismiss()
                        } label: {
                            threadRow(thread)
                        }
                        .buttonStyle(.plain)

                        if index < threads.count - 1 {
                            Rectangle()
                                .fill(palette.border.opacity(0.6))
                                .frame(height: 0.5)
                        }
                    }

                    if threads.isEmpty {
                        Text("No matching threads.")
                            .font(.footnote)
                            .foregroundStyle(palette.secondaryInk)
                            .frame(maxWidth: .infinity, alignment: .center)
                            .padding(.vertical, 24)
                    }
                }
            }
        }
        .scrollDismissesKeyboard(.interactively)
        .padding(.horizontal, 20)
        .padding(.top, 18)
        .padding(.bottom, 12)
        .background(palette.background)
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationBackground(palette.background)
        .onDisappear { model.searchQuery = "" }
    }

    private func threadRow(_ thread: CompanionThread) -> some View {
        let selected = thread.id == model.selectedThreadID
        return HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(thread.isMain ? "Main" : thread.title)
                        .font(.body.weight(selected ? .semibold : .regular))
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)

                    if thread.isMain {
                        Image(systemName: "pin.fill")
                            .font(.caption2)
                            .foregroundStyle(palette.secondaryInk)
                            .accessibilityLabel("Pinned")
                    }
                }

                if !thread.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    Text("Draft · \(thread.draft)")
                        .font(.caption2)
                        .foregroundStyle(palette.secondaryInk)
                        .lineLimit(1)
                }
            }

            Spacer(minLength: 8)

            if selected {
                Image(systemName: "checkmark")
                    .font(.body.weight(.semibold))
                    .foregroundStyle(palette.accent)
                    .accessibilityLabel("Selected")
            }
        }
        .padding(.vertical, 12)
        .contentShape(Rectangle())
    }
}
