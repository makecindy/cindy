import Foundation
import UniformTypeIdentifiers

public struct CindyShortcutComputer: Codable, Sendable, Hashable {
  public let id: String
  public let name: String
  public let online: Bool
  public let platform: String?

  public init(id: String, name: String, online: Bool, platform: String? = nil) {
    self.id = id
    self.name = name
    self.online = online
    self.platform = platform
  }
}

public struct CindyShortcutCompanion: Codable, Sendable, Hashable {
  public let id: String
  public let botId: String
  public let name: String
  public let deviceId: String?
  public let hostName: String?
  public let hostOnline: Bool?
  public let isDefault: Bool?

  public init(
    id: String,
    botId: String,
    name: String,
    deviceId: String? = nil,
    hostName: String? = nil,
    hostOnline: Bool? = nil,
    isDefault: Bool? = nil
  ) {
    self.id = id
    self.botId = botId
    self.name = name
    self.deviceId = deviceId
    self.hostName = hostName
    self.hostOnline = hostOnline
    self.isDefault = isDefault
  }
}

public struct CindyShortcutTaskStatus: Codable, Sendable, Hashable {
  public let waitingCount: Int
  public let unreadCount: Int
  public let runningCount: Int
  public let updatedAtMs: Double
  public let topTaskTitle: String?
  public let topTaskDeviceName: String?
  public let topTaskLink: String?
  public let topTaskKind: String?

  public init(
    waitingCount: Int,
    unreadCount: Int,
    runningCount: Int,
    updatedAtMs: Double,
    topTaskTitle: String? = nil,
    topTaskDeviceName: String? = nil,
    topTaskLink: String? = nil,
    topTaskKind: String? = nil
  ) {
    self.waitingCount = waitingCount
    self.unreadCount = unreadCount
    self.runningCount = runningCount
    self.updatedAtMs = updatedAtMs
    self.topTaskTitle = topTaskTitle
    self.topTaskDeviceName = topTaskDeviceName
    self.topTaskLink = topTaskLink
    self.topTaskKind = topTaskKind
  }
}

public struct CindyShortcutCatalog: Codable, Sendable {
  public let version: Int
  public let accountId: String?
  public let updatedAtMs: Double
  public let defaultDeviceId: String?
  public let computers: [CindyShortcutComputer]
  public let companions: [CindyShortcutCompanion]
  public let taskStatus: CindyShortcutTaskStatus?

  public init(
    version: Int = 1,
    accountId: String?,
    updatedAtMs: Double,
    defaultDeviceId: String?,
    computers: [CindyShortcutComputer],
    companions: [CindyShortcutCompanion],
    taskStatus: CindyShortcutTaskStatus?
  ) {
    self.version = version
    self.accountId = accountId
    self.updatedAtMs = updatedAtMs
    self.defaultDeviceId = defaultDeviceId
    self.computers = computers
    self.companions = companions
    self.taskStatus = taskStatus
  }
}

public struct CindyShortcutStagedAttachment: Codable, Sendable {
  public let uri: String
  public let name: String
  public let mimeType: String
  public let size: Int
  public let kind: String

  public init(uri: String, name: String, mimeType: String, size: Int, kind: String) {
    self.uri = uri
    self.name = name
    self.mimeType = mimeType
    self.size = size
    self.kind = kind
  }
}

public struct CindyShortcutQuotaItem: Sendable {
  public let name: String
  public let kind: String
  public let value: String?
  public let unit: String?
  public let label: String?
  public let fill: Double
  public let reserve: Bool
  public let resetsAtMs: Double?
}

public struct CindyShortcutQuotaReading: Sendable {
  public let computerId: String
  public let computerName: String
  public let receivedAtMs: Double
  public let items: [CindyShortcutQuotaItem]
  public let todayTokens: Double?
  public let todayDate: String?
  public let needsDesktopUpdate: Bool
}

private struct StoredUsageWidgetEnvelope: Decodable {
  let version: Int
  let accountId: String?
  let autoDeviceId: String?
  let computers: [StoredUsageComputer]
  let states: [String: StoredUsageState]
}

private struct StoredUsageComputer: Decodable {
  let id: String
  let name: String
}

private struct StoredUsageState: Decodable {
  let kind: String
  let receivedAtMs: Double?
  let deviceName: String?
  let snapshot: StoredUsageSnapshot?
}

