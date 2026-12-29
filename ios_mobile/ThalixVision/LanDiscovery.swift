import Foundation
import Darwin

enum LanDiscovery {
    static func discoverUdpBeacon() -> String? {
        let fd = Darwin.socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP)
        guard fd >= 0 else { return nil }
        defer { Darwin.close(fd) }

        var yes: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_BROADCAST, &yes, socklen_t(MemoryLayout<Int32>.size))

        var tv = timeval(tv_sec: 0, tv_usec: 450_000)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))

        var dst = sockaddr_in()
        dst.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        dst.sin_family = sa_family_t(AF_INET)
        dst.sin_port = in_port_t(8084).bigEndian
        dst.sin_addr = in_addr(s_addr: INADDR_BROADCAST)

        let payload = Array("THALIX_DISCOVER_V6".utf8)
        let sent = payload.withUnsafeBytes { rawBuf -> Int in
            guard let base = rawBuf.baseAddress else { return -1 }
            return withUnsafePointer(to: &dst) { ptr in
                ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                    Darwin.sendto(fd, base, payload.count, 0, sa, socklen_t(MemoryLayout<sockaddr_in>.size))
                }
            }
        }
        guard sent > 0 else { return nil }

        var rxBuf = [UInt8](repeating: 0, count: 512)
        var srcAddr = sockaddr_in()
        var srcLen = socklen_t(MemoryLayout<sockaddr_in>.size)
        let n = withUnsafeMutablePointer(to: &srcAddr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                Darwin.recvfrom(fd, &rxBuf, rxBuf.count, 0, sa, &srcLen)
            }
        }
        guard n > 0 else { return nil }
        let text = String(bytes: rxBuf[0..<n], encoding: .utf8) ?? ""
        guard text.contains("\"thalix\"") else { return nil }
        var ipBuf = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
        var addrCopy = srcAddr.sin_addr
        guard inet_ntop(AF_INET, &addrCopy, &ipBuf, socklen_t(INET_ADDRSTRLEN)) != nil else {
            return nil
        }
        return String(cString: ipBuf)
    }

    static func isThalixServerAlive(ip: String, port: Int) -> Bool {
        guard let url = URL(string: "http://\(ip):\(port)/api/health") else { return false }
        var req = URLRequest(url: url)
        req.timeoutInterval = 0.75
        req.httpMethod = "GET"

        let sem = DispatchSemaphore(value: 0)
        var ok = false
        let task = URLSession.shared.dataTask(with: req) { data, resp, _ in
            defer { sem.signal() }
            guard let http = resp as? HTTPURLResponse, http.statusCode == 200,
                  let data = data,
                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                return
            }
            if (obj["ok"] as? Bool) == true && (obj["service"] as? String) == "Thalix Vision" {
                ok = true
            }
        }
        task.resume()
        _ = sem.wait(timeout: .now() + 0.9)
        return ok
    }

    static func getLocalSubnetPrefix() -> String? {
        var ifaddr: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&ifaddr) == 0, let first = ifaddr else { return nil }
        defer { freeifaddrs(ifaddr) }

        var fallback: String?
        var cur: UnsafeMutablePointer<ifaddrs>? = first
        while let ptr = cur {
            let iface = ptr.pointee
            let flags = Int32(iface.ifa_flags)
            let isUp = (flags & IFF_UP) != 0
            let isLoopback = (flags & IFF_LOOPBACK) != 0
            if isUp && !isLoopback, let sa = iface.ifa_addr, sa.pointee.sa_family == UInt8(AF_INET) {
                var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
                if getnameinfo(sa, socklen_t(sa.pointee.sa_len), &host, socklen_t(host.count), nil, 0, NI_NUMERICHOST) == 0 {
                    let ip = String(cString: host)
                    if !ip.hasPrefix("169.254.") {
                        let parts = ip.split(separator: ".")
                        if parts.count == 4 {
                            let prefix = "\(parts[0]).\(parts[1]).\(parts[2])"
                            let name = String(cString: iface.ifa_name)
                            if name == "en0" { return prefix }
                            if fallback == nil { fallback = prefix }
                        }
                    }
                }
            }
            cur = iface.ifa_next
        }
        return fallback
    }

    static func discoverLanServer(port: Int, completion: @escaping (String?) -> Void) {
        DispatchQueue.global(qos: .userInitiated).async {
            if let udpIp = discoverUdpBeacon() {
                DispatchQueue.main.async { completion(udpIp) }
                return
            }
            guard let prefix = getLocalSubnetPrefix() else {
                DispatchQueue.main.async { completion(nil) }
                return
            }
            let lock = NSLock()
            var found: String?
            let group = DispatchGroup()
            let sem = DispatchSemaphore(value: 32)

            for i in 1...254 {
                lock.lock()
                let alreadyFound = found != nil
                lock.unlock()
                if alreadyFound { break }

                sem.wait()
                group.enter()
                let candidate = "\(prefix).\(i)"
                DispatchQueue.global(qos: .utility).async {
                    defer {
                        sem.signal()
                        group.leave()
                    }
                    lock.lock()
                    let done = found != nil
                    lock.unlock()
                    if done { return }
                    if isThalixServerAlive(ip: candidate, port: port) {
                        lock.lock()
                        if found == nil { found = candidate }
                        lock.unlock()
                    }
                }
            }
            _ = group.wait(timeout: .now() + 4.5)
            DispatchQueue.main.async { completion(found) }
        }
    }
}
