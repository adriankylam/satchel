import Foundation
import Security
import CoreLocation
#if canImport(ActivityKit)
import ActivityKit
#endif

// Shared by the app and its widgets (Home Screen widgets and the navigation Live Activity):
// what the widgets need, kept in a Keychain group both can read. The app writes it; the
// widgets only read.

struct SharedPoint: Codable, Hashable {
    var name: String
    var lat: Double
    var lng: Double
    var coordinate: CLLocationCoordinate2D { CLLocationCoordinate2D(latitude: lat, longitude: lng) }
}

struct SharedState: Codable {
    var server: URL?
    var token: String?
    var home: SharedPoint?
    var work: SharedPoint?
    var parked: SharedPoint?
    var parkedAt: Date?
    var here: SharedPoint?
}

enum SharedBox {
    static let service = "com.adrianlam.chow.shared"

    /// "<team id>.com.adrianlam.chow.shared", worked out from where this target's own items go.
    static let group: String? = {
        let probe: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "com.adrianlam.chow.probe",
            kSecAttrAccount as String: "probe",
            kSecReturnAttributes as String: true,
        ]
        var out: AnyObject?
        var status = SecItemCopyMatching(probe as CFDictionary, &out)
        if status == errSecItemNotFound {
            var add = probe
            add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            status = SecItemAdd(add as CFDictionary, &out)
        }
        guard status == errSecSuccess, let attrs = out as? [String: Any],
              let own = attrs[kSecAttrAccessGroup as String] as? String,
              let dot = own.firstIndex(of: "."), own.distance(from: own.startIndex, to: dot) == 10 else { return nil }
        return String(own[..<dot]) + ".com.adrianlam.chow.shared"
    }()

    private static func base() -> [String: Any] {
        var q: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: "state"]
        if let group { q[kSecAttrAccessGroup as String] = group }
        return q
    }

    static func load() -> SharedState {
        var q = base()
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: AnyObject?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let data = out as? Data,
              let s = try? JSONDecoder().decode(SharedState.self, from: data) else { return SharedState() }
        return s
    }

    /// Changes the shared state (app only).
    static func update(_ change: (inout SharedState) -> Void) {
        var s = load()
        change(&s)
        guard let data = try? JSONEncoder().encode(s) else { return }
        let q = base()
        let status = SecItemUpdate(q as CFDictionary, [kSecValueData as String: data] as CFDictionary)
        if status == errSecItemNotFound {
            var add = q
            add[kSecValueData as String] = data
            add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            SecItemAdd(add as CFDictionary, nil)
        }
    }

    static func clear() { SecItemDelete(base() as CFDictionary) }
}

#if canImport(ActivityKit)
/// The navigation Live Activity (Lock Screen and Dynamic Island): the next turn and arrival time.
struct NavActivityAttributes: ActivityAttributes {
    struct ContentState: Codable, Hashable {
        var instruction: String
        var metres: Double
        var arrival: Date
        var symbol: String
    }
    var destination: String
    var mode: String
}
#endif
