#if os(watchOS)
import Foundation
import WatchConnectivity
import WatchKit

struct WatchCompanionItem: Identifiable, Equatable {
  let id: String
  let name: String
  let monogram: String
  let hostName: String?
  let hostOnline: Bool
  let deviceId: String?
  let botId: String?
  let canonicalSessionId: String?
}

struct WatchCaptionItem: Identifiable, Equatable {
  let id: String
  let kind: String
  let text: String
}

struct WatchSessionItem: Identifiable, Equatable, Hashable {
  let id: String
  let deviceId: String
  let hostName: String?
  let title: String
  let preview: String
  let status: CindyWatchSessionStatus
  let updatedAtMs: Int64
  let pendingApprovalCount: Int
  let companionId: String?
  let unread: Bool
  var conclusion: String = ""
  var pendingQuestionCount: Int = 0

  var record: CindyWatchTaskRecord {
    CindyWatchTaskRecord(
      sessionId: id,
      deviceId: deviceId,
      hostName: hostName,
      title: title,
      conclusion: conclusion.isEmpty ? CindyWatchConclusion.condense(preview) : conclusion,
      status: status.rawValue,
      updatedAtMs: updatedAtMs,
      pendingCount: pendingApprovalCount + pendingQuestionCount,
      unread: unread
    )
  }
}

struct WatchHostItem: Identifiable, Equatable {
  let id: String
  let name: String
  let online: Bool
  let canWake: Bool
}

struct WatchQuestionItem: Identifiable, Equatable {
  let id: String
  let sessionId: String
  let deviceId: String
  let sessionTitle: String
  let question: String
  let options: [String]
  let requiresPhone: Bool
}

struct WatchReplyStatus: Equatable {
  enum Outcome { case sending, done, failed }

  let clientId: String
  let sessionId: String
  let isStop: Bool
  var outcome: Outcome = .sending
}

enum WatchDispatchState: Equatable {
  case idle
  case sending
  case sent
  case failed(String)
}

struct WatchSessionMessageItem: Identifiable, Equatable {
  let id: String
  let role: String
  let text: String
  let time: String?
}

struct WatchSessionDetailModel: Equatable {
  let sessionId: String
  let deviceId: String
  let title: String
  let hostName: String?
  let companionId: String?
  let messages: [WatchSessionMessageItem]
}

struct WatchVoiceSettingVoice: Identifiable, Equatable {
  let id: String
  let name: String
}

struct WatchVoiceSettingModel: Identifiable, Equatable {
  let id: String
  let name: String
  let providerId: String
  let providerName: String
  let agent: String?
  let protocolName: String
  let voices: [WatchVoiceSettingVoice]
}

struct WatchVoiceSelectionModel: Equatable {
  let providerId: String
  let agent: String?
  let modelId: String
  let voice: String
  let protocolName: String
  let speed: Double?

  func toDictionary() -> [String: Any] {
    var dict: [String: Any] = [
      "providerId": providerId,
      "modelId": modelId,
      "voice": voice,
      "protocol": protocolName,
    ]
    if let agent { dict["agent"] = agent }
    if let speed { dict["speed"] = speed }
    return dict
  }
}

struct WatchVoiceSettingsModel: Equatable {
  let companionId: String
  let deviceId: String
  let models: [WatchVoiceSettingModel]
  let selection: WatchVoiceSelectionModel?
  let resolvedDefault: WatchVoiceSelectionModel?
  let error: String?
}

@MainActor
final class WatchVoiceController: NSObject, ObservableObject, WCSessionDelegate {
  static let shared = WatchVoiceController()

  @Published private(set) var snapshot = CindyWatchSessionSnapshot()
  @Published private(set) var companions: [WatchCompanionItem] = []
  @Published private(set) var selectedCompanionId: String = ""
  @Published private(set) var activeCompanionName: String = "Cindy"
  @Published private(set) var activeHostName: String = ""
  @Published private(set) var sessions: [WatchSessionItem] = [] {
    didSet {
      openPendingSessionDeepLink()
      persistTasks()
    }
  }
  @Published private(set) var tasks: [CindyWatchTaskRecord] = []
  @Published private(set) var hosts: [WatchHostItem] = []
  @Published private(set) var questions: [WatchQuestionItem] = []
  @Published private(set) var submittingQuestionIds: Set<String> = []
  @Published private(set) var wakingHostIds: Set<String> = []
  @Published private(set) var dispatchState: WatchDispatchState = .idle
  @Published private(set) var replyStatus: WatchReplyStatus?
  @Published var showHandoffHint = false
  @Published var showDispatch: Bool = false
  @Published var dispatchDraft: String = "" {
    didSet {
      if oldValue != dispatchDraft { clearDispatchRetry() }
    }
  }
  @Published var preferredHostId: String = UserDefaults.standard.string(forKey: "cindy.watch.host.v1") ?? "" {
    didSet {
      UserDefaults.standard.set(preferredHostId, forKey: "cindy.watch.host.v1")
      if oldValue != preferredHostId {
        clearDispatchRetry()
        if standaloneContext != nil { scheduleStandaloneRefresh() }
      }
    }
  }
  @Published private(set) var activeSessionDetail: WatchSessionDetailModel?
  @Published private(set) var approvals: [CindyWatchApprovalCardModel] = []
  @Published private(set) var submittingApprovalIds: Set<String> = []
  @Published private(set) var voiceSettings: WatchVoiceSettingsModel?
  @Published private(set) var standaloneStatus = CindyWatchStandaloneStatus(
    provisioned: false,
    valid: false,
    reason: "not_provisioned"
  )
  @Published private(set) var liveDraft: String = ""
  @Published private(set) var captions: [WatchCaptionItem] = []
  @Published private(set) var level: Double = 0
  @Published private(set) var unavailableReason: String = "connecting"
  @Published private(set) var isCreatingSession: Bool = false
  @Published private(set) var isConnectingStandalone: Bool = false
  @Published private(set) var isLoadingSettings: Bool = false
  @Published var preferredAudioMode: CindyWatchAudioMode = .watchAudio
  @Published var selectedSession: WatchSessionItem?
  private var focusedSession: (session: WatchSessionItem, id: String)?
  @Published var showCallScreen: Bool = false
  @Published var showApprovalSheet: Bool = false

  private let core = CindyWatchSessionCore()
  private let approvalQueue = CindyWatchApprovalQueue()
  private let audioEngine = WatchVoiceAudioEngine()
  private let standaloneAuth = CindyWatchStandaloneAuthManager(
    storage: CindyWatchKeychainCredentialStore()
  )
  private let standaloneRelay = WatchStandaloneRelayClient()
  private let taskCache = CindyWatchTaskCache(directory: URL.applicationSupportDirectory)
  private var accountId = ""
  private var primaryDeviceId: String?

  private var pendingSessionDeepLinkId: String?
  private var negotiatedCodec: CindyWatchAudioCodec = .imaAdpcm
  private var inputGeneration: UInt32 = 0
  private var watchStartRequestId: String?
  private var pendingPhoneCallControls = CindyWatchPendingPhoneCallControls()
  private var phoneReconnectTimer: Timer?
  private var wristMutedTimer: Timer?
  private var standalonePingTimer: Timer?
  private var standaloneActiveDeviceId: String?
  private var standaloneCallId: String?
  private var standaloneDownlinkSeq: UInt32 = 0
  private var standaloneUplinkInFlight = 0
  private var standaloneRefreshRunning = false
  private var standaloneRefreshPending = false
  private var standaloneRefreshTask: Task<Void, Never>?
  private var standaloneHostOnline: [String: Bool] = [:]
  private var wakeTargets: [String: Set<String>] = [:]
  private var wakeProbeTask: Task<Void, Never>?
  private var standaloneConnectTask: Task<Void, Never>?
  @Published private var isForeground = false
  private var dispatch = CindyWatchDispatch()
  private var pendingReply: CindyWatchSendAttempt?
  private var latestDetailRequest: UUID?
  private var offlineCounts: CindyWatchComplicationSnapshot?
  private var foregroundTasksAllowed: Bool { isForeground && core.state.wristState == .raised }
  private var standaloneContext: UUID? {
    guard foregroundTasksAllowed, core.state.transportMode == .standaloneDirect,
          standaloneRelay.isConnected else { return nil }
    return standaloneRelay.connectionId
  }

  override init() {
    super.init()
    isForeground = WKApplication.shared().applicationState == .active
    #if DEBUG && targetEnvironment(simulator)
    if let scenario = Self.previewScenario {
      loadPreview(scenario)
      return
    }
    #endif
    reloadStandaloneStatus()
    hydrateCompanionsFromStandaloneCache()
    hydrateTasks()
    wireAudioCallbacks()
    wireStandaloneCallbacks()
    activateSession()
  }

  private func hydrateCompanionsFromStandaloneCache() {
    guard companions.isEmpty, let cred = standaloneAuth.validCredential() else { return }
    companions = cred.companions.map {
      WatchCompanionItem(
        id: $0.id,
        name: $0.name,
        monogram: $0.monogram,
        hostName: $0.hostName,
        hostOnline: $0.hostOnline,
        deviceId: $0.deviceId,
        botId: $0.botId,
        canonicalSessionId: $0.canonicalSessionId
      )
    }
    if let first = companions.first(where: { $0.id == selectedCompanionId })
      ?? companions.first(where: { cred.primaryDeviceId != nil && $0.deviceId == cred.primaryDeviceId })
      ?? companions.first {
      selectedCompanionId = first.id
      activeCompanionName = first.name
      activeHostName = first.hostName ?? ""
    }
  }

  private func hydrateTasks() {
    accountId = standaloneAuth.currentCredential()?.accountId ?? UserDefaults.standard.string(forKey: "cindy.watch.account.v1") ?? ""
    tasks = taskCache.load(accountId: accountId)
  }

  private func persistTasks() {
    let next = CindyWatchTaskList.recent(sessions.map(\.record))
    guard next != tasks else { return }
    tasks = next
    taskCache.save(next, accountId: accountId, nowMs: Int64(Date().timeIntervalSince1970 * 1_000))
  }

  private func adoptAccount(_ id: String) {
    guard !id.isEmpty, id != accountId else { return }
    if !accountId.isEmpty { forgetAccount() }
    accountId = id
    UserDefaults.standard.set(id, forKey: "cindy.watch.account.v1")
    tasks = taskCache.load(accountId: id)
  }

  private var revokedThrough: Int64 {
    (UserDefaults.standard.object(forKey: "cindy.watch.revokedThrough.v1") as? NSNumber)?.int64Value ?? 0
  }

  private func reloadStandaloneStatus() {
    if let current = standaloneAuth.currentCredential(), current.issuedAtMs <= revokedThrough {
      _ = standaloneAuth.revoke()
    }
    standaloneStatus = standaloneAuth.status()
    primaryDeviceId = standaloneAuth.validCredential()?.primaryDeviceId
  }

  private func revokeStandalone() {
    let lastIssue = standaloneAuth.currentCredential()?.issuedAtMs ?? Int64(Date().timeIntervalSince1970 * 1_000)
    let key = "cindy.watch.revokedThrough.v1"
    UserDefaults.standard.set(NSNumber(value: max(lastIssue, revokedThrough)), forKey: key)
    offlineCounts = nil
    primaryDeviceId = nil
    _ = standaloneAuth.revoke()
    standaloneStatus = standaloneAuth.status()
    stopStandalone()
  }

  private func forgetAccount() {
    revokeStandalone()
    accountId = ""
    preferredHostId = ""
    dispatch = CindyWatchDispatch()
    pendingReply = nil
    isCreatingSession = false
    dispatchDraft = ""
    dispatchState = .idle
    showDispatch = false
    replyStatus = nil
    submittingQuestionIds.removeAll()
    wakingHostIds.removeAll()
    focusedSession = nil
    pendingSessionDeepLinkId = nil
    companions = []
    selectedCompanionId = ""
    activeCompanionName = "Cindy"
    activeHostName = ""
    liveDraft = ""
    captions = []
    voiceSettings = nil
    showCallScreen = false
    watchStartRequestId = nil
    pendingPhoneCallControls.reset()
    WatchResultReader.shared.stop()
    syncState(core.applyPhoneCallState(
      callId: nil, phase: .idle, muted: false, playbackGeneration: core.state.playbackGeneration &+ 1
    ))
    UserDefaults.standard.removeObject(forKey: "cindy.watch.account.v1")
    taskCache.clear()
    sessions = []
    tasks = []
    questions = []
    hosts = []
    replaceApprovals(with: [])
    activeSessionDetail = nil
    selectedSession = nil
  }

