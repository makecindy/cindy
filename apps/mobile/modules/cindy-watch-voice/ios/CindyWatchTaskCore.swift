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
    guard limit > 0 else { return "" }
    var text = raw.replacingOccurrences(of: "\r\n", with: "\n")
    text = replace(text, "(?s)```.*?(```|\\z)", "\n")
    text = replace(text, "(?s)~~~.*?(~~~|\\z)", "\n")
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
    if raw.hasPrefix("    ") || raw.hasPrefix("\t") || line.contains("|") || line.contains("\t") { return nil }
    if matches(line, #"^(`[^`]+`|(?:const|let|var|func|function|def|import|class)\s+[\w$]+.*|[{}\[\]].*)$"#) { return nil }
    if matches(line, "^([-*_=]\\s*){3,}$") { return nil }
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
  private static let reviewableTools: Set<String> = ["read", "grep", "glob", "find", "ls"]
  private static let commandTools: Set<String> = ["bash", "exec", "shell", "run_command", "local_shell"]
  private static let commands: Set<String> = ["pwd", "ls", "git status", "git status --short", "git status --porcelain"]
  private static let sensitivePath =
    #"(^|/)(\.|~|(etc|proc|dev|sys|system|library|private|secrets?|credentials?|keychains?)(/|$))|[\\:*?<>|%]|\.(pem|key|p12|pfx|jks|keystore)$|id_rsa|id_ed25519|password|token|credential|secret"#
  static let visibleDetailLimit = 160

  private static func safePath(_ path: String) -> Bool {
    let value = path.precomposedStringWithCompatibilityMapping
    return !value.isEmpty && value != "/" && value == value.trimmingCharacters(in: .whitespacesAndNewlines)
      && value.rangeOfCharacter(from: .controlCharacters) == nil
      && value.range(of: sensitivePath, options: [.regularExpression, .caseInsensitive]) == nil
  }

  static func requiresPhone(toolName: String, detail: String, riskSummary: String?) -> Bool {
    if riskSummary != nil || detail.unicodeScalars.count > visibleDetailLimit { return true }
    if commandTools.contains(toolName.lowercased()) {
      let parts = detail.components(separatedBy: "\n# cwd: ")
      return !commands.contains(parts[0]) || parts.count > 2 || (parts.count == 2 && !safePath(parts[1]))
    }
    return !reviewableTools.contains(toolName.lowercased()) || !safePath(detail)
  }

  static func reviewableDetail(_ request: [String: Any], now: Date = Date()) -> String? {
    guard request["kind"] as? String == "permission",
          CindyWatchInteraction.isCurrent(request, now: now), !CindyWatchInteraction.needsReview(request),
          let tool = request["toolName"] as? String, let input = request["input"] as? [String: Any] else { return nil }
    let detail: String
    if commandTools.contains(tool.lowercased()) {
      guard let command = (input["command"] ?? input["cmd"]) as? String, commands.contains(command) else { return nil }
      if let raw = input["cwd"] ?? input["workdir"] {
        guard input.count == 2, let cwd = raw as? String, safePath(cwd) else { return nil }
        detail = command + "\n# cwd: " + cwd
      } else {
        guard input.count == 1 else { return nil }
        detail = command
      }
    } else {
      guard input.count == 1, let path = (input["file_path"] ?? input["path"]) as? String else { return nil }
      detail = path
    }
    return requiresPhone(toolName: tool, detail: detail, riskSummary: nil) ? nil : detail
  }

  static func decision(
    for item: CindyWatchApprovalCardModel, pending: [[String: Any]],
    decision: CindyWatchApprovalDecision, now: Date = Date()
  ) -> [String: Any]? {
    guard let request = CindyWatchInteraction.currentRequest(item.requestId, pending: pending, now: now),
          request["kind"] as? String == "permission", request["toolName"] as? String == item.toolName else { return nil }
    if decision == .deny {
      return ["kind": "permission", "behavior": "deny", "reason": "User denied on Apple Watch"]
    }
    guard decision == .allowOnce, !item.requiresPhone, let detail = reviewableDetail(request, now: now),
          detail.utf8.elementsEqual(item.detail.utf8) else { return nil }
    return ["kind": "permission", "behavior": "allow"]
  }
}

