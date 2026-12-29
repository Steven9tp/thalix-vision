import UIKit
import WebKit
import ReplayKit

private weak var activeWebVC: WebViewController?

final class WebViewController: UIViewController, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {

    private var webView: WKWebView!
    private var broadcastPicker: RPSystemBroadcastPickerView!
    private var statusTimer: Timer?

    private let prefs = UserDefaults.standard
    private let defaultPort = 8080
    private var lastSessionUser = ""
    private var lastSessionPass = ""
    private var lastReportedStatus = "idle"
    private var lastReportedRunning = false

    override var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = UIColor(red: 0.031, green: 0.031, blue: 0.039, alpha: 1.0)
        activeWebVC = self

        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.websiteDataStore = .default()

        let ucc = WKUserContentController()
        ucc.add(self, name: "thalixIOS")
        ucc.addUserScript(WKUserScript(
            source: buildBridgeScript(),
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        ))
        config.userContentController = ucc

        webView = WKWebView(frame: view.bounds, configuration: config)
        webView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.isOpaque = false
        webView.backgroundColor = view.backgroundColor
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        view.addSubview(webView)

        broadcastPicker = RPSystemBroadcastPickerView(frame: CGRect(x: 0, y: 0, width: 44, height: 44))
        broadcastPicker.preferredExtension = SharedConfig.broadcastExtensionBundleID
        broadcastPicker.showsMicrophoneButton = false
        broadcastPicker.alpha = 0.01
        broadcastPicker.isUserInteractionEnabled = false
        view.addSubview(broadcastPicker)

        registerDarwinStatusObserver()
        startStatusPolling()

        if !prefs.bool(forKey: "remember_creds") {
            prefs.removeObject(forKey: "saved_user")
            prefs.removeObject(forKey: "saved_pass")
        }