  var taskGroups: [CindyWatchTaskGroup] { CindyWatchTaskList.groups(tasks) }

  var dispatchHost: WatchHostItem? {
    if let attempt = dispatch.attempt {
      return hosts.first { $0.id == attempt.deviceId }
    }
    let target = CindyWatchHostContract.dispatchTarget(
      hosts: hosts.map { ($0.id, $0.online) }, preferred: preferredHostId,
      companion: companions.first { $0.id == selectedCompanionId }?.deviceId, primary: primaryDeviceId,
      recent: tasks.map { ($0.deviceId, $0.updatedAtMs) }
    )
    return hosts.first { $0.id == target }
  }

  private func clearDispatchRetry() {
    guard !isCreatingSession else { return }
    dispatch = CindyWatchDispatch()
    if case .failed = dispatchState { dispatchState = .idle }
  }

  func beginDispatch(_ text: String = "") {
    guard !isCreatingSession else { return }
    dispatch = CindyWatchDispatch()
    dispatchDraft = text
    dispatchState = .idle
    showDispatch = true
  }

  func confirmDispatch() {
    let text = dispatchDraft.trimmingCharacters(in: .whitespacesAndNewlines)
    guard foregroundTasksAllowed, !text.isEmpty, dispatchState != .sending, dispatchState != .sent else { return }
    guard core.canSendCommands else {
      dispatchState = .failed(dispatch.waitingForPhone ? "watch.dispatch.unconfirmed" : "watch.dispatch.needsPhone")
      WKInterfaceDevice.current().play(.failure)
      return
    }
    guard text.utf16.count <= 2_000, let target = dispatchHost, target.online else {
      dispatchState = .failed(dispatch.waitingForPhone ? "watch.dispatch.unconfirmed" : "watch.dispatch.failed")
      WKInterfaceDevice.current().play(.failure)
      return
    }
    dispatchState = .sending
    createSession(initialMessage: text, deviceId: target.id)
    if !isCreatingSession {
      dispatchState = .failed(dispatch.waitingForPhone ? "watch.dispatch.unconfirmed" : "watch.dispatch.failed")
    }
  }

  var canSubmitInteraction: Bool {
    guard foregroundTasksAllowed else { return false }
    switch core.state.transportMode {
    case .offline: return false
    case .standaloneDirect: return standaloneContext != nil
    case .phoneCompanion: return WCSession.isSupported() && WCSession.default.isReachable
    }
  }

  func answerQuestion(_ item: WatchQuestionItem, option: String) {
    guard canSubmitInteraction, !item.requiresPhone, item.options.contains(option),
          CindyWatchInteraction.isOrdinaryChoice(question: item.question, labels: item.options),
          questions.contains(item), !submittingQuestionIds.contains(item.id) else { return }
    if let context = standaloneContext {
      submittingQuestionIds.insert(item.id)
      Task {
        guard self.standaloneContext == context else {
          self.submittingQuestionIds.remove(item.id)
          return
        }
        let ok = await self.resolveStandaloneInteraction(
          deviceId: item.deviceId, sessionId: item.sessionId, requestId: item.id
        ) { pending in
          guard self.questions.contains(item) else { return nil }
          return CindyWatchQuestionChoice.decision(
            requestId: item.id, question: item.question, options: item.options, option: option, pending: pending
          )
        }
        guard self.submittingQuestionIds.remove(item.id) != nil else { return }
        if ok { self.questions.removeAll { $0.id == item.id } }
        WKInterfaceDevice.current().play(ok ? .success : .failure)
      }
      return
    }
    guard core.state.transportMode == .phoneCompanion, sendCommand([
      "type": "answer_question",
      "deviceId": item.deviceId,
      "sessionId": item.sessionId,
      "requestId": item.id,
      "option": option,
    ]) else {
      WKInterfaceDevice.current().play(.failure)
      return
    }
    submittingQuestionIds.insert(item.id)
    WKInterfaceDevice.current().play(.click)
    Task {
      try? await Task.sleep(for: .seconds(30))
      self.submittingQuestionIds.remove(item.id)
    }
  }

  func wakeHost(_ host: WatchHostItem) {
    guard foregroundTasksAllowed, hosts.contains(host), host.canWake, !host.online,
          !wakingHostIds.contains(host.id) else { return }
    if let context = standaloneContext, let proxy = hosts.first(where: {
      $0.online && wakeTargets[$0.id]?.contains(host.id) == true
    }) {
      wakingHostIds.insert(host.id)
      Task {
        guard self.standaloneContext == context else { return }
        let result = await self.standaloneResult(
          proxy.id, CindyWatchHostContract.wakeChannel, [["op": "wake", "targetDeviceId": host.id]]
        )
        guard self.standaloneContext == context, self.wakingHostIds.contains(host.id) else { return }
        let sent = CindyWatchHostContract.wakeSent(result, target: host.id, proxy: proxy.id)
        if !sent { self.wakingHostIds.remove(host.id) }
        WKInterfaceDevice.current().play(sent ? .success : .failure)
      }
    } else if core.state.transportMode == .phoneCompanion, sendCommand(["type": "wake_host", "deviceId": host.id]) {
      wakingHostIds.insert(host.id)
    } else {
      WKInterfaceDevice.current().play(.failure)
      return
    }
    Task {
      try? await Task.sleep(for: .seconds(60))
      self.wakingHostIds.remove(host.id)
    }
  }

  func openOnPhone(deviceId: String, sessionId: String) {
    showHandoffHint = !foregroundTasksAllowed
    if !sendCommand(["type": "open_on_phone", "deviceId": deviceId, "sessionId": sessionId]) {
      showHandoffHint = true
      WKInterfaceDevice.current().play(.failure)
    }
  }

  func showTask(_ task: CindyWatchTaskRecord) {
    if let live = sessions.first(where: { $0.id == task.sessionId && $0.deviceId == task.deviceId }) {
      showSession(live)
      return
    }
    showSession(WatchSessionItem(
      id: task.sessionId, deviceId: task.deviceId, hostName: task.hostName, title: task.title, preview: "",
      status: CindyWatchSessionStatus(rawValue: task.status) ?? .idle, updatedAtMs: task.updatedAtMs,
      pendingApprovalCount: 0, companionId: nil, unread: task.unread, conclusion: task.conclusion
    ))
  }

  #if DEBUG && targetEnvironment(simulator)
  static let previewScenario: String? = {
    let arguments = ProcessInfo.processInfo.arguments
    guard let index = arguments.firstIndex(of: "-CindyWatchPreview"), index + 1 < arguments.count else { return nil }
    return arguments[index + 1]
  }()

  func loadPreview(_ scenario: String) {
    let nowMs = Int64(Date().timeIntervalSince1970 * 1_000)
    let chinese = Locale.preferredLanguages.first?.hasPrefix("zh") == true
    func row(_ id: String, _ zh: String, _ en: String, _ status: String, _ zhResult: String, _ enResult: String) -> [String: Any] {
      ["id": id, "deviceId": "preview-mac", "hostName": "Mac mini", "title": chinese ? zh : en, "status": status,
       "conclusion": chinese ? zhResult : enResult, "updatedAtMs": NSNumber(value: nowMs), "pendingApprovalCount": status == "waiting_approval" ? 1 : 0]
    }
    handlePhonePayload(["type": "hosts_update", "hosts": [
      ["deviceId": "preview-mac", "name": "Mac mini", "online": true],
      ["deviceId": "preview-book", "name": "MacBook Pro", "online": false, "canWake": true],
    ]])
    guard scenario != "empty" else { return }
    sessions = [
      row("report", "整理本周周报", "Prepare the weekly report", "waiting_approval", "等你确认后，读取周报文件", "Waiting to read the weekly report"),
      row("photos", "给旅行照片分类", "Sort the travel photos", "running", "已分好 320 张，还剩 80 张", "Sorted 320 photos, 80 left"),
      row("trip", "比较三个周末行程", "Compare three weekend trips", "idle", "推荐莫干山，车程最短，天气也最好", "Moganshan is closest with the best weather"),
    ].compactMap(Self.parseSessionItem)
    if scenario == "question" {
      applyQuestions([[
        "requestId": "preview-question", "sessionId": "report", "deviceId": "preview-mac",
        "sessionTitle": sessions.first?.title ?? "Cindy",
        "question": chinese ? "你喜欢哪个格式？" : "Which format do you prefer?",
        "options": ["PDF", "Markdown"], "requiresPhone": false,
      ]])
      return
    }
    let risky = scenario == "risky" || scenario == "risky-permissions"
    _ = approvalQueue.replace(with: [CindyWatchApprovalCardModel(
      requestId: "preview-approval", sessionId: "report", deviceId: "preview-mac",
      sessionTitle: chinese ? "整理本周周报" : "Prepare the weekly report", hostName: "Mac mini", toolName: risky ? "SendMail" : "Read",
      title: risky ? (chinese ? "发送邮件？" : "Send this email?") : (chinese ? "读取周报文件？" : "Read the weekly report?"),
      detail: risky ? "mail" : (chinese ? "/Documents/周报.md" : "/Documents/weekly-report.md"), canAlwaysAllow: false,
      requiresPhone: risky
    )])
    publishApprovalQueue()
    switch scenario {
    case "dispatch": beginDispatch()
    case "confirm": beginDispatch(NSLocalizedString("watch.phrase.summary", comment: ""))
    case "recover-dispatch":
      syncState(core.handleProximityChanged(.nearbyReachable))
      beginDispatch(NSLocalizedString("watch.phrase.summary", comment: ""))
    case "unconfirmed":
      beginDispatch(NSLocalizedString("watch.phrase.summary", comment: ""))
      _ = dispatch.start(deviceId: "preview-mac", text: dispatchDraft, viaPhone: true)
      if let round = dispatch.round { dispatchTimedOut(round) }
    case "permissions", "risky-permissions": showApprovalSheet = true
    case "trip", "photos": selectedSession = sessions.first { $0.id == scenario }
    default: break
    }
  }
  #endif

  private func wireStandaloneCallbacks() {
    standaloneRelay.onConnectionStateChanged = { [weak self] connected, error in
      guard let self else { return }
      self.standaloneStatus = self.standaloneAuth.status()
      self.syncState(self.core.setStandaloneReady(connected))
      if connected {
        self.offlineCounts = nil
        self.unavailableReason = "standaloneReady"
        self.applyStandaloneHosts()
        self.scheduleWakeProbe()
        let context = self.standaloneContext
        Task {
          guard let context, self.standaloneContext == context else { return }
          await self.refreshStandaloneSessions()
        }
      } else {
        if error == "standalone_auth_expired", self.standaloneAuth.validCredential() != nil {
          self.revokeStandalone()
        }
        self.cancelStandaloneReads()
        self.standalonePingTimer?.invalidate()
        self.standalonePingTimer = nil
        self.standaloneCallId = nil
        self.standaloneActiveDeviceId = nil
        self.standaloneHostOnline.removeAll()
        self.wakeTargets.removeAll()
        self.wakingHostIds.removeAll()
        if self.core.state.phoneProximity == .awayStandalone {
          self.unavailableReason = error == "standalone_auth_expired" ? "standaloneAuthExpired" : "phoneAway"
          self.hosts = self.hosts.map { WatchHostItem(id: $0.id, name: $0.name, online: false, canWake: false) }
        }
      }
      self.publishComplicationSnapshot()
    }
    standaloneRelay.onRemotePush = { [weak self] peer, channel, _ in
      guard let self, self.standaloneContext != nil, peer == self.standaloneTaskDeviceId(),
            CindyWatchHostContract.isTaskPush(channel) else { return }
      self.scheduleStandaloneRefresh()
    }
    standaloneRelay.onPresenceChanged = { [weak self] deviceId, _, online in
      guard let self, self.standaloneContext != nil, self.standaloneHostOnline[deviceId] != online else { return }
      self.standaloneHostOnline[deviceId] = online
      if !online { self.wakeTargets.removeValue(forKey: deviceId) }
      self.applyStandaloneHosts()
      self.scheduleWakeProbe()
      if online || self.standaloneTaskDeviceId() != deviceId { self.scheduleStandaloneRefresh() }
    }
    standaloneRelay.onVoiceCallPush = { [weak self] peer, payload in
      guard let self, peer == self.standaloneActiveDeviceId else { return }
      self.handleStandaloneVoicePush(payload)
    }
  }

