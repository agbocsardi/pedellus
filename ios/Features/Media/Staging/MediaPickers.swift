import CoreTransferable
import Foundation
import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

private struct PhotoTransfer: Transferable {
    let data: Data
    let type: UTType?

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .image) { file in
            let handle = try FileHandle(forReadingFrom: file.file)
            defer { try? handle.close() }
            let limit = MediaLimits.standard.uploadBytes
            let data = try handle.read(upToCount: limit + 1) ?? Data()
            return PhotoTransfer(data: data, type: UTType(filenameExtension: file.file.pathExtension))
        }
    }
}

/// Turns the platform's picker results into `PickedMedia` bytes while the source is
/// still reachable. Every helper enforces the upload bound before anything is staged.
///
/// These are the pieces the app's composer buttons call; the app owns the picker
/// presentation (`photosPicker`, `.fileImporter`, a clipboard button).
@MainActor
public enum MediaPickers {
    private static let modelSupportedImageTypes: Set<String> = [
        "image/jpeg", "image/png", "image/webp", "image/gif",
    ]

    /// Transcode iOS-native photo formats (such as HEIC/HEIF) to JPEG before staging so
    /// downstream model providers and previews receive a universally supported format.
    private static func normalizePickedImage(
        data: Data,
        mimeType: String,
        stem: String,
        limit: Int
    ) -> PickedMedia? {
        let lower = mimeType.lowercased()
        guard !modelSupportedImageTypes.contains(lower),
              let image = UIImage(data: data),
              let jpeg = image.jpegData(compressionQuality: 0.9),
              !jpeg.isEmpty,
              jpeg.count <= limit
        else { return nil }
        return PickedMedia(name: "\(stem).jpg", mimeType: "image/jpeg", data: jpeg)
    }

    /// Load one `PhotosPickerItem` result. Never requests library permission itself: the
    /// system picker hands over only what the owner chose.
    public static func photo(
        _ item: PhotosPickerItem,
        limits: MediaLimits = .standard
    ) async throws -> PickedMedia {
        let transfer: PhotoTransfer?
        do {
            transfer = try await item.loadTransferable(type: PhotoTransfer.self)
        } catch {
            throw MediaError.unreadableData
        }
        guard let transfer, !transfer.data.isEmpty else { throw MediaError.unreadableData }
        let data = transfer.data
        let limit = min(limits.uploadBytes, MediaLimits.standard.uploadBytes)
        guard data.count <= limit else { throw MediaError.fileTooLarge(limit: limit) }
        let type = transfer.type ?? item.supportedContentTypes.first
        let mimeType = type?.preferredMIMEType ?? "application/octet-stream"
        if let normalized = normalizePickedImage(data: data, mimeType: mimeType, stem: "Photo", limit: limit) {
            return normalized
        }
        let ext = type?.preferredFilenameExtension ?? MediaName.fileExtension(for: mimeType)
        let name = "Photo.\(ext)"
        return PickedMedia(name: name, mimeType: mimeType, data: data)
    }

    /// Load up to `maxAttachments` photo picks, keeping per-item failures so the app can
    /// show one honest line per refused file instead of dropping the batch.
    public static func photos(
        _ items: [PhotosPickerItem],
        limits: MediaLimits = .standard
    ) async -> [Result<PickedMedia, MediaError>] {
        var results: [Result<PickedMedia, MediaError>] = []
        for item in items.prefix(limits.maxAttachments) {
            do {
                results.append(.success(try await photo(item, limits: limits)))
            } catch let error as MediaError {
                results.append(.failure(error))
            } catch {
                results.append(.failure(.unreadableData))
            }
        }
        return results
    }

    /// Copy one `.fileImporter` result inside its security scope. Nothing keeps the
    /// picker's URL after this returns, so no access scope outlives the read.
    public static func importedFile(
        at url: URL,
        limits: MediaLimits = .standard
    ) throws -> PickedMedia {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }

        let values = try? url.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey, .isDirectoryKey])
        if values?.isDirectory == true { throw MediaError.unreadableData }
        if let size = values?.fileSize, size > limits.uploadBytes {
            throw MediaError.fileTooLarge(limit: limits.uploadBytes)
        }

        var readData: Data?
        var coordinationError: NSError?
        var readError: Error?
        NSFileCoordinator().coordinate(readingItemAt: url, options: [], error: &coordinationError) { readURL in
            do {
                readData = try Data(contentsOf: readURL, options: [])
            } catch {
                readError = error
            }
        }
        if coordinationError != nil || readError != nil { throw MediaError.unreadableData }
        guard let data = readData, !data.isEmpty else { throw MediaError.unreadableData }
        guard data.count <= limits.uploadBytes else { throw MediaError.fileTooLarge(limit: limits.uploadBytes) }

        let name = url.lastPathComponent.isEmpty ? "File" : url.lastPathComponent
        let mimeType = MediaName.mimeType(forName: name)
        return PickedMedia(name: name, mimeType: mimeType, data: data)
    }

    /// The clipboard's image, if it has one. Reading the pasteboard is a user action: the
    /// app calls this from its paste button, never at load.
    public static func clipboardImage(limits: MediaLimits = .standard) throws -> PickedMedia? {
        let pasteboard = UIPasteboard.general
        guard pasteboard.hasImages else { return nil }
        let candidates: [(UTType, String)] = [
            (.png, "image/png"),
            (.jpeg, "image/jpeg"),
            (.heic, "image/heic"),
            (.gif, "image/gif"),
            (.webP, "image/webp"),
        ]
        for (type, mimeType) in candidates {
            guard let data = pasteboard.data(forPasteboardType: type.identifier), !data.isEmpty else { continue }
            guard data.count <= limits.uploadBytes else { throw MediaError.fileTooLarge(limit: limits.uploadBytes) }
            if let normalized = normalizePickedImage(data: data, mimeType: mimeType, stem: "Pasted Image", limit: limits.uploadBytes) {
                return normalized
            }
            let name = "Pasted Image.\(MediaName.fileExtension(for: mimeType))"
            return PickedMedia(name: name, mimeType: mimeType, data: data)
        }
        return nil
    }

    /// The `PhotosPicker` selection bound the app should pass (`maxSelectionCount`).
    public static func selectionLimit(_ limits: MediaLimits = .standard) -> Int {
        limits.maxAttachments
    }

    /// The `.fileImporter` content types the composer accepts: any file, because a file
    /// is delivered as bytes and the gateway decides what the agent can read.
    public static func fileImporterTypes() -> [UTType] { [.item] }
}
