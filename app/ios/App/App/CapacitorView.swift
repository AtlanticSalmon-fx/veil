import SwiftUI
import Capacitor
import WebKit

public struct CapacitorView: UIViewControllerRepresentable {
    public func makeUIViewController(context: Context) -> CAPBridgeViewController {
        VeilViewController()
    }

    public func updateUIViewController(_ vc: CAPBridgeViewController, context: Context) {}
}

class VeilViewController: CAPBridgeViewController {
    override open func capacitorDidLoad() {
        bridge?.registerPluginInstance(VeilShellPlugin())
        // Capacitor answers native calls from whatever page is in the window.
        // Only the launcher (bundled with the app) needs them; the team's
        // server page must not reach CapacitorHttp and the like (native
        // requests with no CORS could read the phone's local network).
        if let bridge = bridge, let controller = webView?.configuration.userContentController {
            controller.removeScriptMessageHandler(forName: LauncherOnlyBridge.name)
            controller.add(LauncherOnlyBridge(inner: bridge.webViewDelegationHandler, launcher: bridge.config.localURL), name: LauncherOnlyBridge.name)
        }
    }
}

/// Passes native calls on only when they come from the launcher's main frame.
final class LauncherOnlyBridge: NSObject, WKScriptMessageHandler {
    static let name = "bridge"
    private weak var inner: WebViewDelegationHandler?
    private let scheme: String
    private let host: String

    init(inner: WebViewDelegationHandler, launcher: URL) {
        self.inner = inner
        self.scheme = (launcher.scheme ?? "").lowercased()
        self.host = (launcher.host ?? "").lowercased()
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        let origin = message.frameInfo.securityOrigin
        guard message.frameInfo.isMainFrame,
              origin.protocol.lowercased() == scheme,
              origin.host.lowercased() == host else {
            CAPLog.print("Veil: ignored a native call from", origin.protocol + "://" + origin.host)
            return
        }
        inner?.userContentController(userContentController, didReceive: message)
    }
}

/// Remembers which Veil server this app talks to, and keeps the window on it.
///
/// The launcher page (app/www) asks for the team's server address and stores it
/// here. From then on the web view may show exactly two things: the launcher
/// itself and that one https origin. Any other link goes to Safari (Capacitor's
/// default), so a link in a chat can never load inside the app.
///
/// "veilapp://change-server" (the link on Veil's sign-in page inside the app)
/// brings the launcher back so another address can be entered.
@objc(VeilShellPlugin)
public class VeilShellPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "VeilShellPlugin"
    public let jsName = "VeilShell"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "getServer", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setServer", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearServer", returnType: CAPPluginReturnPromise)
    ]

    private static let key = "veil.server"

    /// "https://host[:port]" for an https URL, otherwise nil.
    static func origin(of url: URL?) -> String? {
        guard let url = url,
              let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              parts.scheme?.lowercased() == "https",
              let host = parts.host, !host.isEmpty else { return nil }
        let origin = "https://" + host.lowercased()
        if let port = parts.port, port != 443 { return origin + ":\(port)" }
        return origin
    }

    @objc func getServer(_ call: CAPPluginCall) {
        if let server = UserDefaults.standard.string(forKey: VeilShellPlugin.key) {
            call.resolve(["url": server])
        } else {
            call.resolve()
        }
    }

    @objc func setServer(_ call: CAPPluginCall) {
        guard let raw = call.getString("url"), let server = VeilShellPlugin.origin(of: URL(string: raw)) else {
            call.reject("an https address is required")
            return
        }
        UserDefaults.standard.set(server, forKey: VeilShellPlugin.key)
        call.resolve(["url": server])
    }

    @objc func clearServer(_ call: CAPPluginCall) {
        UserDefaults.standard.removeObject(forKey: VeilShellPlugin.key)
        call.resolve()
    }

    /// true: do not load here. false: load in the app. nil: Capacitor decides (other sites open in Safari).
    override public func shouldOverrideLoad(_ navigationAction: WKNavigationAction) -> NSNumber? {
        guard let url = navigationAction.request.url else { return nil }
        if url.scheme?.lowercased() == "veilapp" {
            if let home = bridge?.config.serverURL, let launcher = URL(string: "?change", relativeTo: home) {
                DispatchQueue.main.async { [weak self] in
                    _ = self?.webView?.load(URLRequest(url: launcher))
                }
            }
            return NSNumber(value: true)
        }
        // Frames inside the page (the Turnstile human check) are not restricted here.
        guard navigationAction.targetFrame?.isMainFrame == true else { return nil }
        if let server = UserDefaults.standard.string(forKey: VeilShellPlugin.key), server == VeilShellPlugin.origin(of: url) {
            return NSNumber(value: false)
        }
        return nil
    }
}
