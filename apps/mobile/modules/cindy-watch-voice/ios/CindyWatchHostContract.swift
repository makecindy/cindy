import Foundation

enum CindyWatchHostContract {
  static let sessionListArgs: [Any] = [CindyWatchTaskList.limit, "active"]
  static let activeListArgs: [Any] = [["summary": true, "snapshotVersion": 2]]

  static func subscriptionArgs(topics: [String]) -> [Any] {
    [["topics": topics, "controllerName": "Apple Watch"]]
  }

  static func createOptions(sessionId: String, defaults: [String: Any], agentKind: String, title: String?) -> [String: Any]? {
    guard ["claude-code", "codex", "pi"].contains(agentKind),
          let model = (defaults["model"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
          !model.isEmpty else { return nil }
    if let selected = defaults["selectedAgentKind"] as? String, selected != agentKind { return nil }
    var options: [String: Any] = [
      "id": sessionId,
      "workspaceKind": "dialogue",
      "agentKind": agentKind,
      "model": model,
    ]
    if let provider = nonEmpty(defaults["providerId"]) { options["providerId"] = provider }
    if let effort = nonEmpty(defaults["effort"]) { options["effort"] = effort }
    if let fastMode = fastMode(defaults["fastMode"]) { options["fastMode"] = fastMode }
    if let title, !title.isEmpty { options["title"] = title }
    return options
  }

  static func queuedMessage(text: String, clientId: String, session: [String: Any], now: Date, language: String) -> [String: Any]? {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, !clientId.isEmpty,
          let model = session["model"] as? String,
          let agentKind = messageAgentKind(session["agentKind"]),
          let content = try? JSONSerialization.data(
            withJSONObject: ["text": trimmed, "images": [String](), "files": [String]()],
            options: [.sortedKeys]
          ),
          let persisted = String(data: content, encoding: .utf8) else { return nil }
    let workingDir = (session["workingDir"] as? String) ?? ""
    let effort = (session["effort"] as? String) ?? ""
    let permissionMode = nonEmpty(session["permissionMode"]) ?? "ask"
    var options: [String: Any] = [
      "agentKind": agentKind,
      "workingDir": workingDir,
      "model": model,
      "effort": effort,
      "permissionMode": permissionMode,
      "fastMode": fastMode(session["fastMode"]) ?? false,
      "displayReasoning": "summarized",
    ]
    if let value = nonEmpty(session["projectDir"]) { options["projectDir"] = value }
    if let value = nonEmpty(session["sdkSessionId"]) { options["resumeSessionId"] = value }
    if let value = nonEmpty(session["providerId"]) { options["providerId"] = value }
    if let value = nonEmpty(session["remoteHostId"]) { options["remoteHostId"] = value }
    return [
      "clientId": clientId,
      "text": trimmed,
      "uiLanguage": language,
      "persistedContent": persisted,
      "model": model,
      "effort": effort,
      "permissionMode": permissionMode,
      "workingDir": workingDir,
      "chatMessage": [
        "clientId": clientId,
        "role": "user",
        "content": trimmed,
        "isStreaming": false,
        "createdAt": timestamp(now),
      ] as [String: Any],
      "createOpts": options,
    ]
  }

  static func activeSnapshots(_ raw: Any?) -> [String: [String: Any]] {
    let rows = (raw as? [[String: Any]]) ?? []
    return Dictionary(rows.compactMap { row in
      (row["sessionId"] as? String).map { ($0, row) }
    }, uniquingKeysWith: { first, _ in first })
  }

  static func status(active: [String: Any]?, pendingCount: Int) -> String {
    if pendingCount > 0 { return "waiting_approval" }
    guard let active else { return "idle" }
    switch active["activityPhase"] as? String {
    case "running": return "running"
    case "needs-interaction": return "waiting_approval"
    case "error": return "error"
    default: return (active["isTurnRunning"] as? Bool) == true ? "running" : "idle"
    }
  }

  static func updatedAtMs(_ row: [String: Any]) -> Int64 {
    for key in ["lastActivityAt", "updatedAt", "createdAt"] {
      if let number = row[key] as? NSNumber, number.int64Value > 0 { return number.int64Value }
      if let text = row[key] as? String, let date = date(text) {
        return Int64(date.timeIntervalSince1970 * 1_000)
      }
    }
    return 0
  }

  static func isTaskPush(_ channel: String) -> Bool {
    taskPushChannels.contains(channel)
  }

  private static let taskPushChannels: Set<String> = [
    "agent-island:task-activity",
    "local-db:sessions:activity",
    "local-db:sessions:created",
    "local-db:sessions:patched",
    "local-db:session:error-persisted",
  ]

  private static func messageAgentKind(_ raw: Any?) -> String? {
    switch raw as? String {
    case "codex": return "codex"
    case "pi": return "pi"
    case "cc", "claude-code": return "claude-code"
    default: return nil
    }
  }

  private static func nonEmpty(_ raw: Any?) -> String? {
    guard let text = raw as? String, !text.isEmpty else { return nil }
    return text
  }

  private static func fastMode(_ raw: Any?) -> Any? {
    if let flag = raw as? Bool { return flag }
    return (raw as? String) == "ultrafast" ? "ultrafast" : nil
  }

  private static func timestamp(_ date: Date) -> String {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter.string(from: date)
  }

  private static func date(_ text: String) -> Date? {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let date = formatter.date(from: text) { return date }
    formatter.formatOptions = [.withInternetDateTime]
    return formatter.date(from: text)
  }
}
