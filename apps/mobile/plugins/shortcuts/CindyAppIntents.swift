import AppIntents
internal import CindyShortcuts
import Foundation
import UniformTypeIdentifiers

// MARK: - Localized Runtime Errors

@available(iOS 16.0, *)
enum CindyShortcutIntentError: Error, CustomLocalizedStringResourceConvertible {
  case deviceLocked
  case notSignedIn
  case emptyInput
  case tooManyAttachments
  case invalidAttachmentSize
  case computerOffline(String)
  case noOnlineComputer
  case companionUnavailable
  case timedOut
  case failed(String)

  var localizedStringResource: LocalizedStringResource {
    switch self {
    case .deviceLocked:
      return "Unlock iPhone to run this Cindy shortcut."
    case .notSignedIn:
      return "Sign in to Cindy first."
    case .emptyInput:
      return "Enter text or attach a file to send."
    case .tooManyAttachments:
      return "Attach up to (CindyShortcutsStore.maxAttachments) files."
    case .invalidAttachmentSize:
      return "Each attachment must be nonempty and no larger than (CindyShortcutsStore.maxAttachmentBytes / (1024 * 1024)) MiB."
    case .computerOffline(let name):
      return "\(name) is currently offline."
    case .noOnlineComputer:
      return "No online computer is available."
    case .companionUnavailable:
      return "No available Buddy was found."
    case .timedOut:
      return "Cindy did not get a response from your computer in time."
    case .failed(let message):
      return "\(message)"
    }
  }
}

private func localizedString(_ key: String) -> String {
  NSLocalizedString(key, comment: "")
}

@available(iOS 16.0, *)
private func mapBridgeError(_ error: Error) -> CindyShortcutIntentError {
  if let intentError = error as? CindyShortcutIntentError {
    return intentError
  }
  if let attachmentError = error as? CindyShortcutsStore.AttachmentError {
    switch attachmentError {
    case .tooManyFiles: return .tooManyAttachments
    case .invalidFileSize: return .invalidAttachmentSize
    }
  }
  if let bridgeError = error as? CindyShortcutBridgeError {
    switch bridgeError {
    case .deviceLocked: return .deviceLocked
    case .timedOut: return .timedOut
    case .cancelled: return .timedOut
    case .invalidResponse: return .failed(localizedString("Could not complete the request."))
    }
  }
  return .failed(error.localizedDescription)
}

