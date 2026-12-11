import Photos
import SwiftUI
import UIKit

/// The system share sheet, always fed a downloaded local file — never a gateway URL and
/// never an authenticated request.
@MainActor
public struct MediaShareSheet: UIViewControllerRepresentable {
    public let items: [Any]

    public init(fileURL: URL) {
        self.items = [fileURL]
    }

    public init(items: [Any]) {
        self.items = items
    }

    public func makeUIViewController(context: Context) -> UIActivityViewController {
        let controller = UIActivityViewController(activityItems: items, applicationActivities: nil)
        if let popover = controller.popoverPresentationController {
            popover.sourceView = controller.view
            popover.sourceRect = CGRect(x: 0, y: 0, width: 1, height: 1)
            popover.permittedArrowDirections = []
        }
        return controller
    }

    public func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}

/// Adds a downloaded image to the owner's photo library. The permission prompt happens
/// only when the owner taps Save (`NSPhotoLibraryAddUsageDescription` is required).
public enum MediaImageSaver {
    public static func saveToPhotoLibrary(fileAt url: URL) async throws {
        let status = await withCheckedContinuation { (continuation: CheckedContinuation<PHAuthorizationStatus, Never>) in
            PHPhotoLibrary.requestAuthorization(for: .addOnly) { status in
                continuation.resume(returning: status)
            }
        }
        guard status == .authorized || status == .limited else {
            throw MediaError.photoLibraryDenied
        }
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            PHPhotoLibrary.shared().performChanges {
                let request = PHAssetCreationRequest.forAsset()
                request.addResource(with: .photo, fileURL: url, options: nil)
            } completionHandler: { success, _ in
                if success {
                    continuation.resume()
                } else {
                    continuation.resume(throwing: MediaError.photoLibraryFailed)
                }
            }
        }
    }
}

/// Full-screen image: pinch and double-tap zoom, Share and Save. Close is native chrome
/// drawn above the image, so it is always reachable.
@MainActor
public struct MediaImageViewer: View {
    public let file: MediaFileInfo
    public let images: MediaImageLoader
    public let fetcher: MediaFileFetcher

    @Environment(\.dismiss) private var dismiss
    @State private var image: UIImage?
    @State private var error: MediaError?
    @State private var shareURL: URL?
    @State private var showShare = false
    @State private var preparingShare = false
    @State private var saving = false
    @State private var note: String?

    public init(file: MediaFileInfo, images: MediaImageLoader, fetcher: MediaFileFetcher) {
        self.file = file
        self.images = images
        self.fetcher = fetcher
    }

    public var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            content
            VStack(spacing: 0) {
                header
                Spacer(minLength: 0)
                if let note {
                    Text(note)
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 8)
                        .background(.black.opacity(0.65), in: Capsule())
                        .padding(.bottom, 24)
                        .transition(.opacity)
                }
            }
        }
        .task { await loadImages() }
        .sheet(isPresented: $showShare) {
            if let shareURL {
                MediaShareSheet(fileURL: shareURL)
            }
        }
    }

    private var header: some View {
        HStack(spacing: 10) {
            chromeButton("xmark", label: "Close") { dismiss() }
            Text(file.displayName)
                .font(.headline)
                .foregroundStyle(.white)
                .lineLimit(1)
                .truncationMode(.middle)
            Spacer(minLength: 8)
            if preparingShare || saving {
                ProgressView().tint(.white)
            }
            chromeButton("square.and.arrow.up", label: "Share") { prepareShare() }
                .disabled(preparingShare || saving)
            chromeButton("square.and.arrow.down", label: "Save to Photos") { saveToPhotos() }
                .disabled(preparingShare || saving)
        }
        .padding(.horizontal, 12)
        .padding(.top, 8)
        .padding(.bottom, 6)
        .background(.black.opacity(0.35))
    }

    private func chromeButton(_ symbol: String, label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: 17, weight: .semibold))
                .foregroundStyle(.white)
                .frame(width: 44, height: 44)
                .background(.white.opacity(0.14), in: Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }

    @ViewBuilder
    private var content: some View {
        if let image {
            MediaZoomableImage(image: image)
                .accessibilityLabel(file.displayName)
        } else if let error {
            VStack(spacing: 12) {
                Image(systemName: "exclamationmark.triangle")
                    .font(.system(size: 28, weight: .semibold))
                Text(error.ownerMessage(name: file.displayName))
                    .font(.callout)
                    .multilineTextAlignment(.center)
                Button("Try again") { retry() }
                    .buttonStyle(.bordered)
            }
            .foregroundStyle(.white)
            .padding(32)
        } else {
            ProgressView().tint(.white)
        }
    }

    private func retry() {
        error = nil
        Task { await loadImages() }
    }

    private func loadImages() async {
        guard image == nil, error == nil else { return }
        do {
            // Show the gateway's small copy first when there is one, then sharpen.
            if file.preview != nil, let preview = try? await images.image(file, variant: .preview) {
                image = preview
            }
            image = try await images.image(file, variant: .original)
        } catch let mediaError as MediaError {
            error = mediaError
        } catch {
            self.error = .unreadableData
        }
    }

    private func prepareShare() {
        preparingShare = true
        note = nil
        Task {
            defer { preparingShare = false }
            do {
                let downloaded = try await fetcher.download(
                    file.id, name: file.name, mimeType: file.mimeType
                )
                shareURL = downloaded.url
                showShare = true
            } catch let mediaError as MediaError {
                note = mediaError.ownerMessage(name: file.displayName)
            } catch {
                note = MediaError.shareUnavailable.ownerMessage()
            }
        }
    }

    private func saveToPhotos() {
        saving = true
        note = nil
        Task {
            defer { saving = false }
            do {
                let downloaded = try await fetcher.download(
                    file.id, name: file.name, mimeType: file.mimeType
                )
                try await MediaImageSaver.saveToPhotoLibrary(fileAt: downloaded.url)
                note = "Saved to Photos"
            } catch let mediaError as MediaError {
                note = mediaError.ownerMessage(name: file.displayName)
            } catch {
                note = MediaError.photoLibraryFailed.ownerMessage()
            }
        }
    }
}