        clearCookiesAndLoadEntry()
    }

    deinit {
        statusTimer?.invalidate()
        let center = CFNotificationCenterGetDarwinNotifyCenter()
        CFNotificationCenterRemoveObserver(center, Unmanaged.passUnretained(self).toOpaque(), nil, nil)
    }

    private func getAppVersion() -> String {
        return (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String) ?? "7.2.1"
    }

    private func getOrCreateMobileDeviceId() -> String {
        if let existing = prefs.string(forKey: "mobile_device_id"), !existing.isEmpty {
            return existing
        }
        let created = "IOS-" + UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(6).uppercased()
        prefs.set(created, forKey: "mobile_device_id")
        return created
    }

    private func currentSavedStateDict() -> [String: Any] {
        let rem = prefs.bool(forKey: "remember_creds")
        let port = prefs.integer(forKey: "server_port")
        return [
            "remember": rem,
            "user": rem ? (prefs.string(forKey: "saved_user") ?? "") : "",
            "pass": rem ? (prefs.string(forKey: "saved_pass") ?? "") : "",
            "server_ip": rem ? (prefs.string(forKey: "server_ip") ?? "") : "",
            "server_port": port > 0 ? port : defaultPort,
            "device_id": getOrCreateMobileDeviceId()
        ]
    }

    private func currentShareState() -> (String, Bool) {
        let sd = SharedConfig.sharedDefaults
        let running = sd.bool(forKey: SharedConfig.keyShareRunning)
        let hb = sd.double(forKey: SharedConfig.keyShareHeartbeat)
        let now = Date().timeIntervalSince1970
        if running && hb > 0 && (now - hb) < 6.0 {
            let st = sd.string(forKey: SharedConfig.keyShareStatus) ?? "streaming"
            return (st, true)
        }
        return ("idle", false)
    }

    private func jsonString(_ obj: Any) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: obj),
              let s = String(data: data, encoding: .utf8) else {
            return "{}"
        }
        return s
    }

    private func buildBridgeScript() -> String {
        let (st, running) = currentShareState()
        let savedJson = jsonString(currentSavedStateDict())
        let ver = getAppVersion()
        return """
        (function() {
          window.ThalixIOSMobile = { isIOS: true };
          window.__thalixIOSState = {
            isSharing: \(running ? "true" : "false"),
            shareStatus: \(jsonString([st]))[0],
            appVersion: \(jsonString([ver]))[0],
            savedState: \(savedJson)
          };
          function post(action, payload) {
            try {
              window.webkit.messageHandlers.thalixIOS.postMessage(Object.assign({ action: action }, payload || {}));
            } catch (e) {}
          }
          window.ThalixAndroidMobile = {
            isNativeSupported: function() { return true; },
            isScreenSharing: function() { return !!(window.__thalixIOSState && window.__thalixIOSState.isSharing); },
            getShareStatus: function() { return (window.__thalixIOSState && window.__thalixIOSState.shareStatus) || "idle"; },
            getSavedState: function() { return JSON.stringify((window.__thalixIOSState && window.__thalixIOSState.savedState) || {}); },
            getAppVersion: function() { return (window.__thalixIOSState && window.__thalixIOSState.appVersion) || "7.2.1"; },
            consumePendingAuth: function() { return "{}"; },
            startScreenShare: function(pcId, name, deviceToken) {
              post("startScreenShare", { pcId: String(pcId || ""), name: String(name || ""), deviceToken: String(deviceToken || "") });
            },
            stopScreenShare: function() {
              post("stopScreenShare", {});
            },
            discoverServerForEntry: function(port) {
              post("discoverServerForEntry", { port: Number(port) || 8080 });
            },
            savePrefsAndConnect: function(ip, port, user, pass, remember) {
              post("savePrefsAndConnect", { ip: String(ip || ""), port: Number(port) || 8080, user: String(user || ""), pass: String(pass || ""), remember: !!remember });
            },
            registerAccount: function(ip, port, displayName, username, password) {
              post("registerAccount", { ip: String(ip || ""), port: Number(port) || 8080, displayName: String(displayName || ""), username: String(username || ""), password: String(password || "") });
            },
            setRememberCredentials: function(remember, user, pass) {
              post("setRememberCredentials", { remember: !!remember, user: String(user || ""), pass: String(pass || "") });
            },
            setServerAddress: function(ip, port) {
              post("setServerAddress", { ip: String(ip || ""), port: Number(port) || 8080 });
            },
            goToEntryScreen: function() {
              post("goToEntryScreen", {});
            },
            downloadAndInstallUpdate: function(url) {
              post("downloadAndInstallUpdate", { url: String(url || "") });
            },
            openNetworkSetup: function() {
              post("goToEntryScreen", {});
            }
          };
        })();
        """
    }

    private func syncSavedStateToWeb() {
        let savedJson = jsonString(currentSavedStateDict())
        let js = "if(window.__thalixIOSState){window.__thalixIOSState.savedState=\(savedJson);}"
        webView.evaluateJavaScript(js, completionHandler: nil)
    }

    private func pushShareStatusToWeb(status: String, running: Bool) {
        let safeSt = status.replacingOccurrences(of: "'", with: "")
        let js = """
        if(window.__thalixIOSState){
          window.__thalixIOSState.shareStatus='\(safeSt)';
          window.__thalixIOSState.isSharing=\(running ? "true" : "false");
        }
        if(window.__thalixNativeShareStatus){
          window.__thalixNativeShareStatus('\(safeSt)', \(running ? "true" : "false"));
        }
        """
        DispatchQueue.main.async { [weak self] in
            self?.webView.evaluateJavaScript(js, completionHandler: nil)
        }
    }

    private func registerDarwinStatusObserver() {
        let center = CFNotificationCenterGetDarwinNotifyCenter()
        CFNotificationCenterAddObserver(
            center,
            Unmanaged.passUnretained(self).toOpaque(),
            { _, _, _, _, _ in
                DispatchQueue.main.async {
                    activeWebVC?.refreshBroadcastStatusFromShared()
                }
            },
            SharedConfig.statusChangedNotification as CFString,
            nil,
            .deliverImmediately
        )
    }

    private func startStatusPolling() {
        statusTimer = Timer.scheduledTimer(withTimeInterval: 1.5, repeats: true) { [weak self] _ in
            self?.refreshBroadcastStatusFromShared()
        }
    }

    func refreshBroadcastStatusFromShared() {
        let (st, running) = currentShareState()
        if st != lastReportedStatus || running != lastReportedRunning {
            lastReportedStatus = st
            lastReportedRunning = running
            pushShareStatusToWeb(status: st, running: running)
        }
    }

    private func clearCookiesAndLoadEntry() {
        let store = webView.configuration.websiteDataStore.httpCookieStore
        store.getAllCookies { [weak self] cookies in
            let group = DispatchGroup()
            for c in cookies {
                group.enter()
                store.delete(c) { group.leave() }
            }
            group.notify(queue: .main) {
                self?.loadLocalEntry()
            }
        }
    }

    private func loadLocalEntry() {
        syncSavedStateToWeb()
        if let entryUrl = Bundle.main.url(forResource: "mobile_entry", withExtension: "html", subdirectory: "Resources")
            ?? Bundle.main.url(forResource: "mobile_entry", withExtension: "html") {
            webView.loadFileURL(entryUrl, allowingReadAccessTo: entryUrl.deletingLastPathComponent())
        }
    }

    private func openServer(ip: String, port: Int) {
        guard let url = URL(string: "http://\(ip):\(port)/mobile") else { return }
        DispatchQueue.main.async { [weak self] in
            self?.webView.load(URLRequest(url: url))
        }
    }

    // MARK: - WKNavigationDelegate

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        syncSavedStateToWeb()
        let (st, running) = currentShareState()
        lastReportedStatus = st
        lastReportedRunning = running
        pushShareStatusToWeb(status: st, running: running)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if let url = webView.url, !url.isFileURL {
            loadLocalEntry()
        }
    }

    // MARK: - WKScriptMessageHandler

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any],
              let action = body["action"] as? String else { return }

        switch action {
        case "discoverServerForEntry":
            let port = (body["port"] as? Int) ?? defaultPort
            LanDiscovery.discoverLanServer(port: port) { [weak self] found in
                let safe = (found ?? "").replacingOccurrences(of: "'", with: "")
                self?.webView.evaluateJavaScript("window.__thalixEntryDiscovered && window.__thalixEntryDiscovered('\(safe)')", completionHandler: nil)
            }

        case "savePrefsAndConnect":
            let ip = ((body["ip"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let port = (body["port"] as? Int) ?? defaultPort
            let user = ((body["user"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let pass = (body["pass"] as? String) ?? ""
            let remember = (body["remember"] as? Bool) ?? false
            handleSavePrefsAndConnect(ip: ip, port: port, user: user, pass: pass, remember: remember)

        case "registerAccount":
            let ip = ((body["ip"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let port = (body["port"] as? Int) ?? defaultPort
            let dn = ((body["displayName"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let u = ((body["username"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let p = (body["password"] as? String) ?? ""
            handleRegisterAccount(ip: ip, port: port, displayName: dn, username: u, password: p)

        case "setRememberCredentials":
            let rem = (body["remember"] as? Bool) ?? false
            let u = ((body["user"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let p = (body["pass"] as? String) ?? ""
            prefs.set(rem, forKey: "remember_creds")
            if rem {
                let effUser = u.isEmpty ? lastSessionUser : u
                let effPass = p.isEmpty ? lastSessionPass : p
                let effIp = (prefs.string(forKey: "server_ip") ?? "").isEmpty
                    ? (prefs.string(forKey: "last_connected_ip") ?? "")
                    : (prefs.string(forKey: "server_ip") ?? "")
                if !effUser.isEmpty { prefs.set(effUser, forKey: "saved_user") }
                if !effPass.isEmpty { prefs.set(effPass, forKey: "saved_pass") }
                if !effIp.isEmpty { prefs.set(effIp, forKey: "server_ip") }
            } else {
                prefs.removeObject(forKey: "saved_user")
                prefs.removeObject(forKey: "saved_pass")
                prefs.removeObject(forKey: "server_ip")
            }
            syncSavedStateToWeb()

        case "setServerAddress":
            let ip = ((body["ip"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let port = (body["port"] as? Int) ?? defaultPort
            handleSetServerAddress(ip: ip, port: port)

        case "goToEntryScreen":
            lastSessionUser = ""
            lastSessionPass = ""
            clearCookiesAndLoadEntry()

        case "startScreenShare":
            let pcId = ((body["pcId"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let name = ((body["name"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let token = ((body["deviceToken"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            handleStartScreenShare(pcId: pcId, name: name.isEmpty ? "iPhone" : name, deviceToken: token)

        case "stopScreenShare":
            handleStopScreenShare()

        case "downloadAndInstallUpdate":
            if let urlStr = body["url"] as? String, let url = URL(string: urlStr) {
                UIApplication.shared.open(url, options: [:], completionHandler: nil)
            }

        default:
            break
        }
    }

    // MARK: - Auth & Server Actions

    private func loginAndInjectCookie(ip: String, port: Int, user: String, pass: String, completion: @escaping (Bool, String) -> Void) {
        guard let url = URL(string: "http://\(ip):\(port)/api/login") else {
            completion(false, "Dirección de servidor inválida.")
            return
        }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 4.0
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let payload: [String: Any] = [
            "username": user,
            "password": pass,
            "device_id": getOrCreateMobileDeviceId()
        ]
        req.httpBody = try? JSONSerialization.data(withJSONObject: payload)

        URLSession.shared.dataTask(with: req) { [weak self] data, resp, _ in
            guard let http = resp as? HTTPURLResponse, let data = data,
                  let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                completion(false, "Error de conexión con el servidor.")
                return
            }
            if http.statusCode == 200, (json["ok"] as? Bool) == true,
               let token = json["token"] as? String, !token.isEmpty {
                let props: [HTTPCookiePropertyKey: Any] = [
                    .name: "thalix_session",
                    .value: token,
                    .domain: ip,
                    .path: "/",
                    .expires: Date().addingTimeInterval(2_592_000)
                ]
                if let cookie = HTTPCookie(properties: props) {
                    DispatchQueue.main.async {
                        self?.webView.configuration.websiteDataStore.httpCookieStore.setCookie(cookie) {
                            completion(true, "")
                        }
                    }
                    return
                }
            }
            let detail = (json["detail"] as? String) ?? "Usuario o contraseña incorrectos."
            completion(false, detail)
        }.resume()
    }

    private func handleSavePrefsAndConnect(ip: String, port: Int, user: String, pass: String, remember: Bool) {
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self = self else { return }
            let alive = !ip.isEmpty && LanDiscovery.isThalixServerAlive(ip: ip, port: port)
            if !alive {
                DispatchQueue.main.async {
                    let msg = self.jsonString(["No se pudo conectar a \(ip):\(port)"])
                    self.webView.evaluateJavaScript("window.__thalixEntryError && window.__thalixEntryError((\(msg))[0], false)", completionHandler: nil)
                }
                return
            }
            self.loginAndInjectCookie(ip: ip, port: port, user: user, pass: pass) { ok, err in
                DispatchQueue.main.async {
                    if !ok {
                        let msg = self.jsonString([err])
                        self.webView.evaluateJavaScript("window.__thalixEntryError && window.__thalixEntryError((\(msg))[0], true)", completionHandler: nil)
                        return
                    }
                    self.lastSessionUser = user
                    self.lastSessionPass = pass
                    self.prefs.set(remember, forKey: "remember_creds")
                    self.prefs.set(port, forKey: "server_port")
                    self.prefs.set(ip, forKey: "last_connected_ip")
                    if remember {
                        self.prefs.set(user, forKey: "saved_user")
                        self.prefs.set(pass, forKey: "saved_pass")
                        self.prefs.set(ip, forKey: "server_ip")
                    } else {
                        self.prefs.removeObject(forKey: "saved_user")
                        self.prefs.removeObject(forKey: "saved_pass")
                        self.prefs.removeObject(forKey: "server_ip")
                    }
                    self.syncSavedStateToWeb()
                    self.openServer(ip: ip, port: port)
                }
            }
        }
    }

    private func handleRegisterAccount(ip: String, port: Int, displayName: String, username: String, password: String) {
        guard let url = URL(string: "http://\(ip):\(port)/api/register") else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 5.0
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: [
            "display_name": displayName,
            "username": username,
            "password": password
        ])
        URLSession.shared.dataTask(with: req) { [weak self] data, resp, _ in
            guard let self = self else { return }
            DispatchQueue.main.async {
                guard let http = resp as? HTTPURLResponse, let data = data,
                      let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                    self.webView.evaluateJavaScript("window.__thalixEntryError && window.__thalixEntryError('No se pudo conectar al servidor.', false)", completionHandler: nil)
                    return
                }
                if (200...299).contains(http.statusCode), (json["ok"] as? Bool) == true {
                    let msg = (json["message"] as? String) ?? "Solicitud enviada. Espera a que la PC Madre admita tu cuenta."
                    let safe = self.jsonString([msg])
                    self.webView.evaluateJavaScript("window.__thalixEntryRegistered && window.__thalixEntryRegistered((\(safe))[0])", completionHandler: nil)
                } else {
                    let err = (json["detail"] as? String) ?? "No se pudo registrar la cuenta."
                    let safe = self.jsonString([err])
                    self.webView.evaluateJavaScript("window.__thalixEntryError && window.__thalixEntryError((\(safe))[0], true)", completionHandler: nil)
                }
            }
        }.resume()
    }

    private func handleSetServerAddress(ip: String, port: Int) {
        guard !ip.isEmpty else { return }
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self = self else { return }
            guard LanDiscovery.isThalixServerAlive(ip: ip, port: port) else {
                DispatchQueue.main.async {
                    let safe = self.jsonString(["Servidor no disponible en \(ip):\(port)"])
                    self.webView.evaluateJavaScript("window.__thalixEntryError && window.__thalixEntryError((\(safe))[0], false)", completionHandler: nil)
                }
                return
            }
            let u = self.lastSessionUser.isEmpty ? (self.prefs.string(forKey: "saved_user") ?? "") : self.lastSessionUser
            let p = self.lastSessionPass.isEmpty ? (self.prefs.string(forKey: "saved_pass") ?? "") : self.lastSessionPass
            let finish: (Bool) -> Void = { authOk in
                DispatchQueue.main.async {
                    self.prefs.set(port, forKey: "server_port")
                    self.prefs.set(ip, forKey: "last_connected_ip")
                    if self.prefs.bool(forKey: "remember_creds") {
                        self.prefs.set(ip, forKey: "server_ip")
                    }
                    self.syncSavedStateToWeb()
                    if authOk {
                        self.openServer(ip: ip, port: port)
                    } else {
                        self.loadLocalEntry()
                    }
                }
            }
            if !u.isEmpty && !p.isEmpty {
                self.loginAndInjectCookie(ip: ip, port: port, user: u, pass: p) { ok, _ in finish(ok) }
            } else {
                finish(false)
            }
        }
    }

    // MARK: - ReplayKit Screen Share

    private func handleStartScreenShare(pcId: String, name: String, deviceToken: String) {
        let liveHost = webView.url?.host ?? ""
        let livePort = webView.url?.port ?? 0
        let ip = !liveHost.isEmpty
            ? liveHost
            : ((prefs.string(forKey: "last_connected_ip") ?? "").isEmpty ? (prefs.string(forKey: "server_ip") ?? "") : (prefs.string(forKey: "last_connected_ip") ?? ""))
        let port = livePort > 0 ? livePort : (prefs.integer(forKey: "server_port") > 0 ? prefs.integer(forKey: "server_port") : defaultPort)

        let sd = SharedConfig.sharedDefaults
        sd.set(ip, forKey: SharedConfig.keyServerIP)
        sd.set(port, forKey: SharedConfig.keyServerPort)
        sd.set(pcId.isEmpty ? getOrCreateMobileDeviceId() : pcId, forKey: SharedConfig.keyPcId)
        sd.set(name, forKey: SharedConfig.keyPcName)
        sd.set(deviceToken, forKey: SharedConfig.keyDeviceToken)
        sd.set(false, forKey: SharedConfig.keyStopRequested)
        sd.synchronize()

        var triggered = false
        for subview in broadcastPicker.subviews {
            if let btn = subview as? UIButton {
                btn.sendActions(for: .touchUpInside)
                triggered = true
                break
            }
        }
        if !triggered {
            presentFallbackBroadcastSheet()
        }
    }

    private func handleStopScreenShare() {
        let sd = SharedConfig.sharedDefaults
        sd.set(true, forKey: SharedConfig.keyStopRequested)
        sd.synchronize()
        SharedConfig.postDarwinNotification(SharedConfig.stopBroadcastNotification)
        lastReportedStatus = "idle"
        lastReportedRunning = false
        pushShareStatusToWeb(status: "idle", running: false)
    }

    private func presentFallbackBroadcastSheet() {
        let alert = UIAlertController(title: "Compartir Pantalla", message: "Toca el botón de transmisión para proyectar tu iPhone en Thalix Vision.\n\n\n\n", preferredStyle: .alert)
        let picker = RPSystemBroadcastPickerView(frame: CGRect(x: 105, y: 88, width: 60, height: 60))
        picker.preferredExtension = SharedConfig.broadcastExtensionBundleID
        picker.showsMicrophoneButton = false
        alert.view.addSubview(picker)
        alert.addAction(UIAlertAction(title: "Cerrar", style: .cancel))
        present(alert, animated: true)
    }
}