@available(iOS 16.0, *)
private func mapResponseError(_ result: [String: Any]) -> CindyShortcutIntentError {
  let code = (result["errorCode"] as? String) ?? ""
  let message = (result["errorMessage"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
  switch code {
  case "device_locked":
    return .deviceLocked
  case "not_signed_in":
    return .notSignedIn
  case "empty_input":
    return .emptyInput
  case "computer_offline":
    let name = (result["deviceName"] as? String) ?? localizedString("Computer")
    return .computerOffline(name)
  case "no_online_computer":
    return .noOnlineComputer
  case "companion_unavailable":
    return .companionUnavailable
  case "timed_out":
    return .timedOut
  default:
    return .failed(message.isEmpty ? localizedString("Could not complete the request.") : message)
  }
}

@available(iOS 16.0, *)
private func stageIntentFiles(
  requestId: String,
  files: [IntentFile]?
) throws -> [[String: Any]] {
  guard let files, !files.isEmpty else { return [] }
  guard files.count <= CindyShortcutsStore.maxAttachments else {
    throw CindyShortcutIntentError.tooManyAttachments
  }
  let rawItems: [(filename: String, mimeType: String, utType: UTType?, data: Data)] = try files.map { file in
    let data = file.data
    guard (1...CindyShortcutsStore.maxAttachmentBytes).contains(data.count) else {
      throw CindyShortcutIntentError.invalidAttachmentSize
    }
    let utType = file.type
    let mime = utType?.preferredMIMEType ?? "application/octet-stream"
    return (filename: file.filename, mimeType: mime, utType: utType, data: data)
  }
  let staged = try CindyShortcutsStore.stageAttachments(requestId: requestId, items: rawItems)
  return staged.map {
    [
      "uri": $0.uri,
      "name": $0.name,
      "mimeType": $0.mimeType,
      "size": $0.size,
      "kind": $0.kind,
    ]
  }
}

// MARK: - 1. Voice New Task (Foreground — Ideal for Action Button)

@available(iOS 16.0, *)
struct VoiceNewTaskIntent: AppIntent {
  static var title: LocalizedStringResource = "Voice New Task"
  static var description = IntentDescription(
    "Open Cindy to a new task and start voice input immediately.",
    categoryName: "Tasks"
  )
  static var openAppWhenRun: Bool = true

  @Parameter(title: "Computer")
  var computer: CindyComputerEntity?

  @Parameter(title: "Initial Note")
  var initialText: String?

  static var parameterSummary: some ParameterSummary {
    Summary("Start a voice task on \(\.$computer)") {
      \.$initialText
    }
  }

  func perform() async throws -> some IntentResult {
    var payload: [String: Any] = ["kind": "voice_new_task"]
    if let id = computer?.id, !id.isEmpty, id != CindyComputerEntity.autoID {
      payload["deviceId"] = id
      payload["deviceName"] = computer?.name ?? ""
    }
    if let note = initialText?.trimmingCharacters(in: .whitespacesAndNewlines), !note.isEmpty {
      payload["initialText"] = note
    }
    CindyShortcutsBridge.shared.enqueueForegroundAction(payload)
    return .result()
  }
}

// MARK: - 2. Voice Call with Buddy (Foreground — Ideal for Action Button & Siri)

@available(iOS 16.0, *)
struct StartVoiceCallIntent: AppIntent {
  static var title: LocalizedStringResource = "Voice Call with Buddy"
  static var description = IntentDescription(
    "Start a real-time voice call with Cindy or a chosen Buddy.",
    categoryName: "Voice"
  )
  static var openAppWhenRun: Bool = true

  @Parameter(title: "Buddy")
  var companion: CindyCompanionEntity?

  static var parameterSummary: some ParameterSummary {
    Summary("Start a voice call with \(\.$companion)")
  }

  func perform() async throws -> some IntentResult {
    var payload: [String: Any] = ["kind": "voice_call"]
    if let companion, !companion.id.isEmpty, companion.id != CindyCompanionEntity.defaultID {
      payload["companionId"] = companion.id
      if !companion.botId.isEmpty {
        payload["botId"] = companion.botId
      }
      payload["companionName"] = companion.name
    }
    CindyShortcutsBridge.shared.enqueueForegroundAction(payload)
    return .result()
  }
}

@available(iOS 16.4, *)
private func openSentSession<Intent: ForegroundContinuableIntent>(
  using intent: Intent,
  sessionId: String,
  deviceId: String,
  deviceName: String
) async {
  guard !sessionId.isEmpty, !deviceId.isEmpty else { return }
  let action = [
    "kind": "open_session",
    "sessionId": sessionId,
    "deviceId": deviceId,
    "deviceName": deviceName,
  ]
  if #available(iOS 26.0, *) {
    let mode = intent.systemContext.currentMode
    if mode == .background {
      guard mode.canContinueInForeground else { return }
      do {
        try await intent.continueInForeground(alwaysConfirm: false)
      } catch {
        return
      }
    }
    CindyShortcutsBridge.shared.enqueueForegroundAction(action)
  } else {
    try? await intent.requestToContinueInForeground {
      CindyShortcutsBridge.shared.enqueueForegroundAction(action)
    }
  }
}

// MARK: - 3. Send Task / Quick Capture (Background Composable — Accepts Text & Files)

@available(iOS 16.0, *)
struct SendTaskIntent: AppIntent {
  static var title: LocalizedStringResource = "Send Task"
  static var description = IntentDescription(
    "Send a task or quick note (with optional screenshots or files) to your computer in the background.",
    categoryName: "Tasks"
  )
  static var openAppWhenRun: Bool = false

  @available(iOS 26.0, *)
  static var supportedModes: IntentModes { [.background, .foreground(.dynamic)] }

  @Parameter(
    title: "Task",
    requestValueDialog: IntentDialog("What should Cindy work on?")
  )
  var prompt: String

  @Parameter(title: "Computer")
  var computer: CindyComputerEntity?

  @Parameter(
    title: "Attachments",
    description: "Optional photos, screenshots, or files to attach to the task."
  )
  var attachments: [IntentFile]?

  @Parameter(title: "Open in Cindy", default: false)
  var openTask: Bool

  static var parameterSummary: some ParameterSummary {
    Summary("Send \(\.$prompt) to \(\.$computer)") {
      \.$attachments
      \.$openTask
    }
  }

  func perform() async throws -> some IntentResult & ReturnsValue<CindySentTaskEntity> & ProvidesDialog {
    let trimmed = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
    let requestId = UUID().uuidString
    let stagedAttachments: [[String: Any]]
    do {
      stagedAttachments = try stageIntentFiles(requestId: requestId, files: attachments)
    } catch {
      CindyShortcutsStore.cleanupAttachments(requestId: requestId)
      throw mapBridgeError(error)
    }

    guard !trimmed.isEmpty || !stagedAttachments.isEmpty else {
      CindyShortcutsStore.cleanupAttachments(requestId: requestId)
      throw CindyShortcutIntentError.emptyInput
    }

    var payload: [String: Any] = [
      "prompt": trimmed,
      "attachments": stagedAttachments,
    ]
    if let id = computer?.id, !id.isEmpty, id != CindyComputerEntity.autoID {
      payload["deviceId"] = id
    }

    let result: [String: Any]
    do {
      result = try await CindyShortcutsBridge.shared.performBackgroundRequest(
        id: requestId,
        kind: "send_task",
        payload: payload,
        timeoutSeconds: 24
      )
    } catch {
      CindyShortcutsStore.cleanupAttachments(requestId: requestId)
      throw mapBridgeError(error)
    }

    guard (result["ok"] as? Bool) == true else {
      CindyShortcutsStore.cleanupAttachments(requestId: requestId)
      throw mapResponseError(result)
    }

    let sessionId = (result["sessionId"] as? String) ?? ""
    let deviceId = (result["deviceId"] as? String) ?? ""
    let deviceName = (result["deviceName"] as? String) ?? localizedString("Computer")
    let deepLinkString = (result["deepLink"] as? String) ?? ""
    let deepLink = URL(string: deepLinkString)
    let summary = (result["summary"] as? String)
      ?? String(format: localizedString("Task sent to %@."), deviceName)

    if openTask, #available(iOS 16.4, *) {
      await openSentSession(using: self, sessionId: sessionId, deviceId: deviceId, deviceName: deviceName)
    }

    let entity = CindySentTaskEntity(
      summary: summary,
      taskId: sessionId,
      targetName: deviceName,
      link: deepLink
    )
    CindyShortcutResultCache.shared.store(entity)
    return .result(value: entity, dialog: IntentDialog(stringLiteral: summary))
  }
}