/// Pinch/double-tap zoom over a fitted image, backed by `UIScrollView` so pan and zoom
/// physics are the platform's.
@MainActor
struct MediaZoomableImage: UIViewRepresentable {
    let image: UIImage

    func makeCoordinator() -> Coordinator { Coordinator(image: image) }

    func makeUIView(context: Context) -> UIScrollView {
        let scrollView = UIScrollView()
        scrollView.delegate = context.coordinator
        scrollView.minimumZoomScale = 1
        scrollView.maximumZoomScale = 4
        scrollView.bouncesZoom = true
        scrollView.showsVerticalScrollIndicator = false
        scrollView.showsHorizontalScrollIndicator = false
        scrollView.backgroundColor = .clear
        scrollView.contentInsetAdjustmentBehavior = .never

        let imageView = context.coordinator.imageView
        imageView.frame = scrollView.bounds
        imageView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        scrollView.addSubview(imageView)

        let doubleTap = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.doubleTapped(_:)))
        doubleTap.numberOfTapsRequired = 2
        scrollView.addGestureRecognizer(doubleTap)
        return scrollView
    }

    func updateUIView(_ scrollView: UIScrollView, context: Context) {
        if context.coordinator.imageView.image !== image {
            context.coordinator.imageView.image = image
            scrollView.setZoomScale(scrollView.minimumZoomScale, animated: false)
        }
    }

    final class Coordinator: NSObject, UIScrollViewDelegate {
        let imageView: UIImageView

        init(image: UIImage) {
            imageView = UIImageView(image: image)
            imageView.contentMode = .scaleAspectFit
            imageView.backgroundColor = .clear
            imageView.isUserInteractionEnabled = true
            super.init()
        }

        func viewForZooming(in scrollView: UIScrollView) -> UIView? { imageView }

        func scrollViewDidZoom(_ scrollView: UIScrollView) {
            let offsetX = max((scrollView.bounds.width - scrollView.contentSize.width) * 0.5, 0)
            let offsetY = max((scrollView.bounds.height - scrollView.contentSize.height) * 0.5, 0)
            imageView.center = CGPoint(
                x: scrollView.contentSize.width * 0.5 + offsetX,
                y: scrollView.contentSize.height * 0.5 + offsetY
            )
        }

        @objc func doubleTapped(_ gesture: UITapGestureRecognizer) {
            guard let scrollView = gesture.view as? UIScrollView else { return }
            if scrollView.zoomScale > scrollView.minimumZoomScale + 0.01 {
                scrollView.setZoomScale(scrollView.minimumZoomScale, animated: true)
            } else {
                let point = gesture.location(in: imageView)
                let target: CGFloat = 2.5
                let width = scrollView.bounds.width / target
                let height = scrollView.bounds.height / target
                scrollView.zoom(
                    to: CGRect(x: point.x - width / 2, y: point.y - height / 2, width: width, height: height),
                    animated: true
                )
            }
        }
    }
}
