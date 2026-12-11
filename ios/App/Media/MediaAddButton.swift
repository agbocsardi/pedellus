import PhotosUI
import SwiftUI
import UIKit

/// The composer's add control: photo library, a file, a pasted image, or a voice note.
///
/// While a note is being recorded in this thread the control becomes that note's row —
/// cancel, clock, real input level, keep — so a recording never needs a second surface in
/// the composer. The microphone prompt happens on the tap that starts it, never at load.
struct MediaAddButton: View {
    let composer: MediaComposer
    let thread: String

    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var showPhotos = false
    @State private var showFiles = false
    @State private var photoSelection: [PhotosPickerItem] = []
    @State private var canPasteImage = false
    @State private var canRecord = false

    var body: some View {
        Group {
            if let recording = composer.recording, recording.thread == thread {
                recordingRow(recording)
            } else {
                addControl
            }
        }
        .photosPicker(
            isPresented: $showPhotos,
            selection: $photoSelection,
            maxSelectionCount: MediaPickers.selectionLimit(),
            matching: .images,
            preferredItemEncoding: .current
        )
        .fileImporter(
            isPresented: $showFiles,
            allowedContentTypes: MediaPickers.fileImporterTypes(),
            allowsMultipleSelection: true
        ) { result in
            // A cancelled picker is the common failure and needs no line; a file this
            // module cannot read comes back per file from `addFiles`.
            guard case .success(let urls) = result else { return }
            Task { await composer.addFiles(at: urls, thread: thread) }
        }
        .onChange(of: photoSelection) { _, items in
            guard !items.isEmpty else { return }
            photoSelection = []
            Task { await composer.addPhotos(items, thread: thread) }
        }
        .onAppear {
            canPasteImage = UIPasteboard.general.hasImages
            canRecord = VoiceNoteRecorder.microphoneAvailable()
        }
    }

    // MARK: Idle control

    private var addControl: some View {
        HStack(spacing: 0) {
            Menu {
                Button {
                    showPhotos = true
                } label: {
                    Label("Photo Library", systemImage: "photo.on.rectangle")
                }
                Button {
                    showFiles = true
                } label: {
                    Label("Choose File", systemImage: "folder")
                }
                Button {
                    Task { await composer.addPastedImage(thread: thread) }
                } label: {
                    Label("Paste Image", systemImage: "doc.on.clipboard")
                }
                .disabled(!canPasteImage)
                if canRecord {
                    Button {
                        Task { await composer.startRecording(thread: thread) }
                    } label: {
                        Label("Record Voice Note", systemImage: "mic")
                    }
                }
            } label: {
                controlGlyph("plus")
            }
            .accessibilityLabel("Add attachment")
            .accessibilityHint("Photo, file, pasted image or a voice note")

            if canRecord {
                Button {
                    Task { await composer.startRecording(thread: thread) }
                } label: {
                    controlGlyph("mic")
                }
                .accessibilityLabel("Record a voice note")
            }
        }
    }

    private func controlGlyph(_ symbol: String) -> some View {
        Image(systemName: symbol)
            .font(.system(size: 16, weight: .semibold))
            .foregroundStyle(palette.secondaryInk)
            .frame(width: 36, height: 36)
            .background(Circle().fill(palette.muted))
            .frame(width: 44, height: 44)
            .contentShape(Rectangle())
    }

    // MARK: Recording row

    private func recordingRow(_ recording: MediaRecording) -> some View {
        let ready = recording.phase == .recording
        return HStack(spacing: 2) {
            Button {
                composer.cancelRecording()
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(palette.ink)
                    .frame(width: 30, height: 30)
                    .background(Circle().fill(palette.muted))
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Cancel recording")

            HStack(spacing: 6) {
                if ready {
                    MediaRecordingDot(color: palette.destructive, reduceMotion: reduceMotion)
                } else {
                    ProgressView()
                        .controlSize(.small)
                        .tint(palette.secondaryInk)
                        .accessibilityHidden(true)
                }
                Text(recording.clock)
                    .font(.subheadline.weight(.semibold))
                    .monospacedDigit()
                    .foregroundStyle(palette.ink)
                MediaLevelMeter(
                    level: recording.level,
                    tint: palette.destructive,
                    track: palette.muted,
                    reduceMotion: reduceMotion
                )
                .frame(width: 24)
            }
            .padding(.horizontal, 4)
            .frame(minHeight: 44)
            .accessibilityElement(children: .combine)
            .accessibilityLabel("Recording")
            .accessibilityValue(recording.clock)

            Button {
                composer.stopRecordingAsPick()
            } label: {
                Image(systemName: "checkmark")
                    .font(.system(size: 15, weight: .bold))
                    .foregroundStyle(ready ? palette.accentInk : palette.secondaryInk)
                    .frame(width: 36, height: 36)
                    .background(Circle().fill(ready ? palette.accent : palette.muted))
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(!ready)
            .accessibilityLabel("Keep voice note")
            .accessibilityHint("Adds the recording to this message")
        }
        .fixedSize()
    }
}

/// The recording dot: a slow pulse, or a still dot under Reduce Motion.
private struct MediaRecordingDot: View {
    let color: Color
    let reduceMotion: Bool

    @State private var dimmed = false

    var body: some View {
        Circle()
            .fill(color)
            .frame(width: 9, height: 9)
            .opacity(dimmed ? 0.35 : 1)
            .onAppear {
                guard !reduceMotion else { return }
                withAnimation(.easeInOut(duration: 1.3).repeatForever(autoreverses: true)) {
                    dimmed = true
                }
            }
            .accessibilityHidden(true)
    }
}

/// The recorder's real input level, not an animation standing in for one.
private struct MediaLevelMeter: View {
    let level: Double
    let tint: Color
    let track: Color
    let reduceMotion: Bool

    private var fraction: CGFloat {
        CGFloat(min(1, max(0.08, level)))
    }

    var body: some View {
        Capsule()
            .fill(track)
            .frame(height: 5)
            .overlay(alignment: .leading) {
                GeometryReader { proxy in
                    Capsule()
                        .fill(tint)
                        .frame(width: proxy.size.width * fraction)
                }
            }
            .animation(reduceMotion ? nil : .linear(duration: 0.12), value: fraction)
            .accessibilityHidden(true)
    }
}