// MARK: - 4. Message Buddy (Background Composable — Accepts Text & Files)

@available(iOS 16.0, *)
struct MessageCompanionIntent: AppIntent {
  static var title: LocalizedStringResource = "Message Buddy"
  static var description = IntentDescription(
    "Send a message or files directly to Cindy or a chosen Buddy in the background.",
    categoryName: "Buddy"
  )
  static var openAppWhenRun: Bool = false

  @available(iOS 26.0, *)
  static var supportedModes: IntentModes { [.background, .foreground(.dynamic)] }

  @Parameter(
    title: "Message",
    requestValueDialog: IntentDialog("What would you like to say?")
  )
  var message: String

  @Parameter(title: "Buddy")
  var companion: CindyCompanionEntity?

  @Parameter(
    title: "Attachments",
    description: "Optional photos, screenshots, or files to include."
  )
  var attachments: [IntentFile]?

  @Parameter(title: "Open in Cindy", default: false)
  var openConversation: Bool

  static var parameterSummary: some ParameterSummary {
    Summary("Send \(\.$message) to \(\.$companion)") {
      \.$attachments
      \.$openConversation
    }
  }

  func perform() async throws -> some IntentResult & ReturnsValue<CindySentTaskEntity> & ProvidesDialog {
    let trimmed = message.trimmingCharacters(in: .whitespacesAndNewlines)
    let requestId = UUID().uuidString
    let stagedAttachments: [[String: Any]]
    do {
      stagedAttachments = try stageIntentFiles(requestId: requestId, files: attachments)
    } catch {
      CindyShortcutsStore.cleanupAttachments(requestId: requestId)
      throw mapBridgeError(error)
    }

    guard !trimmed.isEmpty || !stagedAttachments.isEmpty else {
      CindyShortcutsStore.cleanupAttachments(requestId: requestId)
      throw CindyShortcutIntentError.emptyInput
    }

    var payload: [String: Any] = [
      "message": trimmed,
      "attachments": stagedAttachments,
    ]
    if let companion, !companion.id.isEmpty, companion.id != CindyCompanionEntity.defaultID {
      payload["companionId"] = companion.id
      if !companion.botId.isEmpty {
        payload["botId"] = companion.botId
      }
    }

    let result: [String: Any]
    do {
      result = try await CindyShortcutsBridge.shared.performBackgroundRequest(
        id: requestId,
        kind: "message_companion",
        payload: payload,
        timeoutSeconds: 24
      )
    } catch {
      CindyShortcutsStore.cleanupAttachments(requestId: requestId)
      throw mapBridgeError(error)
    }

    guard (result["ok"] as? Bool) == true else {
      CindyShortcutsStore.cleanupAttachments(requestId: requestId)
      throw mapResponseError(result)
    }

    let sessionId = (result["sessionId"] as? String) ?? ""
    let deviceId = (result["deviceId"] as? String) ?? ""
    let companionName = (result["companionName"] as? String) ?? "Cindy"
    let deepLinkString = (result["deepLink"] as? String) ?? ""
    let deepLink = URL(string: deepLinkString)
    let summary = (result["summary"] as? String)
      ?? String(format: localizedString("Message sent to %@."), companionName)

    if openConversation, #available(iOS 16.4, *) {
      await openSentSession(
        using: self, sessionId: sessionId, deviceId: deviceId, deviceName: (result["deviceName"] as? String) ?? ""
      )
    }