enum CindyWatchInteraction {
  static func isCurrent(_ request: [String: Any], now: Date) -> Bool {
    if ["expired", "resolved", "terminal"].contains(where: { request[$0] as? Bool == true }) { return false }
    for field in ["expiresAtMs", "expiresAt"] {
      guard let raw = request[field] else { continue }
      if let number = raw as? NSNumber, number.doubleValue.isFinite {
        guard number.doubleValue > now.timeIntervalSince1970 * 1000 else { return false }
      } else if let text = raw as? String {
        let parser = ISO8601DateFormatter()
        let date = parser.date(from: text)
        parser.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        guard let expiry = date ?? parser.date(from: text), expiry > now else { return false }
      } else { return false }
    }
    return true
  }

  static func currentRequest(_ id: String, pending: [[String: Any]], now: Date) -> [String: Any]? {
    let matches = pending.filter { ($0["request"] as? [String: Any])?["requestId"] as? String == id }
    guard !id.isEmpty, matches.count == 1, matches[0]["retainedDraft"] as? Bool != true,
          let request = matches[0]["request"] as? [String: Any], isCurrent(request, now: now) else { return nil }
    return request
  }

  static func needsReview(_ request: [String: Any]) -> Bool {
    if let metadata = request["metadata"], (metadata as? [String: Any])?.isEmpty != true { return true }
    if request.keys.contains(where: { $0.range(of: "risk|requiresPhone|requiresConfirmation|sensitive|sideEffect|^action$|^operation$",
                                                options: [.regularExpression, .caseInsensitive]) != nil }) { return true }
    return ["title", "description", "displayName"].contains { key in
      guard let raw = request[key] else { return false }
      guard let value = raw as? String else { return true }
      return consequential(value)
    }
  }

  private static let sensitiveWords = #"发信|發信|发送|發送|发出|發出|发给|發給|发消息|發消息|发一条|發一條|转发|轉發|寄出|邮件|郵件|回信|付款|支付|转账|轉帳|转款|打款|转钱|付费|交易|汇款|匯款|购买|購買|下单|下單|扣款|充值|退款|订阅|訂閱|删除|刪除|删掉|刪掉|清理|移除|清空|清除|销毁|銷毀|覆盖|覆蓋|合并|合併|发布|發布|發佈|部署|授权|授權|允许|允許|推送|分享|共享|公开|公開|上传|上傳|安装|安裝|执行|執行|重置|密码|密碼|秘钥|密钥|金鑰|批准|送信|削除|支払|購入|전송|삭제|결제|보내|구매|[€$¥£￥]|\b(?:send(?:ing)?|sent|e-?mail|message|forward|pay(?:ments?|ing)?|transaction|checkout|purchase|buy|order|transfer|wire|charge|refund|subscribe|delet\w*|remov\w*|erase|wipe|destroy|discard|drop|trash|purge|proceed|overwrite|merge|publish|deploy|release|push|grant|authori[sz]e|approve|granting|share|upload|install|execute|reset|password|secret|token|sudo|rm|enviar|pagar|borrar|eliminar|apagar|excluir|envoyer|payer|supprimer|senden|bezahlen|löschen|kirim|bayar|hapus)\b"#
  private static let ordinaryChoice = #"选|選|哪个|哪個|哪种|哪種|颜色|顏色|偏好|喜欢|喜歡|风格|風格|格式|方案|どれ|どの|어떤|\b(?:which|choose|pick|prefer|color|colour|format|style|language|option|quelle?|choisir|cuál|elige|qual|escolh\w*|welche\w*|wähl\w*|pilih)\b"#

  static func consequential(_ text: String) -> Bool {
    text.rangeOfCharacter(from: .controlCharacters) != nil ||
      text.precomposedStringWithCompatibilityMapping.range(of: sensitiveWords, options: [.regularExpression, .caseInsensitive]) != nil
  }

  static func isOrdinaryChoice(question: String, labels: [String]) -> Bool {
    guard (1...6).contains(labels.count), question.unicodeScalars.count <= 200, !consequential(question),
          question.range(of: ordinaryChoice, options: [.regularExpression, .caseInsensitive]) != nil else { return false }
    let clean = labels.map { $0.precomposedStringWithCompatibilityMapping.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
    return Set(clean).count == labels.count && !clean.contains("")
      && labels.allSatisfy { $0.unicodeScalars.count <= 60 && !consequential($0) }
  }
}

struct CindyWatchQuestionChoice: Equatable {
  let question: String
  let labels: [String]
  let answerKey: String