  private func wireAudioCallbacks() {
    audioEngine.onUplinkFrame = { [weak self] data in
      Task { @MainActor in
        guard let self, self.core.shouldStreamUplink() else { return }
        if self.core.state.transportMode == .standaloneDirect {
          await self.sendStandaloneUplinkAudio(frameData: data)
          return
        }
        guard WCSession.isSupported(), WCSession.default.isReachable else { return }
        WCSession.default.sendMessageData(data, replyHandler: nil, errorHandler: nil)
      }
    }
    audioEngine.onVadSpeech = { [weak self] _, nextLevel in
      Task { @MainActor in
        guard let self else { return }
        self.level = self.core.state.emitLiveLevels ? nextLevel : 0
      }
    }
    audioEngine.onBargeIn = { [weak self] in
      Task { @MainActor in
        guard let self else { return }
        let actions = self.core.handleBargeInOrInterrupt()
        self.syncState(actions)
        WKInterfaceDevice.current().play(.click)
      }
    }
    audioEngine.onPlaybackProgress = { [weak self] callId, generation, itemId, playedMs, nextLevel, finished in
      Task { @MainActor in
        guard let self, self.core.state.callId == callId,
              self.core.shouldAcceptDownlink(generation: generation) else { return }
        let actions = self.core.handlePlaybackProgress(itemId: itemId, playedMs: playedMs, finished: finished)
        self.level = self.core.state.emitLiveLevels ? nextLevel : 0
        self.syncState(actions)
        if self.core.state.transportMode == .phoneCompanion {
          self.sendCommand([
            "type": "playback_progress",
            "callId": callId,
            "itemId": itemId,
            "playbackGeneration": Int(generation),
            "playedMs": playedMs,
            "level": self.core.state.emitLiveLevels ? nextLevel : 0,
            "finished": finished,
          ])
        }
      }
    }
    audioEngine.onAudioError = { [weak self] error in
      Task { @MainActor in
        guard let self else { return }
        if let callId = self.core.state.callId {
          self.dispatchEndCall(callId: callId, reason: "audio_error")
        }
        let actions = self.core.applyPhoneCallState(
          callId: nil,
          phase: .error,
          muted: false,
          playbackGeneration: self.core.state.playbackGeneration &+ 1,
          error: error
        )
        self.syncState(actions)
      }
    }
    audioEngine.onAudioInterruption = { [weak self] began, shouldResume in
      Task { @MainActor in
        guard let self else { return }
        let actions = began
          ? self.core.handleAudioInterruptionBegan()
          : self.core.handleAudioInterruptionEnded(shouldResume: shouldResume)
        self.syncState(actions)
      }
    }
    audioEngine.onRouteChanged = { [weak self] route in
      Task { @MainActor in
        guard let self else { return }
        var payload: [String: Any] = [
          "type": "audio_route_changed",
          "route": route.rawValue,
          "interrupted": self.core.state.audioInterrupted,
        ]
        if let callId = self.core.state.callId {
          payload["callId"] = callId
        }
        self.sendCommand(payload)
      }
    }
  }

  private func activateSession() {
    guard WCSession.isSupported() else {
      syncState(core.handleProximityChanged(.notPaired))
      return
    }
    let session = WCSession.default
    session.delegate = self
    session.activate()
    refreshProximity(session)
    if !session.receivedApplicationContext.isEmpty {
      handlePhonePayload(session.receivedApplicationContext, fromContext: true)
    }
  }

  private func refreshProximity(_ session: WCSession) {
    let next: CindyWatchPhoneProximity
    if session.activationState != .activated {
      next = .nearbyPairedUnreachable
    } else if session.isReachable {
      next = .nearbyReachable
    } else if !session.isCompanionAppInstalled {
      next = .appNotInstalled
    } else {
      next = .awayStandalone
    }
    if next != .awayStandalone { stopStandalone() }
    let actions = core.handleProximityChanged(next)
    syncState(actions)
    if next == .nearbyReachable {
      offlineCounts = nil
      flushPendingPhoneCallControls()
      sendHello()
      checkDispatch()
      if let focus = focusedSession {
        openSession(deviceId: focus.session.deviceId, sessionId: focus.session.id, focusId: focus.id)
      }
      let nowMs = Int64(Date().timeIntervalSince1970 * 1_000)
      if let cred = standaloneAuth.currentCredential(), cred.needsProximityRefresh(nowMs: nowMs) {
        sendCommand(["type": "request_standalone_auth_sync"])
      } else if standaloneAuth.currentCredential() == nil {
        sendCommand(["type": "request_standalone_auth_sync"])
      }
    } else if next == .awayStandalone {
      connectIfNeeded()
    }
    publishComplicationSnapshot()
  }

  private func connectIfNeeded() {
    guard foregroundTasksAllowed, core.state.phoneProximity == .awayStandalone,
          standaloneConnectTask == nil, !standaloneRelay.isConnected else { return }
    standaloneStatus = standaloneAuth.status()
    guard let credential = standaloneAuth.validCredential(), accountId == credential.accountId else {
      unavailableReason = standaloneStatus.provisioned ? "standaloneAuthExpired" : "phoneAway"
      stopStandalone()
      return
    }
    isConnectingStandalone = true
    standaloneConnectTask = Task {
      guard !Task.isCancelled else { return }
      let connected = await standaloneRelay.connect(credential: credential)
      guard !Task.isCancelled else { return }
      isConnectingStandalone = false
      if !connected && foregroundTasksAllowed && standaloneAuth.validCredential() == credential {
        await refreshOfflineCounts(credential)
      }
      if !Task.isCancelled { standaloneConnectTask = nil }
    }
  }

  private func cancelStandaloneReads() {
    standaloneRefreshTask?.cancel()
    standaloneRefreshTask = nil
    standaloneRefreshPending = false
    wakeProbeTask?.cancel()
    wakeProbeTask = nil
    latestDetailRequest = nil
  }

  private func stopStandalone() {
    cancelStandaloneReads()
    standaloneConnectTask?.cancel()
    standaloneConnectTask = nil
    isConnectingStandalone = false
    standaloneRelay.disconnect()
  }

  func sceneBecameActive() {
    isForeground = true
    guard WCSession.isSupported(), WCSession.default.delegate === self else { return }
    reloadStandaloneStatus()
    if tasks.isEmpty { hydrateTasks() }
    hydrateCompanionsFromStandaloneCache()
    refreshProximity(WCSession.default)
    if standaloneContext != nil { scheduleStandaloneRefresh() }
  }

  func sceneMovedToBackground() {
    isForeground = false
    cancelStandaloneReads()
    activeSessionDetail = nil
    replaceApprovals(with: [])
    publishQuestions([])
    WatchResultReader.shared.stop()
    if standaloneCallId == nil || core.state.phase == .connecting { stopStandalone() }
  }

  private func applyStandaloneHosts() {
    guard standaloneContext != nil, let known = standaloneAuth.validCredential()?.knownHosts else { return }
    let onlineIds = Set(known.filter { standaloneHostOnline[$0.deviceId] ?? $0.online }.map(\.deviceId))
    hosts = known.map { host in
      let online = onlineIds.contains(host.deviceId)
      let canWake = !online && onlineIds.contains { wakeTargets[$0]?.contains(host.deviceId) == true }
      return WatchHostItem(id: host.deviceId, name: host.name, online: online, canWake: canWake)
    }
    wakingHostIds.subtract(onlineIds)
  }

  private func scheduleWakeProbe() {
    guard let context = standaloneContext, hosts.contains(where: { !$0.online }), wakeProbeTask == nil else { return }
    wakeProbeTask = Task {
      try? await Task.sleep(for: .milliseconds(500))
      guard !Task.isCancelled, standaloneContext == context else { return }
      defer { if !Task.isCancelled { wakeProbeTask = nil } }
      for host in hosts where host.online {
        let raw = await standaloneResult(host.id, CindyWatchHostContract.wakeChannel, [["op": "probe"]], timeoutNs: 5_000_000_000)
        guard !Task.isCancelled, standaloneContext == context else { return }
        wakeTargets[host.id] = CindyWatchHostContract.wakeTargets(raw)
        applyStandaloneHosts()
      }
    }
  }

  private func scheduleStandaloneRefresh() {
    guard standaloneContext != nil, standaloneRefreshTask == nil else { return }
    standaloneRefreshTask = Task {
      try? await Task.sleep(for: .seconds(2))
      guard !Task.isCancelled else { return }
      self.standaloneRefreshTask = nil
      await self.refreshStandaloneSessions()
    }
  }

  func refreshAll() {
    guard foregroundTasksAllowed else { return }
    if core.state.transportMode == .phoneCompanion {
      sendCommand(["type": "sync_roster"])
      sendCommand(["type": "request_standalone_auth_sync"])
    } else if standaloneContext != nil {
      scheduleWakeProbe()
      Task { await refreshStandaloneSessions() }
    } else {
      connectIfNeeded()
    }
  }

  func handleDeepLink(_ url: URL) {
    guard url.scheme?.lowercased() == "cindywatch" else { return }
    let host = (url.host ?? "").lowercased()
    switch host {
    case "talk":
      pendingSessionDeepLinkId = nil
      showCallScreen = true
      if !snapshot.phase.isLive {
        if snapshot.phase == .paused {
          resumeCall()
        } else {
          startCall(audioMode: preferredAudioMode)
        }
      }
    case "new-session", "dispatch":
      pendingSessionDeepLinkId = nil
      beginDispatch()
    case "approvals":
      pendingSessionDeepLinkId = nil
      if !approvals.isEmpty || !questions.isEmpty {
        showApprovalSheet = true
      }
    case "session":
      let sessionId = url.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
      guard !sessionId.isEmpty else { return }
      if let matched = sessions.first(where: { $0.id == sessionId }) {
        pendingSessionDeepLinkId = nil
        showSession(matched)
      } else {
        pendingSessionDeepLinkId = sessionId
      }
    default:
      break
    }
  }

  func showSession(_ session: WatchSessionItem) {
    pendingSessionDeepLinkId = nil
    selectedSession = session
  }

  func beginSessionDetail(_ session: WatchSessionItem) {
    let focusId = UUID().uuidString
    focusedSession = (session, focusId)
    activeSessionDetail = nil
    openSession(deviceId: session.deviceId, sessionId: session.id, focusId: focusId)
  }

  func endSessionDetail(_ session: WatchSessionItem) {
    guard let focus = focusedSession, focus.session.id == session.id,
          focus.session.deviceId == session.deviceId else { return }
    focusedSession = nil
    sendCommand(["type": "close_session", "focusId": focus.id])
  }

  private func openPendingSessionDeepLink() {
    guard core.canSendCommands, let sessionId = pendingSessionDeepLinkId,
          let session = sessions.first(where: { $0.id == sessionId }) else { return }
    showSession(session)
  }

  func updateWristState(sceneActive: Bool, luminanceReduced: Bool) {
    let next: CindyWatchWristState
    if luminanceReduced {
      next = .alwaysOnDimmed
    } else if sceneActive {
      next = .raised
    } else {
      next = .lowered
    }
    let actions = core.handleWristChanged(next)
    syncState(actions)
    if next != .raised {
      cancelStandaloneReads()
      if standaloneCallId == nil || core.state.phase == .connecting { stopStandalone() }
    } else if isForeground {
      checkDispatch()
      connectIfNeeded()
    }
    var payload: [String: Any] = ["type": "wrist_state", "state": next.rawValue]
    if let callId = core.state.callId {
      payload["callId"] = callId
    }
    sendCommand(payload)
  }

  func setOutputVolume(_ volume: Double) {
    let actions = core.setOutputVolume(volume)
    syncState(actions)
  }

