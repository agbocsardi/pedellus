import SwiftUI
import WebKit

/// Renders one SVG sprite inside a WebKit instance that cannot do anything else:
/// no JavaScript, no native message bridge, no persistent data store, no cookies,
/// no network (a strict CSP), no navigation away from the injected document, no
/// user interaction and no credential injection of any kind.
struct AvatarSVGView: UIViewRepresentable {
    let svg: Data
    let onFailure: (() -> Void)?
    let onPaint: ((Bool) -> Void)?

    /// `onPaint` reports both ends of a load: `false` when this instance starts a
    /// fresh document (the web view is blank again until it paints), `true` once
    /// that document has committed a composite. A caller can therefore keep its own
    /// placeholder up instead of showing the transparent first paint.
    init(svg: Data, onFailure: (() -> Void)? = nil, onPaint: ((Bool) -> Void)? = nil) {
        self.svg = svg
        self.onFailure = onFailure
        self.onPaint = onPaint
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(svg: svg, onFailure: onFailure, onPaint: onPaint)
    }

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        // The supported switch: content JavaScript is off for every navigation.
        configuration.defaultWebpagePreferences.allowsContentJavaScript = false
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        configuration.suppressesIncrementalRendering = true
        // Empty controller on purpose: the page gets no message handler at all.
        configuration.userContentController = WKUserContentController()

        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = context.coordinator
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.isUserInteractionEnabled = false
        webView.allowsLinkPreview = false
        webView.scrollView.isScrollEnabled = false
        webView.scrollView.bounces = false
        webView.scrollView.backgroundColor = .clear
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        // Decorative: the caller already carries the avatar's meaning.
        webView.isAccessibilityElement = false
        webView.accessibilityElementsHidden = true
        webView.scrollView.isAccessibilityElement = false
        webView.scrollView.accessibilityElementsHidden = true
        if #available(iOS 16.4, *) { webView.isInspectable = false }

        context.coordinator.loadStarted()
        load(into: webView)
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        guard context.coordinator.loadedSVG != svg else { return }
        context.coordinator.loadedSVG = svg
        context.coordinator.didReportFailure = false
        context.coordinator.loadStarted()
        load(into: webView)
    }

    static func dismantleUIView(_ webView: WKWebView, coordinator: Coordinator) {
        webView.stopLoading()
        webView.navigationDelegate = nil
        webView.configuration.websiteDataStore.removeData(
            ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(),
            modifiedSince: .distantPast
        ) {}
    }

    private func load(into webView: WKWebView) {
        webView.loadHTMLString(AvatarSVGDocument.html(for: svg), baseURL: nil)
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate {
        var loadedSVG: Data?
        var didReportFailure = false
        private var didConfirmPaint = false
        private let onFailure: (() -> Void)?
        private let onPaint: ((Bool) -> Void)?

        init(svg: Data, onFailure: (() -> Void)?, onPaint: ((Bool) -> Void)?) {
            self.loadedSVG = svg
            self.onFailure = onFailure
            self.onPaint = onPaint
        }

        /// Announced off the current view update, because the caller stores it in
        /// view state. It is scheduled before any `didFinish` of this load, so a
        /// placeholder reappears before the new, still blank frame could be seen.
        func loadStarted() {
            didConfirmPaint = false
            let paint = onPaint
            Task { @MainActor in paint?(false) }
        }

        /// Only the injected document may load. `baseURL: nil` means there is no
        /// relative target, and the CSP blocks subresources, so any other URL here
        /// is an escape attempt and is cancelled.
        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction
        ) async -> WKNavigationActionPolicy {
            guard let url = navigationAction.request.url else { return .allow }
            return url.scheme?.lowercased() == "about" ? .allow : .cancel
        }

        /// Navigation completion alone does not ensure that WebKit has composited the SVG.
        /// Request a small after-updates render and leave the robot up on failure.
        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            guard !didConfirmPaint else { return }
            let source = loadedSVG
            let configuration = WKSnapshotConfiguration()
            configuration.afterScreenUpdates = true
            configuration.snapshotWidth = 32
            webView.takeSnapshot(with: configuration) { [weak self, weak webView] image, _ in
                guard let self, let webView, webView.navigationDelegate === self,
                      self.loadedSVG == source, !self.didReportFailure else { return }
                guard let rendered = image?.cgImage, Self.hasPixels(rendered) else {
                    self.reportFailure()
                    return
                }
                self.didConfirmPaint = true
                self.onPaint?(true)
            }
        }

        private static func hasPixels(_ image: CGImage) -> Bool {
            guard let context = CGContext(data: nil, width: 32, height: 32, bitsPerComponent: 8,
                                          bytesPerRow: 128, space: CGColorSpaceCreateDeviceRGB(),
                                          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return false }
            context.draw(image, in: CGRect(x: 0, y: 0, width: 32, height: 32))
            guard let bytes = context.data else { return false }
            let pixels = UnsafeRawBufferPointer(start: bytes, count: 4096)
            return stride(from: 3, to: pixels.count, by: 4).contains { pixels[$0] != 0 }
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            reportFailure()
        }

        func webView(
            _ webView: WKWebView,
            didFailProvisionalNavigation navigation: WKNavigation!,
            withError error: Error
        ) {
            reportFailure()
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            reportFailure()
        }

        private func reportFailure() {
            guard !didReportFailure else { return }
            didReportFailure = true
            onFailure?()
        }
    }
}

/// The wrapper document. Everything external is unrepresentable: no base URL, a
/// `default-src 'none'` CSP, transparent fixed-size body and inert pointer events.
enum AvatarSVGDocument {
    static func html(for svg: Data) -> String {
        let markup = stripProlog(String(data: svg, encoding: .utf8) ?? "")
        return """
        <!DOCTYPE html><html><head><meta charset="utf-8">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">
        <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
        <style>
        html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: transparent; overflow: hidden; }
        body { display: flex; align-items: center; justify-content: center;
               -webkit-user-select: none; user-select: none; -webkit-touch-callout: none; pointer-events: none; }
        svg, img { width: 100%; height: 100%; display: block; pointer-events: none; }
        svg { overflow: visible; }
        </style></head><body>\(markup)</body></html>
        """
    }

    /// An XML prolog or doctype inside an HTML body is an invalid token; drop it.
    private static func stripProlog(_ markup: String) -> String {
        var text = Substring(markup.drop(while: { $0.isWhitespace }))
        while true {
            let isXML = text.hasPrefix("<?xml")
            let isDoctype = text.lowercased().hasPrefix("<!doctype")
            guard isXML || isDoctype, let end = text.firstIndex(of: ">") else { return String(text) }
            text = text[text.index(after: end)...].drop(while: { $0.isWhitespace })
        }
    }
}
