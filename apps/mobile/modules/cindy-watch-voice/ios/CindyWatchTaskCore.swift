import Foundation

enum CindyWatchTaskBucket: String, Codable, CaseIterable {
  case needsYou = "needs_you"
  case running
  case done
}

struct CindyWatchTaskRecord: Codable, Equatable, Hashable, Identifiable {
  let sessionId: String
  let deviceId: String
  let hostName: String?
  let title: String
  let conclusion: String
  let status: String
  let updatedAtMs: Int64
  let pendingCount: Int
  let unread: Bool

  var id: String { "\(deviceId)/\(sessionId)" }

  var bucket: CindyWatchTaskBucket {
    if pendingCount > 0 || status == "waiting_approval" || status == "error" { return .needsYou }
    return status == "running" ? .running : .done
  }
}

struct CindyWatchTaskGroup: Equatable, Identifiable {
  let bucket: CindyWatchTaskBucket
  let tasks: [CindyWatchTaskRecord]

  var id: String { bucket.rawValue }
}

enum CindyWatchTaskList {
  static let limit = 20

  static func recent(_ tasks: [CindyWatchTaskRecord]) -> [CindyWatchTaskRecord] {
    var seen = Set<String>()
    let unique = tasks.filter { seen.insert($0.id).inserted }
    let ranked = unique.sorted { lhs, rhs in
      let left = rank(lhs.bucket)
      let right = rank(rhs.bucket)
      if left != right { return left < right }
      if lhs.updatedAtMs != rhs.updatedAtMs { return lhs.updatedAtMs > rhs.updatedAtMs }
      return lhs.id < rhs.id
    }
    return Array(ranked.prefix(limit))
  }

  static func groups(_ tasks: [CindyWatchTaskRecord]) -> [CindyWatchTaskGroup] {
    let recentTasks = recent(tasks)
    return CindyWatchTaskBucket.allCases.compactMap { bucket in
      let matches = recentTasks.filter { $0.bucket == bucket }
      return matches.isEmpty ? nil : CindyWatchTaskGroup(bucket: bucket, tasks: matches)
    }
  }

  private static func rank(_ bucket: CindyWatchTaskBucket) -> Int {
    switch bucket {
    case .needsYou: return 0
    case .running: return 1
    case .done: return 2
    }
  }
}

enum CindyWatchConclusion {
  static let limit = 50

  static func condense(_ raw: String, limit: Int = CindyWatchConclusion.limit) -> String {
    var text = raw.replacingOccurrences(of: "\r\n", with: "\n")
    text = replace(text, "(?s)```.*?(```|\\z)", "\n")
    text = replace(text, "!\\[[^\\]]*\\]\\([^)]*\\)", "")
    text = replace(text, "\\[([^\\]]+)\\]\\([^)]*\\)", "$1")
    text = replace(text, "<[^>\\n]+>", "")
    let rows = text.components(separatedBy: "\n")
    let body = rows.filter { !matches($0, "^\\s*#{1,6}\\s") }.compactMap(cleanLine)
    let lines = rows.compactMap(cleanLine)
    let complete: (String) -> Bool = { !$0.hasSuffix(":") && !$0.hasSuffix("：") }
    guard let line = body.first(where: complete) ?? lines.first(where: complete) ?? lines.first else { return "" }
    return clip(firstSentence(line), limit: limit)
  }

  private static func cleanLine(_ raw: String) -> String? {
    var line = raw.trimmingCharacters(in: .whitespaces)
    if line.hasPrefix("|") || matches(line, "^([-*_=]\\s*){3,}$") { return nil }
    line = replace(line, "^(#{1,6}\\s+|>\\s*|[-*+]\\s+|\\d{1,2}[.)]\\s+)+", "")
    line = replace(line, "\\*\\*|__|~~|`", "")
    line = replace(line, "\\s+", " ").trimmingCharacters(in: .whitespaces)
    return line.isEmpty ? nil : line
  }

  private static func firstSentence(_ line: String) -> String {
    guard let range = line.range(of: "[。！？!?]|\\.(?=\\s|$)", options: .regularExpression) else { return line }
    return String(line[..<range.upperBound])
  }

