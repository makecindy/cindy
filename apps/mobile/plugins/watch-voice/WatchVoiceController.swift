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

/// Main-actor coordinator for the watchOS Companion App (V2):
/// - Manages dual transport: iPhone WatchConnectivity (`phoneCompanion`) when nearby,
///   and automatic standalone Wi-Fi/Cellular Device-Link WebSocket (`standaloneDirect`)
///   backed by Watch Keychain when iPhone is away.
/// - Coordinates realtime voice calls, session list / detail / dictation replies,
///   permission approval cards (with dedupe & high-risk guard), voice settings,
///   Digital Crown volume, one-tap Resume after interruption, and Complication updates.
@MainActor
final class WatchVoiceController: NSObject, ObservableObject, WCSessionDelegate {
  @Published private(set) var snapshot = CindyWatchSessionSnapshot()
  @Published private(set) var companions: [WatchCompanionItem] = []
  @Published private(set) var selectedCompanionId: String = ""
  @Published private(set) var activeCompanionName: String = "Cindy"
  @Published private(set) var activeHostName: String = ""
  @Published private(set) var sessions: [WatchSessionItem] = [] {
    didSet { openPendingSessionDeepLink() }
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

  private var pendingSessionDeepLinkId: String?
  private var negotiatedCodec: CindyWatchAudioCodec = .imaAdpcm
  private var inputGeneration: UInt32 = 0
  private var watchStartRequestId: String?
  private var phoneReconnectTimer: Timer?
  private var wristMutedTimer: Timer?
  private var standalonePingTimer: Timer?
  private var standaloneActiveDeviceId: String?
  private var standaloneCallId: String?
  private var standaloneDownlinkSeq: UInt32 = 0

  override init() {
    super.init()
    standaloneStatus = standaloneAuth.status()
    hydrateCompanionsFromStandaloneCache()
    wireAudioCallbacks()
    wireStandaloneCallbacks()
    activateSession()
  }

  private func hydrateCompanionsFromStandaloneCache() {
    guard companions.isEmpty, let cred = standaloneAuth.currentCredential() else { return }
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
    if let first = companions.first {
      selectedCompanionId = first.id
      activeCompanionName = first.name
      activeHostName = first.hostName ?? ""
    }
  }

  private func wireStandaloneCallbacks() {
    standaloneRelay.onConnectionStateChanged = { [weak self] connected, error in
      Task { @MainActor in
        guard let self else { return }
        self.standaloneStatus = self.standaloneAuth.status()
        let actions = self.core.setStandaloneReady(connected)
        self.syncState(actions)
        if connected {
          self.unavailableReason = "standaloneReady"
          await self.refreshStandaloneSessions()
        } else if self.core.state.phoneProximity == .awayStandalone {
          self.unavailableReason = error == "standalone_auth_expired" ? "standaloneAuthExpired" : "phoneAway"
        }
        self.publishComplicationSnapshot()
      }
    }
    standaloneRelay.onVoiceCallPush = { [weak self] _, payload in
      Task { @MainActor in
        self?.handleStandaloneVoicePush(payload)
      }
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
      handlePhonePayload(session.receivedApplicationContext)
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
    let actions = core.handleProximityChanged(next)
    syncState(actions)
    if next == .nearbyReachable {
      standaloneRelay.disconnect()
      syncState(core.setStandaloneReady(false))
      sendHello()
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
      Task { await self.attemptStandaloneConnect() }
    }
    publishComplicationSnapshot()
  }

  func attemptStandaloneConnect() async {
    standaloneStatus = standaloneAuth.status()
    guard let cred = standaloneAuth.validCredential() else {
      unavailableReason = standaloneStatus.provisioned ? "standaloneAuthExpired" : "phoneAway"
      syncState(core.setStandaloneReady(false))
      return
    }
    _ = await standaloneRelay.connect(credential: cred)
  }

  func refreshAll() {
    if core.state.transportMode == .phoneCompanion {
      sendCommand(["type": "sync_roster"])
      sendCommand(["type": "request_standalone_auth_sync"])
    } else {
      Task {
        if !standaloneRelay.isConnected {
          await attemptStandaloneConnect()
        } else {
          await refreshStandaloneSessions()
        }
      }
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
    case "new-session":
      pendingSessionDeepLinkId = nil
      createSession()
    case "approvals":
      pendingSessionDeepLinkId = nil
      if !approvals.isEmpty {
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
    let actions = core.applyPhoneCallState(
      callId: callId,
      phase: core.state.phase,
      muted: nextMuted,
      playbackGeneration: core.state.playbackGeneration
    )
    syncState(actions)
    if core.state.transportMode == .standaloneDirect, let deviceId = standaloneActiveDeviceId {
      Task {
        _ = await standaloneRelay.invoke(
          deviceId: deviceId,
          channel: "device-link:voice:call",
          args: [["op": "set-muted", "callId": callId, "muted": nextMuted]]
        )
      }
    } else {
      sendCommand(["type": "set_muted", "callId": callId, "muted": nextMuted])
    }
  }

  func interrupt() {
    let actions = core.handleBargeInOrInterrupt()
    syncState(actions)
    WKInterfaceDevice.current().play(.click)
  }

  func endCall() {
    if let callId = core.state.callId {
      dispatchEndCall(callId: callId, reason: "user")
    } else if let startRequestId = watchStartRequestId {
      sendCommand(["type": "cancel_start", "startRequestId": startRequestId])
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

  private func dispatchEndCall(callId: String, reason: String) {
    standalonePingTimer?.invalidate()
    standalonePingTimer = nil
    if core.state.transportMode == .standaloneDirect, let deviceId = standaloneActiveDeviceId {
      standaloneCallId = nil
      Task {
        _ = await standaloneRelay.invoke(
          deviceId: deviceId,
          channel: "device-link:voice:call",
          args: [["op": "end", "callId": callId]]
        )
      }
      return
    }
    sendCommand(["type": "end_call", "callId": callId, "reason": reason])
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

  func createSession(title: String? = nil, initialMessage: String? = nil) {
    guard core.canSendCommands, !isCreatingSession else { return }
    isCreatingSession = true
    let reqId = "wreq-\(UUID().uuidString.prefix(12))"
    if core.state.transportMode == .standaloneDirect {
      Task {
        defer { self.isCreatingSession = false }
        guard let deviceId = self.resolveStandaloneDeviceId() else { return }
        let newId = "watch-\(Int(Date().timeIntervalSince1970))"
        var opts: [String: Any] = ["id": newId, "workspaceKind": "dialogue"]
        if let title, !title.isEmpty { opts["title"] = title }
        _ = await standaloneRelay.invoke(deviceId: deviceId, channel: "maker:create-session", args: [opts])
        await refreshStandaloneSessions()
      }
      return
    }
    var payload: [String: Any] = [
      "type": "create_session",
      "clientRequestId": reqId,
    ]
    if let title, !title.isEmpty { payload["title"] = title }
    if let initialMessage, !initialMessage.isEmpty { payload["initialMessage"] = initialMessage }
    sendCommand(payload)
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
    guard core.canSendCommands, !trimmed.isEmpty else { return }
    let clientId = "wmsg-\(UUID().uuidString.prefix(16))"
    if core.state.transportMode == .standaloneDirect {
      let focusId = focusedSession?.id
      Task {
        let queued: [String: Any] = [
          "clientId": clientId,
          "text": trimmed,
          "createdAt": ISO8601DateFormatter().string(from: Date()),
          "attachments": [],
        ]
        let result = await standaloneRelay.invoke(
          deviceId: deviceId,
          channel: "maker:input:enqueue",
          args: [sessionId, queued]
        )
        guard result?["ok"] as? Bool == true else {
          WKInterfaceDevice.current().play(.failure)
          return
        }
        if let focusId, self.focusedSession?.id == focusId {
          await self.loadStandaloneSessionDetail(deviceId: deviceId, sessionId: sessionId, focusId: focusId)
        }
      }
      return
    }
    sendCommand([
      "type": "send_session_message",
      "deviceId": deviceId,
      "sessionId": sessionId,
      "text": trimmed,
      "clientId": clientId,
    ])
  }

  func pendingApproval(deviceId: String, sessionId: String) -> CindyWatchApprovalCardModel? {
    approvalQueue.firstPending(deviceId: deviceId, sessionId: sessionId)
  }

  func resolveApproval(requestId: String, decision: CindyWatchApprovalDecision) {
    guard core.canSendCommands else { return }
    guard let pending = approvalQueue.beginSubmit(requestId: requestId, decision: decision) else {
      return
    }
    submittingApprovalIds = approvalQueue.submittingIds
    WKInterfaceDevice.current().play(.click)

    if core.state.transportMode == .standaloneDirect {
      Task {
        let ok = await self.resolveStandaloneApproval(item: pending.item, decision: pending.decision)
        self.finishApproval(requestId: requestId, resolved: ok)
      }
      return
    }

    sendCommand([
      "type": "resolve_approval",
      "deviceId": pending.item.deviceId,
      "sessionId": pending.item.sessionId,
      "requestId": pending.item.requestId,
      "decision": pending.decision.rawValue,
    ])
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

  // MARK: - Standalone Direct Operations (Wi-Fi / Cellular when iPhone is away)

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

  private func refreshStandaloneSessions() async {
    guard let deviceId = resolveStandaloneDeviceId(), standaloneRelay.isConnected else { return }
    guard let res = await standaloneRelay.invoke(
      deviceId: deviceId,
      channel: "local-db:sessions:list",
      args: ["active"]
    ), (res["ok"] as? Bool) == true, let rawList = res["result"] as? [[String: Any]] else {
      return
    }
    let hostName = standaloneAuth.currentCredential()?.knownHosts.first(where: { $0.deviceId == deviceId })?.name
    var nextSessions: [WatchSessionItem] = []
    var nextApprovals: [CindyWatchApprovalCardModel] = []
    for row in rawList.prefix(12) {
      guard let id = row["id"] as? String, !id.isEmpty else { continue }
      let title = (row["title"] as? String) ?? "Session"
      let preview = (row["preview"] as? String) ?? ""
      var pendingCount = 0
      if let pRes = await standaloneRelay.invoke(
        deviceId: deviceId,
        channel: "maker:get-pending-interactions",
        args: [id],
        timeoutNs: 5_000_000_000
      ), (pRes["ok"] as? Bool) == true, let pList = pRes["result"] as? [[String: Any]] {
        for entry in pList {
          if let card = Self.parseHostPendingPermission(entry, deviceId: deviceId, sessionId: id, sessionTitle: title, hostName: hostName) {
            pendingCount += 1
            nextApprovals.append(card)
          }
        }
      }
      nextSessions.append(
        WatchSessionItem(
          id: id,
          deviceId: deviceId,
          hostName: hostName,
          title: title,
          preview: preview,
          status: pendingCount > 0 ? .waitingApproval : .idle,
          updatedAtMs: Int64(Date().timeIntervalSince1970 * 1_000),
          pendingApprovalCount: pendingCount,
          companionId: nil,
          unread: (row["unread"] as? Bool) ?? false
        )
      )
    }
    sessions = nextSessions
    replaceApprovals(with: nextApprovals)
    publishComplicationSnapshot()
  }

  private func loadStandaloneSessionDetail(deviceId: String, sessionId: String, focusId: String? = nil) async {
    let msgRes = await standaloneRelay.invoke(
      deviceId: deviceId,
      channel: "local-db:messages:list",
      args: [sessionId, ["limit": 8]]
    )
    guard core.state.transportMode == .standaloneDirect,
          focusId == nil || focusedSession?.id == focusId,
          let rawMessages = msgRes?["result"] as? [[String: Any]] else { return }
    let items: [WatchSessionMessageItem] = rawMessages.reversed().compactMap { row in
      guard let id = row["id"] as? String, let role = row["role"] as? String,
            ["user", "assistant", "system", "error"].contains(role) else { return nil }
      let text: String
      if let s = row["content"] as? String {
        text = s
      } else if let obj = row["content"] as? [String: Any], let s = (obj["text"] as? String) ?? (obj["message"] as? String) {
        text = s
      } else {
        return nil
      }
      return WatchSessionMessageItem(id: id, role: role == "error" ? "system" : role, text: String(text.prefix(512)), time: nil)
    }
    let title = sessions.first(where: { $0.id == sessionId })?.title ?? "Session"
    let hostName = sessions.first(where: { $0.id == sessionId })?.hostName
    activeSessionDetail = WatchSessionDetailModel(
      sessionId: sessionId,
      deviceId: deviceId,
      title: title,
      hostName: hostName,
      companionId: sessions.first(where: { $0.id == sessionId })?.companionId,
      messages: items
    )
  }

  private func resolveStandaloneApproval(
    item: CindyWatchApprovalCardModel,
    decision: CindyWatchApprovalDecision
  ) async -> Bool {
    guard let pendingRes = await standaloneRelay.invoke(
      deviceId: item.deviceId,
      channel: "maker:get-pending-interactions",
      args: [item.sessionId]
    ), (pendingRes["ok"] as? Bool) == true,
          let list = pendingRes["result"] as? [[String: Any]] else {
      return false
    }
    guard let matched = list.first(where: {
      (($0["request"] as? [String: Any])?["requestId"] as? String) == item.requestId
    }), let req = matched["request"] as? [String: Any] else {
      return true
    }
    var payload: [String: Any] = ["kind": "permission"]
    if decision == .deny {
      payload["behavior"] = "deny"
      payload["reason"] = "User denied on Apple Watch"
    } else {
      payload["behavior"] = "allow"
      if decision == .alwaysAllow && item.canAlwaysAllow,
         let suggestions = req["suggestions"] as? [[String: Any]] {
        let scoped = suggestions.filter { ($0["destination"] as? String) == "session" }
        if !scoped.isEmpty {
          payload["permissionUpdates"] = scoped
        }
      }
    }
    guard let res = await standaloneRelay.invoke(
      deviceId: item.deviceId,
      channel: "maker:resolve-interaction",
      args: [item.requestId, payload]
    ) else { return false }
    return (res["ok"] as? Bool) == true
  }

  private func startStandaloneCall() async {
    guard let comp = companions.first(where: { $0.id == selectedCompanionId }) ?? companions.first,
          let deviceId = comp.deviceId ?? resolveStandaloneDeviceId(),
          let botId = comp.botId,
          let canonicalSessionId = comp.canonicalSessionId else {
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
    let inGen = UInt32((startInfo["inputGeneration"] as? Int) ?? 0)
    inputGeneration = inGen
    audioEngine.setInputGeneration(inGen)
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
    guard !pcm16.isEmpty else { return }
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
    default:
      break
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

  private static func parseHostPendingPermission(
    _ entry: [String: Any],
    deviceId: String,
    sessionId: String,
    sessionTitle: String,
    hostName: String?
  ) -> CindyWatchApprovalCardModel? {
    guard let req = entry["request"] as? [String: Any],
          (req["kind"] as? String) == "permission",
          let requestId = req["requestId"] as? String, !requestId.isEmpty else { return nil }
    let toolName = (req["toolName"] as? String) ?? "Tool"
    let title = (req["title"] as? String) ?? "Allow \(toolName)?"
    let detail = (req["description"] as? String) ?? toolName
    let suggestions = (req["suggestions"] as? [[String: Any]]) ?? []
    let canAlways = suggestions.contains { ($0["destination"] as? String) == "session" }
    return CindyWatchApprovalCardModel(
      requestId: requestId,
      sessionId: sessionId,
      deviceId: deviceId,
      sessionTitle: sessionTitle,
      hostName: hostName,
      toolName: toolName,
      title: title,
      detail: detail,
      riskSummary: nil,
      canAlwaysAllow: canAlways,
      createdAtMs: Int64(Date().timeIntervalSince1970 * 1_000)
    )
  }

  private func publishComplicationSnapshot() {
    let topSession = sessions.first
    CindyWatchComplicationStore.save(
      CindyWatchComplicationSnapshot(
        companionName: activeCompanionName,
        pendingApprovalCount: approvals.count,
        activeSessionTitle: topSession?.title,
        activeSessionStatus: topSession?.status.rawValue ?? "idle",
        transportMode: core.state.transportMode.rawValue,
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

  private func sendCommand(_ payload: [String: Any]) {
    guard WCSession.isSupported(), WCSession.default.isReachable else { return }
    WCSession.default.sendMessage(payload, replyHandler: nil, errorHandler: nil)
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
          Task {
            _ = await standaloneRelay.invoke(deviceId: deviceId, channel: "device-link:voice:call", args: [req])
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

  private func handlePhonePayload(_ payload: [String: Any]) {
    guard let type = payload["type"] as? String else { return }
    switch type {
    case "snapshot":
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
      if let rawSessions = payload["sessions"] as? [[String: Any]] {
        applySessionsArray(rawSessions)
      }
      if let rawApprovals = payload["approvals"] as? [[String: Any]] {
        applyApprovalsArray(rawApprovals)
      }
      if let call = payload["call"] as? [String: Any] {
        applyPhoneCallDictionary(call)
      } else {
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
    case "session_detail":
      if let d = payload["detail"] as? [String: Any],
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
      isCreatingSession = false
      if (payload["ok"] as? Bool) == true, let row = payload["session"] as? [String: Any],
         let item = Self.parseSessionItem(row) {
        sessions = [item] + sessions.filter { $0.id != item.id }
        openSession(deviceId: item.deviceId, sessionId: item.id)
        WKInterfaceDevice.current().play(.success)
        publishComplicationSnapshot()
      } else {
        WKInterfaceDevice.current().play(.failure)
      }
    case "session_message_result":
      if (payload["ok"] as? Bool) == false {
        WKInterfaceDevice.current().play(.failure)
      }
    case "approval_update":
      if let rawApprovals = payload["approvals"] as? [[String: Any]] {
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
      if let rawBundle = payload["bundle"] as? [String: Any],
         let cred = CindyWatchStandaloneCredential.fromDictionary(rawBundle) {
        _ = standaloneAuth.store(cred)
        standaloneStatus = standaloneAuth.status()
      }
    case "standalone_auth_revoke":
      let accountId = payload["accountId"] as? String
      _ = standaloneAuth.revoke(matchingAccountId: accountId)
      standaloneStatus = standaloneAuth.status()
      standaloneRelay.disconnect()
      syncState(core.setStandaloneReady(false))
      publishComplicationSnapshot()
    default:
      break
    }
  }

  private func applySessionsArray(_ raw: [[String: Any]]) {
    sessions = raw.compactMap(Self.parseSessionItem)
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
    if approvals.isEmpty { showApprovalSheet = false }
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
      unread: (row["unread"] as? Bool) ?? false
    )
  }

  private static func parseApprovalItem(_ row: [String: Any]) -> CindyWatchApprovalCardModel? {
    guard let requestId = row["requestId"] as? String,
          let sessionId = row["sessionId"] as? String,
          let deviceId = row["deviceId"] as? String,
          let sessionTitle = row["sessionTitle"] as? String,
          let toolName = row["toolName"] as? String,
          let title = row["title"] as? String else { return nil }
    return CindyWatchApprovalCardModel(
      requestId: requestId,
      sessionId: sessionId,
      deviceId: deviceId,
      sessionTitle: sessionTitle,
      hostName: row["hostName"] as? String,
      toolName: toolName,
      title: title,
      detail: (row["detail"] as? String) ?? "",
      riskSummary: row["riskSummary"] as? String,
      canAlwaysAllow: (row["canAlwaysAllow"] as? Bool) ?? false,
      createdAtMs: (row["createdAtMs"] as? NSNumber)?.int64Value ?? 0
    )
  }

  private func applyPhoneCallDictionary(_ call: [String: Any]) {
    let callId = call["callId"] as? String
    let rawPhase = (call["phase"] as? String) ?? "idle"
    let phase = CindyWatchVoicePhase(rawValue: rawPhase) ?? .idle
    if let startRequestId = call["startRequestId"] as? String,
       startRequestId != watchStartRequestId { return }
    if phase == .error { watchStartRequestId = nil }
    let audioMode = (call["audioMode"] as? String).flatMap(CindyWatchAudioMode.init(rawValue:)) ?? .phoneAudio
    let muted = (call["muted"] as? Bool) ?? false
    let playbackGen = UInt32((call["playbackGeneration"] as? Int) ?? 0)
    let inputGen = UInt32((call["inputGeneration"] as? Int) ?? 0)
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

  // MARK: - WCSessionDelegate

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
      self.handlePhonePayload(applicationContext)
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