  func startCall(audioMode: CindyWatchAudioMode? = nil, companionId: String? = nil) {
    let resolvedMode = audioMode ?? preferredAudioMode
    if let companionId, !companionId.isEmpty {
      selectCompanion(companionId)
    }
    let actions = core.requestStartCall(audioMode: resolvedMode)
    syncState(actions)
    showCallScreen = true
    guard core.state.phase == .connecting else { return }

    if core.state.transportMode == .standaloneDirect {
      watchStartRequestId = nil
      Task { await self.startStandaloneCall() }
      return
    }
    flushPendingPhoneEnd()
    pendingPhoneCallControls.clearPendingMute()
    let startRequestId = UUID().uuidString
    watchStartRequestId = startRequestId
    var payload: [String: Any] = [
      "type": "start_call",
      "startRequestId": startRequestId,
      "audioMode": resolvedMode.rawValue,
      "preferredCodec": negotiatedCodec.wireName,
      "wristState": core.state.wristState.rawValue,
    ]
    if !selectedCompanionId.isEmpty {
      payload["companionId"] = selectedCompanionId
    }
    sendCommand(payload)
  }

  func resumeCall() {
    let actions = core.requestResumeCall(audioMode: preferredAudioMode)
    syncState(actions)
    showCallScreen = true
    guard core.state.phase == .connecting else { return }
    if core.state.transportMode == .standaloneDirect {
      watchStartRequestId = nil
      Task { await self.startStandaloneCall() }
      return
    }
    flushPendingPhoneEnd()
    pendingPhoneCallControls.clearPendingMute()
    let startRequestId = UUID().uuidString
    watchStartRequestId = startRequestId
    var payload: [String: Any] = [
      "type": "resume_call",
      "startRequestId": startRequestId,
      "audioMode": core.state.audioMode.rawValue,
      "preferredCodec": negotiatedCodec.wireName,
      "wristState": core.state.wristState.rawValue,
    ]
    if !selectedCompanionId.isEmpty {
      payload["companionId"] = selectedCompanionId
    }
    sendCommand(payload)
  }

  func toggleMute() {
    guard let callId = core.state.callId, core.state.phase.isLive else { return }
    let nextMuted = !core.state.muted
    guard core.state.transportMode == .standaloneDirect, standaloneCallId == callId, let deviceId = standaloneActiveDeviceId else {
      applyMuted(nextMuted, callId: callId)
      let mute = pendingPhoneCallControls.recordMute(callId: callId, muted: nextMuted)
      sendPendingMute(mute)
      return
    }
    if nextMuted { applyMuted(true, callId: callId) }
    Task {
      let result = await standaloneRelay.invoke(
        deviceId: deviceId,
        channel: "device-link:voice:call",
        args: [["op": "set-muted", "callId": callId, "muted": nextMuted]]
      )
      guard core.state.callId == callId else { return }
      guard result?["ok"] as? Bool == true else {
        if !nextMuted { WKInterfaceDevice.current().play(.failure) }
        return
      }
      if let body = result?["result"] as? [String: Any], let generation = body["inputGeneration"] as? Int {
        adoptInputGeneration(generation)
      }
      if !nextMuted { applyMuted(false, callId: callId) }
    }
  }

  private func applyMuted(_ muted: Bool, callId: String) {
    syncState(core.applyPhoneCallState(
      callId: callId,
      phase: core.state.phase,
      muted: muted,
      playbackGeneration: core.state.playbackGeneration
    ))
  }

  private func adoptInputGeneration(_ raw: Int) {
    guard let generation = UInt32(exactly: raw) else { return }
    inputGeneration = generation
    audioEngine.setInputGeneration(generation)
  }

  func interrupt() {
    let actions = core.handleBargeInOrInterrupt()
    syncState(actions)
    WKInterfaceDevice.current().play(.click)
  }

  func endCall() {
    let activeStandaloneCallId = standaloneCallId
    if let activeStandaloneCallId {
      dispatchEndCall(callId: activeStandaloneCallId, reason: "user")
    }
    if let callId = core.state.callId, callId != activeStandaloneCallId {
      dispatchEndCall(callId: callId, reason: "user")
    } else if core.state.callId == nil, activeStandaloneCallId == nil, let startRequestId = watchStartRequestId {
      dispatchCancelStart(startRequestId: startRequestId)
    }
    watchStartRequestId = nil
    let actions = core.applyPhoneCallState(
      callId: nil,
      phase: .idle,
      muted: false,
      playbackGeneration: core.state.playbackGeneration &+ 1
    )
    syncState(actions)
    WKInterfaceDevice.current().play(.stop)
  }

  private func dispatchCancelStart(startRequestId: String) {
    let command = pendingPhoneCallControls.recordEnd(.cancelStart(startRequestId: startRequestId))
    sendPendingEnd(command)
  }

  private func dispatchEndCall(callId: String, reason: String) {
    standalonePingTimer?.invalidate()
    standalonePingTimer = nil
    if standaloneCallId == callId {
      standaloneCallId = nil
      if core.state.transportMode == .standaloneDirect, let deviceId = standaloneActiveDeviceId {
        Task {
          _ = await standaloneRelay.invoke(
            deviceId: deviceId,
            channel: "device-link:voice:call",
            args: [["op": "end", "callId": callId]]
          )
          if !self.foregroundTasksAllowed && self.standaloneCallId == nil { self.stopStandalone() }
        }
      }
      return
    }
    let command = pendingPhoneCallControls.recordEnd(.endCall(callId: callId, reason: reason))
    sendPendingEnd(command)
  }

  private func sendPendingEnd(_ command: CindyWatchPendingEndCommand) {
    if sendCommand(command.payload, onError: { [weak self] in
      self?.pendingPhoneCallControls.requeueFailedEnd(command)
    }) {
      pendingPhoneCallControls.markEndSent(command)
    }
  }

  private func sendPendingMute(_ mute: CindyWatchPendingMuteCommand) {
    if sendCommand(mute.payload, onError: { [weak self] in
      self?.pendingPhoneCallControls.markMuteSendFailed(mute)
    }) {
      pendingPhoneCallControls.markMuteSent(mute)
    } else {
      pendingPhoneCallControls.markMuteNeedsSend(mute)
    }
  }

  private func flushPendingPhoneEnd() {
    if let end = pendingPhoneCallControls.pendingEnd {
      sendPendingEnd(end)
    }
  }

  private func flushPendingPhoneCallControls() {
    flushPendingPhoneEnd()
    if let mute = pendingPhoneCallControls.pendingMute {
      sendPendingMute(mute)
    }
  }

  func selectCompanion(_ id: String) {
    selectedCompanionId = id
    if let item = companions.first(where: { $0.id == id }) {
      activeCompanionName = item.name
      activeHostName = item.hostName ?? ""
    }
    if core.state.transportMode == .phoneCompanion {
      sendCommand(["type": "select_companion", "companionId": id])
    }
  }

  private func createSession(initialMessage: String, deviceId: String) {
    guard foregroundTasksAllowed, core.canSendCommands, !isCreatingSession else { return }
    let direct = core.state.transportMode == .standaloneDirect
    let previous = dispatch
    let attempt = dispatch.start(deviceId: deviceId, text: initialMessage, viaPhone: !direct)
    guard let round = dispatch.round else { return }
    isCreatingSession = true
    if direct {
      guard let context = standaloneContext else {
        dispatch.restoreAfterUnsentRetry(previous)
        isCreatingSession = false
        return
      }
      Task {
        guard self.dispatch.round == round else { return }
        let ok = self.standaloneContext == context
          ? await self.createStandaloneTask(attempt, title: nil, context: context) : false
        guard self.dispatch.round == round else { return }
        if !ok && previous.waitingForPhone {
          self.dispatch.restoreAfterUnsentRetry(previous)
        } else {
          self.dispatch.finish(accepted: ok)
        }
        self.isCreatingSession = false
        self.dispatchState = ok ? .sent : .failed(self.dispatch.waitingForPhone ? "watch.dispatch.unconfirmed" : "watch.dispatch.failed")
        WKInterfaceDevice.current().play(ok ? .success : .failure)
        if self.standaloneContext == context { await self.refreshStandaloneSessions() }
      }
      return
    }
    guard sendCommand([
      "type": "create_session", "clientRequestId": attempt.sessionId,
      "deviceId": deviceId, "initialMessage": initialMessage,
    ]) else {
      dispatch.restoreAfterUnsentRetry(previous)
      isCreatingSession = false
      WKInterfaceDevice.current().play(.failure)
      return
    }
    Task { [weak self] in
      try? await Task.sleep(for: .seconds(60))
      self?.dispatchTimedOut(round)
    }
  }

  func checkDispatch() {
    guard foregroundTasksAllowed, let query = dispatch.statusQuery else { return }
    sendCommand(query)
  }

  private func dispatchTimedOut(_ round: UUID) {
    guard dispatch.timeout(round) else { return }
    isCreatingSession = false
    dispatchState = .failed("watch.dispatch.unconfirmed")
    checkDispatch()
  }

  private func createStandaloneTask(_ attempt: CindyWatchSendAttempt, title: String?, context: UUID) async -> Bool {
    let deviceId = attempt.deviceId
    let sessionId = attempt.sessionId
    guard let defaults = await standaloneResult(deviceId, "maker:get-new-maker-defaults", ["claude-code"]) as? [String: Any],
          standaloneContext == context else { return false }
    let agentKind = (defaults["selectedAgentKind"] as? String) ?? "claude-code"
    guard ["claude-code", "codex", "pi"].contains(agentKind) else { return false }
    var route = defaults
    if agentKind != "claude-code" {
      guard let selected = await standaloneResult(deviceId, "maker:get-new-maker-defaults", [agentKind]) as? [String: Any],
            standaloneContext == context else { return false }
      route = selected
    }
    guard let options = CindyWatchHostContract.createOptions(
      sessionId: sessionId, defaults: route, agentKind: agentKind, title: title
    ) else { return false }
    if !attempt.text.isEmpty {
      guard let message = CindyWatchHostContract.queuedMessage(
        text: attempt.text, clientId: attempt.clientId, session: options, now: Date(), language: Self.messageLanguage
      ) else { return false }
      var request = options
      request["firstMessage"] = message
      let response = await standaloneRelay.invoke(
        deviceId: deviceId, channel: CindyWatchHostContract.createAndEnqueueChannel,
        args: [request], timeoutNs: 30_000_000_000
      )
      guard standaloneContext == context else { return false }
      let error = response?["error"] as? [String: Any]
      if error?["code"] as? String != "CHANNEL_NOT_ALLOWED" {
        return CindyWatchHostContract.created(response, sessionId: sessionId)
      }
    }
    guard let created = await standaloneResult(
      deviceId, "maker:create-session", [options], timeoutNs: 30_000_000_000
    ) as? [String: Any], standaloneContext == context,
          ((created["sessionId"] as? String) ?? (created["id"] as? String)) == sessionId else { return false }
    if attempt.text.isEmpty { return true }
    return await enqueueStandaloneText(attempt)
  }

  private func enqueueStandaloneText(_ attempt: CindyWatchSendAttempt) async -> Bool {
    guard let context = standaloneContext,
          let row = await standaloneResult(attempt.deviceId, "local-db:sessions:get", [attempt.sessionId]) as? [String: Any],
          standaloneContext == context, row["id"] as? String == attempt.sessionId,
          (row["workingDir"] as? String)?.isEmpty == false,
          !["archived", "deleted"].contains(row["status"] as? String ?? ""),
          let message = CindyWatchHostContract.queuedMessage(
            text: attempt.text, clientId: attempt.clientId, session: row, now: Date(), language: Self.messageLanguage
          ) else { return false }
    let result = await standaloneRelay.invoke(
      deviceId: attempt.deviceId, channel: "maker:input:enqueue", args: [attempt.sessionId, message]
    )
    return standaloneContext == context && CindyWatchHostContract.accepted(result)
  }

  private func standaloneResult(
    _ deviceId: String,
    _ channel: String,
    _ args: [Any],
    timeoutNs: UInt64 = 12_000_000_000
  ) async -> Any? {
    guard let context = standaloneContext, let response = await standaloneRelay.invoke(
      deviceId: deviceId,
      channel: channel,
      args: args,
      timeoutNs: timeoutNs
    ), standaloneContext == context, response["ok"] as? Bool == true else { return nil }
    return response["result"]
  }

  private static var messageLanguage: String {
    let language = Bundle.main.preferredLocalizations.first ?? "en"
    return ["zh-Hans": "zh-CN", "zh-Hant": "zh-TW"][language] ?? language
  }