  private static func clip(_ line: String, limit: Int) -> String {
    guard line.count > limit else { return line }
    let head = line.prefix(limit - 1)
    let breakpoints: Set<Character> = ["，", "、", "；", ",", ";", " "]
    if let cut = head.lastIndex(where: { breakpoints.contains($0) }),
       head.distance(from: head.startIndex, to: cut) >= limit / 2 {
      return head[..<cut].trimmingCharacters(in: .whitespaces) + "…"
    }
    return head + "…"
  }

  private static func replace(_ text: String, _ pattern: String, _ template: String) -> String {
    text.replacingOccurrences(of: pattern, with: template, options: .regularExpression)
  }

  private static func matches(_ text: String, _ pattern: String) -> Bool {
    text.range(of: pattern, options: .regularExpression) != nil
  }
}

enum CindyWatchApprovalPolicy {
  private static let reviewableTools: Set<String> = [
    "read", "grep", "glob", "ls", "edit", "multiedit", "write", "notebookedit",
  ]
  private static let sensitivePath =
    "(^|[\\s/])\\.(ssh|aws|gnupg|env|netrc|npmrc|zshrc|bashrc|bash_profile|zprofile|git)([\\s/.]|$)|/(etc|System|Library/Launch(Agents|Daemons))/"
  static let visibleDetailLimit = 160

  static func requiresPhone(toolName: String, detail: String, riskSummary: String?) -> Bool {
    if let riskSummary, !riskSummary.isEmpty { return true }
    if detail.isEmpty || detail.count > visibleDetailLimit { return true }
    if detail.range(of: sensitivePath, options: [.regularExpression, .caseInsensitive]) != nil { return true }
    return !reviewableTools.contains(toolName.lowercased())
  }
}

enum CindyWatchQuickReply: String, CaseIterable, Identifiable {
  case keepGoing = "watch.reply.continue"
  case tryAnother = "watch.reply.tryAnother"

  var id: String { rawValue }
}

struct CindyWatchTaskCacheEnvelope: Codable, Equatable {
  static let currentVersion = 1
  let version: Int
  let accountId: String
  let savedAtMs: Int64
  let tasks: [CindyWatchTaskRecord]
}

final class CindyWatchTaskCache {
  private let fileURL: URL

  init(directory: URL) {
    fileURL = directory.appendingPathComponent("watch-tasks-v1.json")
  }

  func load(accountId: String) -> [CindyWatchTaskRecord] {
    guard !accountId.isEmpty, let data = try? Data(contentsOf: fileURL) else { return [] }
    guard let envelope = try? JSONDecoder().decode(CindyWatchTaskCacheEnvelope.self, from: data),
          envelope.version == CindyWatchTaskCacheEnvelope.currentVersion,
          envelope.accountId == accountId else {
      clear()
      return []
    }
    return CindyWatchTaskList.recent(envelope.tasks)
  }

  @discardableResult
  func save(_ tasks: [CindyWatchTaskRecord], accountId: String, nowMs: Int64) -> Bool {
    guard !accountId.isEmpty else { return false }
    let envelope = CindyWatchTaskCacheEnvelope(
      version: CindyWatchTaskCacheEnvelope.currentVersion,
      accountId: accountId,
      savedAtMs: nowMs,
      tasks: CindyWatchTaskList.recent(tasks)
    )
    do {
      try FileManager.default.createDirectory(
        at: fileURL.deletingLastPathComponent(),
        withIntermediateDirectories: true
      )
      var options: Data.WritingOptions = [.atomic]
      #if os(watchOS) || os(iOS)
      options.insert(.completeFileProtection)
      #endif
      try JSONEncoder().encode(envelope).write(to: fileURL, options: options)
      return true
    } catch {
      return false
    }
  }

  func clear() {
    try? FileManager.default.removeItem(at: fileURL)
  }
}

enum CindyWatchSleep {
  static func minutes(_ intervals: [DateInterval]) -> Int {
    var total: TimeInterval = 0
    var covered: Date?
    for interval in intervals.sorted(by: { $0.start < $1.start }) {
      let start = max(interval.start, covered ?? interval.start)
      if interval.end > start {
        total += interval.end.timeIntervalSince(start)
        covered = interval.end
      }
    }
    return Int((total / 60).rounded())
  }
}
