import Network
import UIKit
import WebKit

/// The last lock before the car. It does not trust the page: whatever the page asks for,
/// only these frames pass. laptop/gate.js has the same list.
enum Gate {
    enum Kind { case read, clear, register }

    // Absolute milliseconds, from the same device as the page. Check on the
    // main actor immediately before handing a registration to the socket.
    static func fresh(_ deadline: Double?, now: Double = Date().timeIntervalSince1970 * 1000) -> Bool {
        guard let deadline else { return false }
        return deadline > now && deadline <= now + 3000
    }

    static func kind(of data: Data) -> Kind? {
        let b = [UInt8](data)
        guard b.count >= 8, b[0..<4].reduce(0, { $0 << 8 | Int($1) }) == b.count - 6, b[4] == 0 else { return nil }
        if b[5] == 0x13, b.count == 8 { return .read } // keep-alive answer
        guard b[5] == 0x01 else { return nil }
        let uds = Array(b[8...])
        if uds.count == 3, uds[0] == 0x22 || (uds[0] == 0x19 && uds[1] == 0x02) { return .read }
        if uds == [0x14, 0xff, 0xff, 0xff] { return .clear }
        if uds == [0x31, 0x01, 0xf0, 0x30, 0x00, 0x10, 0x00], b[7] == 0x12 { return .register }
        return nil
    }
}

/// Owns the TCP connection to the car. It moves bytes that pass the gate above. The page
/// decodes replies. Both layers enforce the registration deadline and one-send limit.
@MainActor
final class EnetBridge: NSObject, WKScriptMessageHandlerWithReply, WKNavigationDelegate {
    weak var webView: WKWebView?

    private var session = UUID().uuidString
    private var connection: NWConnection?
    private var pendingConnect: CheckedContinuation<Void, Error>?
    private var registered = false // one registration per connection, whatever the page asks

    private enum DispatchError: Error { case expired }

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
                return (session, nil)
            case "send":
                guard let text = body["data"] as? String, let data = Data(base64Encoded: text) else {
                    throw BridgeError("Malformed data")
                }
                guard body["session"] as? String == session else { throw BridgeError("Connection changed") }
                try await send(data, deadline: body["notAfter"] as? Double)
            case "close":
                close()
            case "share":
                share(body["text"] as? String ?? "")
            default:
                throw BridgeError("Not available on the iPhone")
            }
            return (true, nil)
        } catch DispatchError.expired {
            return (["notSent": "expired"], nil)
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

        guard next === connection else { throw BridgeError("Connection replaced") }
        session = UUID().uuidString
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
                    self.emit(["type": "data", "session": self.session, "data": data.base64EncodedString()])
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

    private func send(_ data: Data, deadline: Double?) async throws {
        guard let connection else { throw BridgeError("Not connected") }
        guard let kind = Gate.kind(of: data), !(kind == .register && registered) else {
            throw BridgeError("Blocked: not on the allowed list")
        }
        if kind == .register {
            guard Gate.fresh(deadline) else { throw DispatchError.expired }
            registered = true
        }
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
        if !wasConnecting { emit(["type": "close", "session": session, "reason": reason]) }
    }

    private func close() {
        finishConnect(.failure(BridgeError("Cancelled")))
        connection?.stateUpdateHandler = nil
        connection?.viabilityUpdateHandler = nil
        // After a registration, bytes the car has not taken yet must not arrive later.
        if registered { connection?.forceCancel() } else { connection?.cancel() }
        connection = nil
        registered = false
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
