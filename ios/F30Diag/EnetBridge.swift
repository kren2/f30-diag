import Network
import UIKit
import WebKit

/// Owns the TCP connection to the car. It only moves bytes: everything about what
/// may be sent, and what replies mean, lives in app/core and is tested there.
@MainActor
final class EnetBridge: NSObject, WKScriptMessageHandlerWithReply, WKNavigationDelegate {
    weak var webView: WKWebView?

    private var connection: NWConnection?
    private var pendingConnect: CheckedContinuation<Void, Error>?

    private struct BridgeError: LocalizedError {
        let errorDescription: String?
        init(_ message: String) { errorDescription = message }
    }

    var savedHost: String { UserDefaults.standard.string(forKey: "host") ?? "" }

    static func json(_ value: Any) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: value, options: .fragmentsAllowed),
              let text = String(data: data, encoding: .utf8) else { return "null" }
        return text
    }

    // MARK: Calls from the page

    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage) async -> (Any?, String?) {
        guard let body = message.body as? [String: Any], let action = body["action"] as? String else {
            return (nil, "Malformed request")
        }
        do {
            switch action {
            case "connect":
                try await connect(to: body["host"] as? String ?? "")
            case "send":
                guard let text = body["data"] as? String, let data = Data(base64Encoded: text) else {
                    throw BridgeError("Malformed data")
                }
                try await send(data)
            case "close":
                close()
            case "share":
                share(body["text"] as? String ?? "")
            default:
                throw BridgeError("Not available on the iPhone")
            }
            return (true, nil)
        } catch {
            return (nil, error.localizedDescription)
        }
    }

    private func emit(_ event: [String: Any]) {
        webView?.evaluateJavaScript("window.enetEvent(\(Self.json(event)))", completionHandler: nil)
    }

    // MARK: Connection

    private func connect(to host: String) async throws {
        close()
        guard IPv4Address(host) != nil else { throw BridgeError("Enter an address like 169.254.10.20") }

        let tcp = NWProtocolTCP.Options()
        tcp.noDelay = true
        let parameters = NWParameters(tls: nil, tcp: tcp)
        if host.hasPrefix("169.254.") {
            // Otherwise iOS may look for the car on Wi-Fi.
            parameters.requiredInterfaceType = .wiredEthernet
        }

        let next = NWConnection(host: NWEndpoint.Host(host), port: 6801, using: parameters)
        connection = next
        next.stateUpdateHandler = { [weak self] state in
            MainActor.assumeIsolated { self?.stateChanged(state, of: next) }
        }

        next.viabilityUpdateHandler = { [weak self] viable in
            MainActor.assumeIsolated {
                guard let self, !viable, self.pendingConnect == nil else { return }
                self.lost(next, reason: "The connection to the car dropped. Check the cable and the adapter.")
            }
        }

        // Long enough to answer the local network question on first use.
        let timeout = Task { [weak self] in
            try await Task.sleep(for: .seconds(15))
            self?.connectTimedOut(next)
        }
        defer { timeout.cancel() }

        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            pendingConnect = continuation
            next.start(queue: .main)
        }

        UserDefaults.standard.set(host, forKey: "host")
        UIApplication.shared.isIdleTimerDisabled = true
        receive(from: next)
    }

    private func finishConnect(_ result: Result<Void, Error>) {
        pendingConnect?.resume(with: result)
        pendingConnect = nil
    }

    private func connectTimedOut(_ candidate: NWConnection) {
        guard candidate === connection, pendingConnect != nil else { return }
        let message: String
        if candidate.currentPath?.unsatisfiedReason == .localNetworkDenied {
            message = "Allow Local Network for this app in Settings > Privacy & Security, then try again."
        } else if candidate.currentPath?.status != .satisfied {
            message = "No Ethernet adapter found. Check the adapter and cable. If iOS just asked for local network access, allow it and try again."
        } else {
            message = "The car did not answer at this address. Check the ignition and the address."
        }
        finishConnect(.failure(BridgeError(message)))
        close()
    }

    private func stateChanged(_ state: NWConnection.State, of candidate: NWConnection) {
        guard candidate === connection else { return }
        switch state {
        case .ready:
            finishConnect(.success(()))
        case .waiting(.posix(.ECONNREFUSED)):
            lost(candidate, reason: "Something else is using this address, not the car. Find the address again with the laptop.")
        case .failed(let error):
            lost(candidate, reason: error.localizedDescription)
        default:
            break
        }
    }

    private func receive(from source: NWConnection) {
        source.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, isComplete, error in
            MainActor.assumeIsolated {
                guard let self, source === self.connection else { return }
                if let data, !data.isEmpty {
                    self.emit(["type": "data", "data": data.base64EncodedString()])
                }
                if let error {
                    self.lost(source, reason: error.localizedDescription)
                } else if isComplete {
                    self.lost(source, reason: "The car closed the connection")
                } else {
                    self.receive(from: source)
                }
            }
        }
    }

    private func send(_ data: Data) async throws {
        guard let connection else { throw BridgeError("Not connected") }
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            connection.send(content: data, completion: .contentProcessed { error in
                if let error { continuation.resume(throwing: error) } else { continuation.resume() }
            })
        }
    }

    private func lost(_ source: NWConnection, reason: String) {
        guard source === connection else { return }
        let wasConnecting = pendingConnect != nil
        finishConnect(.failure(BridgeError(reason)))
        close()
        if !wasConnecting { emit(["type": "close", "reason": reason]) }
    }

    private func close() {
        finishConnect(.failure(BridgeError("Cancelled")))
        connection?.stateUpdateHandler = nil
        connection?.viabilityUpdateHandler = nil
        connection?.cancel()
        connection = nil
        UIApplication.shared.isIdleTimerDisabled = false
    }

    // MARK: Other

    private func share(_ text: String) {
        let sheet = UIActivityViewController(activityItems: [text], applicationActivities: nil)
        webView?.window?.rootViewController?.present(sheet, animated: true)
    }

    // iOS can end the page's process in the background, which leaves a blank screen.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        close()
        webView.reload()
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async -> WKNavigationActionPolicy {
        let url = navigationAction.request.url
        return url?.isFileURL == true || url?.scheme == "about" ? .allow : .cancel
    }
}
