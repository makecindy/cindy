import Foundation
#if canImport(Security)
import Security
#endif

public struct CindyWatchStandaloneHost: Codable, Sendable, Equatable {
  public let deviceId: String
  public let name: String
  public let online: Bool

  public init(deviceId: String, name: String, online: Bool) {
    self.deviceId = deviceId
    self.name = name
    self.online = online
  }
}

public struct CindyWatchStandaloneCompanion: Codable, Sendable, Equatable {
  public let id: String
  public let name: String
  public let monogram: String
  public let hostName: String?
  public let hostOnline: Bool
  public let deviceId: String?
  public let botId: String?
  public let canonicalSessionId: String?

  public init(
    id: String,
    name: String,
    monogram: String,
    hostName: String? = nil,
    hostOnline: Bool = true,
    deviceId: String? = nil,
    botId: String? = nil,
    canonicalSessionId: String? = nil
  ) {
    self.id = id
    self.name = name
    self.monogram = monogram
    self.hostName = hostName
    self.hostOnline = hostOnline
    self.deviceId = deviceId
    self.botId = botId
    self.canonicalSessionId = canonicalSessionId
  }
}

public struct CindyWatchStandaloneCredential: Codable, Sendable, Equatable {
  public let version: Int
  public let accountId: String
  public let realm: String
  public let relayWsUrl: String
  public let authScheme: String
  public let accessToken: String
  public let issuedAtMs: Int64
  public let expiresAtMs: Int64
  public let primaryDeviceId: String?
  public let knownHosts: [CindyWatchStandaloneHost]
  public let companions: [CindyWatchStandaloneCompanion]

  public init(
    version: Int = 1,
    accountId: String,
    realm: String,
    relayWsUrl: String,
    authScheme: String = "Bearer",
    accessToken: String,
    issuedAtMs: Int64,
    expiresAtMs: Int64,
    primaryDeviceId: String? = nil,
    knownHosts: [CindyWatchStandaloneHost] = [],
    companions: [CindyWatchStandaloneCompanion] = []
  ) {
    self.version = version
    self.accountId = accountId
    self.realm = realm
    self.relayWsUrl = relayWsUrl
    self.authScheme = authScheme
    self.accessToken = accessToken
    self.issuedAtMs = issuedAtMs
    self.expiresAtMs = expiresAtMs
    self.primaryDeviceId = primaryDeviceId
    self.knownHosts = knownHosts
    self.companions = companions
  }

  var relayURL: URL? {
    guard let parts = URLComponents(string: relayWsUrl), parts.scheme == "wss",
          parts.host?.isEmpty == false, parts.user == nil, parts.password == nil,
          parts.query == nil, parts.fragment == nil,
          parts.percentEncodedPath.hasSuffix("/api/device-link/ws") else { return nil }
    return parts.url
  }

  var isWellFormed: Bool {
    version == 1 && ["cn", "global", "dev"].contains(realm)
      && !accountId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      && !accessToken.isEmpty && accessToken.utf8.allSatisfy { (33...126).contains($0) }
      && authScheme == "Bearer" && relayURL != nil
      && issuedAtMs >= 0 && expiresAtMs > issuedAtMs && expiresAtMs <= 9_007_199_254_740_991
  }

  func permits(_ deviceId: String) -> Bool {
    !deviceId.isEmpty && (knownHosts.contains { $0.deviceId == deviceId }
      || primaryDeviceId == deviceId || companions.contains { $0.deviceId == deviceId })
  }

  public func isValid(nowMs: Int64, expirySkewMs: Int64 = 30_000) -> Bool {
    isWellFormed && nowMs >= 0 && issuedAtMs - nowMs <= 300_000
      && expiresAtMs - nowMs > max(0, expirySkewMs)
  }

  public func needsProximityRefresh(nowMs: Int64, refreshWindowMs: Int64 = 15 * 60 * 1_000) -> Bool {
    !isValid(nowMs: nowMs, expirySkewMs: refreshWindowMs)
  }

