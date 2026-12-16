import Foundation

struct CindyWatchSendAttempt: Equatable {
  let deviceId: String
  let sessionId: String
  let text: String
  let title: String?
  let clientId: String
  var requestId: String { sessionId }

  static func prepare(
    deviceId: String,
    sessionId: String?,
    text: String,
    title: String? = nil,
    retry: Self?
  ) -> Self {
    if let retry,
       retry.deviceId == deviceId,
       retry.text == text,
       retry.title == title,
       sessionId == nil || sessionId == retry.sessionId { return retry }
    let id = sessionId ?? "watch-\(UUID().uuidString.lowercased())"
    return Self(
      deviceId: deviceId,
      sessionId: id,
      text: text,
      title: title,
      clientId: sessionId == nil ? "watch-init-\(id)" : "wmsg-\(UUID().uuidString)"
    )
  }
}

enum CindyWatchHostContract {
  static let wakeChannel = "device-link:wol:wake:v1"
  static let createAndEnqueueChannel = "maker:session:create-and-enqueue"
  static let sessionListArgs: [Any] = [CindyWatchTaskList.limit, "active"]
  static let activeListArgs: [Any] = [["summary": true, "snapshotVersion": 2]]

  static func dispatchTarget(
    hosts: [(id: String, online: Bool)], preferred: String, companion: String?, primary: String?,
    recent: [(deviceId: String, updatedAtMs: Int64)]
  ) -> String? {
    if !preferred.isEmpty, hosts.contains(where: { $0.id == preferred }) { return preferred }
    let online = Set(hosts.filter { $0.online }.map { $0.id })
    if let companion, online.contains(companion) { return companion }
    if let primary, online.contains(primary) { return primary }
    if let latest = recent.filter({ online.contains($0.deviceId) && $0.updatedAtMs > 0 })
      .max(by: { $0.updatedAtMs < $1.updatedAtMs }) { return latest.deviceId }
    return hosts.first { $0.online }?.id ?? hosts.first?.id
  }

  static func subscriptionArgs(topics: [String]) -> [Any] {
    [["topics": topics, "controllerName": "Apple Watch"]]
  }

  static func createOptions(sessionId: String, defaults: [String: Any], agentKind: String, title: String?) -> [String: Any]? {
    guard !sessionId.isEmpty, ["claude-code", "codex", "pi"].contains(agentKind),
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
    if let fastMode = fastMode(defaults) { options["fastMode"] = fastMode }
    if let title, !title.isEmpty { options["title"] = title }
    return options
  }

  static func queuedMessage(text: String, clientId: String, session: [String: Any], now: Date, language: String) -> [String: Any]? {
    guard let trimmed = CindyWatchMessageText.validated(text), !clientId.isEmpty,
          let model = nonEmpty(session["model"]),
          let agentKind = messageAgentKind(session["agentKind"]),
          let content = try? JSONSerialization.data(
            withJSONObject: ["text": trimmed, "images": [String](), "files": [String]()],
            options: [.sortedKeys]
          ),
          let persisted = String(data: content, encoding: .utf8) else { return nil }
    let workingDir = (session["workingDir"] as? String) ?? ""
    let effort = (session["effort"] as? String) ?? ""
    let mode = session["permissionMode"] as? String ?? ""
    let permissionMode = ["ask", "default", "acceptEdits", "plan", "auto", "bypassPermissions"].contains(mode) ? mode : "ask"
    var options: [String: Any] = [
      "agentKind": agentKind,
      "workingDir": workingDir,
      "model": model,
      "effort": effort,
      "permissionMode": permissionMode,
      "fastMode": fastMode(session) ?? false,
      "displayReasoning": "summarized",
    ]
    if let value = nonEmpty(session["projectDir"]) { options["projectDir"] = value }
    if let value = nonEmpty(session["sdkSessionId"]) { options["resumeSessionId"] = value }
    if let value = nonEmpty(session["providerId"]) { options["providerId"] = value }
    if let value = nonEmpty(session["remoteHostId"]) { options["remoteHostId"] = value }
    return [
      "clientId": clientId,
      "text": trimmed,
      "durableDelivery": true,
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

  static func activeRows(_ raw: Any?) -> [[String: Any]]? {
    if let rows = raw as? [[String: Any]] { return rows }
    guard let snapshot = raw as? [String: Any], snapshot["format"] as? String == "active-sessions-v2"
    else { return nil }
    return snapshot["sessions"] as? [[String: Any]]
  }

  static func activeSnapshots(_ raw: Any?) -> [String: [String: Any]] {
    let rows = activeRows(raw) ?? []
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
    case "error": return active["activityAttention"] as? Bool == false ? "idle" : "error"
    case "completed", "idle": return "idle"
    default: return (active["isTurnRunning"] as? Bool) == true ? "running" : "idle"
    }
  }

  static func updatedAtMs(_ row: [String: Any]) -> Int64 {
    for key in ["lastActivityAt", "userSendAt", "updatedAt", "createdAt"] {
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
    guard let text = raw as? String, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
    return text
  }

  private static func fastMode(_ row: [String: Any]) -> Any? {
    let raw = row["fastMode"]
    if raw as? Bool == true, row["fastModeTier"] as? String == "ultrafast" { return "ultrafast" }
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

extension CindyWatchHostContract {
  static func accepted(_ response: [String: Any]?) -> Bool {
    guard response?["ok"] as? Bool == true, response?["result"] as? Bool != false else { return false }
    let receipt = response?["result"] as? [String: Any]
    return receipt?["accepted"] as? Bool != false && receipt?["ok"] as? Bool != false
  }

  static func created(_ response: [String: Any]?, sessionId: String) -> Bool {
    guard accepted(response), let result = response?["result"] as? [String: Any],
          result["sessionId"] as? String == sessionId, result["status"] as? String == "accepted"
    else { return false }
    return (result["projection"] as? [String: Any])?["accepted"] as? Bool != false
  }

  static func wakeTargets(_ raw: Any?) -> Set<String> {
    guard let result = raw as? [String: Any], result["selfSubnets"] is [String],
          let targets = result["wakeableTargets"] as? [[String: Any]] else { return [] }
    return Set(targets.compactMap { item in
      guard let cidrs = item["subnetCidrs"] as? [String], !cidrs.isEmpty else { return nil }
      return nonEmpty(item["deviceId"])
    })
  }

  static func wakeSent(_ raw: Any?, target: String, proxy: String) -> Bool {
    guard let receipt = raw as? [String: Any], receipt["targetDeviceId"] as? String == target,
          receipt["proxyDeviceId"] as? String == proxy, let sent = receipt["packetsSent"] as? Int, sent >= 0
    else { return false }
    return sent > 0 || receipt["alreadyOnline"] as? Bool == true
  }

  static func messageText(_ raw: Any?) -> String? {
    let text: String?
    if let content = raw as? [String: Any] {
      text = nonEmpty(content["text"]) ?? nonEmpty(content["message"])
    } else {
      text = nonEmpty(raw)
    }
    guard let trimmed = text?.trimmingCharacters(in: .whitespacesAndNewlines) else { return nil }
    return String(trimmed.prefix(512))
  }
}
