import Foundation
import ReplayKit
import CoreMedia
import Darwin

private weak var activeSampleHandler: SampleHandler?

final class SampleHandler: RPBroadcastSampleHandler {

    private let netQueue = DispatchQueue(label: "com.thalix.vision.ios.net", qos: .userInteractive)
    private let encoder = H264HardwareEncoder()
    private let audioResampler = AudioResampler()

    private lazy var urlSession: URLSession = {
        let cfg = URLSessionConfiguration.default
        cfg.waitsForConnectivity = false
        return URLSession(configuration: cfg)
    }()

    private var agentWs: URLSessionWebSocketTask?
    private var sfuWs: URLSessionWebSocketTask?
    private var keepaliveTimer: DispatchSourceTimer?

    private var serverIp: String = ""
    private var serverPort: Int = 8080
    private var pcId: String = ""
    private var pcName: String = "iPhone"
    private var deviceToken: String = ""

    private var sfuPort: Int = 0
    private var sfuToken: String = ""
    private var sfuConnected: Bool = false
    private var announcedReady: Bool = false
    private var audioEnabled: Bool = false
    private var isStopped: Bool = false

    private var udpFd: Int32 = -1
    private var udpAddr = sockaddr_in()
    private var udpReady: Bool = false
    private var udpKey: UInt32 = 0
    private var udpFrameSeq: UInt32 = 1

    private var streamStartTime: CFAbsoluteTime = 0
    private var lastVideoSentTime: CFAbsoluteTime = 0
    private var lastHeartbeatTime: CFAbsoluteTime = 0

