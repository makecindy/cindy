import Foundation

func widgetDisplayLogo(id: String, name: String, logo: String?, detailTitle: String? = nil) -> String? {
  let options: String.CompareOptions = [.regularExpression, .caseInsensitive]
  let knownId = id.range(of: #"(?:^|:)acp-plugin:(?:_root__|_ns__[a-z0-9-]+__)?(?:agy|agy-acp|agy-plugin|cindy-antigravity-acp|cindy-antigravity-plugin|antigravity):(?:agy|antigravity)(?:~[^:]+)?(?::account:[^:]+)?$"#, options: options) != nil
  let legacyName = [name, detailTitle].contains { raw -> Bool in
    guard let normalized = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !normalized.isEmpty else {
      return false
    }
    return normalized == "antigravity"
      || normalized.hasPrefix("antigravity · ")
      || normalized == "google gemini"
      || normalized.hasPrefix("google gemini · ")
  }
  let legacy = legacyName &&
    id.range(of: #"(?:^|:)acp-plugin:[^:]+:[^:~]+(?:~[^:]+)?(?::account:[^:]+)?$"#, options: options) != nil
  return knownId || legacy ? "google" : logo
}

struct WidgetQuotaWindows: Equatable {
  let shortFill: Double
  let weekFill: Double

  var shortPercent: Int { Int((shortFill * 100).rounded()) }
  var weekPercent: Int { Int((weekFill * 100).rounded()) }
}

struct WidgetSource: Decodable, Identifiable {
  let id: String
  let kind: String
  let name: String
  let logo: String?
  var displayLogo: String? { widgetDisplayLogo(id: id, name: name, logo: logo, detailTitle: detail?.title) }
  let monogram: String
  let value: String?
  let unit: String?
  let label: String?
  let level: String
  let fill: Double
  var cycleFill: Double? = nil
  var shortFill: Double? = nil
  var weekFill: Double? = nil
  let reserve: Bool
  let emphasized: Bool
  let when: String
  let resetsAtMs: Double?
  var stale: Bool? = nil
  var unusedAtReset: Bool? = nil
  var detail: WidgetDetail? = nil
  var accountCount: Int? = nil
  var sourceId: String? = nil
  var children: [WidgetSource]? = nil
  var countLabel: String? {
    guard let count = accountCount, count > 1 else { return nil }
    return "×\(count)"
  }
  var expandable: Bool { !(children ?? []).isEmpty }
  var quotaWindows: WidgetQuotaWindows? {
    guard !reserve, let shortFill, let weekFill, shortFill.isFinite, weekFill.isFinite else { return nil }
    return WidgetQuotaWindows(
      shortFill: min(1, max(0, shortFill)),
      weekFill: min(1, max(0, weekFill))
    )
  }
  var pickerSubtitle: String? {
    let names = (children ?? []).map(\.name).filter { !$0.isEmpty }
    return names.isEmpty ? countLabel : names.joined(separator: " · ")
  }
}

extension WidgetSource {
  func nodes(where matches: (WidgetSource) -> Bool) -> [WidgetSource] {
    (matches(self) ? [self] : []) + (children ?? []).flatMap { $0.nodes(where: matches) }
  }

  var hasStableIdentity: Bool {
    !(children ?? []).isEmpty || (sourceId ?? id).hasPrefix("share:")
  }

  var leafSources: Set<String> {
    Set(nodes { ($0.children ?? []).isEmpty }.map { $0.sourceId ?? $0.id })
  }

  var leafCount: Int { leafSources.count }

  func pruned(hiding hidden: Set<String>) -> WidgetSource? {
    guard !hidden.contains(id) else { return nil }
    guard let children, !children.isEmpty else { return self }
    let kept = children.compactMap { $0.pruned(hiding: hidden) }
    guard !kept.isEmpty else { return nil }
    var copy = self
    copy.children = kept
    return copy
  }
}

struct WidgetRing: Decodable {
  let fraction: Double
  let color: String
}

struct WidgetLegend: Decodable {
  let label: String
  let color: String
}

struct WidgetDetail: Decodable {
  let title: String
  let plan: String
  let rings: [WidgetRing]
  let bigValue: String
  let bigUnit: String?
  let bigColor: String?
  let bigCompact: Bool
  let bigCaption: String
  let legend: [WidgetLegend]
}

struct WidgetDay: Decodable {
  let money: [Double]
  let paid: Double
  let tokens: [Double]
  var models: [Double]? = nil
  var modelTokens: [Double]? = nil

  var acpEstimate: Double? = nil
  var acpPaid: Double? = nil
  var acpMissingPrice: Bool? = nil
  var hasAcpValue: Bool { acpEstimate != nil || acpPaid != nil }
  var hasMissingEstimate: Bool { acpMissingPrice ?? (!hasAcpValue && tokens.count > 4 && tokens[4] > 0) }
  var total: Double { money.reduce(0, +) + (acpEstimate ?? 0) + (acpPaid ?? 0) }
  var totalTokens: Double { tokens.reduce(0, +) }
}

struct WidgetModel: Decodable {
  let name: String
  let harness: String
}

struct WidgetUsage: Decodable {
  let scope: String
  let days: [String]
  let daily: [WidgetDay]
  var models: [WidgetModel]? = nil

  var recentDays: [(date: String, tokens: Double)] {
    Array(zip(days, daily).map { date, day in
      (date: date, tokens: day.totalTokens.isFinite ? max(0, day.totalTokens) : 0)
    }.sorted { $0.date < $1.date }.suffix(7))
  }
}

func inlineQuotaSources(_ sources: [WidgetSource]) -> [WidgetSource] {
  let subscriptions = sources.filter { $0.kind == "subscription" }
  let comparable = subscriptions.enumerated().filter { $0.element.fill.isFinite && ($0.element.unit == "%" || $0.element.reserve) }
  let sorted = comparable.sorted {
    let left = $0.element.reserve ? 0 : $0.element.fill
    let right = $1.element.reserve ? 0 : $1.element.fill
    return left == right ? $0.offset < $1.offset : left < right
  }.map(\.element)
  return Array((sorted.isEmpty ? (subscriptions.isEmpty ? sources : subscriptions) : sorted).prefix(2))
}

func lowestQuotaSource(_ sources: [WidgetSource]) -> WidgetSource? {
  inlineQuotaSources(sources).first
}

struct WidgetRouting: Decodable {
  struct Scope: Decodable {
    let id: String
    let sources: [WidgetSource]
  }

  let defaultScope: String
  let scopes: [Scope]
}

struct WidgetSnapshot: Decodable {
  let version: Int
  let generatedAtMs: Double
  let updatedAtMs: Double?
  let locale: String
  let moneySymbol: String
  var sources: [WidgetSource]
  var routing: WidgetRouting? = nil
  let usage: WidgetUsage
  let strings: [String: String]

  var overviewSources: [WidgetSource]? {
    guard let routing, let scope = routing.scopes.first(where: { $0.id == routing.defaultScope }),
          !scope.sources.isEmpty else { return nil }
    return scope.sources
  }

  var groupedSources: [WidgetSource]? {
    guard let overview = overviewSources else { return nil }
    let accounts = Set(sources.map(\.id))
    let opaque = overview.contains { $0.sourceId == nil && ($0.children ?? []).isEmpty && !accounts.contains($0.id) }
    return opaque ? nil : overview
  }

  func detailed(_ row: WidgetSource) -> WidgetSource {
    guard row.detail == nil, (row.children ?? []).isEmpty, let id = row.sourceId,
          let account = sources.first(where: { $0.id == id }), account.detail != nil else { return row }
    return account
  }

  func hiddenNote(_ row: WidgetSource) -> HiddenNote? {
    guard !(row.children ?? []).isEmpty,
          let original = overviewSources?.lazy.flatMap({ $0.nodes { $0.id == row.id } }).first else { return nil }
    let listed = original.leafSources
    let hidden = listed.subtracting(row.leafSources)
    guard !hidden.isEmpty else { return nil }
    let isShare = { (id: String) in id.hasPrefix("share:") }
    return HiddenNote(total: listed.contains(where: isShare) ? nil : max(row.accountCount ?? 0, listed.count),
                      hidden: hidden.contains(where: isShare) ? nil : hidden.count)
  }

  func key(for row: WidgetSource) -> AccountKey {
    guard (row.children ?? []).isEmpty, let id = row.sourceId,
          let account = sources.first(where: { $0.id == id }) else { return AccountKey(source: row) }
    return AccountKey(source: account)
  }
}

enum WidgetState: Decodable {
  case snapshot(receivedAtMs: Double, deviceName: String, snapshot: WidgetSnapshot)
  case updateDesktop
  case empty

  private enum Keys: String, CodingKey { case kind, receivedAtMs, deviceName, snapshot }

  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: Keys.self)
    switch try container.decode(String.self, forKey: .kind) {
    case "snapshot":
      self = .snapshot(
        receivedAtMs: try container.decode(Double.self, forKey: .receivedAtMs),
        deviceName: try container.decode(String.self, forKey: .deviceName),
        snapshot: try container.decode(WidgetSnapshot.self, forKey: .snapshot)
      )
    case "update-desktop":
      self = .updateDesktop
    default:
      self = .empty
    }
  }

  static func load(computer: String?) -> WidgetState {
    guard let store = WidgetStore.load() else { return .empty }
    let id = computer == nil || computer == ComputerEntity.autoID ? store.autoDeviceId : computer
    return id.flatMap { store.states[$0] } ?? .empty
  }

  var snapshot: WidgetSnapshot? {
    if case .snapshot(_, _, let snapshot) = self { return snapshot }
    return nil
  }

  func arranged(pinned: [String]?, hidden: [String]?, allSubscriptions: Bool = false) -> (state: WidgetState, pinnedCount: Int)? {
    guard case .snapshot(let receivedAtMs, let deviceName, var snapshot) = self else { return nil }
    let overview = snapshot.overviewSources
    let pinnedKeys = (pinned ?? []).map(AccountKey.init(encoded:))
    let hiddenKeys = (hidden ?? []).map(AccountKey.init(encoded:))
    let accounts = snapshot.sources
    if allSubscriptions {
      let subscriptions = accounts.filter { $0.kind == "subscription" }
      guard !subscriptions.isEmpty || !pinnedKeys.isEmpty || !hiddenKeys.isEmpty else { return nil }
      let flat = subscriptions.isEmpty ? accounts : subscriptions
      let tree = overview ?? accounts
      func leaves(_ key: AccountKey, in sources: [WidgetSource]) -> [String] {
        key.matches(in: sources, accounts: accounts).flatMap { match in
          match.node.nodes(where: { ($0.children ?? []).isEmpty }).flatMap { leaf in
            [leaf.id, leaf.sourceId].compactMap { $0 }
          }
        }
      }
      let hiddenLeaves = Set(hiddenKeys.flatMap { leaves($0, in: tree) + leaves($0, in: flat) })
      let shown = flat.filter { !hiddenLeaves.contains($0.id) && !hiddenLeaves.contains($0.sourceId ?? $0.id) }
      var pinnedIDs: [String] = []
      for key in pinnedKeys {
        let ids = Set(leaves(key, in: tree) + leaves(key, in: flat))
        for source in shown where ids.contains(source.id) || ids.contains(source.sourceId ?? source.id) {
          if !pinnedIDs.contains(source.id) { pinnedIDs.append(source.id) }
        }
      }
      let first = pinnedIDs.compactMap { id in shown.first(where: { $0.id == id }) }
      let rows = first + shown.filter { !pinnedIDs.contains($0.id) }
      snapshot.sources = rows.count == 1 ? rows.map { snapshot.detailed($0) } : rows
      return (.snapshot(receivedAtMs: receivedAtMs, deviceName: deviceName, snapshot: snapshot), first.count)
    }
    let sources = pinnedKeys.isEmpty && hiddenKeys.isEmpty ? [] : snapshot.groupedSources ?? accounts
    var hiddenIDs = Set(hiddenKeys.flatMap { $0.matches(in: sources, accounts: accounts).map(\.node.id) })
    var shown = sources.compactMap { $0.pruned(hiding: hiddenIDs) }
    if shown.isEmpty {
      hiddenIDs = []
      shown = sources
    }
    var pinnedIDs: [String] = []
    for key in pinnedKeys {
      if let top = key.locate(in: sources, accounts: accounts)?.top, !pinnedIDs.contains(top.id) { pinnedIDs.append(top.id) }
    }
    let first = pinnedIDs.compactMap { id in shown.first(where: { $0.id == id }) }
    guard !first.isEmpty || !hiddenIDs.isEmpty else {
      guard let overview else { return nil }
      snapshot.sources = overview
      return (.snapshot(receivedAtMs: receivedAtMs, deviceName: deviceName, snapshot: snapshot), 0)
    }
    let rows = first + shown.filter { !pinnedIDs.contains($0.id) }
    snapshot.sources = rows.count == 1 ? rows.map { snapshot.detailed($0) } : rows
    return (.snapshot(receivedAtMs: receivedAtMs, deviceName: deviceName, snapshot: snapshot), first.count)
  }

  func expanded(path: [String]) -> (state: WidgetState, parent: WidgetSource)? {
    guard !path.isEmpty, case .snapshot(let receivedAtMs, let deviceName, var snapshot) = self else { return nil }
    var rows = snapshot.sources
    var parent: WidgetSource?
    for id in path {
      guard let node = rows.first(where: { $0.id == id }), let children = node.children, !children.isEmpty else { return nil }
      parent = node
      rows = children
    }
    guard let parent else { return nil }
    snapshot.sources = rows
    return (.snapshot(receivedAtMs: receivedAtMs, deviceName: deviceName, snapshot: snapshot), parent)
  }
}

