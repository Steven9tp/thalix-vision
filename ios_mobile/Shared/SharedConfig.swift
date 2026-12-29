import Foundation

enum SharedConfig {
    static let appGroupID = "group.com.thalix.vision.ios"
    static let broadcastExtensionBundleID = "com.thalix.vision.ios.broadcast"

    static let statusChangedNotification = "com.thalix.vision.ios.statusChanged"
    static let stopBroadcastNotification = "com.thalix.vision.ios.stopBroadcast"

    static let keyServerIP = "server_ip"
    static let keyServerPort = "server_port"
    static let keyPcId = "pc_id"
    static let keyPcName = "pc_name"
    static let keyDeviceToken = "device_token"
    static let keyShareStatus = "share_status"
    static let keyShareRunning = "share_running"
    static let keyShareHeartbeat = "share_heartbeat"
    static let keyStopRequested = "stop_requested"

    static var sharedDefaults: UserDefaults {
        return UserDefaults(suiteName: appGroupID) ?? UserDefaults.standard
    }

    static func postDarwinNotification(_ name: String) {
        let center = CFNotificationCenterGetDarwinNotifyCenter()
        CFNotificationCenterPostNotification(
            center,
            CFNotificationName(name as CFString),
            nil,
            nil,
            true
        )
    }
}