    let entity = CindySentTaskEntity(
      summary: summary,
      taskId: sessionId,
      targetName: companionName,
      link: deepLink
    )
    CindyShortcutResultCache.shared.store(entity)
    return .result(value: entity, dialog: IntentDialog(stringLiteral: summary))
  }
}

@available(iOS 16.4, *)
extension SendTaskIntent: ForegroundContinuableIntent {}

@available(iOS 16.4, *)
extension MessageCompanionIntent: ForegroundContinuableIntent {}

// MARK: - 5. Get Task Status (Background Query — Siri & Automations)

@available(iOS 16.0, *)
struct GetTaskStatusIntent: AppIntent {
  static var title: LocalizedStringResource = "Get Task Status"
  static var description = IntentDescription(
    "Check how many Cindy tasks need your action, have unread results, or are currently running.",
    categoryName: "Status"
  )
  static var openAppWhenRun: Bool = false

  @Parameter(title: "Refresh Live", default: true)
  var refreshLive: Bool

  static var parameterSummary: some ParameterSummary {
    Summary("Get Cindy task status") {
      \.$refreshLive
    }
  }

  func perform() async throws -> some IntentResult & ReturnsValue<CindyTaskStatusEntity> & ProvidesDialog {
    if refreshLive {
      if let live = try? await CindyShortcutsBridge.shared.performBackgroundRequest(
        kind: "get_task_status",
        payload: ["refreshLive": true],
        timeoutSeconds: 12
      ), (live["ok"] as? Bool) == true {
        let waiting = (live["waitingCount"] as? Int) ?? 0
        let unread = (live["unreadCount"] as? Int) ?? 0
        let running = (live["runningCount"] as? Int) ?? 0
        let topTitle = live["topTaskTitle"] as? String
        let topLink = (live["topTaskLink"] as? String).flatMap(URL.init(string:))
        let summary = (live["summary"] as? String)
          ?? Self.formatSummary(waiting: waiting, unread: unread, running: running, topTitle: topTitle, topDevice: live["topTaskDeviceName"] as? String)
        let entity = CindyTaskStatusEntity(
          summary: summary,
          waitingCount: waiting,
          unreadCount: unread,
          runningCount: running,
          topTaskTitle: topTitle,
          topTaskLink: topLink
        )
        CindyShortcutResultCache.shared.store(entity)
        return .result(value: entity, dialog: IntentDialog(stringLiteral: summary))
      }
    }

    if let cached = CindyShortcutsStore.loadCachedTaskStatus() {
      let summary = Self.formatSummary(
        waiting: cached.waitingCount,
        unread: cached.unreadCount,
        running: cached.runningCount,
        topTitle: cached.topTaskTitle,
        topDevice: cached.topTaskDeviceName
      )
      let entity = CindyTaskStatusEntity(
        summary: summary,
        waitingCount: cached.waitingCount,
        unreadCount: cached.unreadCount,
        runningCount: cached.runningCount,
        topTaskTitle: cached.topTaskTitle,
        topTaskLink: cached.topTaskLink.flatMap(URL.init(string:))
      )
      CindyShortcutResultCache.shared.store(entity)
      return .result(value: entity, dialog: IntentDialog(stringLiteral: summary))
    }

    let emptySummary = localizedString("No active or pending Cindy tasks right now.")
    let entity = CindyTaskStatusEntity(
      summary: emptySummary,
      waitingCount: 0,
      unreadCount: 0,
      runningCount: 0,
      topTaskTitle: nil,
      topTaskLink: nil
    )
    CindyShortcutResultCache.shared.store(entity)
    return .result(value: entity, dialog: IntentDialog(stringLiteral: emptySummary))
  }