struct AccountKey {
  let id: String
  let logo: String?
  let name: String

  private static let separator: Character = "\u{1F}"

  init(source: WidgetSource) {
    id = source.id
    logo = source.logo
    name = source.name
  }

  init(encoded: String) {
    let parts = encoded.split(separator: Self.separator, omittingEmptySubsequences: false).map(String.init)
    id = parts[0]
    logo = parts.count > 1 && !parts[1].isEmpty ? parts[1] : nil
    name = parts.count > 2 ? parts[2...].joined(separator: String(Self.separator)) : ""
  }

  var encoded: String { [id, logo ?? "", name].joined(separator: String(Self.separator)) }

  func locate(in sources: [WidgetSource], accounts: [WidgetSource]) -> (top: WidgetSource, node: WidgetSource)? {
    matches(in: sources, accounts: accounts).first
  }

  func matches(in sources: [WidgetSource], accounts: [WidgetSource]) -> [(top: WidgetSource, node: WidgetSource)] {
    func occurrences(_ matches: (WidgetSource) -> Bool) -> [(top: WidgetSource, node: WidgetSource)] {
      let found = sources.flatMap { top in top.nodes(where: matches).map { (top: top, node: $0) } }
      return found.filter { $0.top.id == $0.node.id } + found.filter { $0.top.id != $0.node.id }
    }
    let direct = occurrences(identifies)
    if !direct.isEmpty { return direct }
    if let account = accounts.first(where: identifies) ?? accounts.first(where: resembles) {
      let routed = occurrences { ($0.sourceId ?? $0.id) == account.id }
      if !routed.isEmpty { return routed }
    }
    let backed = Set(accounts.map(\.id))
    return occurrences { ($0.children ?? []).isEmpty && !backed.contains($0.sourceId ?? $0.id) && resembles($0) }
  }