  public static func fromDictionary(_ dict: [String: Any]) -> CindyWatchStandaloneCredential? {
    guard Self.int64Value(dict["version"]) == 1,
          let accountId = (dict["accountId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
          !accountId.isEmpty,
          let realm = dict["realm"] as? String,
          ["cn", "global", "dev"].contains(realm),
          let relayWsUrl = (dict["relayWsUrl"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
          let authScheme = dict["authScheme"] as? String, authScheme == "Bearer",
          let accessToken = (dict["accessToken"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
          !accessToken.isEmpty,
          let issuedAtMs = Self.int64Value(dict["issuedAtMs"]),
          let expiresAtMs = Self.int64Value(dict["expiresAtMs"]) else {
      return nil
    }
    let primaryDeviceId = (dict["primaryDeviceId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
    let rawHosts = (dict["knownHosts"] as? [[String: Any]]) ?? []
    let knownHosts: [CindyWatchStandaloneHost] = rawHosts.compactMap { row in
      guard let deviceId = row["deviceId"] as? String, !deviceId.isEmpty,
            let name = row["name"] as? String, !name.isEmpty else { return nil }
      return CindyWatchStandaloneHost(
        deviceId: deviceId,
        name: name,
        online: (row["online"] as? Bool) ?? false
      )
    }
    let rawCompanions = (dict["companions"] as? [[String: Any]]) ?? []
    let companions: [CindyWatchStandaloneCompanion] = rawCompanions.compactMap { row in
      guard let id = row["id"] as? String, !id.isEmpty,
            let name = row["name"] as? String, !name.isEmpty else { return nil }
      return CindyWatchStandaloneCompanion(
        id: id,
        name: name,
        monogram: (row["monogram"] as? String) ?? String(name.prefix(1)),
        hostName: row["hostName"] as? String,
        hostOnline: (row["hostOnline"] as? Bool) ?? true,
        deviceId: row["deviceId"] as? String,
        botId: row["botId"] as? String,
        canonicalSessionId: row["canonicalSessionId"] as? String
      )
    }
    let credential = CindyWatchStandaloneCredential(
      version: 1,
      accountId: accountId,
      realm: realm,
      relayWsUrl: relayWsUrl,
      authScheme: authScheme,
      accessToken: accessToken,
      issuedAtMs: issuedAtMs,
      expiresAtMs: expiresAtMs,
      primaryDeviceId: primaryDeviceId?.isEmpty == false ? primaryDeviceId : nil,
      knownHosts: knownHosts,
      companions: companions
    )
    return credential.isWellFormed ? credential : nil
  }

  fileprivate static func int64Value(_ raw: Any?) -> Int64? {
    guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
    return Int64(exactly: number.doubleValue)
  }
}

public struct CindyWatchStandaloneStatus: Sendable, Equatable {
  public let provisioned: Bool
  public let valid: Bool
  public let expiresAtMs: Int64?
  public let realm: String?
  public let accountId: String?
  public let reason: String

  public init(
    provisioned: Bool,
    valid: Bool,
    expiresAtMs: Int64? = nil,
    realm: String? = nil,
    accountId: String? = nil,
    reason: String
  ) {
    self.provisioned = provisioned
    self.valid = valid
    self.expiresAtMs = expiresAtMs
    self.realm = realm
    self.accountId = accountId
    self.reason = reason
  }
}

public protocol CindyWatchCredentialStorage: AnyObject {
  func save(_ data: Data) -> Bool
  func load() -> Data?
  func clear() -> Bool
}

public final class CindyWatchMemoryCredentialStore: CindyWatchCredentialStorage {
  private var stored: Data?
  public init() {}
  public func save(_ data: Data) -> Bool {
    stored = data
    return true
  }
  public func load() -> Data? { stored }
  public func clear() -> Bool {
    stored = nil
    return true
  }
}

#if canImport(Security)
public final class CindyWatchKeychainCredentialStore: CindyWatchCredentialStorage {
  private let service: String
  private let account: String

  public init(
    service: String = "app.cindy.watch.standalone-auth",
    account: String = "active-account-v1"
  ) {
    self.service = service
    self.account = account
  }

  private var query: [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: account,
    ]
  }

  public func save(_ data: Data) -> Bool {
    let attributes: [String: Any] = [
      kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
      kSecValueData as String: data,
    ]
    let status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
    if status != errSecItemNotFound { return status == errSecSuccess }
    let item = query.merging(attributes) { _, new in new }
    return SecItemAdd(item as CFDictionary, nil) == errSecSuccess
  }

  public func load() -> Data? {
    var lookup = query
    lookup[kSecReturnData as String] = true
    lookup[kSecReturnAttributes as String] = true
    lookup[kSecMatchLimit as String] = kSecMatchLimitOne
    var item: CFTypeRef?
    guard SecItemCopyMatching(lookup as CFDictionary, &item) == errSecSuccess,
          let attributes = item as? [String: Any],
          let data = attributes[kSecValueData as String] as? Data else { return nil }
    if attributes[kSecAttrAccessible as String] as? String != (kSecAttrAccessibleWhenUnlockedThisDeviceOnly as String) {
      guard save(data) else { return nil }
      var migrated: CFTypeRef?
      guard SecItemCopyMatching(lookup as CFDictionary, &migrated) == errSecSuccess else { return nil }
    }
    return data
  }

  public func clear() -> Bool {
    let status = SecItemDelete(query as CFDictionary)
    return status == errSecSuccess || status == errSecItemNotFound
  }
}
#endif

public final class CindyWatchStandaloneAuthManager {
  private let storage: CindyWatchCredentialStorage
  private let encoder = JSONEncoder()
  private let decoder = JSONDecoder()
  private var revoked = false

  public init(storage: CindyWatchCredentialStorage) {
    self.storage = storage
  }

  @discardableResult
  public func store(_ credential: CindyWatchStandaloneCredential) -> Bool {
    guard credential.isWellFormed else { return false }
    if let current = currentCredential() {
      guard current.issuedAtMs <= credential.issuedAtMs else { return false }
      if current == credential { return true }
    }
    guard let data = try? encoder.encode(credential), storage.save(data) else { return false }
    revoked = false
    return true
  }

  public func currentCredential() -> CindyWatchStandaloneCredential? {
    guard !revoked, let data = storage.load(),
          let credential = try? decoder.decode(CindyWatchStandaloneCredential.self, from: data),
          credential.isWellFormed else { return nil }
    return credential
  }

  public func validCredential(nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1_000)) -> CindyWatchStandaloneCredential? {
    guard let cred = currentCredential(), cred.isValid(nowMs: nowMs) else { return nil }
    return cred
  }

  @discardableResult
  public func revoke(matchingAccountId: String? = nil) -> Bool {
    if let target = matchingAccountId, let current = currentCredential(), current.accountId != target {
      return false
    }
    revoked = true
    return storage.clear()
  }

  public func status(nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1_000)) -> CindyWatchStandaloneStatus {
    guard let cred = currentCredential() else {
      return CindyWatchStandaloneStatus(
        provisioned: false,
        valid: false,
        reason: "not_provisioned"
      )
    }
    let valid = cred.isValid(nowMs: nowMs)
    return CindyWatchStandaloneStatus(
      provisioned: true,
      valid: valid,
      expiresAtMs: cred.expiresAtMs,
      realm: cred.realm,
      accountId: cred.accountId,
      reason: valid ? "ready" : "expired"
    )
  }
}

public enum CindyWatchDeviceLinkWire {
  public static let protocolVersion = 1

  static func flag(_ value: Any?) -> Bool? {
    guard let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else { return nil }
    return number.boolValue
  }

  static func acceptsHello(_ envelope: [String: Any], accountId: String) -> Bool {
    guard envelope["kind"] as? String == "hello-ack", envelope["src"] == nil,
          let payload = envelope["payload"] as? [String: Any],
          CindyWatchStandaloneCredential.int64Value(payload["serverProtocolVersion"]) == Int64(protocolVersion),
          payload["userId"] as? String == accountId,
          let deviceId = payload["deviceId"] as? String, !deviceId.isEmpty else { return false }
    return true
  }

  public static func encodeHello(
    deviceName: String,
    appVersion: String
  ) -> String? {
    encodeEnvelope([
      "v": protocolVersion,
      "kind": "hello",
      "payload": [
        "deviceName": deviceName,
        "platform": "watchos",
        "app": "cindy-watch",
        "appVersion": appVersion,
        "remoteControlEnabled": false,
        "busy": false,
      ],
    ])
  }

  public static func encodePing(id: String) -> String? {
    encodeEnvelope([
      "v": protocolVersion,
      "kind": "ping",
      "id": id,
    ])
  }

  public static func encodeLinkOpen(
    id: String,
    dst: String,
    controllerName: String,
    appVersion: String
  ) -> String? {
    encodeEnvelope([
      "v": protocolVersion,
      "kind": "link-open",
      "id": id,
      "dst": dst,
      "payload": [
        "controllerName": controllerName,
        "protocolVersion": protocolVersion,
        "appVersion": appVersion,
        "capabilities": ["background-link-v1"],
      ],
    ])
  }

  public static func encodeInvoke(
    id: String,
    dst: String,
    channel: String,
    args: [Any]
  ) -> String? {
    encodeEnvelope([
      "v": protocolVersion,
      "kind": "invoke",
      "id": id,
      "dst": dst,
      "payload": [
        "channel": channel,
        "args": args,
      ],
    ])
  }

  public static func decodeEnvelope(_ text: String) -> [String: Any]? {
    guard let data = text.data(using: .utf8),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          obj["providerShare"] == nil, obj["sharedTask"] == nil,
          CindyWatchStandaloneCredential.int64Value(obj["v"]) == Int64(protocolVersion),
          let kind = obj["kind"] as? String, !kind.isEmpty else {
      return nil
    }
    return obj
  }

  private static func encodeEnvelope(_ dict: [String: Any]) -> String? {
    guard JSONSerialization.isValidJSONObject(dict),
          let data = try? JSONSerialization.data(withJSONObject: dict) else {
      return nil
    }
    return String(data: data, encoding: .utf8)
  }
}

struct CindyWatchTaskActivityCounts: Decodable, Equatable {
  let schemaVersion: Int
  let accountId: String
  let version: String
  let complete: Bool
  let waitingCount: Int
  let runningCount: Int
  let unreadCount: Int
  let badgeCount: Int

  static func parse(_ data: Data, accountId: String) -> Self? {
    guard let value = try? JSONDecoder().decode(Self.self, from: data), value.schemaVersion == 1,
          value.accountId == accountId, value.complete, !value.version.isEmpty,
          value.version.utf8.allSatisfy({ (48...57).contains($0) }),
          value.waitingCount >= 0, value.runningCount >= 0, value.unreadCount >= 0, value.badgeCount >= 0,
          value.badgeCount - value.unreadCount == value.waitingCount else { return nil }
    return value
  }
}