  private static func formatSummary(
    waiting: Int,
    unread: Int,
    running: Int,
    topTitle: String?,
    topDevice: String?
  ) -> String {
    var parts: [String] = []
    if waiting > 0 {
      parts.append(String(format: localizedString("status.waiting %lld"), waiting))
    }
    if unread > 0 {
      parts.append(String(format: localizedString("status.unread %lld"), unread))
    }
    if running > 0 {
      parts.append(String(format: localizedString("status.running %lld"), running))
    }
    if parts.isEmpty {
      return localizedString("No active or pending Cindy tasks right now.")
    }
    var sentence = parts.joined(separator: ", ")
    if let topTitle, !topTitle.isEmpty {
      if let topDevice, !topDevice.isEmpty {
        sentence += ". " + String(format: localizedString("status.topTaskWithDevice %@ %@"), topTitle, topDevice)
      } else {
        sentence += ". " + String(format: localizedString("status.topTask %@"), topTitle)
      }
    }
    return sentence
  }
}

// MARK: - 6. Get Subscription Quota & Usage (Background Query — Siri & Automations)

@available(iOS 16.0, *)
struct GetSubscriptionQuotaIntent: AppIntent {
  static var title: LocalizedStringResource = "Get Subscription Quota"
  static var description = IntentDescription(
    "Check remaining subscription quota and daily token usage from your computer.",
    categoryName: "Status"
  )
  static var openAppWhenRun: Bool = false

  @Parameter(title: "Computer")
  var computer: CindyComputerEntity?

  @Parameter(title: "Refresh Live", default: false)
  var refreshLive: Bool

  static var parameterSummary: some ParameterSummary {
    Summary("Get subscription quota for \(\.$computer)") {
      \.$refreshLive
    }
  }