  private func identifies(_ source: WidgetSource) -> Bool {
    source.id == id && (source.hasStableIdentity || resembles(source))
  }

  private func resembles(_ source: WidgetSource) -> Bool {
    source.logo == logo && source.name == name
  }
}

enum QuotaColumns {
  static let small = 4
  static let medium = 6
  static let large = 7
}

struct WidgetPage {
  let rows: [WidgetSource]
  let index: Int
  let count: Int

  init(_ sources: [WidgetSource], capacity: Int, page: Int) {
    let size = max(1, capacity)
    count = max(1, (sources.count + size - 1) / size)
    index = min(max(0, page), count - 1)
    rows = Array(sources.dropFirst(index * size).prefix(size))
  }

  var next: Int? { count > 1 ? (index + 1) % count : nil }
  var label: String? { count > 1 ? "\(index + 1)/\(count)" : nil }
}

extension WidgetPage {
  func action(_ format: WidgetFormat) -> String { format.s(next == 0 ? "pageFirst" : "pageNext") }
  func progress(_ format: WidgetFormat) -> String { format.s("pageProgress", ["page": "\(index + 1)", "count": "\(count)"]) }
}

struct HiddenNote: Equatable {
  let total: Int?
  let hidden: Int?

  func text(_ format: WidgetFormat, short: Bool = false) -> String {
    guard let hidden else { return format.s("hiddenSome") }
    let form = hidden == 1 ? "one" : "other"
    guard !short, let total else { return format.s("hiddenShort." + form, ["hidden": "\(hidden)"]) }
    return format.s("hiddenFull." + form, ["total": "\(total)", "hidden": "\(hidden)"])
  }
}

struct WidgetExpansion {
  static let lifetime: TimeInterval = 10 * 60
  private static let key = "usageWidgetExpansion"

  let path: [String]
  var page = 0
  let until: Date

  static func scope(computer: String, family: String, pinned: [String]?, hidden: [String]?, allSubscriptions: Bool = false) -> String {
    ([computer, family] + (pinned ?? []) + ["|"] + (hidden ?? [])).joined(separator: "\n")
      + (allSubscriptions ? "\nall" : "")
  }

  static func current(scope: String, now: Date) -> WidgetExpansion? {
    guard let group = WidgetStore.group, let defaults = UserDefaults(suiteName: group) else { return nil }
    return live(defaults.dictionary(forKey: key) ?? [:], now: now)[scope]
  }

  static func set(_ path: [String], page: Int = 0, scope: String, now: Date = Date()) {
    guard let group = WidgetStore.group, let defaults = UserDefaults(suiteName: group) else { return }
    let stored = updated(defaults.dictionary(forKey: key) ?? [:], path: path, page: page, scope: scope, now: now)
    if stored.isEmpty { defaults.removeObject(forKey: key) } else { defaults.set(stored, forKey: key) }
  }

  static func updated(_ stored: [String: Any], path: [String], page: Int, scope: String, now: Date) -> [String: Any] {
    var next = stored.filter { live([$0.key: $0.value], now: now)[$0.key] != nil }
    let normalized = max(0, page)
    if path.isEmpty && normalized == 0 {
      next[scope] = nil
    } else {
      next[scope] = ["path": path, "at": now.timeIntervalSince1970, "page": normalized]
    }
    return next
  }

  static func live(_ stored: [String: Any], now: Date) -> [String: WidgetExpansion] {
    stored.compactMapValues { value in
      guard let entry = value as? [String: Any], let path = entry["path"] as? [String],
            let at = entry["at"] as? Double else { return nil }
      let page = entry["page"] as? Int ?? 0
      guard !path.isEmpty || page > 0 else { return nil }
      let until = Date(timeIntervalSince1970: at + lifetime)
      return until > now ? WidgetExpansion(path: path, page: page, until: until) : nil
    }
  }
}

struct WidgetStore: Decodable {
  struct Computer: Decodable {
    let id: String
    let name: String
  }

  struct Automatic: Decodable {
    let deviceId: String
  }

  let autoDeviceId: String?
  let automatic: Automatic?
  let computers: [Computer]
  let states: [String: WidgetState]

  var automaticName: String? { name(of: autoDeviceId) }

  var automaticStandsInFor: String? {
    autoDeviceId == nil || automatic?.deviceId == autoDeviceId ? nil : name(of: automatic?.deviceId)
  }

  private func name(of id: String?) -> String? {
    guard let id else { return nil }
    if let listed = computers.first(where: { $0.id == id }) { return listed.name }
    guard case .snapshot(_, let deviceName, _)? = states[id] else { return nil }
    return deviceName
  }

  static var group: String? {
    Bundle.main.object(forInfoDictionaryKey: "CindyAppGroupId") as? String
  }