  func openSession(deviceId: String, sessionId: String, focusId: String? = nil) {
    guard core.canSendCommands else { return }
    if core.state.transportMode == .standaloneDirect {
      Task { await self.loadStandaloneSessionDetail(deviceId: deviceId, sessionId: sessionId, focusId: focusId) }
      return
    }
    var command: [String: Any] = [
      "type": "open_session",
      "deviceId": deviceId,
      "sessionId": sessionId,
    ]
    if let focusId { command["focusId"] = focusId }
    sendCommand(command)
  }

  func sendSessionMessage(deviceId: String, sessionId: String, text: String) {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard foregroundTasksAllowed, core.canSendCommands, !trimmed.isEmpty, replyStatus?.outcome != .sending else { return }
    let attempt = CindyWatchSendAttempt.prepare(deviceId: deviceId, sessionId: sessionId, text: trimmed, retry: pendingReply)
    pendingReply = attempt
    let clientId = beginReply(sessionId: sessionId, isStop: false, clientId: attempt.clientId)
    if let context = standaloneContext {
      Task {
        guard self.standaloneContext == context else {
          self.finishReply(clientId, ok: false)
          return
        }
        let ok = await self.enqueueStandaloneText(attempt)
        self.finishReply(clientId, ok: ok)
        if ok { self.scheduleStandaloneRefresh() }
      }
      return
    }
    let sent = core.state.transportMode == .phoneCompanion && sendCommand([
      "type": "send_session_message",
      "deviceId": deviceId,
      "sessionId": sessionId,
      "text": trimmed,
      "clientId": clientId,
    ])
    if !sent { finishReply(clientId, ok: false) }
  }

  func stopTask(deviceId: String, sessionId: String) {
    guard foregroundTasksAllowed, core.canSendCommands, replyStatus?.outcome != .sending else { return }
    let clientId = beginReply(sessionId: sessionId, isStop: true)
    if let context = standaloneContext {
      Task {
        guard self.standaloneContext == context else {
          self.finishReply(clientId, ok: false)
          return
        }
        let result = await standaloneRelay.invoke(
          deviceId: deviceId,
          channel: "maker:input:stop",
          args: [sessionId, ["keepQueue": true, "pauseQueue": true, "stopRequestId": String(UUID().uuidString.prefix(8)).lowercased()] as [String: Any]]
        )
        self.finishReply(clientId, ok: self.standaloneContext == context && CindyWatchHostContract.accepted(result))
        self.scheduleStandaloneRefresh()
      }
      return
    }
    let sent = core.state.transportMode == .phoneCompanion && sendCommand([
      "type": "stop_session",
      "deviceId": deviceId,
      "sessionId": sessionId,
      "clientId": clientId,
    ])
    if !sent { finishReply(clientId, ok: false) }
  }

  private func beginReply(sessionId: String, isStop: Bool, clientId: String = "wmsg-\(UUID().uuidString)") -> String {
    replyStatus = WatchReplyStatus(clientId: clientId, sessionId: sessionId, isStop: isStop)
    if standaloneContext != nil { return clientId }
    Task {
      try? await Task.sleep(for: .seconds(20))
      if self.replyStatus?.clientId == clientId, self.replyStatus?.outcome == .sending {
        self.finishReply(clientId, ok: false)
      }
    }
    return clientId
  }

  private func finishReply(_ clientId: String, ok: Bool) {
    guard replyStatus?.clientId == clientId else { return }
    if ok, pendingReply?.clientId == clientId { pendingReply = nil }
    replyStatus?.outcome = ok ? .done : .failed
    WKInterfaceDevice.current().play(ok ? .success : .failure)
  }

  func pendingApproval(deviceId: String, sessionId: String) -> CindyWatchApprovalCardModel? {
    approvalQueue.firstPending(deviceId: deviceId, sessionId: sessionId)
  }

  func resolveApproval(requestId: String, decision: CindyWatchApprovalDecision) {
    guard canSubmitInteraction else { return }
    guard let card = approvals.first(where: { $0.requestId == requestId }),
          decision == .deny || (decision == .allowOnce && !card.requiresPhone &&
            !CindyWatchApprovalPolicy.requiresPhone(toolName: card.toolName, detail: card.detail, riskSummary: card.riskSummary)) else {
      WKInterfaceDevice.current().play(.failure)
      return
    }
    guard let pending = approvalQueue.beginSubmit(requestId: requestId, decision: decision) else {
      return
    }
    submittingApprovalIds = approvalQueue.submittingIds
    WKInterfaceDevice.current().play(.click)

    if let context = standaloneContext {
      Task {
        guard self.standaloneContext == context else {
          self.finishApproval(requestId: requestId, resolved: false)
          return
        }
        let ok = await self.resolveStandaloneInteraction(
          deviceId: pending.item.deviceId, sessionId: pending.item.sessionId, requestId: requestId
        ) { list in
          guard self.approvals.contains(pending.item) else { return nil }
          return CindyWatchApprovalPolicy.decision(for: pending.item, pending: list, decision: pending.decision)
        }
        if self.submittingApprovalIds.contains(requestId) {
          self.finishApproval(requestId: requestId, resolved: ok)
        }
      }
      return
    }

    guard core.state.transportMode == .phoneCompanion, sendCommand([
      "type": "resolve_approval",
      "deviceId": pending.item.deviceId,
      "sessionId": pending.item.sessionId,
      "requestId": pending.item.requestId,
      "decision": pending.decision.rawValue,
    ]) else {
      finishApproval(requestId: requestId, resolved: false)
      return
    }
    Task {
      try? await Task.sleep(for: .seconds(30))
      if self.submittingApprovalIds.contains(requestId) {
        self.finishApproval(requestId: requestId, resolved: false)
      }
    }
  }

  func loadVoiceSettings() {
    guard core.canSendCommands else { return }
    isLoadingSettings = true
    if core.state.transportMode == .standaloneDirect {
      Task { await self.loadStandaloneVoiceSettings() }
      return
    }
    var payload: [String: Any] = ["type": "get_voice_settings"]
    if !selectedCompanionId.isEmpty { payload["companionId"] = selectedCompanionId }
    sendCommand(payload)
  }

  func updateVoiceSettings(_ selection: WatchVoiceSelectionModel?) {
    guard core.canSendCommands else { return }
    isLoadingSettings = true
    if core.state.transportMode == .standaloneDirect {
      Task { await self.updateStandaloneVoiceSettings(selection) }
      return
    }
    var payload: [String: Any] = ["type": "set_voice_settings"]
    if !selectedCompanionId.isEmpty { payload["companionId"] = selectedCompanionId }
    if let selection {
      payload["selection"] = selection.toDictionary()
    } else {
      payload["selection"] = NSNull()
    }
    sendCommand(payload)
  }

  private func resolveStandaloneDeviceId() -> String? {
    if let comp = companions.first(where: { $0.id == selectedCompanionId }), let dev = comp.deviceId {
      return dev
    }
    if let cred = standaloneAuth.currentCredential() {
      if let primary = cred.primaryDeviceId { return primary }
      if let host = cred.knownHosts.first(where: { $0.online }) ?? cred.knownHosts.first {
        return host.deviceId
      }
    }
    return nil
  }

  private func standaloneTaskDeviceId() -> String? {
    dispatchHost?.id ?? resolveStandaloneDeviceId()
  }

  private func refreshStandaloneSessions() async {
    guard standaloneContext != nil else { return }
    guard !standaloneRefreshRunning else {
      standaloneRefreshPending = true
      return
    }
    standaloneRefreshRunning = true
    repeat {
      standaloneRefreshPending = false
      await readStandaloneSessions()
    } while standaloneRefreshPending && standaloneContext != nil
    standaloneRefreshRunning = false
  }

  private func readStandaloneSessions() async {
    guard let context = standaloneContext, let deviceId = standaloneTaskDeviceId() else { return }
    _ = await standaloneRelay.subscribeToTasks(on: deviceId)
    guard standaloneContext == context else { return }
    guard let rows = await standaloneResult(
      deviceId, "local-db:sessions:list", CindyWatchHostContract.sessionListArgs
    ) as? [[String: Any]] else { return }
    guard standaloneContext == context, let activeRows = CindyWatchHostContract.activeRows(
      await standaloneResult(deviceId, "maker:list-active", CindyWatchHostContract.activeListArgs)
    ) else { return }
    let active = CindyWatchHostContract.activeSnapshots(activeRows)
    let hostName = hosts.first { $0.id == deviceId }?.name
    var nextSessions: [WatchSessionItem] = []
    var nextApprovals: [CindyWatchApprovalCardModel] = []
    var nextQuestions: [WatchQuestionItem] = []
    for row in rows.prefix(CindyWatchTaskList.limit) {
      guard standaloneContext == context, standaloneTaskDeviceId() == deviceId else { return }
      guard let id = row["id"] as? String, !id.isEmpty,
            !["archived", "deleted"].contains(row["status"] as? String ?? "") else { continue }
      let title = String(((row["title"] as? String) ?? "Cindy").prefix(160))
      var approvalCount = 0
      var questionCount = 0
      let phase = active[id]?["activityPhase"] as? String
      if active[id] != nil, phase == nil || phase == "needs-interaction",
         let pending = await standaloneResult(
        deviceId, "maker:get-pending-interactions", [id], timeoutNs: 5_000_000_000
      ) as? [[String: Any]] {
        for entry in pending {
          guard entry["sessionId"] == nil || entry["sessionId"] as? String == id else { continue }
          if let card = Self.parseHostPendingPermission(
            entry, deviceId: deviceId, sessionId: id, sessionTitle: title, hostName: hostName
          ) {
            approvalCount += 1
            nextApprovals.append(card)
          } else if let question = Self.parseHostPendingQuestion(
            entry, deviceId: deviceId, sessionId: id, sessionTitle: title
          ) {
            questionCount += 1
            nextQuestions.append(question)
          }
        }
      }
      let status = CindyWatchHostContract.status(active: active[id], pendingCount: approvalCount + questionCount)
      nextSessions.append(
        WatchSessionItem(
          id: id,
          deviceId: deviceId,
          hostName: hostName,
          title: title,
          preview: CindyWatchHostContract.messageText(row["preview"] ?? row["lastMessagePreview"]) ?? "",
          status: CindyWatchSessionStatus(rawValue: status) ?? .idle,
          updatedAtMs: max(
            CindyWatchHostContract.updatedAtMs(row),
            (active[id]?["activityLastActivityAtMs"] as? NSNumber)?.int64Value ?? 0
          ),
          pendingApprovalCount: approvalCount,
          companionId: nil,
          unread: (row["unread"] as? Bool) == true || (phase == "completed" && active[id]?["activityAttention"] as? Bool == true),
          pendingQuestionCount: questionCount
        )
      )
    }
    guard standaloneContext == context, standaloneTaskDeviceId() == deviceId else { return }
    sessions = nextSessions
    publishQuestions(Array(nextQuestions.prefix(8)))
    replaceApprovals(with: Array(nextApprovals.prefix(12)))
    publishComplicationSnapshot()
    if let focus = focusedSession {
      await loadStandaloneSessionDetail(deviceId: focus.session.deviceId, sessionId: focus.session.id, focusId: focus.id)
    }
  }

  private func loadStandaloneSessionDetail(deviceId: String, sessionId: String, focusId: String? = nil) async {
    guard let context = standaloneContext, focusId == nil || focusedSession?.id == focusId else { return }
    let request = UUID()
    latestDetailRequest = request
    guard let rawMessages = await standaloneResult(
      deviceId, "local-db:messages:list", [sessionId, ["limit": 8]]
    ) as? [[String: Any]], standaloneContext == context, latestDetailRequest == request,
          focusId == nil || focusedSession?.id == focusId else { return }
    let items: [WatchSessionMessageItem] = rawMessages.prefix(8).reversed().compactMap { row in
      guard let id = row["id"] as? String, let role = row["role"] as? String,
            ["user", "assistant", "system", "error"].contains(role),
            let text = CindyWatchHostContract.messageText(row["content"]) else { return nil }
      return WatchSessionMessageItem(id: id, role: role == "error" ? "system" : role, text: text, time: nil)
    }
    let session = sessions.first { $0.id == sessionId && $0.deviceId == deviceId }
    activeSessionDetail = WatchSessionDetailModel(
      sessionId: sessionId,
      deviceId: deviceId,
      title: session?.title ?? focusedSession?.session.title ?? "Cindy",
      hostName: session?.hostName,
      companionId: session?.companionId,
      messages: items
    )
  }