  func perform() async throws -> some IntentResult & ReturnsValue<CindyQuotaSummaryEntity> & ProvidesDialog {
    let requestedId = (computer?.id != CindyComputerEntity.autoID) ? computer?.id : nil

    if refreshLive {
      var payload: [String: Any] = ["refreshLive": true]
      if let requestedId, !requestedId.isEmpty {
        payload["deviceId"] = requestedId
      }
      if let live = try? await CindyShortcutsBridge.shared.performBackgroundRequest(
        kind: "get_quota_summary",
        payload: payload,
        timeoutSeconds: 12
      ), (live["ok"] as? Bool) == true, let summary = live["summary"] as? String {
        let entity = CindyQuotaSummaryEntity(
          summary: summary,
          computerName: (live["computerName"] as? String) ?? localizedString("Computer"),
          lowestRemainingPercent: live["lowestRemainingPercent"] as? Int,
          todayTokens: live["todayTokens"] as? String
        )
        CindyShortcutResultCache.shared.store(entity)
        return .result(value: entity, dialog: IntentDialog(stringLiteral: summary))
      }
    }

    if let reading = CindyShortcutsStore.loadCachedQuota(deviceId: requestedId) {
      let summary = Self.formatReading(reading)
      let entity = CindyQuotaSummaryEntity(
        summary: summary,
        computerName: reading.computerName,
        lowestRemainingPercent: CindyShortcutsStore.lowestSubscriptionPercent(from: reading),
        todayTokens: reading.todayTokens.map(CindyShortcutsStore.formatCompactTokens)
      )
      CindyShortcutResultCache.shared.store(entity)
      return .result(value: entity, dialog: IntentDialog(stringLiteral: summary))
    }

    let empty = localizedString("No quota data available yet. Open Cindy while your computer is online to sync.")
    let entity = CindyQuotaSummaryEntity(
      summary: empty,
      computerName: computer?.name ?? "",
      lowestRemainingPercent: nil,
      todayTokens: nil
    )
    CindyShortcutResultCache.shared.store(entity)
    return .result(value: entity, dialog: IntentDialog(stringLiteral: empty))
  }

  private static func formatReading(_ reading: CindyShortcutQuotaReading) -> String {
    if reading.needsDesktopUpdate {
      return String(format: localizedString("quota.updateDesktop %@"), reading.computerName)
    }
    var parts: [String] = []
    for item in reading.items.prefix(4) {
      let value = item.value ?? item.label ?? "—"
      let unit = item.value == nil ? "" : (item.unit ?? "")
      let formattedValue = unit == "%" ? "\(value)%" : (unit.isEmpty ? value : "\(value) \(unit)")
      parts.append("\(item.name) \(formattedValue)")
    }
    var lines: [String] = []
    if !parts.isEmpty {
      lines.append("\(reading.computerName): \(parts.joined(separator: ", "))")
    }
    if let tokens = reading.todayTokens {
      let compact = CindyShortcutsStore.formatCompactTokens(tokens)
      lines.append(String(format: localizedString("quota.todayTokens %@"), compact))
    }
    if lines.isEmpty {
      return localizedString("No quota data available yet. Open Cindy while your computer is online to sync.")
    }
    return lines.joined(separator: ". ")
  }
}

// MARK: - 7. Open Cindy Destination (Foreground Navigation)

@available(iOS 16.0, *)
struct OpenCindyIntent: AppIntent {
  static var title: LocalizedStringResource = "Open Cindy"
  static var description = IntentDescription(
    "Jump directly to Pending Tasks, New Task, Remote Desktop, Usage, or Automations in Cindy.",
    categoryName: "Navigation"
  )
  static var openAppWhenRun: Bool = true

  @Parameter(title: "Destination", default: .pendingTasks)
  var destination: CindyDestinationOption

  @Parameter(title: "Computer")
  var computer: CindyComputerEntity?

  static var parameterSummary: some ParameterSummary {
    Summary("Open \(\.$destination) in Cindy") {
      \.$computer
    }
  }

  func perform() async throws -> some IntentResult {
    var payload: [String: Any] = [
      "kind": "open_destination",
      "destination": destination.rawValue,
    ]
    if let id = computer?.id, !id.isEmpty, id != CindyComputerEntity.autoID {
      payload["deviceId"] = id
      payload["deviceName"] = computer?.name ?? ""
    }
    CindyShortcutsBridge.shared.enqueueForegroundAction(payload)
    return .result()
  }
}