  #if os(iOS)
  static var fileURL: URL? {
    guard let group, let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)
    else { return nil }
    return container.appendingPathComponent("usage-widget-snapshot.json")
  }
  #endif

  static func load() -> WidgetStore? {
    guard let url = fileURL, let data = try? Data(contentsOf: url) else { return nil }
    return try? JSONDecoder().decode(WidgetStore.self, from: data)
  }

  static func recordPin(_ id: String) {
    guard let group, let defaults = UserDefaults(suiteName: group) else { return }
    let now = Date().timeIntervalSince1970
    var pins = (defaults.dictionary(forKey: "usageWidgetPins") as? [String: Double] ?? [:])
      .filter { now - $0.value < 2 * 24 * 3600 }
    pins[id] = now
    defaults.set(pins, forKey: "usageWidgetPins")
  }
}

struct WidgetFormat {
  let snapshot: WidgetSnapshot?
  let now: Date

  var locale: Locale { Locale(identifier: snapshot?.locale ?? Locale.preferredLanguages.first ?? "en") }

  func s(_ key: String, _ values: [String: String] = [:]) -> String {
    var text = snapshot?.strings[key] ?? WidgetText.fallback(key, locale: locale)
    for (name, value) in values { text = text.replacingOccurrences(of: "{{\(name)}}", with: value) }
    return text
  }

  func referenceValue(_ value: Double, missing: Bool, hasQuote: Bool) -> String {
    let formatted = value > 0 && value < 0.01 ? "<" + money(0.01) : money(value)
    guard missing else { return formatted }
    if value > 0 || hasQuote { return "\(formatted) · \(WidgetText.text("partialEstimate", locale: locale))" }
    return WidgetText.text("estimateUnavailable", locale: locale)
  }

  func money(_ value: Double) -> String {
    let symbol = snapshot?.moneySymbol ?? "$"
    if value >= 10_000 { return symbol + String(format: "%.1fk", value / 1000) }
    if value >= 100 {
      let formatter = NumberFormatter()
      formatter.numberStyle = .decimal
      formatter.locale = Locale(identifier: "en_US")
      formatter.maximumFractionDigits = 0
      return symbol + (formatter.string(from: NSNumber(value: value.rounded())) ?? String(Int(value)))
    }
    return symbol + String(format: "%.2f", value)
  }

  func tokens(_ value: Double) -> String {
    let millions = value / 1_000_000
    if millions >= 1000 { return String(format: "%.1fB", millions / 1000) }
    if millions >= 1 { return "\(Int(millions.rounded()))M" }
    if value >= 1000 { return "\(Int((value / 1000).rounded()))K" }
    return "\(Int(max(0, value).rounded()))"
  }

  func when(_ source: WidgetSource, coarse: Bool = false) -> String {
    guard let resetsAtMs = source.resetsAtMs else { return source.when }
    let ms = resetsAtMs - now.timeIntervalSince1970 * 1000
    if ms <= 0 { return WidgetText.text("reset", locale: locale) }
    let minutes = max(1, Int(ms / 60_000))
    let d = minutes / 1440, h = (minutes % 1440) / 60, m = minutes % 60
    if d > 0 { return h > 0 && !coarse ? s("durationShort.daysHours", ["d": "\(d)", "h": "\(h)"]) : s("durationShort.days", ["d": "\(d)"]) }
    if h > 0 { return m > 0 && !coarse ? s("durationShort.hoursMinutes", ["h": "\(h)", "m": "\(m)"]) : s("durationShort.hours", ["h": "\(h)"]) }
    return s("durationShort.minutes", ["m": "\(m)"])
  }

  func resetLevel(_ source: WidgetSource) -> String {
    guard source.unusedAtReset == true, let resetsAtMs = source.resetsAtMs else { return "normal" }
    let leftHours = (resetsAtMs - now.timeIntervalSince1970 * 1000) / 3_600_000
    if leftHours <= 0 { return "normal" }
    if leftHours <= 6 { return "error" }
    if leftHours <= 24 { return "warn" }
    return "normal"
  }

  func staleLabel(minimumHours: Double) -> String? {
    guard let updated = snapshot?.updatedAtMs ?? snapshot?.generatedAtMs else { return nil }
    let seconds = max(0, now.timeIntervalSince1970 - updated / 1000)
    guard seconds >= minimumHours * 3600 else { return nil }
    return updatedLabel(seconds)
  }

  func updatedLabel() -> String {
    guard let updated = snapshot?.updatedAtMs ?? snapshot?.generatedAtMs else { return "" }
    return updatedLabel(max(0, now.timeIntervalSince1970 - updated / 1000))
  }

  private func updatedLabel(_ seconds: Double) -> String {
    if seconds < 60 { return s("updatedJustNow") }
    if seconds < 3600 { return s("updatedMinutes", ["n": "\(Int(seconds / 60))"]) }
    if seconds < 86400 { return s("updatedHours", ["n": "\(Int(seconds / 3600))"]) }
    return s("updatedDays", ["n": "\(Int(seconds / 86400))"])
  }

  func date(_ iso: String) -> Date {
    let parts = iso.split(separator: "-").compactMap { Int($0) }
    var components = DateComponents()
    if parts.count == 3 { components.year = parts[0]; components.month = parts[1]; components.day = parts[2]; components.hour = 12 }
    return Calendar.current.date(from: components) ?? now
  }

  func isToday(_ iso: String) -> Bool {
    Calendar.current.isDate(date(iso), inSameDayAs: now)
  }

  func monthDay(_ iso: String) -> String {
    let formatter = DateFormatter()
    formatter.locale = locale
    formatter.setLocalizedDateFormatFromTemplate("MMMd")
    return formatter.string(from: date(iso))
  }

  func weekdayNarrow(_ iso: String) -> String {
    let formatter = DateFormatter()
    formatter.locale = locale
    formatter.setLocalizedDateFormatFromTemplate("EEEEE")
    return formatter.string(from: date(iso))
  }

  func weekday(_ iso: String) -> String {
    let formatter = DateFormatter()
    formatter.locale = locale
    formatter.setLocalizedDateFormatFromTemplate("EEE")
    return formatter.string(from: date(iso))
  }
}