  private func resolveStandaloneInteraction(
    deviceId: String, sessionId: String, requestId: String,
    decision: ([[String: Any]]) -> [String: Any]?
  ) async -> Bool {
    guard let context = standaloneContext else { return false }
    defer { scheduleStandaloneRefresh() }
    func pending() async -> [[String: Any]]? {
      await standaloneResult(deviceId, "maker:get-pending-interactions", [sessionId]) as? [[String: Any]]
    }
    func matches(_ entry: [String: Any]) -> Bool {
      (entry["request"] as? [String: Any])?["requestId"] as? String == requestId
    }
    guard let list = await pending(), standaloneContext == context else { return false }
    guard let entry = list.first(where: matches) else { return true }
    guard entry["sessionId"] == nil || entry["sessionId"] as? String == sessionId,
          let payload = decision(list) else { return false }
    let response = await standaloneRelay.invoke(
      deviceId: deviceId, channel: "maker:resolve-interaction", args: [requestId, payload]
    )
    guard standaloneContext == context else { return false }
    if CindyWatchHostContract.accepted(response) { return true }
    guard let after = await pending(), standaloneContext == context else { return false }
    return !after.contains(where: matches)
  }

  private func startStandaloneCall() async {
    guard standaloneContext != nil, core.state.phase == .connecting else { return }
    guard let comp = companions.first(where: { $0.id == selectedCompanionId }) ?? companions.first,
          let deviceId = comp.deviceId ?? resolveStandaloneDeviceId(),
          let botId = comp.botId else {
      let actions = core.applyPhoneCallState(
        callId: nil,
        phase: .error,
        muted: false,
        playbackGeneration: core.state.playbackGeneration &+ 1,
        error: .invalidCompanion
      )
      syncState(actions)
      return
    }
    let callId = "wcall-\(UUID().uuidString.prefix(12))"
    standaloneActiveDeviceId = deviceId
    standaloneCallId = callId
    standaloneDownlinkSeq = 0
    standaloneUplinkInFlight = 0

    var canonicalSessionId = comp.canonicalSessionId
    if canonicalSessionId == nil {
      let profile = await standaloneResult(deviceId, "local-db:bots:get", [botId]) as? [String: Any]
      if profile?["status"] as? String == "active" { canonicalSessionId = profile?["canonicalSessionId"] as? String }
      guard standaloneCallId == callId else { return }
    }
    guard let canonicalSessionId else {
      standaloneCallId = nil
      syncState(core.applyPhoneCallState(
        callId: nil,
        phase: .error,
        muted: false,
        playbackGeneration: core.state.playbackGeneration &+ 1,
        error: .invalidCompanion
      ))
      return
    }

    guard let res = await standaloneRelay.invoke(
      deviceId: deviceId,
      channel: "device-link:voice:call",
      args: [[
        "op": "start",
        "callId": callId,
        "botId": botId,
        "sessionId": canonicalSessionId,
      ]],
      timeoutNs: 25_000_000_000
    ), (res["ok"] as? Bool) == true, let startInfo = res["result"] as? [String: Any] else {
      guard standaloneCallId == callId else { return }
      standaloneCallId = nil
      let actions = core.applyPhoneCallState(
        callId: nil,
        phase: .error,
        muted: false,
        playbackGeneration: core.state.playbackGeneration &+ 1,
        error: .connection
      )
      syncState(actions)
      return
    }
    guard standaloneCallId == callId else {
      _ = await standaloneRelay.invoke(
        deviceId: deviceId,
        channel: "device-link:voice:call",
        args: [["op": "end", "callId": callId]]
      )
      return
    }
    adoptInputGeneration((startInfo["inputGeneration"] as? Int) ?? 0)
    let actions = core.applyPhoneCallState(
      callId: callId,
      phase: .listening,
      muted: false,
      playbackGeneration: core.state.playbackGeneration &+ 1,
      audioMode: .watchAudio
    )
    syncState(actions)
    WKInterfaceDevice.current().play(.start)
    standalonePingTimer?.invalidate()
    standalonePingTimer = Timer.scheduledTimer(withTimeInterval: 15.0, repeats: true) { [weak self] _ in
      Task { @MainActor in
        guard let self, let activeId = self.standaloneCallId, let dev = self.standaloneActiveDeviceId else { return }
        _ = await self.standaloneRelay.invoke(
          deviceId: dev,
          channel: "device-link:voice:call",
          args: [["op": "ping", "callId": activeId]],
          timeoutNs: 6_000_000_000
        )
      }
    }
  }

  private func sendStandaloneUplinkAudio(frameData: Data) async {
    guard let callId = standaloneCallId, let deviceId = standaloneActiveDeviceId,
          let frame = CindyWatchAudioFrame.decode(frameData),
          !frame.flags.contains(.silenceDtx) else { return }
    let pcm16: Data
    if frame.codec == .imaAdpcm {
      guard let decoded = CindyWatchImaAdpcm.decode(packet: frame.payload) else { return }
      pcm16 = decoded
    } else {
      pcm16 = frame.payload
    }
    guard !pcm16.isEmpty, standaloneUplinkInFlight < 8 else { return }
    standaloneUplinkInFlight += 1
    defer { standaloneUplinkInFlight = max(0, standaloneUplinkInFlight - 1) }
    _ = await standaloneRelay.invoke(
      deviceId: deviceId,
      channel: "device-link:voice:call",
      args: [[
        "op": "audio",
        "callId": callId,
        "inputGeneration": Int(inputGeneration),
        "pcmBase64": pcm16.base64EncodedString(),
      ]],
      timeoutNs: 6_000_000_000
    )
  }

  private func handleStandaloneVoicePush(_ payload: [String: Any]) {
    guard let callId = payload["callId"] as? String, callId == standaloneCallId,
          let event = payload["event"] as? [String: Any],
          let type = event["type"] as? String else { return }
    switch type {
    case "draft":
      liveDraft = (event["text"] as? String) ?? ""
    case "realtime-thinking":
      let actions = core.applyPhoneCallState(
        callId: callId,
        phase: .thinking,
        muted: core.state.muted,
        playbackGeneration: core.state.playbackGeneration
      )
      syncState(actions)
    case "realtime-audio-chunk":
      guard let itemId = event["itemId"] as? String,
            let pcmBase64 = event["pcmBase64"] as? String,
            let sampleRate = event["sampleRate"] as? Int else { return }
      let done = (event["done"] as? Bool) ?? false
      let rawPcm = Data(base64Encoded: pcmBase64) ?? Data()
      let pcm16k = sampleRate == 16_000
        ? rawPcm
        : CindyWatchPcmResampler.resampleLinear(pcm16: rawPcm, from: sampleRate, to: 16_000)
      let frame = CindyWatchAudioFrame(
        direction: .downlink,
        codec: .pcm16,
        flags: done ? [.done] : [],
        sampleRate: 16_000,
        seq: standaloneDownlinkSeq,
        generation: core.state.playbackGeneration,
        timestampMs: 0,
        itemId: itemId,
        payload: pcm16k
      )
      standaloneDownlinkSeq &+= 1
      if core.shouldAcceptDownlink(generation: frame.generation) {
        audioEngine.enqueueDownlinkFrame(frame)
      }
    case "realtime-interrupt":
      acknowledgeInterrupt(callId: callId, throughResponse: event["throughResponse"] as? Int)
      let actions = core.applyPhoneCallState(
        callId: callId,
        phase: .listening,
        muted: core.state.muted,
        playbackGeneration: core.state.playbackGeneration &+ 1
      )
      syncState(actions)
    case "ended":
      standalonePingTimer?.invalidate()
      standalonePingTimer = nil
      standaloneCallId = nil
      let actions = core.applyPhoneCallState(
        callId: nil,
        phase: .idle,
        muted: false,
        playbackGeneration: core.state.playbackGeneration &+ 1
      )
      syncState(actions)
      if !foregroundTasksAllowed { stopStandalone() }
    default:
      break
    }
  }

  private func acknowledgeInterrupt(callId: String, throughResponse: Int?) {
    guard let deviceId = standaloneActiveDeviceId else { return }
    var request: [String: Any] = ["op": "interrupt", "callId": callId]
    if let throughResponse { request["throughResponse"] = throughResponse }
    if let itemId = core.state.activePlaybackItemId {
      request["position"] = ["itemId": itemId, "playedMs": core.state.activePlaybackPlayedMs]
    }
    Task {
      _ = await standaloneRelay.invoke(deviceId: deviceId, channel: "device-link:voice:call", args: [request])
    }
  }

  private func loadStandaloneVoiceSettings() async {
    defer { isLoadingSettings = false }
    guard let comp = companions.first(where: { $0.id == selectedCompanionId }) ?? companions.first,
          let deviceId = comp.deviceId ?? resolveStandaloneDeviceId(),
          let botId = comp.botId,
          let res = await standaloneRelay.invoke(
            deviceId: deviceId,
            channel: "device-link:voice:call",
            args: [["op": "get-settings", "botId": botId]]
          ), (res["ok"] as? Bool) == true,
          let body = res["result"] as? [String: Any] else {
      return
    }
    applyVoiceSettingsDictionary(body, companionId: comp.id, deviceId: deviceId)
  }

  private func updateStandaloneVoiceSettings(_ selection: WatchVoiceSelectionModel?) async {
    defer { isLoadingSettings = false }
    guard let comp = companions.first(where: { $0.id == selectedCompanionId }) ?? companions.first,
          let deviceId = comp.deviceId ?? resolveStandaloneDeviceId(),
          let botId = comp.botId else { return }
    var req: [String: Any] = ["op": "set-settings", "botId": botId]
    if let selection {
      var sel = selection.toDictionary()
      sel["mode"] = "realtime"
      req["selection"] = sel
    } else {
      req["selection"] = NSNull()
    }
    guard let res = await standaloneRelay.invoke(
      deviceId: deviceId,
      channel: "device-link:voice:call",
      args: [req]
    ), (res["ok"] as? Bool) == true,
          let body = res["result"] as? [String: Any] else {
      return
    }
    applyVoiceSettingsDictionary(body, companionId: comp.id, deviceId: deviceId)
  }

  private static func parseHostPendingQuestion(
    _ entry: [String: Any],
    deviceId: String,
    sessionId: String,
    sessionTitle: String
  ) -> WatchQuestionItem? {
    guard let request = entry["request"] as? [String: Any], request["kind"] as? String == "ask_user_question",
          let id = request["requestId"] as? String, !id.isEmpty,
          let first = (request["questions"] as? [[String: Any]])?.first,
          let question = first["question"] as? String, !question.isEmpty,
          CindyWatchInteraction.isCurrent(request, now: Date()) else { return nil }
    let choice = entry["retainedDraft"] as? Bool == true ? nil : CindyWatchQuestionChoice(request)
    return WatchQuestionItem(
      id: id, sessionId: sessionId, deviceId: deviceId, sessionTitle: sessionTitle,
      question: String(question.prefix(400)), options: choice?.labels ?? [], requiresPhone: choice == nil
    )
  }

  private static func parseHostPendingPermission(
    _ entry: [String: Any], deviceId: String, sessionId: String, sessionTitle: String, hostName: String?
  ) -> CindyWatchApprovalCardModel? {
    guard let request = entry["request"] as? [String: Any], request["kind"] as? String == "permission",
          let id = request["requestId"] as? String, !id.isEmpty,
          CindyWatchInteraction.isCurrent(request, now: Date()) else { return nil }
    let tool = (request["toolName"] as? String) ?? "Tool"
    let detail = entry["retainedDraft"] as? Bool == true ? nil : CindyWatchApprovalPolicy.reviewableDetail(request)
    return CindyWatchApprovalCardModel(
      requestId: id, sessionId: sessionId, deviceId: deviceId, sessionTitle: sessionTitle,
      hostName: hostName, toolName: tool, title: (request["title"] as? String) ?? tool,
      detail: detail ?? "", canAlwaysAllow: false,
      createdAtMs: CindyWatchHostContract.updatedAtMs(request), requiresPhone: detail == nil
    )
  }

