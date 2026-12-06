import Foundation
#if canImport(Security)
import Security
#endif

/// Known desktop host cached inside the Watch's standalone auth bundle so the
/// Watch knows which computers belong to the user even before presence arrives.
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

/// Companion metadata cached for standalone voice call initiation when iPhone is away.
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

/// Scoped standalone credential bundle provisioned automatically from the paired
/// iPhone over WatchConnectivity and stored exclusively in Watch Keychain
/// (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`).
///
/// Security boundary:
/// - Never carries long-lived account refresh tokens or model provider API keys.
/// - Never written to UserDefaults, App Group plist, or logs.
/// - Immediately wiped on sign-out, account switch, or explicit revocation.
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

  public func isValid(nowMs: Int64, expirySkewMs: Int64 = 30_000) -> Bool {
    guard version == 1,
          !accountId.isEmpty,
          !accessToken.isEmpty,
          authScheme == "Bearer",
          relayWsUrl.hasPrefix("wss://") || relayWsUrl.hasPrefix("ws://") else {
      return false
    }
    return expiresAtMs - nowMs > expirySkewMs
  }

  /// True when the credential should be refreshed proactively while iPhone is nearby.
  public func needsProximityRefresh(nowMs: Int64, refreshWindowMs: Int64 = 15 * 60 * 1_000) -> Bool {
    expiresAtMs - nowMs <= refreshWindowMs
  }

  public static func fromDictionary(_ dict: [String: Any]) -> CindyWatchStandaloneCredential? {
    guard let version = dict["version"] as? Int, version == 1,
          let accountId = (dict["accountId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
          !accountId.isEmpty,
          let realm = dict["realm"] as? String,
          ["cn", "global", "dev"].contains(realm),
          let relayWsUrl = (dict["relayWsUrl"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
          relayWsUrl.hasPrefix("wss://") || relayWsUrl.hasPrefix("ws://"),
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
    return CindyWatchStandaloneCredential(
      version: version,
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
  }

  private static func int64Value(_ raw: Any?) -> Int64? {
    if let v = raw as? Int64 { return v }
    if let v = raw as? Int { return Int64(v) }
    if let v = raw as? Double, v.isFinite, v >= 0 { return Int64(v.rounded()) }
    if let v = raw as? NSNumber { return v.int64Value }
    return nil
  }
}

/// Non-secret status summary exposed to Watch UI & diagnostics.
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
/// Watch Keychain credential store using `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`
/// so standalone access tokens survive wrist locking without ever migrating to iCloud backups.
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

  public func save(_ data: Data) -> Bool {
    _ = clear()
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: account,
      kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
      kSecValueData as String: data,
    ]
    let status = SecItemAdd(query as CFDictionary, nil)
    return status == errSecSuccess
  }

  public func load() -> Data? {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: account,
      kSecReturnData as String: true,
      kSecMatchLimit as String: kSecMatchLimitOne,
    ]
    var item: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &item)
    guard status == errSecSuccess, let data = item as? Data else { return nil }
    return data
  }

  public func clear() -> Bool {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: account,
    ]
    let status = SecItemDelete(query as CFDictionary)
    return status == errSecSuccess || status == errSecItemNotFound
  }
}
#endif

/// Manages the lifecycle of Watch standalone credentials (sync, expiry check, revocation).
public final class CindyWatchStandaloneAuthManager {
  private let storage: CindyWatchCredentialStorage
  private let encoder = JSONEncoder()
  private let decoder = JSONDecoder()
  private var cached: CindyWatchStandaloneCredential?

  public init(storage: CindyWatchCredentialStorage) {
    self.storage = storage
    if let data = storage.load(),
       let decoded = try? decoder.decode(CindyWatchStandaloneCredential.self, from: data) {
      self.cached = decoded
    }
  }

  @discardableResult
  public func store(_ credential: CindyWatchStandaloneCredential) -> Bool {
    guard let data = try? encoder.encode(credential), storage.save(data) else {
      return false
    }
    cached = credential
    return true
  }

  public func currentCredential() -> CindyWatchStandaloneCredential? {
    cached
  }

  public func validCredential(nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1_000)) -> CindyWatchStandaloneCredential? {
    guard let cred = cached, cred.isValid(nowMs: nowMs) else { return nil }
    return cred
  }

  @discardableResult
  public func revoke(matchingAccountId: String? = nil) -> Bool {
    if let target = matchingAccountId, let current = cached, current.accountId != target {
      return false
    }
    cached = nil
    return storage.clear()
  }

  public func status(nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1_000)) -> CindyWatchStandaloneStatus {
    guard let cred = cached else {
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

/// Pure Swift encoder/decoder for Cindy's Device-Link v1 JSON relay envelopes so
/// watchOS standalone mode reuses the exact production wire protocol over WebSocket.
public enum CindyWatchDeviceLinkWire {
  public static let protocolVersion = 1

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
          let version = obj["v"] as? Int, version == protocolVersion,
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