    override func broadcastStarted(withSetupInfo setupInfo: [String: NSObject]?) {
        activeSampleHandler = self
        isStopped = false
        streamStartTime = CFAbsoluteTimeGetCurrent()
        lastVideoSentTime = 0
        lastHeartbeatTime = 0

        let sd = SharedConfig.sharedDefaults
        serverIp = (sd.string(forKey: SharedConfig.keyServerIP) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        serverPort = sd.integer(forKey: SharedConfig.keyServerPort)
        if serverPort <= 0 { serverPort = 8080 }
        pcId = (sd.string(forKey: SharedConfig.keyPcId) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        pcName = (sd.string(forKey: SharedConfig.keyPcName) ?? "iPhone").trimmingCharacters(in: .whitespacesAndNewlines)
        deviceToken = (sd.string(forKey: SharedConfig.keyDeviceToken) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        sd.set(false, forKey: SharedConfig.keyStopRequested)
        sd.synchronize()

        if serverIp.isEmpty || pcId.isEmpty {
            let err = NSError(
                domain: "ThalixVision",
                code: 1001,
                userInfo: [NSLocalizedDescriptionKey: "Abre la app Thalix Vision e inicia sesión antes de transmitir."]
            )
            finishBroadcastWithError(err)
            return
        }

        registerStopObserver()
        publishStatus("connecting", running: true)

        encoder.onEncodedFrame = { [weak self] annexB, _ in
            self?.netQueue.async {
                self?.sendVideoToSfu(annexB)
            }
        }
        audioResampler.onPcmChunk = { [weak self] pcm in
            self?.netQueue.async {
                self?.sendAudioToSfu(pcm)
            }
        }

        netQueue.async { [weak self] in
            self?.connectAgentWs()
            self?.startKeepaliveTimer()
        }
    }

    override func broadcastPaused() {
        publishStatus("connecting", running: true)
    }

    override func broadcastResumed() {
        encoder.requestKeyFrame()
        publishStatus("streaming", running: true)
    }

    override func broadcastFinished() {
        cleanup()
    }

    override func processSampleBuffer(_ sampleBuffer: CMSampleBuffer, with sampleBufferType: RPSampleBufferType) {
        if isStopped { return }
        switch sampleBufferType {
        case .video:
            encoder.encode(sampleBuffer: sampleBuffer)
        case .audioApp:
            if audioEnabled {
                audioResampler.process(sampleBuffer: sampleBuffer)
            }
        case .audioMic:
            break
        @unknown default:
            break
        }
    }

    func handleExternalStopRequest() {
        let err = NSError(
            domain: "ThalixVision",
            code: 0,
            userInfo: [NSLocalizedDescriptionKey: "Transmisión detenida desde Thalix Vision."]
        )
        cleanup()
        finishBroadcastWithError(err)
    }

    // MARK: - Shared Status & Darwin Notifications

    private func publishStatus(_ status: String, running: Bool) {
        let sd = SharedConfig.sharedDefaults
        sd.set(status, forKey: SharedConfig.keyShareStatus)
        sd.set(running, forKey: SharedConfig.keyShareRunning)
        sd.set(Date().timeIntervalSince1970, forKey: SharedConfig.keyShareHeartbeat)
        sd.synchronize()
        SharedConfig.postDarwinNotification(SharedConfig.statusChangedNotification)
    }

    private func registerStopObserver() {
        let center = CFNotificationCenterGetDarwinNotifyCenter()
        CFNotificationCenterAddObserver(
            center,
            Unmanaged.passUnretained(self).toOpaque(),
            { _, _, _, _, _ in
                activeSampleHandler?.handleExternalStopRequest()
            },
            SharedConfig.stopBroadcastNotification as CFString,
            nil,
            .deliverImmediately
        )
    }

    // MARK: - Agent Control WebSocket

    private func connectAgentWs() {
        guard !isStopped else { return }
        agentWs?.cancel(with: .goingAway, reason: nil)
        guard let url = URL(string: "ws://\(serverIp):\(serverPort)/ws/agent") else { return }

        let task = urlSession.webSocketTask(with: url)
        agentWs = task
        task.resume()

        let reg: [String: Any] = [
            "type": "register",
            "pc_id": pcId,
            "device_type": "mobile",
            "name": pcName,
            "hostname": pcName,
            "resolution": "540x960",
            "device_token": deviceToken,
            "re_request": true
        ]
        sendJson(reg, on: task)
        receiveAgentLoop(task: task)
    }

    private func receiveAgentLoop(task: URLSessionWebSocketTask) {
        task.receive { [weak self] result in
            guard let self = self else { return }
            self.netQueue.async {
                guard !self.isStopped, self.agentWs === task else { return }
                switch result {
                case .success(let message):
                    if case .string(let text) = message {
                        self.handleAgentMessage(text)
                    }
                    self.receiveAgentLoop(task: task)
                case .failure:
                    self.agentWs = nil
                    self.publishStatus("connecting", running: true)
                    self.netQueue.asyncAfter(deadline: .now() + 2.5) { [weak self] in
                        self?.connectAgentWs()
                    }
                }
            }
        }
    }

    private func handleAgentMessage(_ text: String) {
        guard let data = text.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let mtype = obj["type"] as? String else { return }

        if mtype == "agent_status" {
            let st = (obj["status"] as? String) ?? "pending"
            if let newTok = obj["device_token"] as? String, !newTok.isEmpty {
                deviceToken = newTok
                let sd = SharedConfig.sharedDefaults
                sd.set(newTok, forKey: SharedConfig.keyDeviceToken)
                sd.synchronize()
            }
            if st == "accepted" {
                publishStatus("streaming", running: true)
                let sp = (obj["sfu_port"] as? Int) ?? 0
                let stoken = (obj["sfu_token"] as? String) ?? ""
                if sp > 0 {
                    sfuPort = sp
                    sfuToken = stoken
                    if sfuWs == nil || !sfuConnected {
                        connectSfuWs()
                    }
                }
            } else if st == "rejected" || st == "token_required" {
                publishStatus("rejected", running: false)
                handleExternalStopRequest()
            } else {
                publishStatus(st, running: true)
            }
        }
    }

    // MARK: - Rust SFU Ingest WebSocket & UDP :8085

    private func connectSfuWs() {
        guard !isStopped, sfuPort > 0 else { return }
        sfuWs?.cancel(with: .goingAway, reason: nil)
        sfuConnected = false
        announcedReady = false

        var urlStr = "ws://\(serverIp):\(sfuPort)/ingest/\(pcId)"
        if !sfuToken.isEmpty {
            urlStr += "?token=\(sfuToken)"
        }
        guard let url = URL(string: urlStr) else { return }

        let task = urlSession.webSocketTask(with: url)
        sfuWs = task
        task.resume()
        sfuConnected = true
        encoder.requestKeyFrame()
        if let kf = encoder.latestKeyframe() {
            sendVideoToSfu(kf)
        }
        receiveSfuLoop(task: task)
    }

    private func receiveSfuLoop(task: URLSessionWebSocketTask) {
        task.receive { [weak self] result in
            guard let self = self else { return }
            self.netQueue.async {
                guard !self.isStopped, self.sfuWs === task else { return }
                switch result {
                case .success(let message):
                    if case .string(let text) = message {
                        self.handleSfuMessage(text)
                    }
                    self.receiveSfuLoop(task: task)
                case .failure:
                    self.sfuConnected = false
                    self.sfuWs = nil
                    self.netQueue.asyncAfter(deadline: .now() + 1.8) { [weak self] in
                        self?.connectSfuWs()
                    }
                }
            }
        }
    }

    private func handleSfuMessage(_ text: String) {
        guard let data = text.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let mtype = obj["type"] as? String else { return }

        switch mtype {
        case "keyframe":
            encoder.requestKeyFrame()
            if let kf = encoder.latestKeyframe() {
                sendVideoToSfu(kf)
            }
        case "udp_ready":
            let uport = (obj["udp_port"] as? Int) ?? 0
            let ukeyNum = (obj["udp_key"] as? NSNumber)?.uint32Value ?? 0
            if uport > 0 && ukeyNum != 0 {
                setupUdpSocket(ip: serverIp, port: uport, key: ukeyNum)
            }
        case "audio_control":
            let enabled = (obj["enabled"] as? Bool) ?? false
            audioEnabled = enabled
            if !enabled {
                audioResampler.reset()
            }
        default:
            break
        }
    }

    private func setupUdpSocket(ip: String, port: Int, key: UInt32) {
        if udpFd < 0 {
            udpFd = Darwin.socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP)
        }
        guard udpFd >= 0 else { return }
        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = in_port_t(port).bigEndian
        var inAddr = in_addr()
        guard ip.withCString({ inet_pton(AF_INET, $0, &inAddr) }) == 1 else { return }
        addr.sin_addr = inAddr
        udpAddr = addr
        udpKey = key
        udpReady = true
    }

    private func sendUdpMedia(kind: UInt8, tsMs: UInt32, payload: Data) -> Bool {
        guard udpReady, udpFd >= 0, udpKey != 0, !payload.isEmpty else { return false }
        let totalFrags = max(1, (payload.count + 1199) / 1200)
        if totalFrags > 512 { return false }

        let fid = udpFrameSeq
        udpFrameSeq &+= 1

        var offset = 0
        var dst = udpAddr
        let sockLen = socklen_t(MemoryLayout<sockaddr_in>.size)

        return payload.withUnsafeBytes { rawBuf -> Bool in
            guard let base = rawBuf.baseAddress else { return false }
            var pkt = [UInt8](repeating: 0, count: 1220)
            pkt[0] = 0x54 // 'T'
            pkt[1] = 0x49 // 'I'
            pkt[2] = kind
            pkt[3] = 0
            pkt[4] = UInt8((udpKey >> 24) & 0xFF)
            pkt[5] = UInt8((udpKey >> 16) & 0xFF)
            pkt[6] = UInt8((udpKey >> 8) & 0xFF)
            pkt[7] = UInt8(udpKey & 0xFF)
            pkt[8] = UInt8((fid >> 24) & 0xFF)
            pkt[9] = UInt8((fid >> 16) & 0xFF)
            pkt[10] = UInt8((fid >> 8) & 0xFF)
            pkt[11] = UInt8(fid & 0xFF)
            pkt[12] = UInt8((tsMs >> 24) & 0xFF)
            pkt[13] = UInt8((tsMs >> 16) & 0xFF)
            pkt[14] = UInt8((tsMs >> 8) & 0xFF)
            pkt[15] = UInt8(tsMs & 0xFF)
            pkt[18] = UInt8((totalFrags >> 8) & 0xFF)
            pkt[19] = UInt8(totalFrags & 0xFF)

            for idx in 0..<totalFrags {
                let len = min(1200, payload.count - offset)
                pkt[16] = UInt8((idx >> 8) & 0xFF)
                pkt[17] = UInt8(idx & 0xFF)
                pkt.withUnsafeMutableBytes { pBuf in
                    memcpy(pBuf.baseAddress!.advanced(by: 20), base.advanced(by: offset), len)
                    _ = withUnsafePointer(to: &dst) { saPtr in
                        saPtr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                            Darwin.sendto(udpFd, pBuf.baseAddress!, 20 + len, 0, sa, sockLen)
                        }
                    }
                }
                offset += len
            }
            return true
        }
    }

    private func sendVideoToSfu(_ payload: Data) {
        guard !isStopped, sfuConnected else { return }
        let ts = UInt32(max(0, Int64((CFAbsoluteTimeGetCurrent() - streamStartTime) * 1000.0)) & 0xFFFFFFFF)
        var sent = false
        if udpReady {
            sent = sendUdpMedia(kind: 0x01, tsMs: ts, payload: payload)
        } else if let sws = sfuWs {
            var pkt = Data(capacity: 5 + payload.count)
            pkt.append(0x01)
            var tsBE = ts.bigEndian
            withUnsafeBytes(of: &tsBE) { pkt.append(contentsOf: $0) }
            pkt.append(payload)
            sws.send(.data(pkt)) { _ in }
            sent = true
        }
        if sent {
            lastVideoSentTime = CFAbsoluteTimeGetCurrent()
            if !announcedReady {
                announcedReady = true
                netQueue.asyncAfter(deadline: .now() + 0.25) { [weak self] in
                    guard let self = self, !self.isStopped, let ws = self.agentWs else { return }
                    self.sendJson(["type": "webrtc_ready", "ready": true], on: ws)
                }
            }
        }
    }

    private func sendAudioToSfu(_ pcm: Data) {
        guard !isStopped, sfuConnected, audioEnabled else { return }
        let ts = UInt32(max(0, Int64((CFAbsoluteTimeGetCurrent() - streamStartTime) * 1000.0)) & 0xFFFFFFFF)
        if udpReady {
            _ = sendUdpMedia(kind: 0x03, tsMs: ts, payload: pcm)
        } else if let sws = sfuWs {
            var pkt = Data(capacity: 5 + pcm.count)
            pkt.append(0x03)
            var tsBE = ts.bigEndian
            withUnsafeBytes(of: &tsBE) { pkt.append(contentsOf: $0) }
            pkt.append(pcm)
            sws.send(.data(pkt)) { _ in }
        }
    }

    private func startKeepaliveTimer() {
        let timer = DispatchSource.makeTimerSource(queue: netQueue)
        timer.schedule(deadline: .now() + 1.5, repeating: 1.5)
        timer.setEventHandler { [weak self] in
            guard let self = self, !self.isStopped else { return }
            let sd = SharedConfig.sharedDefaults
            if sd.bool(forKey: SharedConfig.keyStopRequested) {
                self.handleExternalStopRequest()
                return
            }
            sd.set(Date().timeIntervalSince1970, forKey: SharedConfig.keyShareHeartbeat)
            sd.synchronize()

            let now = CFAbsoluteTimeGetCurrent()
            if (now - self.lastHeartbeatTime) >= 4.0, let ws = self.agentWs {
                self.lastHeartbeatTime = now
                self.sendJson(["type": "heartbeat"], on: ws)
            }
            if self.sfuConnected, (now - self.lastVideoSentTime) >= 1.5, let kf = self.encoder.latestKeyframe() {
                self.sendVideoToSfu(kf)
            }
        }
        timer.resume()
        keepaliveTimer = timer
    }

    private func sendJson(_ obj: [String: Any], on task: URLSessionWebSocketTask) {
        guard let data = try? JSONSerialization.data(withJSONObject: obj),
              let text = String(data: data, encoding: .utf8) else { return }
        task.send(.string(text)) { _ in }
    }

    private func cleanup() {
        if isStopped { return }
        isStopped = true
        let center = CFNotificationCenterGetDarwinNotifyCenter()
        CFNotificationCenterRemoveObserver(center, Unmanaged.passUnretained(self).toOpaque(), nil, nil)

        netQueue.sync {
            keepaliveTimer?.cancel()
            keepaliveTimer = nil
            sfuConnected = false
            udpReady = false
            if udpFd >= 0 {
                Darwin.close(udpFd)
                udpFd = -1
            }
            sfuWs?.cancel(with: .normalClosure, reason: nil)
            sfuWs = nil
            agentWs?.cancel(with: .normalClosure, reason: nil)
            agentWs = nil
        }
        encoder.stop()
        audioResampler.reset()
        publishStatus("idle", running: false)
    }
}