  private func refreshOfflineCounts(_ credential: CindyWatchStandaloneCredential) async {
    guard let counts = await standaloneRelay.taskActivity(credential: credential), !Task.isCancelled,
          foregroundTasksAllowed, core.state.transportMode == .offline,
          standaloneAuth.validCredential() == credential, accountId == credential.accountId else { return }
    offlineCounts = CindyWatchComplicationSnapshot(
      needsYouCount: counts.waitingCount, runningCount: counts.runningCount,
      updatedAtMs: Int64(Date().timeIntervalSince1970 * 1_000)
    )
    publishComplicationSnapshot()
  }

  private func publishComplicationSnapshot() {
    if let offlineCounts, core.state.transportMode == .offline {
      CindyWatchComplicationStore.save(offlineCounts)
      return
    }
    CindyWatchComplicationStore.save(
      CindyWatchComplicationSnapshot(
        needsYouCount: tasks.filter { $0.bucket == .needsYou }.count,
        runningCount: tasks.filter { $0.bucket == .running }.count,
        updatedAtMs: Int64(Date().timeIntervalSince1970 * 1_000)
      )
    )
  }

  private func sendHello() {
    sendCommand([
      "type": "hello",
      "protocolVersion": 2,
      "watchAppVersion": Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0.2.0",
      "capabilities": [
        "audioCodecs": ["ima_adpcm", "pcm16"],
        "supportsWatchAudio": true,
        "supportsHardwareAec": true,
        "maxPacketBytes": CindyWatchVoiceConstants.maxPacketBytes,
        "supportsApprovals": true,
        "supportsSessions": true,
        "supportsStandaloneDirect": true,
        "supportsVoiceSettings": true,
      ],
      "wristState": core.state.wristState.rawValue,
      "route": audioEngine.currentRoute().rawValue,
    ])
  }

  @discardableResult
  private func sendCommand(
    _ payload: [String: Any],
    onError: (@MainActor @Sendable () -> Void)? = nil
  ) -> Bool {
    #if DEBUG && targetEnvironment(simulator)
    if Self.previewScenario == "recover-dispatch" {
      if payload["type"] as? String == "check_dispatch", let id = payload["clientRequestId"] as? String {
        handlePhonePayload([
          "type": "session_created", "clientRequestId": id, "ok": true,
          "session": ["id": id, "deviceId": "preview-mac", "title": dispatchDraft, "status": "running"],
        ])
      }
      return true
    }
    #endif
    guard WCSession.isSupported(), WCSession.default.isReachable else { return false }
    let errorHandler: ((Error) -> Void)? = onError.map { handler in
      { _ in
        Task { @MainActor in
          handler()
        }
      }
    }
    WCSession.default.sendMessage(payload, replyHandler: nil, errorHandler: errorHandler)
    return true
  }

  private func syncState(_ actions: [CindyWatchSessionAction]) {
    snapshot = core.state
    for action in actions {
      switch action {
      case .startCapture:
        guard let callId = core.state.callId else { continue }
        audioEngine.start(callId: callId, codec: negotiatedCodec, inputGeneration: inputGeneration, playbackGeneration: core.state.playbackGeneration)
        audioEngine.setOutputVolume(core.state.outputVolume)
      case .stopCapture:
        audioEngine.stop(preservingInterruption: core.state.audioInterrupted)
      case .setCaptureMuted(let muted):
        audioEngine.setMuted(muted)
      case .setOutputVolume(let volume):
        audioEngine.setOutputVolume(volume)
      case .stopPlayback:
        audioEngine.stopPlayback(nextGeneration: core.state.playbackGeneration)
      case .sendInterrupt(let callId, let gen, let itemId, let playedMs):
        if core.state.transportMode == .standaloneDirect, let deviceId = standaloneActiveDeviceId {
          var req: [String: Any] = ["op": "interrupt", "callId": callId]
          if let itemId { req["position"] = ["itemId": itemId, "playedMs": playedMs] }
          let args: [Any] = [req]
          Task {
            _ = await standaloneRelay.invoke(deviceId: deviceId, channel: "device-link:voice:call", args: args)
          }
        } else {
          var cmd: [String: Any] = [
            "type": "interrupt",
            "callId": callId,
            "reason": "barge_in",
            "playbackGeneration": Int(gen),
          ]
          if let itemId {
            cmd["position"] = ["itemId": itemId, "playedMs": playedMs]
          }
          sendCommand(cmd)
        }
      case .sendEndCall(let callId, let reason):
        dispatchEndCall(callId: callId, reason: reason)
      case .schedulePhoneReconnectGrace:
        phoneReconnectTimer?.invalidate()
        phoneReconnectTimer = Timer.scheduledTimer(withTimeInterval: 12.0, repeats: false) { [weak self] _ in
          Task { @MainActor in
            guard let self else { return }
            self.syncState(self.core.handlePhoneReconnectGraceExpired())
          }
        }
      case .cancelPhoneReconnectGrace:
        phoneReconnectTimer?.invalidate()
        phoneReconnectTimer = nil
      case .scheduleWristMutedIdle:
        wristMutedTimer?.invalidate()
        wristMutedTimer = Timer.scheduledTimer(withTimeInterval: 60.0, repeats: false) { [weak self] _ in
          Task { @MainActor in
            guard let self else { return }
            self.syncState(self.core.handleWristMutedIdleExpired())
          }
        }
      case .cancelWristMutedIdle:
        wristMutedTimer?.invalidate()
        wristMutedTimer = nil
      }
    }
  }

