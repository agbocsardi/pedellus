import Foundation
import SwiftUI
import UIKit

/// A fenced code block: language label, copy, a wrap toggle and horizontal
/// scrolling for the default unwrapped presentation.
struct MarkdownCodeBlock: View {
    let language: String
    let code: String

    @Environment(\.palette) private var palette
    @State private var copied = false
    @State private var wrapped = false

    private var label: String {
        let trimmed = language.trimmingCharacters(in: .whitespaces)
        return trimmed.isEmpty ? "code" : trimmed.lowercased()
    }

    var body: some View {
        VStack(spacing: 0) {
            header

            Rectangle()
                .fill(palette.border)
                .frame(height: 0.5)

            content
        }
        .background(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .fill(palette.sidebar)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(palette.border, lineWidth: 0.5)
        )
        .accessibilityElement(children: .contain)
    }

    private var header: some View {
        HStack(spacing: 4) {
            Text(verbatim: label)
                .font(Typography.codeCaption)
                .foregroundStyle(palette.secondaryInk)
                .lineLimit(1)
                .padding(.leading, 12)
                .accessibilityLabel("Code, \(label)")

            Spacer(minLength: 8)

            Button {
                wrapped.toggle()
            } label: {
                Image(systemName: wrapped ? "text.alignleft" : "arrow.left.and.right")
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(palette.secondaryInk)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(wrapped ? "Show long lines unwrapped" : "Wrap long lines")
            .accessibilityValue(wrapped ? "On" : "Off")

            Button(action: copy) {
                Label(copied ? "Copied" : "Copy", systemImage: copied ? "checkmark" : "doc.on.doc")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(copied ? palette.accent : palette.secondaryInk)
                    .padding(.horizontal, 8)
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(copied ? "Copied" : "Copy code")
        }
        .padding(.trailing, 4)
        .padding(.vertical, 2)
    }

    private var codeText: Text {
        Text(verbatim: code)
            .font(Typography.code)
            .foregroundColor(palette.ink)
    }

    @ViewBuilder
    private var content: some View {
        if wrapped {
            codeText
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(12)
        } else {
            ScrollView(.horizontal, showsIndicators: false) {
                codeText
                    .textSelection(.enabled)
                    .fixedSize(horizontal: true, vertical: true)
                    .padding(12)
            }
            .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
        }
    }

    private func copy() {
        UIPasteboard.general.string = code
        copied = true
        Task {
            try? await Task.sleep(for: .seconds(2))
            copied = false
        }
    }
}