  init?(_ request: [String: Any], now: Date = Date()) {
    guard request["kind"] as? String == "ask_user_question", request["delivery"] == nil,
          request["isBlocking"] as? Bool != false, CindyWatchInteraction.isCurrent(request, now: now),
          !CindyWatchInteraction.needsReview(request),
          let questions = request["questions"] as? [[String: Any]], questions.count == 1, let item = questions.first,
          item["multiSelect"] == nil || item["multiSelect"] as? Bool == false,
          item["answerConstraints"] == nil, !CindyWatchInteraction.needsReview(item),
          let text = item["question"] as? String, let options = item["options"] as? [[String: Any]] else { return nil }
    if let header = item["header"] as? String, CindyWatchInteraction.consequential(header) { return nil }
    let labels = options.compactMap { $0["label"] as? String }
    guard labels.count == options.count, CindyWatchInteraction.isOrdinaryChoice(question: text, labels: labels),
          options.allSatisfy({ !CindyWatchInteraction.needsReview($0) && $0["preview"] == nil }) else { return nil }
    self.question = text
    self.labels = labels
    let id = (item["id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    answerKey = id.isEmpty ? text : id
  }

  static func decision(
    requestId: String, question: String, options: [String], option: String, pending: [[String: Any]], now: Date = Date()
  ) -> [String: Any]? {
    guard let request = CindyWatchInteraction.currentRequest(requestId, pending: pending, now: now),
          let live = Self(request, now: now), live.question == question, live.labels == options,
          let chosen = live.labels.first(where: { $0 == option }) else { return nil }
    return ["kind": "ask_user_question", "answers": [live.answerKey: chosen]]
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

struct CindyWatchTaskNotice {
  static let permission = "cindy.permission"
  static let question = "cindy.question.card"
  let deviceId: String
  let sessionId: String
  let requestId: String
  let category: String
  private let delivered: Date
  private let body: String
  private let options: [String]
  private let prompt: String?

  init?(category: String, body: String, userInfo: [AnyHashable: Any], delivered: Date) {
    guard let link = userInfo["deepLink"] as? String, link.hasPrefix("/sessions/"),
          let url = URLComponents(string: link), url.fragment == nil,
          let device = url.queryItems?.filter({ $0.name == "deviceId" }), device.count == 1,
          let deviceId = device[0].value, !deviceId.isEmpty, deviceId.utf16.count <= 128,
          let action = userInfo["action"] as? [String: Any],
          let id = action["requestId"] as? String, !id.isEmpty, id.utf16.count <= 128,
          let kind = action["kind"] as? String,
          (category == Self.permission && kind == "permission") || (category == Self.question && kind == "question")
    else { return nil }
    let path = url.percentEncodedPath.dropFirst("/sessions/".count)
    guard !path.contains("/"), let sessionId = String(path).removingPercentEncoding,
          !sessionId.isEmpty, sessionId.utf16.count <= 128,
          [id, sessionId, deviceId].allSatisfy({ $0.rangeOfCharacter(from: .controlCharacters) == nil }) else { return nil }
    self.category = category
    self.body = body
    self.delivered = delivered
    self.deviceId = deviceId
    self.sessionId = sessionId
    requestId = id
    options = action["options"] as? [String] ?? []
    prompt = action["question"] as? String
  }

  func matches(_ deviceId: String, _ sessionId: String, _ requestId: String) -> Bool {
    self.deviceId == deviceId && self.sessionId == sessionId && self.requestId == requestId
  }

  private func fresh(_ now: Date) -> Bool {
    (-30..<900).contains(now.timeIntervalSince(delivered))
  }

  func canApprove(_ card: CindyWatchApprovalCardModel, now: Date = Date()) -> Bool {
    guard category == Self.permission, fresh(now), matches(card.deviceId, card.sessionId, card.requestId),
          !card.requiresPhone, !CindyWatchApprovalPolicy.requiresPhone(
            toolName: card.toolName, detail: card.detail, riskSummary: card.riskSummary
          ), let newline = body.firstIndex(of: "\n"), newline != body.startIndex else { return false }
    return body[body.index(after: newline)...].utf8.elementsEqual(card.detail.utf8)
  }

  func canAnswer(question: String, labels: [String], now: Date = Date()) -> Bool {
    guard category == Self.question, fresh(now), labels == options,
          CindyWatchInteraction.isOrdinaryChoice(question: question, labels: labels) else { return false }
    let full = ([question] + labels.enumerated().map { "\($0.offset + 1). \($0.element)" }).joined(separator: "\n")
    if let prompt { return prompt == question && !body.isEmpty && full.hasPrefix(body) }
    return body == full
  }
}

enum CindyWatchMessageText {
  static let maxUTF16Length = 2_000
  static let maxTitleUTF16Length = 160

  static func validated(_ raw: String, maxUTF16Length: Int = CindyWatchMessageText.maxUTF16Length) -> String? {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, trimmed.utf16.count <= maxUTF16Length else { return nil }
    return trimmed
  }
}
