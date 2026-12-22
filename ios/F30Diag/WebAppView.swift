import SwiftUI
import WebKit

/// Shows the screens from the shared `app` folder, which is bundled as is.
struct WebAppView: UIViewRepresentable {
    func makeCoordinator() -> EnetBridge { EnetBridge() }

    func makeUIView(context: Context) -> WKWebView {
        let bridge = context.coordinator
        let configuration = WKWebViewConfiguration()
        configuration.userContentController.addScriptMessageHandler(bridge, contentWorld: .page, name: "enet")
        configuration.userContentController.addUserScript(WKUserScript(
            source: "window.savedHost = \(EnetBridge.json(bridge.savedHost));",
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true))

        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = bridge
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.isInspectable = true
        webView.isOpaque = false // no white flash in dark mode while the page loads
        webView.backgroundColor = .systemBackground
        bridge.webView = webView

        if let page = Bundle.main.url(forResource: "index", withExtension: "html", subdirectory: "app") {
            webView.loadFileURL(page, allowingReadAccessTo: page.deletingLastPathComponent())
        } else {
            webView.loadHTMLString("<h1>The app folder is missing from the build</h1>", baseURL: nil)
        }
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {}
}
