import Foundation
import Security
import UserNotifications

enum NotificationRetirement {
  private static let lock = NSLock()
  private static let service = "cindy.notification-retired"
  private static let prefixProbeService = "app.cindy.agent-net.keychain-prefix-probe"
  private static var cachedAccessGroup: String?
  private static func normalizeConfiguredGroup(_ raw: String?) -> String? {
    guard let raw else { return nil }
    var value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    for placeholder in ["$(AppIdentifierPrefix)", "$(TeamIdentifierPrefix)", "${AppIdentifierPrefix}", "${TeamIdentifierPrefix}"] {
      if value.hasPrefix(placeholder) { value = String(value.dropFirst(placeholder.count)) }
    }
    while value.hasPrefix(".") { value.removeFirst() }
    return value.isEmpty ? nil : value
  }
  private static func isAppIdentifierPrefix(_ value: String) -> Bool {
    value.count == 10 && value.unicodeScalars.allSatisfy {
      ($0.value >= 65 && $0.value <= 90) || ($0.value >= 48 && $0.value <= 57)
    }
  }
  static func resolveAccessGroup(configured raw: String?, defaultGroup: () -> String?) -> String? {
    guard let configured = normalizeConfiguredGroup(raw) else { return nil }
    if let dot = configured.firstIndex(of: "."), isAppIdentifierPrefix(String(configured[..<dot])) { return configured }
    guard let detected = defaultGroup(), !detected.isEmpty else { return nil }
    if detected == configured || detected.hasSuffix("." + configured) { return detected }
    if let dot = detected.firstIndex(of: ".") {
      let prefix = String(detected[..<dot])
      if isAppIdentifierPrefix(prefix) { return prefix + "." + configured }
    }
    return nil
  }
  private static func probeDefaultAccessGroup() -> String? {
    let base: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: prefixProbeService,
      kSecAttrAccount as String: "prefix",
      kSecAttrSynchronizable as String: false,
    ]
    var lookup = base
    lookup[kSecReturnAttributes as String] = true
    var result: CFTypeRef?
    var status = SecItemCopyMatching(lookup as CFDictionary, &result)
    if status == errSecItemNotFound {
      var insert = base
      insert[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
      insert[kSecValueData as String] = Data()
      insert[kSecReturnAttributes as String] = true
      status = SecItemAdd(insert as CFDictionary, &result)
      if status == errSecDuplicateItem || (status == errSecSuccess && (result as? [String: Any]) == nil) {
        result = nil
        status = SecItemCopyMatching(lookup as CFDictionary, &result)
      }
    }
    guard status == errSecSuccess, let attributes = result as? [String: Any] else { return nil }
    return attributes[kSecAttrAccessGroup as String] as? String
  }
  private static func accessGroup() -> String? {
    lock.lock(); defer { lock.unlock() }
    if let cachedAccessGroup { return cachedAccessGroup }
    let configured = Bundle.main.object(forInfoDictionaryKey: "CindyAgentNetKeychainGroup") as? String
    let resolved = resolveAccessGroup(configured: configured, defaultGroup: probeDefaultAccessGroup)
    if let resolved { cachedAccessGroup = resolved }
    return resolved
  }
  private static func query(_ recipient: String, _ id: String) -> [String: Any]? {
    guard !recipient.isEmpty, recipient.utf8.count <= 256, UUID(uuidString: id) != nil,
      let group = accessGroup(), !group.isEmpty else { return nil }
    return [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
      kSecAttrAccount as String: recipient + ":" + id.lowercased(), kSecAttrAccessGroup as String: group]
  }
  static func isRetired(_ data: [AnyHashable: Any]) -> Bool {
    guard let recipient = data["recipientId"] as? String, let id = data["notificationId"] as? String,
      var q = query(recipient, id) else { return false }
    q[kSecReturnData as String] = true
    var result: CFTypeRef?
    guard SecItemCopyMatching(q as CFDictionary, &result) == errSecSuccess,
      let bytes = result as? Data, let text = String(data: bytes, encoding: .utf8),
      let expiry = Double(text) else { return false }
    if expiry > Date().timeIntervalSince1970 { return true }
    q.removeValue(forKey: kSecReturnData as String)
    SecItemDelete(q as CFDictionary)
    return false
  }
  static func retire(_ data: [AnyHashable: Any], completion: @escaping () -> Void) {
    guard let recipient = data["recipientId"] as? String, let ids = data["dismissIds"] as? [String],
      !ids.isEmpty, ids.count <= 50 else { completion(); return }
    if var all = query(recipient, ids[0]) {
      all.removeValue(forKey: kSecAttrAccount as String)
      all[kSecReturnAttributes as String] = true
      all[kSecReturnData as String] = true
      all[kSecMatchLimit as String] = kSecMatchLimitAll
      var found: CFTypeRef?
      if SecItemCopyMatching(all as CFDictionary, &found) == errSecSuccess, let rows = found as? [[String: Any]] {
        for row in rows {
          guard let bytes = row[kSecValueData as String] as? Data,
            let text = String(data: bytes, encoding: .utf8), let until = Double(text),
            until <= Date().timeIntervalSince1970,
            let account = row[kSecAttrAccount as String] as? String else { continue }
          var expired = all
          expired.removeValue(forKey: kSecReturnAttributes as String)
          expired.removeValue(forKey: kSecReturnData as String)
          expired.removeValue(forKey: kSecMatchLimit as String)
          expired[kSecAttrAccount as String] = account
          SecItemDelete(expired as CFDictionary)
        }
      }
    }
    let expiry = Data(String(Date().timeIntervalSince1970 + 30 * 86400).utf8)
    let valid = Set(ids.filter { query(recipient, $0) != nil }.map { $0.lowercased() })
    for id in valid {
      guard var q = query(recipient, id) else { continue }
      let update = [kSecValueData as String: expiry]
      if SecItemUpdate(q as CFDictionary, update as CFDictionary) == errSecItemNotFound {
        q[kSecValueData as String] = expiry
        q[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        SecItemAdd(q as CFDictionary, nil)
      }
    }
    UNUserNotificationCenter.current().getDeliveredNotifications { notifications in
      let identifiers = notifications.compactMap { notification -> String? in
        let info = notification.request.content.userInfo
        guard info["recipientId"] as? String == recipient,
          let id = info["notificationId"] as? String, valid.contains(id.lowercased()) else { return nil }
        return notification.request.identifier
      }
      UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: identifiers)
      completion()
    }
  }
}