private struct StoredUsageSnapshot: Decodable {
  struct Routing: Decodable {
    struct Scope: Decodable {
      let id: String
      let sources: [StoredUsageSource]
    }
    let defaultScope: String
    let scopes: [Scope]
  }
  let routing: Routing?
  let sources: [StoredUsageSource]
  let usage: StoredUsageDaily?
}

private struct StoredUsageSource: Decodable {
  let kind: String
  let name: String
  let value: String?
  let unit: String?
  let label: String?
  let fill: Double
  let reserve: Bool?
  let resetsAtMs: Double?
}

private struct StoredUsageDaily: Decodable {
  let days: [String]
  let daily: [StoredUsageDay]
}

private struct StoredUsageDay: Decodable {
  let tokens: [Double]
}

public enum CindyShortcutsStore {
  public enum AttachmentError: Error {
    case tooManyFiles
    case invalidFileSize
  }

  public static let catalogFileName = "cindy-shortcuts-catalog.json"
  public static let usageSnapshotFileName = "usage-widget-snapshot.json"
  public static let attachmentsFolderName = "cindy-shortcut-attachments"
  public static let maxAttachments = 20
  public static let maxAttachmentBytes = 100 * 1024 * 1024
  private static let staleAttachmentAge: TimeInterval = 3600

  public static var appGroupId: String? {
    if let id = Bundle.main.object(forInfoDictionaryKey: "ExpoShareIntoAppGroupId") as? String, !id.isEmpty {
      return id
    }
    if let id = Bundle.main.object(forInfoDictionaryKey: "CindyAppGroupId") as? String, !id.isEmpty {
      return id
    }
    if let bundleId = Bundle.main.bundleIdentifier, !bundleId.isEmpty {
      return "group.\(bundleId)"
    }
    return nil
  }