  private func handlePhonePayload(_ payload: [String: Any], fromContext: Bool = false) {
    guard let type = payload["type"] as? String else { return }
    if accountId.isEmpty, revokedThrough > 0,
       !["snapshot", "standalone_auth_sync", "standalone_auth_revoke"].contains(type) { return }
    switch type {
    case "snapshot":
      if payload["phoneAccountReady"] as? Bool == false, payload["reason"] as? String == "signIn" {
        if !fromContext {
          unavailableReason = "signIn"
          replaceApprovals(with: [])
          publishQuestions([])
          activeSessionDetail = nil
        }
        publishComplicationSnapshot()
        return
      }
      if let account = payload["accountId"] as? String {
        if fromContext, accountId != account, !accountId.isEmpty || revokedThrough > 0 { return }
        adoptAccount(account)
      }
      if standaloneContext != nil { return }
      if let reason = payload["reason"] as? String { unavailableReason = reason }
      selectedCompanionId = (payload["selectedCompanionId"] as? String) ?? ""
      if let rawList = payload["companions"] as? [[String: Any]] {
        companions = rawList.compactMap { row in
          guard let id = row["id"] as? String, let name = row["name"] as? String else { return nil }
          return WatchCompanionItem(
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
        if let selected = companions.first(where: { $0.id == selectedCompanionId }) {
          activeCompanionName = selected.name
          activeHostName = selected.hostName ?? ""
        }
      }
      if let rawHosts = payload["hosts"] as? [[String: Any]] { applyHosts(rawHosts) }
      if foregroundTasksAllowed, let rawQuestions = payload["questions"] as? [[String: Any]] { applyQuestions(rawQuestions) }
      if let rawSessions = payload["sessions"] as? [[String: Any]] {
        applySessionsArray(rawSessions)
      }
      if foregroundTasksAllowed, let rawApprovals = payload["approvals"] as? [[String: Any]] {
        applyApprovalsArray(rawApprovals)
      }
      if let call = payload["call"] as? [String: Any] {
        applyPhoneCallDictionary(call)
      } else {
        if !fromContext {
          pendingPhoneCallControls.handleEmptyLiveSnapshot()
        }
        let actions = core.applyEmptyPhoneSnapshot()
        if !actions.isEmpty {
          watchStartRequestId = nil
          level = 0
          liveDraft = ""
          syncState(actions)
        }
      }
      publishComplicationSnapshot()
    case "call_state":
      if let call = payload["call"] as? [String: Any] {
        applyPhoneCallDictionary(call)
      }
    case "transcript":
      liveDraft = (payload["liveDraft"] as? String) ?? ""
      if let rawItems = payload["items"] as? [[String: Any]] {
        captions = rawItems.compactMap { row in
          guard let id = row["id"] as? String,
                let kind = row["kind"] as? String,
                let text = row["text"] as? String else { return nil }
          return WatchCaptionItem(id: id, kind: kind, text: text)
        }
      }
    case "stop_playback":
      guard let callId = core.state.callId, payload["callId"] as? String == callId,
            let rawGeneration = payload["playbackGeneration"] as? Int,
            let gen = UInt32(exactly: rawGeneration), gen > core.state.playbackGeneration else { return }
      let actions = core.applyPhoneCallState(
        callId: core.state.callId,
        phase: core.state.phase == .speaking || core.state.phase == .preparing ? .listening : core.state.phase,
        muted: core.state.muted,
        playbackGeneration: gen
      )
      syncState(actions)
    case "audio_cue":
      if let kind = payload["kind"] as? String {
        if kind == "connected" || kind == "reconnected" {
          WKInterfaceDevice.current().play(.start)
        } else if kind == "disconnect" {
          WKInterfaceDevice.current().play(.retry)
        }
      }
    case "sessions_update":
      if let rawSessions = payload["sessions"] as? [[String: Any]] {
        applySessionsArray(rawSessions)
        publishComplicationSnapshot()
      }
    case "hosts_update":
      if let rawHosts = payload["hosts"] as? [[String: Any]] { applyHosts(rawHosts) }
    case "question_update":
      if let rawQuestions = payload["questions"] as? [[String: Any]] {
        applyQuestions(rawQuestions)
        publishComplicationSnapshot()
      }
    case "question_result":
      if let requestId = payload["requestId"] as? String {
        submittingQuestionIds.remove(requestId)
        let ok = ["resolved", "already_resolved"].contains(payload["outcome"] as? String ?? "")
        if ok { questions.removeAll { $0.id == requestId } }
        WKInterfaceDevice.current().play(ok ? .success : .failure)
        publishComplicationSnapshot()
      }
    case "open_on_phone_result":
      let opened = (payload["ok"] as? Bool) == true
      showHandoffHint = !opened
      WKInterfaceDevice.current().play(opened ? .success : .notification)
    case "wake_result":
      if let deviceId = payload["deviceId"] as? String {
        wakingHostIds.remove(deviceId)
        WKInterfaceDevice.current().play((payload["ok"] as? Bool) == true ? .success : .failure)
      }
    case "session_detail":
      if foregroundTasksAllowed, let d = payload["detail"] as? [String: Any],
         let sessionId = d["sessionId"] as? String,
         let deviceId = d["deviceId"] as? String,
         let title = d["title"] as? String,
         core.state.transportMode == .phoneCompanion,
         let focus = focusedSession, focus.session.id == sessionId, focus.session.deviceId == deviceId,
         (payload["focusId"] as? String).map({ $0 == focus.id }) ?? true {
        let rawMsgs = (d["messages"] as? [[String: Any]]) ?? []
        let msgs: [WatchSessionMessageItem] = rawMsgs.compactMap { row in
          guard let id = row["id"] as? String, let role = row["role"] as? String, let text = row["text"] as? String else { return nil }
          return WatchSessionMessageItem(id: id, role: role, text: text, time: row["time"] as? String)
        }
        activeSessionDetail = WatchSessionDetailModel(
          sessionId: sessionId,
          deviceId: deviceId,
          title: title,
          hostName: d["hostName"] as? String,
          companionId: d["companionId"] as? String,
          messages: msgs
        )
      }
    case "session_created":
      guard let request = payload["clientRequestId"] as? String else { return }
      let item = (payload["session"] as? [String: Any]).flatMap(Self.parseSessionItem)
      let accepted = payload["ok"] as? Bool == true && (item?.id == request || item?.status == .running)
      let unconfirmed = !accepted && payload["error"] as? String == "unconfirmed"
      guard dispatch.receive(
        requestId: request, deviceId: item?.deviceId, accepted: accepted, unconfirmed: unconfirmed
      ) else { return }
      isCreatingSession = false
      if unconfirmed {
        dispatchState = .failed("watch.dispatch.unconfirmed")
        return
      }
      if let item {
        let matches = { (other: WatchSessionItem) in other.id == item.id && other.deviceId == item.deviceId }
        if !sessions.contains(where: { matches($0) && $0.updatedAtMs >= item.updatedAtMs }) {
          sessions = [item] + sessions.filter { !matches($0) }
          publishComplicationSnapshot()
        }
      }
      dispatchState = accepted ? .sent : .failed(item == nil ? "watch.dispatch.failed" : "watch.dispatch.messageFailed")
      WKInterfaceDevice.current().play(accepted ? .success : .failure)
    case "session_message_result":
      if let clientId = payload["clientId"] as? String, clientId == replyStatus?.clientId {
        finishReply(clientId, ok: payload["ok"] as? Bool == true)
      }
    case "approval_update":
      if foregroundTasksAllowed, let rawApprovals = payload["approvals"] as? [[String: Any]] {
        applyApprovalsArray(rawApprovals)
        publishComplicationSnapshot()
      }
    case "approval_result":
      if let requestId = payload["requestId"] as? String,
         let outcome = payload["outcome"] as? String {
        finishApproval(requestId: requestId, resolved: outcome == "resolved" || outcome == "already_resolved")
      }
    case "voice_settings":
      isLoadingSettings = false
      if let s = payload["settings"] as? [String: Any],
         let compId = s["companionId"] as? String,
         let devId = s["deviceId"] as? String {
        applyVoiceSettingsDictionary(s, companionId: compId, deviceId: devId)
      }
    case "standalone_auth_sync":
      guard let rawBundle = payload["bundle"] as? [String: Any],
            let cred = CindyWatchStandaloneCredential.fromDictionary(rawBundle),
            cred.isValid(nowMs: Int64(Date().timeIntervalSince1970 * 1_000)),
            cred.issuedAtMs > revokedThrough, accountId.isEmpty || accountId == cred.accountId else { return }
      let previous = standaloneAuth.currentCredential()
      guard standaloneAuth.store(cred) else {
        standaloneStatus = standaloneAuth.status()
        return
      }
      adoptAccount(cred.accountId)
      primaryDeviceId = cred.primaryDeviceId
      standaloneStatus = standaloneAuth.status()
      if previous != cred {
        stopStandalone()
        hydrateCompanionsFromStandaloneCache()
        connectIfNeeded()
      }
    case "standalone_auth_revoke":
      if let target = payload["accountId"] as? String, !accountId.isEmpty, target != accountId { return }
      if payload["reason"] as? String == "self_hosted_relay" {
        revokeStandalone()
      } else {
        forgetAccount()
      }
      publishComplicationSnapshot()
    default:
      break
    }
  }

  private func applySessionsArray(_ raw: [[String: Any]]) {
    sessions = raw.compactMap(Self.parseSessionItem)
  }

  private func applyHosts(_ raw: [[String: Any]]) {
    hosts = raw.compactMap { row in
      guard let id = row["deviceId"] as? String, let name = row["name"] as? String else { return nil }
      return WatchHostItem(
        id: id,
        name: name,
        online: (row["online"] as? Bool) ?? false,
        canWake: (row["canWake"] as? Bool) ?? false
      )
    }
    wakingHostIds.subtract(hosts.filter(\.online).map(\.id))
  }

  private func applyQuestions(_ raw: [[String: Any]]) {
    publishQuestions(raw.compactMap { row in
      guard let id = row["requestId"] as? String, let sessionId = row["sessionId"] as? String,
            let deviceId = row["deviceId"] as? String, let question = row["question"] as? String else { return nil }
      let options = row["options"] as? [String] ?? []
      return WatchQuestionItem(
        id: id,
        sessionId: sessionId,
        deviceId: deviceId,
        sessionTitle: (row["sessionTitle"] as? String) ?? "Cindy",
        question: question,
        options: options,
        requiresPhone: row["requiresPhone"] as? Bool != false ||
          !CindyWatchInteraction.isOrdinaryChoice(question: question, labels: options)
      )
    })
  }

  private func publishQuestions(_ next: [WatchQuestionItem]) {
    let known = Set(questions.map(\.id))
    questions = next
    if questions.contains(where: { !known.contains($0.id) }) {
      WKInterfaceDevice.current().play(.notification)
    }
  }

  private func applyApprovalsArray(_ raw: [[String: Any]]) {
    replaceApprovals(with: raw.compactMap(Self.parseApprovalItem))
  }

  private func replaceApprovals(with items: [CindyWatchApprovalCardModel]) {
    let hasNew = approvalQueue.replace(with: items)
    publishApprovalQueue()
    if hasNew {
      WKInterfaceDevice.current().play(.notification)
      showApprovalSheet = true
    }
  }

  private func finishApproval(requestId: String, resolved: Bool) {
    approvalQueue.finishSubmit(requestId: requestId, remove: resolved)
    publishApprovalQueue()
    WKInterfaceDevice.current().play(resolved ? .success : .failure)
    publishComplicationSnapshot()
  }

  private func publishApprovalQueue() {
    approvals = approvalQueue.items
    submittingApprovalIds = approvalQueue.submittingIds
    if approvals.isEmpty && questions.isEmpty { showApprovalSheet = false }
  }

  private func applyVoiceSettingsDictionary(_ s: [String: Any], companionId: String, deviceId: String) {
    let rawModels = (s["models"] as? [[String: Any]]) ?? []
    let models: [WatchVoiceSettingModel] = rawModels.compactMap { row in
      guard let id = row["id"] as? String, let name = row["name"] as? String,
            let providerId = row["providerId"] as? String else { return nil }
      let rawVoices = (row["voices"] as? [[String: Any]]) ?? (row["systemVoices"] as? [[String: Any]]) ?? []
      let voices: [WatchVoiceSettingVoice] = rawVoices.compactMap { v in
        guard let vid = v["id"] as? String else { return nil }
        return WatchVoiceSettingVoice(id: vid, name: (v["name"] as? String) ?? vid)
      }
      return WatchVoiceSettingModel(
        id: id,
        name: name,
        providerId: providerId,
        providerName: (row["providerName"] as? String) ?? providerId,
        agent: row["agent"] as? String,
        protocolName: (row["protocol"] as? String) ?? "openai-realtime",
        voices: voices
      )
    }
    voiceSettings = WatchVoiceSettingsModel(
      companionId: companionId,
      deviceId: deviceId,
      models: models,
      selection: Self.parseVoiceSelection(s["selection"] as? [String: Any]),
      resolvedDefault: Self.parseVoiceSelection(s["resolvedDefault"] as? [String: Any]),
      error: s["error"] as? String
    )
  }

  private static func parseVoiceSelection(_ raw: [String: Any]?) -> WatchVoiceSelectionModel? {
    guard let raw,
          let providerId = raw["providerId"] as? String,
          let modelId = raw["modelId"] as? String,
          let voice = raw["voice"] as? String,
          let protocolName = raw["protocol"] as? String else { return nil }
    let speed = (raw["speed"] as? Double) ?? (raw["speed"] as? NSNumber)?.doubleValue
    return WatchVoiceSelectionModel(
      providerId: providerId,
      agent: raw["agent"] as? String,
      modelId: modelId,
      voice: voice,
      protocolName: protocolName,
      speed: speed
    )
  }

  private static func parseSessionItem(_ row: [String: Any]) -> WatchSessionItem? {
    guard let id = row["id"] as? String,
          let deviceId = row["deviceId"] as? String,
          let title = row["title"] as? String else { return nil }
    let status = CindyWatchSessionStatus(rawValue: (row["status"] as? String) ?? "idle") ?? .idle
    let updatedAtMs = (row["updatedAtMs"] as? NSNumber)?.int64Value ?? 0
    return WatchSessionItem(
      id: id,
      deviceId: deviceId,
      hostName: row["hostName"] as? String,
      title: title,
      preview: (row["preview"] as? String) ?? "",
      status: status,
      updatedAtMs: updatedAtMs,
      pendingApprovalCount: (row["pendingApprovalCount"] as? Int) ?? 0,
      companionId: row["companionId"] as? String,
      unread: (row["unread"] as? Bool) ?? false,
      conclusion: (row["conclusion"] as? String) ?? "",
      pendingQuestionCount: (row["pendingQuestionCount"] as? Int) ?? 0
    )
  }

  private static func parseApprovalItem(_ row: [String: Any]) -> CindyWatchApprovalCardModel? {
    guard let requestId = row["requestId"] as? String,
          let sessionId = row["sessionId"] as? String,
          let deviceId = row["deviceId"] as? String,
          let sessionTitle = row["sessionTitle"] as? String,
          let toolName = row["toolName"] as? String,
          let title = row["title"] as? String else { return nil }
    let detail = row["detail"] as? String ?? ""
    let risk = row["riskSummary"] as? String
    return CindyWatchApprovalCardModel(
      requestId: requestId,
      sessionId: sessionId,
      deviceId: deviceId,
      sessionTitle: sessionTitle,
      hostName: row["hostName"] as? String,
      toolName: toolName,
      title: title,
      detail: detail,
      riskSummary: risk,
      canAlwaysAllow: false,
      createdAtMs: (row["createdAtMs"] as? NSNumber)?.int64Value ?? 0,
      requiresPhone: row["requiresPhone"] as? Bool != false ||
        CindyWatchApprovalPolicy.requiresPhone(toolName: toolName, detail: detail, riskSummary: risk)
    )
  }

  private func applyPhoneCallDictionary(_ call: [String: Any]) {
    let callId = call["callId"] as? String
    let startRequestId = call["startRequestId"] as? String
    let rawPhase = (call["phase"] as? String) ?? "idle"
    let phase = CindyWatchVoicePhase(rawValue: rawPhase) ?? .idle
    switch pendingPhoneCallControls.reconcilePhoneCall(
      callId: callId,
      startRequestId: startRequestId,
      phase: phase
    ) {
    case .ignoreEndedCall(let retryEnd):
      if let retryEnd { sendPendingEnd(retryEnd) }
      return
    case .accept:
      break
    }
    if let startRequestId,
       startRequestId != watchStartRequestId { return }
    pendingPhoneCallControls.noteAcceptedPhoneCall(callId: callId, startRequestId: startRequestId)
    if phase == .error { watchStartRequestId = nil }
    let audioMode = (call["audioMode"] as? String).flatMap(CindyWatchAudioMode.init(rawValue:)) ?? .phoneAudio
    let reportedMuted = (call["muted"] as? Bool) ?? false
    let mutedResolution = pendingPhoneCallControls.reconcileMuted(
      callId: callId,
      phase: phase,
      reportedMuted: reportedMuted
    )
    if let retryMute = mutedResolution.retryMute {
      sendPendingMute(retryMute)
    }
    let muted = mutedResolution.muted
    let playbackGen = UInt32(exactly: (call["playbackGeneration"] as? Int) ?? 0) ?? 0
    let inputGen = UInt32(exactly: (call["inputGeneration"] as? Int) ?? 0) ?? 0
    inputGeneration = inputGen
    audioEngine.setInputGeneration(inputGen)
    if let name = call["companionName"] as? String, !name.isEmpty {
      activeCompanionName = name
    }
    if let host = call["hostName"] as? String {
      activeHostName = host
    }
    let error = (call["error"] as? String).flatMap(CindyWatchVoiceErrorCode.init(rawValue:))
    let actions = core.applyPhoneCallState(
      callId: callId,
      phase: phase,
      muted: muted,
      playbackGeneration: playbackGen,
      error: error,
      audioMode: audioMode
    )
    syncState(actions)
  }

  nonisolated func session(
    _ session: WCSession,
    activationDidCompleteWith activationState: WCSessionActivationState,
    error: Error?
  ) {
    Task { @MainActor in
      self.refreshProximity(session)
    }
  }

  nonisolated func sessionReachabilityDidChange(_ session: WCSession) {
    Task { @MainActor in
      self.refreshProximity(session)
    }
  }

  nonisolated func session(_ session: WCSession, didReceiveApplicationContext applicationContext: [String: Any]) {
    Task { @MainActor in
      self.handlePhonePayload(applicationContext, fromContext: true)
    }
  }

  nonisolated func session(_ session: WCSession, didReceiveUserInfo userInfo: [String: Any] = [:]) {
    Task { @MainActor in
      self.handlePhonePayload(userInfo)
    }
  }

  nonisolated func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {
    Task { @MainActor in
      self.handlePhonePayload(message)
    }
  }

  nonisolated func session(_ session: WCSession, didReceiveMessageData messageData: Data) {
    guard let frame = CindyWatchAudioFrame.decode(messageData), frame.direction == .downlink else {
      return
    }
    Task { @MainActor in
      guard self.core.shouldAcceptDownlink(generation: frame.generation) else { return }
      self.audioEngine.enqueueDownlinkFrame(frame)
    }
  }
}
#endif
