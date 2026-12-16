import SwiftUI
import UIKit
import WebKit

/// Compiles the WebKit content-blocking list once; without it the CSP alone still refuses
/// network, so a failed compile degrades rather than opens the sandbox.
@MainActor
public enum ArtifactContentRules {
    private static let identifier = "PedellusArtifactSandboxV1"
    private static var cached: ArtifactRuleListBox?

    public static func compile() async -> WKContentRuleList? {
        if let cached { return cached.list }
        let box: ArtifactRuleListBox = await withCheckedContinuation { continuation in
            WKContentRuleListStore.default().compileContentRuleList(
                forIdentifier: identifier,
                encodedContentRuleList: ArtifactPolicy.contentRuleListJSON
            ) { list, _ in
                continuation.resume(returning: ArtifactRuleListBox(list: list))
            }
        }
        cached = box
        return box.list
    }
}

/// Carries the compiled list across WebKit's callback queue without claiming the
/// WebKit type is `Sendable`; the value is immutable once compiled.
final class ArtifactRuleListBox: @unchecked Sendable {
    let list: WKContentRuleList?

    init(list: WKContentRuleList?) {
        self.list = list
    }
}

/// The only WebView this module creates: a non-persistent store, no script message
/// handlers, inline scripts allowed, and every navigation/subresource/download decided
/// by `ArtifactPolicy`. The HTML arrives as a string, never as an authenticated URL.
@MainActor
public struct ArtifactWebView: UIViewRepresentable {
    public let html: String
    public let ruleList: WKContentRuleList?
    public let backgroundColor: UIColor

    public init(html: String, ruleList: WKContentRuleList?, backgroundColor: UIColor) {
        self.html = html
        self.ruleList = ruleList
        self.backgroundColor = backgroundColor
    }

    public func makeCoordinator() -> Coordinator { Coordinator() }

    public func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.dataDetectorTypes = []
        configuration.defaultWebpagePreferences.allowsContentJavaScript = true
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        if let ruleList {
            configuration.userContentController.add(ruleList)
        }
        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator
        webView.isOpaque = false
        webView.backgroundColor = backgroundColor
        webView.scrollView.backgroundColor = backgroundColor
        webView.allowsBackForwardNavigationGestures = false
        webView.allowsLinkPreview = false
        webView.isInspectable = false
        context.coordinator.loadedHTML = html
        webView.loadHTMLString(html, baseURL: nil)
        return webView
    }

    public func updateUIView(_ webView: WKWebView, context: Context) {
        guard context.coordinator.loadedHTML != html else { return }
        context.coordinator.loadedHTML = html
        webView.loadHTMLString(html, baseURL: nil)
    }

    @MainActor
    public final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate {
        var loadedHTML: String?

        public func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction,
            decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void
        ) {
            let allowed = ArtifactPolicy.allowsNavigation(
                to: navigationAction.request.url,
                targetIsMainFrame: navigationAction.targetFrame?.isMainFrame ?? false
            )
            decisionHandler(allowed ? .allow : .cancel)
        }

        public func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationResponse: WKNavigationResponse,
            decisionHandler: @escaping @MainActor @Sendable (WKNavigationResponsePolicy) -> Void
        ) {
            let allowed = ArtifactPolicy.allowsResponse(
                url: navigationResponse.response.url,
                isForMainFrame: navigationResponse.isForMainFrame,
                canShowMIMEType: navigationResponse.canShowMIMEType
            )
            decisionHandler(allowed ? .allow : .cancel)
        }

        public func webView(
            _ webView: WKWebView,
            didReceiveServerRedirectForProvisionalNavigation navigation: WKNavigation!
        ) {
            webView.stopLoading()
        }

        public func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
            download.cancel { _ in }
        }

        public func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
            download.cancel { _ in }
        }

        // MARK: WKUIDelegate — no popups, dialogs, prompts or file pickers

        public func webView(
            _ webView: WKWebView,
            createWebViewWith configuration: WKWebViewConfiguration,
            for navigationAction: WKNavigationAction,
            windowFeatures: WKWindowFeatures
        ) -> WKWebView? {
            nil
        }

        public func webView(
            _ webView: WKWebView,
            runJavaScriptAlertPanelWithMessage message: String,
            initiatedByFrame frame: WKFrameInfo,
            completionHandler: @escaping @MainActor @Sendable () -> Void
        ) {
            completionHandler()
        }

        public func webView(
            _ webView: WKWebView,
            runJavaScriptConfirmPanelWithMessage message: String,
            initiatedByFrame frame: WKFrameInfo,
            completionHandler: @escaping @MainActor @Sendable (Bool) -> Void
        ) {
            completionHandler(false)
        }

        public func webView(
            _ webView: WKWebView,
            runJavaScriptTextInputPanelWithPrompt prompt: String,
            defaultText: String?,
            initiatedByFrame frame: WKFrameInfo,
            completionHandler: @escaping @MainActor @Sendable (String?) -> Void
        ) {
            completionHandler(nil)
        }

        public func webView(
            _ webView: WKWebView,
            runOpenPanelWith parameters: WKOpenPanelParameters,
            initiatedByFrame frame: WKFrameInfo,
            completionHandler: @escaping @MainActor @Sendable ([URL]?) -> Void
        ) {
            completionHandler(nil)
        }
    }
}
