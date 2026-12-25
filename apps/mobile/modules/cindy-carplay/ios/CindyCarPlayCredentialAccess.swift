import Foundation
import Security

enum CindyCarPlayCredentialAccess {
  static func protection(for key: String) -> String? {
    if key == "xdt.mobile.deviceId"
      || key.range(of: "^cindy\\.agent-net\\.official\\.v2\\.[a-f0-9]{64}$", options: .regularExpression) != nil
      || key.range(of: "^cindy\\.selfHostedRelay\\.credential\\.v2\\.[a-f0-9]{32}$", options: .regularExpression) != nil {
      return kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String
    }
    if key == "cindy.mobile.auth.session.v1" || key == "cindy.mobile.auth.accounts.v1" {
      return kSecAttrAccessibleAfterFirstUnlock as String
    }
    return nil
  }

  static func isUnconstrainedAccessControl(
    _ value: Any?,
    accessible: String,
    describe: (CFTypeRef) -> String? = { CFCopyDescription($0) as String? }
  ) -> Bool {
    guard let value else { return true }
    let ref = value as AnyObject
    guard CFGetTypeID(ref) == SecAccessControlGetTypeID() else { return false }
    if let plain = SecAccessControlCreateWithFlags(nil, accessible as CFString, [], nil),
       CFEqual(ref, plain) {
      return true
    }
    return describe(ref) == "<SecAccessControlRef: \(accessible)>"
  }

  static func prepare(
    unlocked: Bool,
    query: ([String: Any]) -> (OSStatus, [[String: Any]]) = { query in
      var result: CFTypeRef?
      let status = SecItemCopyMatching(query as CFDictionary, &result)
      return (status, result as? [[String: Any]] ?? [])
    },
    update: ([String: Any], [String: Any]) -> OSStatus = {
      SecItemUpdate($0 as CFDictionary, $1 as CFDictionary)
    }
  ) throws -> Bool {
    var foundDevice = false
    for service in ["app:no-auth", "app"] {
      let (status, items) = query([
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: service,
        kSecReturnAttributes as String: true,
        kSecMatchLimit as String: kSecMatchLimitAll,
      ])
      if status == errSecItemNotFound { continue }
      if status == errSecInteractionNotAllowed { return false }
      guard status == errSecSuccess else { throw failure(status) }
      for item in items {
        guard let account = item[kSecAttrAccount as String],
          let key = (account as? String) ?? (account as? Data).flatMap({ String(data: $0, encoding: .utf8) }),
          item[kSecAttrGeneric as String] as? Data == Data(key.utf8),
          let target = protection(for: key) else { continue }
        if key == "xdt.mobile.deviceId" { foundDevice = true }
        let current = item[kSecAttrAccessible as String] as? String
        if current == target { continue }
        guard unlocked,
          let current,
          current == kSecAttrAccessibleWhenUnlocked as String
            || current == kSecAttrAccessibleWhenUnlockedThisDeviceOnly as String,
          isUnconstrainedAccessControl(item[kSecAttrAccessControl as String], accessible: current) else {
          return false
        }
        var match: [String: Any] = [
          kSecClass as String: kSecClassGenericPassword,
          kSecAttrService as String: service,
          kSecAttrAccount as String: account,
          kSecAttrGeneric as String: Data(key.utf8),
        ]
        if let group = item[kSecAttrAccessGroup as String] { match[kSecAttrAccessGroup as String] = group }
        let changed = update(match, [kSecAttrAccessible as String: target])
        if changed == errSecInteractionNotAllowed { return false }
        guard changed == errSecSuccess || changed == errSecItemNotFound else { throw failure(changed) }
      }
    }
    return unlocked || foundDevice
  }

  private static func failure(_ status: OSStatus) -> NSError {
    NSError(domain: "CindyCarPlayCredentialAccess", code: Int(status), userInfo: nil)
  }
}