enum WidgetText {
  private static let table: [String: [String: String]] = [
    "zh-Hans": [
      "pageNext": "下一页", "pageFirst": "回到第一页", "pageProgress": "第 {{page}} 页，共 {{count}} 页", "pageBack": "返回",
      "hiddenFull.one": "共 {{total}} 个，含 {{hidden}} 个隐藏账号", "hiddenFull.other": "共 {{total}} 个，含 {{hidden}} 个隐藏账号",
      "hiddenShort.one": "含 {{hidden}} 隐藏", "hiddenShort.other": "含 {{hidden}} 隐藏", "hiddenSome": "隐藏的账号",
      "estimateUnavailable": "暂无估值", "partialEstimate": "部分用量暂无估值",
      "quotaName": "订阅余量", "quotaDescription": "每个订阅还剩多少、什么时候回满。",
      "usageName": "每日用量", "usageDescription": "今天用了多少，和最近每天的走势。",
      "emptyTitle": "还没读到余量", "emptyBody": "打开 Cindy 连上一台电脑，这里就会显示每个订阅还剩多少、什么时候回满。",
      "emptyUsageTitle": "还没读到用量", "emptyUsageBody": "打开 Cindy 连上一台电脑，这里就会显示每天的用量。",
      "updateTitle": "电脑上的 Cindy 需要更新", "updateBody": "更新后这里会显示余量和每天的用量。",
      "noSources": "还没有带余量的账号", "valueBasis": "订阅等值", "valueBasisLong": "订阅等值估算", "reset": "已重置",
      "todayNone": "今天还没有用量", "resetsIn": "{{duration}}后重置", "other": "其他",
    ],
    "zh-Hant": [
      "pageNext": "下一頁", "pageFirst": "回到第一頁", "pageProgress": "第 {{page}} 頁，共 {{count}} 頁", "pageBack": "返回",
      "hiddenFull.one": "共 {{total}} 個，含 {{hidden}} 個隱藏帳號", "hiddenFull.other": "共 {{total}} 個，含 {{hidden}} 個隱藏帳號",
      "hiddenShort.one": "含 {{hidden}} 隱藏", "hiddenShort.other": "含 {{hidden}} 隱藏", "hiddenSome": "隱藏的帳號",
      "estimateUnavailable": "暫無估值", "partialEstimate": "部分用量暫無估值",
      "quotaName": "訂閱餘量", "quotaDescription": "每個訂閱還剩多少、什麼時候回滿。",
      "usageName": "每日用量", "usageDescription": "今天用了多少，和最近每天的走勢。",
      "emptyTitle": "還沒讀到餘量", "emptyBody": "打開 Cindy 連上一台電腦，這裡就會顯示每個訂閱還剩多少、什麼時候回滿。",
      "emptyUsageTitle": "還沒讀到用量", "emptyUsageBody": "打開 Cindy 連上一台電腦，這裡就會顯示每天的用量。",
      "updateTitle": "電腦上的 Cindy 需要更新", "updateBody": "更新後這裡會顯示餘量和每天的用量。",
      "noSources": "還沒有帶餘量的帳號", "valueBasis": "訂閱等值", "valueBasisLong": "訂閱等值估算", "reset": "已重置",
      "todayNone": "今天還沒有用量", "resetsIn": "{{duration}}後重置", "other": "其他",
    ],
    "ja": [
      "pageNext": "次のページ", "pageFirst": "最初のページに戻る", "pageProgress": "{{count}} ページ中 {{page}} ページ目", "pageBack": "戻る",
      "hiddenFull.one": "全 {{total}} 件、うち非表示のアカウント {{hidden}} 件", "hiddenFull.other": "全 {{total}} 件、うち非表示のアカウント {{hidden}} 件",
      "hiddenShort.one": "非表示 {{hidden}}", "hiddenShort.other": "非表示 {{hidden}}", "hiddenSome": "非表示のアカウント",
      "estimateUnavailable": "推定額なし", "partialEstimate": "一部の利用量は未推定",
      "quotaName": "サブスクの残り", "quotaDescription": "各サブスクリプションの残りと、いつ満タンに戻るか。",
      "usageName": "毎日の使用量", "usageDescription": "今日の使用量と、最近の日ごとの推移。",
      "emptyTitle": "残りをまだ取得できていません", "emptyBody": "Cindy を開いてコンピュータに接続すると、各サブスクリプションの残りがここに表示されます。",
      "emptyUsageTitle": "使用量をまだ取得できていません", "emptyUsageBody": "Cindy を開いてコンピュータに接続すると、毎日の使用量がここに表示されます。",
      "updateTitle": "コンピュータの Cindy を更新してください", "updateBody": "更新すると、残りと毎日の使用量がここに表示されます。",
      "noSources": "残量を表示できるアカウントがまだありません", "valueBasis": "サブスク換算", "valueBasisLong": "サブスク換算（見積もり）",
      "reset": "リセット済み", "todayNone": "今日の使用量はまだありません", "resetsIn": "{{duration}}後にリセット", "other": "その他",
      "today": "今日", "dailyAverage": "1 日平均", "paid": "支払額", "tokenUnit": "token",
      "monthScopeAll": "直近 30 日 · すべてのデバイス", "monthScopeLocal": "直近 30 日 · このコンピュータ",
      "scopeAll": "すべてのデバイス", "scopeLocal": "このコンピュータ",
      "harness.claude-code": "Claude Code", "harness.codex": "Codex", "harness.pi": "Pi",
      "updatedJustNow": "たった今更新", "updatedMinutes": "{{n}} 分前に更新", "updatedHours": "{{n}} 時間前に更新",
      "updatedDays": "{{n}} 日前に更新",
      "durationShort.daysHours": "{{d}}日{{h}}時間", "durationShort.days": "{{d}}日", "durationShort.hoursMinutes": "{{h}}時間{{m}}分",
      "durationShort.hours": "{{h}}時間", "durationShort.minutes": "{{m}}分",
    ],
    "ko": [
      "pageNext": "다음 페이지", "pageFirst": "첫 페이지로 돌아가기", "pageProgress": "{{count}}페이지 중 {{page}}페이지", "pageBack": "뒤로",
      "hiddenFull.one": "총 {{total}}개, 숨긴 계정 {{hidden}}개 포함", "hiddenFull.other": "총 {{total}}개, 숨긴 계정 {{hidden}}개 포함",
      "hiddenShort.one": "숨김 {{hidden}}", "hiddenShort.other": "숨김 {{hidden}}", "hiddenSome": "숨긴 계정",
      "estimateUnavailable": "추정액 없음", "partialEstimate": "일부 사용량 추정 불가",
      "quotaName": "구독 남은 양", "quotaDescription": "구독마다 얼마나 남았는지, 언제 다시 채워지는지.",
      "usageName": "일일 사용량", "usageDescription": "오늘 사용량과 최근 며칠의 추이.",
      "emptyTitle": "아직 남은 양을 읽지 못했어요", "emptyBody": "Cindy를 열고 컴퓨터에 연결하면 구독마다 얼마나 남았는지 여기에 표시돼요.",
      "emptyUsageTitle": "아직 사용량을 읽지 못했어요", "emptyUsageBody": "Cindy를 열고 컴퓨터에 연결하면 일일 사용량이 여기에 표시돼요.",
      "updateTitle": "컴퓨터의 Cindy를 업데이트해 주세요", "updateBody": "업데이트하면 남은 양과 일일 사용량이 여기에 표시돼요.",
      "noSources": "남은 양을 보여 줄 계정이 아직 없어요", "valueBasis": "구독 환산", "valueBasisLong": "구독 환산 추정",
      "reset": "초기화됨", "todayNone": "오늘 사용량이 아직 없어요", "resetsIn": "{{duration}} 후 초기화", "other": "기타",
      "today": "오늘", "dailyAverage": "하루 평균", "paid": "실제 결제", "tokenUnit": "token",
      "monthScopeAll": "최근 30일 · 모든 기기", "monthScopeLocal": "최근 30일 · 이 컴퓨터",
      "scopeAll": "모든 기기", "scopeLocal": "이 컴퓨터",
      "harness.claude-code": "Claude Code", "harness.codex": "Codex", "harness.pi": "Pi",
      "updatedJustNow": "방금 업데이트", "updatedMinutes": "{{n}}분 전 업데이트", "updatedHours": "{{n}}시간 전 업데이트",
      "updatedDays": "{{n}}일 전 업데이트",
      "durationShort.daysHours": "{{d}}일 {{h}}시간", "durationShort.days": "{{d}}일", "durationShort.hoursMinutes": "{{h}}시간 {{m}}분",
      "durationShort.hours": "{{h}}시간", "durationShort.minutes": "{{m}}분",
    ],
    "de": [
      "pageNext": "Nächste Seite", "pageFirst": "Zurück zur ersten Seite", "pageProgress": "Seite {{page}} von {{count}}", "pageBack": "Zurück",
      "hiddenFull.one": "{{total}} Konten, davon {{hidden}} ausgeblendet", "hiddenFull.other": "{{total}} Konten, davon {{hidden}} ausgeblendet",
      "hiddenShort.one": "{{hidden}} ausgeblendet", "hiddenShort.other": "{{hidden}} ausgeblendet", "hiddenSome": "Ausgeblendete Konten",
      "estimateUnavailable": "Keine Schätzung", "partialEstimate": "Teilweise ohne Schätzung",
      "quotaName": "Abo-Kontingent",
      "quotaDescription": "Wie viel jedes Abo noch hat und wann es sich wieder auffüllt.",
      "usageName": "Tägliche Nutzung",
      "usageDescription": "Die heutige Nutzung und der Verlauf der letzten Tage.",
      "emptyTitle": "Kontingent noch nicht abgerufen",
      "emptyBody": "Öffne Cindy und verbinde einen Computer, dann siehst du hier, wie viel jedes Abo noch hat.",
      "emptyUsageTitle": "Nutzung noch nicht abgerufen",
      "emptyUsageBody": "Öffne Cindy und verbinde einen Computer, dann siehst du hier deine tägliche Nutzung.",
      "updateTitle": "Aktualisiere Cindy auf deinem Computer",
      "updateBody": "Nach dem Update erscheinen hier Kontingent und tägliche Nutzung.",
      "noSources": "Noch nichts mit Kontingent vorhanden",
      "valueBasis": "Abonnementwert",
      "valueBasisLong": "Abonnementwert (geschätzt)",
      "reset": "Zurückgesetzt",
      "todayNone": "Heute noch keine Nutzung",
      "resetsIn": "Zurücksetzung in {{duration}}",
      "other": "Sonstige",
      "today": "Heute",
      "dailyAverage": "Tagesdurchschnitt",
      "paid": "Bezahlt",
      "monthScopeAll": "Letzte 30 Tage · Alle Geräte",
      "monthScopeLocal": "Letzte 30 Tage · Dieser Computer",
      "scopeAll": "Alle Geräte",
      "scopeLocal": "Dieser Computer",
      "updatedJustNow": "Gerade aktualisiert",
      "updatedMinutes": "Vor {{n}} Min. aktualisiert",
      "updatedHours": "Vor {{n}} Std. aktualisiert",
      "updatedDays": "Vor {{n}} Tagen aktualisiert",
      "tokenUnit": "token",
      "harness.claude-code": "Claude Code",
      "harness.codex": "Codex",
      "harness.pi": "Pi",
      "durationShort.daysHours": "{{d}} T. {{h}} Std.",
      "durationShort.days": "{{d}} T.",
      "durationShort.hoursMinutes": "{{h}} Std. {{m}} Min.",
      "durationShort.hours": "{{h}} Std.",
      "durationShort.minutes": "{{m}} Min.",
    ],
    "es": [
      "pageNext": "Página siguiente", "pageFirst": "Volver a la primera página", "pageProgress": "Página {{page}} de {{count}}", "pageBack": "Atrás",
      "hiddenFull.one": "{{total}} cuentas, incluida {{hidden}} oculta", "hiddenFull.other": "{{total}} cuentas, incluidas {{hidden}} ocultas",
      "hiddenShort.one": "{{hidden}} oculta", "hiddenShort.other": "{{hidden}} ocultas", "hiddenSome": "Cuentas ocultas",
      "estimateUnavailable": "Sin estimación", "partialEstimate": "Parte del uso sin estimar",
      "quotaName": "Cuota de suscripciones",
      "quotaDescription": "Cuánto le queda a cada suscripción y cuándo se recarga.",
      "usageName": "Uso diario",
      "usageDescription": "El uso de hoy y la tendencia de los últimos días.",
      "emptyTitle": "Cuota no leída aún",
      "emptyBody": "Abre Cindy y conecta una computadora para ver cuánto le queda a cada suscripción.",
      "emptyUsageTitle": "Uso no leído aún",
      "emptyUsageBody": "Abre Cindy y conecta una computadora para ver tu uso diario.",
      "updateTitle": "Actualiza Cindy en tu computadora",
      "updateBody": "Tras actualizar, aquí verás la cuota y el uso diario.",
      "noSources": "Nada con cuota todavía",
      "valueBasis": "Valor de suscripción",
      "valueBasisLong": "Valor de suscripción estimado",
      "reset": "Reiniciado",
      "todayNone": "Sin uso hoy",
      "resetsIn": "Se reinicia en {{duration}}",
      "other": "Otros",
      "today": "Hoy",
      "dailyAverage": "Promedio diario",
      "paid": "De pago",
      "monthScopeAll": "Últimos 30 días · Todos los dispositivos",
      "monthScopeLocal": "Últimos 30 días · Esta computadora",
      "scopeAll": "Todos los dispositivos",
      "scopeLocal": "Esta computadora",
      "updatedJustNow": "Actualizado hace un momento",
      "updatedMinutes": "Actualizado hace {{n}} min",
      "updatedHours": "Actualizado hace {{n}} h",
      "updatedDays": "Actualizado hace {{n}} días",
      "tokenUnit": "token",
      "harness.claude-code": "Claude Code",
      "harness.codex": "Codex",
      "harness.pi": "Pi",
      "durationShort.daysHours": "{{d}}d {{h}}h",
      "durationShort.days": "{{d}}d",
      "durationShort.hoursMinutes": "{{h}}h {{m}}m",
      "durationShort.hours": "{{h}}h",
      "durationShort.minutes": "{{m}}m",
    ],
    "fr": [
      "pageNext": "Page suivante", "pageFirst": "Revenir à la première page", "pageProgress": "Page {{page}} sur {{count}}", "pageBack": "Retour",
      "hiddenFull.one": "{{total}} comptes, dont {{hidden}} masqué", "hiddenFull.other": "{{total}} comptes, dont {{hidden}} masqués",
      "hiddenShort.one": "{{hidden}} masqué", "hiddenShort.other": "{{hidden}} masqués", "hiddenSome": "Comptes masqués",
      "estimateUnavailable": "Estimation indisponible", "partialEstimate": "Utilisation partiellement estimée",
      "quotaName": "Quota des abonnements",
      "quotaDescription": "Ce qu'il reste à chaque abonnement et quand il se recharge.",
      "usageName": "Usage quotidien",
      "usageDescription": "L'usage d'aujourd'hui et la tendance des derniers jours.",
      "emptyTitle": "Quota pas encore lu",
      "emptyBody": "Ouvrez Cindy et connectez un ordinateur pour voir ce qu'il reste à chaque abonnement.",
      "emptyUsageTitle": "Usage pas encore lu",
      "emptyUsageBody": "Ouvrez Cindy et connectez un ordinateur pour voir votre usage quotidien.",
      "updateTitle": "Mettez à jour Cindy sur votre ordinateur",
      "updateBody": "Après la mise à jour, le quota et l'usage quotidien s'afficheront ici.",
      "noSources": "Aucune source avec quota pour l'instant",
      "valueBasis": "Valeur de l'abonnement",
      "valueBasisLong": "Valeur de l'abonnement (estimation)",
      "reset": "Réinitialisé",
      "todayNone": "Aucun usage aujourd'hui",
      "resetsIn": "Réinitialisation dans {{duration}}",
      "other": "Autres",
      "today": "Aujourd'hui",
      "dailyAverage": "Moy. quotidienne",
      "paid": "Payant",
      "monthScopeAll": "30 derniers jours · Tous les appareils",
      "monthScopeLocal": "30 derniers jours · Cet ordinateur",
      "scopeAll": "Tous les appareils",
      "scopeLocal": "Cet ordinateur",
      "updatedJustNow": "Mis à jour à l'instant",
      "updatedMinutes": "Mis à jour il y a {{n}} min",
      "updatedHours": "Mis à jour il y a {{n}} h",
      "updatedDays": "Mis à jour il y a {{n}} jours",
      "tokenUnit": "token",
      "harness.claude-code": "Claude Code",
      "harness.codex": "Codex",
      "harness.pi": "Pi",
      "durationShort.daysHours": "{{d}} j {{h}} h",
      "durationShort.days": "{{d}} j",
      "durationShort.hoursMinutes": "{{h}} h {{m}} min",
      "durationShort.hours": "{{h}} h",
      "durationShort.minutes": "{{m}} min",
    ],
    "pt-BR": [
      "pageNext": "Próxima página", "pageFirst": "Voltar à primeira página", "pageProgress": "Página {{page}} de {{count}}", "pageBack": "Voltar",
      "hiddenFull.one": "{{total}} contas, incluindo {{hidden}} oculta", "hiddenFull.other": "{{total}} contas, incluindo {{hidden}} ocultas",
      "hiddenShort.one": "{{hidden}} oculta", "hiddenShort.other": "{{hidden}} ocultas", "hiddenSome": "Contas ocultas",
      "estimateUnavailable": "Sem estimativa", "partialEstimate": "Parte do uso sem estimativa",
      "quotaName": "Cota das assinaturas",
      "quotaDescription": "Quanto resta em cada assinatura e quando ela renova.",
      "usageName": "Uso diário",
      "usageDescription": "O uso de hoje e a tendência dos últimos dias.",
      "emptyTitle": "Cota ainda não consultada",
      "emptyBody": "Abra o Cindy e conecte um computador para ver quanto resta em cada assinatura.",
      "emptyUsageTitle": "Uso ainda não consultado",
      "emptyUsageBody": "Abra o Cindy e conecte um computador para ver seu uso diário.",
      "updateTitle": "Atualize o Cindy no seu computador",
      "updateBody": "Depois da atualização, a cota e o uso diário aparecem aqui.",
      "noSources": "Ainda não há fontes com cota",
      "valueBasis": "Valor da assinatura",
      "valueBasisLong": "Valor da assinatura (estimativa)",
      "reset": "Renovada",
      "todayNone": "Nenhum uso hoje",
      "resetsIn": "Renova em {{duration}}",
      "other": "Outros",
      "today": "Hoje",
      "dailyAverage": "Média diária",
      "paid": "Pago",
      "monthScopeAll": "Últimos 30 dias · Todos os dispositivos",
      "monthScopeLocal": "Últimos 30 dias · Este computador",
      "scopeAll": "Todos os dispositivos",
      "scopeLocal": "Este computador",
      "updatedJustNow": "Atualizado agora",
      "updatedMinutes": "Atualizado há {{n}} min",
      "updatedHours": "Atualizado há {{n}} h",
      "updatedDays": "Atualizado há {{n}} dias",
      "tokenUnit": "token",
      "harness.claude-code": "Claude Code",
      "harness.codex": "Codex",
      "harness.pi": "Pi",
      "durationShort.daysHours": "{{d}}d {{h}}h",
      "durationShort.days": "{{d}}d",
      "durationShort.hoursMinutes": "{{h}}h {{m}}m",
      "durationShort.hours": "{{h}}h",
      "durationShort.minutes": "{{m}}m",
    ],
    "pt-PT": [
      "pageNext": "Página seguinte", "pageFirst": "Voltar à primeira página", "pageProgress": "Página {{page}} de {{count}}", "pageBack": "Voltar",
      "hiddenFull.one": "{{total}} contas, incluindo {{hidden}} oculta", "hiddenFull.other": "{{total}} contas, incluindo {{hidden}} ocultas",
      "hiddenShort.one": "{{hidden}} oculta", "hiddenShort.other": "{{hidden}} ocultas", "hiddenSome": "Contas ocultas",
      "estimateUnavailable": "Sem estimativa", "partialEstimate": "Parte da utilização sem estimativa",
      "quotaName": "Quota das subscrições",
      "quotaDescription": "Quanto resta em cada subscrição e quando volta a encher.",
      "usageName": "Utilização diária",
      "usageDescription": "A utilização de hoje e a tendência dos últimos dias.",
      "emptyTitle": "Quota ainda não consultada",
      "emptyBody": "Abra o Cindy e ligue um computador para ver quanto resta em cada subscrição.",
      "emptyUsageTitle": "Utilização ainda não consultada",
      "emptyUsageBody": "Abra o Cindy e ligue um computador para ver a sua utilização diária.",
      "updateTitle": "Atualize o Cindy no seu computador",
      "updateBody": "Depois da atualização, a quota e a utilização diária aparecem aqui.",
      "noSources": "Ainda não há fontes com quota",
      "valueBasis": "Valor da subscrição",
      "valueBasisLong": "Valor da subscrição (estimativa)",
      "reset": "Reposta",
      "todayNone": "Sem utilização hoje",
      "resetsIn": "Reposição dentro de {{duration}}",
      "other": "Outros",
      "today": "Hoje",
      "dailyAverage": "Média diária",
      "paid": "Pago",
      "monthScopeAll": "Últimos 30 dias · Todos os dispositivos",
      "monthScopeLocal": "Últimos 30 dias · Este computador",
      "scopeAll": "Todos os dispositivos",
      "scopeLocal": "Este computador",
      "updatedJustNow": "Atualizado agora mesmo",
      "updatedMinutes": "Atualizado há {{n}} min",
      "updatedHours": "Atualizado há {{n}} h",
      "updatedDays": "Atualizado há {{n}} dias",
      "tokenUnit": "token",
      "harness.claude-code": "Claude Code",
      "harness.codex": "Codex",
      "harness.pi": "Pi",
      "durationShort.daysHours": "{{d}}d {{h}}h",
      "durationShort.days": "{{d}}d",
      "durationShort.hoursMinutes": "{{h}}h {{m}}m",
      "durationShort.hours": "{{h}}h",
      "durationShort.minutes": "{{m}}m",
    ],
    "en": [
      "pageNext": "Next page", "pageFirst": "Back to first page", "pageProgress": "Page {{page}} of {{count}}", "pageBack": "Back",
      "hiddenFull.one": "{{total}} accounts, including {{hidden}} hidden", "hiddenFull.other": "{{total}} accounts, including {{hidden}} hidden",
      "hiddenShort.one": "{{hidden}} hidden", "hiddenShort.other": "{{hidden}} hidden", "hiddenSome": "Hidden accounts",
      "estimateUnavailable": "No estimate", "partialEstimate": "Some usage has no estimate",
      "quotaName": "Subscription quota", "quotaDescription": "What each subscription has left and when it refills.",
      "usageName": "Daily usage", "usageDescription": "Today's usage and the trend of recent days.",
      "emptyTitle": "No quota yet", "emptyBody": "Open Cindy and connect a computer to see what each subscription has left.",
      "emptyUsageTitle": "No usage yet", "emptyUsageBody": "Open Cindy and connect a computer to see your daily usage.",
      "updateTitle": "Update Cindy on your computer", "updateBody": "Quota and daily usage appear here after the update.",
      "noSources": "No accounts with quota yet", "valueBasis": "Subscription value", "valueBasisLong": "Subscription value estimate",
      "reset": "Reset", "todayNone": "No usage today", "resetsIn": "Resets in {{duration}}", "other": "Other",
      "today": "Today", "dailyAverage": "Daily avg", "paid": "Paid", "tokenUnit": "tokens",
      "monthScopeAll": "Last 30 days · All devices", "monthScopeLocal": "Last 30 days · This computer",
      "scopeAll": "All devices", "scopeLocal": "This computer",
      "harness.claude-code": "Claude Code", "harness.codex": "Codex", "harness.pi": "Pi",
      "updatedJustNow": "Updated just now", "updatedMinutes": "Updated {{n}}m ago", "updatedHours": "Updated {{n}}h ago",
      "updatedDays": "Updated {{n}}d ago",
      "durationShort.daysHours": "{{d}}d {{h}}h", "durationShort.days": "{{d}}d", "durationShort.hoursMinutes": "{{h}}h {{m}}m",
      "durationShort.hours": "{{h}}h", "durationShort.minutes": "{{m}}m",
    ],
    "id": [
      "pageNext": "Halaman berikutnya", "pageFirst": "Kembali ke halaman pertama", "pageProgress": "Halaman {{page}} dari {{count}}", "pageBack": "Kembali",
      "hiddenFull.one": "{{total}} akun, termasuk {{hidden}} tersembunyi", "hiddenFull.other": "{{total}} akun, termasuk {{hidden}} tersembunyi",
      "hiddenShort.one": "{{hidden}} tersembunyi", "hiddenShort.other": "{{hidden}} tersembunyi", "hiddenSome": "Akun tersembunyi",
      "quotaName": "Kuota langganan", "quotaDescription": "Sisa kuota tiap langganan dan waktu pengisian ulangnya.", "usageName": "Penggunaan harian", "usageDescription": "Penggunaan hari ini dan tren beberapa hari terakhir.",
      "emptyTitle": "Belum ada kuota", "emptyBody": "Buka Cindy dan hubungkan komputer untuk melihat sisa kuota tiap langganan.", "emptyUsageTitle": "Belum ada penggunaan", "emptyUsageBody": "Buka Cindy dan hubungkan komputer untuk melihat penggunaan harian Anda.",
      "updateTitle": "Perbarui Cindy di komputer Anda", "updateBody": "Kuota dan penggunaan harian akan muncul di sini setelah pembaruan.", "noSources": "Belum ada akun dengan kuota", "valueBasis": "Nilai langganan",
      "valueBasisLong": "Perkiraan nilai langganan", "reset": "Reset", "todayNone": "Belum ada penggunaan hari ini", "resetsIn": "Direset dalam {{duration}}",
      "other": "Lainnya", "today": "Hari ini", "dailyAverage": "Rerata harian", "paid": "Dibayar",
      "tokenUnit": "token", "monthScopeAll": "30 hari terakhir · Semua perangkat", "monthScopeLocal": "30 hari terakhir · Komputer ini", "scopeAll": "Semua perangkat",
      "scopeLocal": "Komputer ini", "harness.claude-code": "Claude Code", "harness.codex": "Codex", "harness.pi": "Pi",
      "updatedJustNow": "Baru saja diperbarui", "updatedMinutes": "Diperbarui {{n}} mnt lalu", "updatedHours": "Diperbarui {{n}} jam lalu", "updatedDays": "Diperbarui {{n}} hari lalu",
      "durationShort.daysHours": "{{d}} hr {{h}} jam", "durationShort.days": "{{d}} hr", "durationShort.hoursMinutes": "{{h}} jam {{m}} mnt", "durationShort.hours": "{{h}} jam",
      "durationShort.minutes": "{{m}} mnt",
    ],
  ]

  static func language(_ locale: Locale) -> String {
    let id = locale.identifier
    if id.hasPrefix("zh") { return id.contains("Hant") || id.contains("TW") || id.contains("HK") ? "zh-Hant" : "zh-Hans" }
    if id.hasPrefix("ja") { return "ja" }
    if id.hasPrefix("ko") { return "ko" }
    if id.hasPrefix("de") { return "de" }
    if id.hasPrefix("es") { return "es" }
    if id.hasPrefix("fr") { return "fr" }
    if id.hasPrefix("pt") { return id.contains("PT") ? "pt-PT" : "pt-BR" }
    if id.hasPrefix("id") { return "id" }
    return "en"
  }

  static func text(_ key: String, locale: Locale = Locale(identifier: Locale.preferredLanguages.first ?? "en")) -> String {
    #if os(macOS)
    if let mac = MacWidgetText.text(key, language: language(locale)) { return mac }
    #endif
    return table[language(locale)]?[key] ?? table["en"]?[key] ?? key
  }

  static func fallback(_ key: String, locale: Locale) -> String {
    if let value = table[language(locale)]?[key] { return value }
    return table["en"]?[key] ?? key
  }
}