  public static func containerURL() -> URL? {
    guard let group = appGroupId else { return nil }
    return FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)
  }

  public static func appURLScheme() -> String {
    if let explicit = Bundle.main.object(forInfoDictionaryKey: "CindyURLScheme") as? String, !explicit.isEmpty {
      return explicit
    }
    if let urlTypes = Bundle.main.object(forInfoDictionaryKey: "CFBundleURLTypes") as? [[String: Any]] {
      for entry in urlTypes {
        guard let schemes = entry["CFBundleURLSchemes"] as? [String] else { continue }
        for scheme in schemes where ["cindy", "cindycn", "cindydev"].contains(scheme.lowercased()) {
          return scheme
        }
      }
      for entry in urlTypes {
        guard let schemes = entry["CFBundleURLSchemes"] as? [String] else { continue }
        for scheme in schemes where !scheme.hasPrefix("com.googleusercontent.apps.") && !scheme.hasPrefix("wx") {
          return scheme
        }
      }
    }
    return "cindy"
  }

  @discardableResult
  public static func writeCatalogJSON(_ json: String) -> Bool {
    guard let root = containerURL() else { return false }
    let url = root.appendingPathComponent(catalogFileName)
    do {
      try Data(json.utf8).write(to: url, options: .atomic)
      return true
    } catch {
      return false
    }
  }

  public static func readCatalogJSON() -> String? {
    guard let root = containerURL() else { return nil }
    let url = root.appendingPathComponent(catalogFileName)
    guard let data = try? Data(contentsOf: url) else { return nil }
    return String(data: data, encoding: .utf8)
  }

  public static func loadCatalog(in root: URL? = containerURL()) -> CindyShortcutCatalog? {
    guard let root else { return nil }
    let url = root.appendingPathComponent(catalogFileName)
    guard let data = try? Data(contentsOf: url) else { return nil }
    return try? JSONDecoder().decode(CindyShortcutCatalog.self, from: data)
  }

  public static func clearCatalog() {
    guard let root = containerURL() else { return }
    let url = root.appendingPathComponent(catalogFileName)
    try? FileManager.default.removeItem(at: url)
  }

  public static func knownComputers() -> [CindyShortcutComputer] {
    if let catalog = loadCatalog(), !catalog.computers.isEmpty {
      return catalog.computers
    }
    guard let envelope = loadUsageEnvelope() else { return [] }
    return envelope.computers.map {
      CindyShortcutComputer(id: $0.id, name: $0.name, online: true, platform: nil)
    }
  }

  public static func knownCompanions() -> [CindyShortcutCompanion] {
    loadCatalog()?.companions ?? []
  }

  private static func currentCatalogAccountId(in root: URL?) -> String? {
    guard let accountId = loadCatalog(in: root)?.accountId?
      .trimmingCharacters(in: .whitespacesAndNewlines),
      !accountId.isEmpty
    else {
      return nil
    }
    return accountId
  }

  public static func loadCachedTaskStatus(
    expectedAccountId: String? = nil,
    in root: URL? = containerURL()
  ) -> CindyShortcutTaskStatus? {
    guard let catalog = loadCatalog(in: root),
          let currentAccountId = catalog.accountId?
            .trimmingCharacters(in: .whitespacesAndNewlines),
          !currentAccountId.isEmpty
    else {
      return nil
    }
    if let expectedAccountId {
      let trimmedExpected = expectedAccountId.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmedExpected.isEmpty, trimmedExpected == currentAccountId else { return nil }
    }
    return catalog.taskStatus
  }

  public static func loadCachedQuota(
    deviceId: String?,
    expectedAccountId: String? = nil,
    in root: URL? = containerURL()
  ) -> CindyShortcutQuotaReading? {
    guard let currentAccountId = currentCatalogAccountId(in: root) else { return nil }
    if let expectedAccountId {
      let trimmedExpected = expectedAccountId.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmedExpected.isEmpty, trimmedExpected == currentAccountId else { return nil }
    }
    guard let envelope = loadUsageEnvelope(in: root),
          let envelopeAccountId = envelope.accountId?
            .trimmingCharacters(in: .whitespacesAndNewlines),
          envelopeAccountId == currentAccountId
    else {
      return nil
    }
    let requested = (deviceId?.isEmpty == false && deviceId != "auto") ? deviceId : nil
    let chosenId = requested
      ?? envelope.autoDeviceId
      ?? envelope.computers.first?.id
    guard let computerId = chosenId, let state = envelope.states[computerId] else {
      return nil
    }
    let fallbackName = envelope.computers.first(where: { $0.id == computerId })?.name ?? computerId
    if state.kind == "update-desktop" {
      return CindyShortcutQuotaReading(
        computerId: computerId,
        computerName: state.deviceName ?? fallbackName,
        receivedAtMs: state.receivedAtMs ?? 0,
        items: [],
        todayTokens: nil,
        todayDate: nil,
        needsDesktopUpdate: true
      )
    }
    guard state.kind == "snapshot", let snapshot = state.snapshot else { return nil }
    let overview = snapshot.routing.flatMap { routing in
      routing.scopes.first(where: { $0.id == routing.defaultScope && !$0.sources.isEmpty })?.sources
    }
    let items = (overview ?? snapshot.sources).map {
      CindyShortcutQuotaItem(
        name: $0.name,
        kind: $0.kind,
        value: $0.value,
        unit: $0.unit,
        label: $0.label,
        fill: $0.fill,
        reserve: $0.reserve ?? false,
        resetsAtMs: $0.resetsAtMs
      )
    }
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.dateFormat = "yyyy-MM-dd"
    let today = formatter.string(from: Date())
    let todayTokens = snapshot.usage.flatMap { usage -> Double? in
      guard let index = usage.days.firstIndex(of: today), usage.daily.indices.contains(index) else {
        return nil
      }
      return usage.daily[index].tokens.filter(\.isFinite).reduce(0, +)
    }
    return CindyShortcutQuotaReading(
      computerId: computerId,
      computerName: state.deviceName ?? fallbackName,
      receivedAtMs: state.receivedAtMs ?? 0,
      items: items,
      todayTokens: todayTokens,
      todayDate: todayTokens == nil ? nil : today,
      needsDesktopUpdate: false
    )
  }

  private static func loadUsageEnvelope(in root: URL? = containerURL()) -> StoredUsageWidgetEnvelope? {
    guard let root else { return nil }
    let url = root.appendingPathComponent(usageSnapshotFileName)
    guard let data = try? Data(contentsOf: url) else { return nil }
    return try? JSONDecoder().decode(StoredUsageWidgetEnvelope.self, from: data)
  }

  public static func sanitizeFilename(_ raw: String, fallbackExtension: String?) -> String {
    let base = (raw as NSString).lastPathComponent
      .replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "\\", with: "_")
      .replacingOccurrences(of: ":", with: "_")
      .trimmingCharacters(in: .whitespacesAndNewlines)
    let cleaned = base.filter { scalar in
      guard let ascii = scalar.asciiValue else { return true }
      return ascii >= 32 && ascii != 127
    }
    var name = cleaned.isEmpty || cleaned == "." || cleaned == ".." ? "attachment" : cleaned
    if (name as NSString).pathExtension.isEmpty, let ext = fallbackExtension, !ext.isEmpty {
      name = "\(name).\(ext)"
    }
    if name.count > 120 {
      let ext = (name as NSString).pathExtension
      let stem = String((name as NSString).deletingPathExtension.prefix(100))
      name = ext.isEmpty ? stem : "\(stem).\(ext)"
    }
    return name
  }

  public static func stageAttachments(
    requestId: String,
    items: [(filename: String, mimeType: String, utType: UTType?, data: Data)]
  ) throws -> [CindyShortcutStagedAttachment] {
    guard !items.isEmpty else { return [] }
    guard items.count <= maxAttachments else { throw AttachmentError.tooManyFiles }
    guard items.allSatisfy({ (1...maxAttachmentBytes).contains($0.data.count) }) else {
      throw AttachmentError.invalidFileSize
    }
    guard let root = containerURL() else { throw POSIXError(.ENOENT) }
    sweepExpiredAttachments(in: root)
    let safeRequestId = sanitizeFilename(requestId, fallbackExtension: nil)
    let batchDir = root
      .appendingPathComponent(attachmentsFolderName, isDirectory: true)
      .appendingPathComponent(safeRequestId, isDirectory: true)
    try FileManager.default.createDirectory(at: batchDir, withIntermediateDirectories: true)

    var staged: [CindyShortcutStagedAttachment] = []
    for (index, item) in items.enumerated() {
      let ext = item.utType?.preferredFilenameExtension
      let safeName = sanitizeFilename(item.filename, fallbackExtension: ext)
      let uniqueName = "\(index + 1)-\(safeName)"
      let targetURL = batchDir.appendingPathComponent(uniqueName)
      try item.data.write(to: targetURL, options: .atomic)
      let isImage = item.mimeType.lowercased().hasPrefix("image/")
        || (item.utType?.conforms(to: .image) == true)
      staged.append(CindyShortcutStagedAttachment(
        uri: targetURL.absoluteString,
        name: safeName,
        mimeType: item.mimeType.isEmpty ? "application/octet-stream" : item.mimeType,
        size: item.data.count,
        kind: isImage ? "image" : "file"
      ))
    }
    return staged
  }

  public static func cleanupAttachments(requestId: String) {
    guard let root = containerURL() else { return }
    let safeRequestId = sanitizeFilename(requestId, fallbackExtension: nil)
    let batchDir = root
      .appendingPathComponent(attachmentsFolderName, isDirectory: true)
      .appendingPathComponent(safeRequestId, isDirectory: true)
    try? FileManager.default.removeItem(at: batchDir)
  }

  public static func sweepExpiredAttachments(in root: URL? = nil, now: Date = Date()) {
    guard let base = (root ?? containerURL())?.appendingPathComponent(attachmentsFolderName, isDirectory: true) else {
      return
    }
    guard let entries = try? FileManager.default.contentsOfDirectory(
      at: base,
      includingPropertiesForKeys: [.contentModificationDateKey],
      options: [.skipsHiddenFiles]
    ) else { return }
    for entry in entries {
      let modified = (try? entry.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate)
        ?? .distantPast
      if now.timeIntervalSince(modified) > staleAttachmentAge {
        try? FileManager.default.removeItem(at: entry)
      }
    }
  }

  public static func formatCompactTokens(_ tokens: Double) -> String {
    guard tokens.isFinite, tokens > 0 else { return "0" }
    if tokens >= 1_000_000_000 {
      return String(format: "%.1fB", tokens / 1_000_000_000)
    }
    if tokens >= 1_000_000 {
      return String(format: "%.1fM", tokens / 1_000_000)
    }
    if tokens >= 1_000 {
      return String(format: "%.1fK", tokens / 1_000)
    }
    return "\(Int(tokens.rounded()))"
  }

  public static func lowestSubscriptionPercent(from reading: CindyShortcutQuotaReading) -> Int? {
    let percentages = reading.items.compactMap { item -> Int? in
      guard item.kind == "subscription" else { return nil }
      if item.reserve { return 0 }
      guard item.unit == "%", item.fill.isFinite else { return nil }
      return Int((min(1, max(0, item.fill)) * 100).rounded())
    }
    return percentages.min()
  }
}
