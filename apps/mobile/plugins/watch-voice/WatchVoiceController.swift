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
}

struct WatchCaptionItem: Identifiable, Equatable {
  let id: String
  let kind: String
  let text: String
}

/// Main-actor coordinator for the watchOS Companion App: binds `WCSession`,
/// `CindyWatchSessionCore`, and `WatchVoiceAudioEngine`.
@MainActor
final class WatchVoiceController: NSObject, ObservableObject, WCSessionDelegate {
  @Published private(set) var snapshot = CindyWatchSessionSnapshot()
  @Published private(set) var companions: [WatchCompanionItem] = []
  @Published private(set) var selectedCompanionId: String = ""
  @Published private(set) var activeCompanionName: String = "Cindy"
  @Published private(set) var activeHostName: String = ""
  @Published private(set) var liveDraft: String = ""
  @Published private(set) var captions: [WatchCaptionItem] = []
  @Published private(set) var level: Double = 0
  @Published private(set) var unavailableReason: String = "connecting"

  private let core = CindyWatchSessionCore()
  private let audioEngine = WatchVoiceAudioEngine()
  private var negotiatedCodec: CindyWatchAudioCodec = .imaAdpcm
  private var inputGeneration: UInt32 = 0
  private var watchStartRequestId: String?
  private var phoneReconnectTimer: Timer?
  private var wristMutedTimer: Timer?

  override init() {
    super.init()
    wireAudioCallbacks()
    activateSession()
  }

  private func wireAudioCallbacks() {
    audioEngine.onUplinkFrame = { [weak self] data in
      Task { @MainActor in
        guard let self, self.core.shouldStreamUplink() else { return }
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
    audioEngine.onAudioError = { [weak self] error in
      Task { @MainActor in
        guard let self else { return }
        if let callId = self.core.state.callId {
          self.sendCommand(["type": "end_call", "callId": callId, "reason": "audio_error"])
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
      // Paired iPhone is out of immediate Bluetooth/WatchConnectivity reach (e.g. Watch standalone on Wi-Fi/Cellular).
      next = .awayStandalone
    }
    let actions = core.handleProximityChanged(next)
    syncState(actions)
    if next == .nearbyReachable {
      sendHello()
    }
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

  func startCall(audioMode: CindyWatchAudioMode = .watchAudio) {
    let actions = core.requestStartCall(audioMode: audioMode)
    syncState(actions)
    guard core.state.phase == .connecting else { return }
    let startRequestId = UUID().uuidString
    watchStartRequestId = startRequestId
    var payload: [String: Any] = [
      "type": "start_call",
      "startRequestId": startRequestId,
      "audioMode": audioMode.rawValue,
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
    sendCommand(["type": "set_muted", "callId": callId, "muted": nextMuted])
  }

  func interrupt() {
    let actions = core.handleBargeInOrInterrupt()
    syncState(actions)
    WKInterfaceDevice.current().play(.click)
  }

  func endCall() {
    if let callId = core.state.callId {
      sendCommand(["type": "end_call", "callId": callId, "reason": "user"])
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

  func selectCompanion(_ id: String) {
    selectedCompanionId = id
    if let item = companions.first(where: { $0.id == id }) {
      activeCompanionName = item.name
      activeHostName = item.hostName ?? ""
    }
    sendCommand(["type": "select_companion", "companionId": id])
  }

  private func sendHello() {
    sendCommand([
      "type": "hello",
      "protocolVersion": Int(CindyWatchVoiceConstants.protocolVersion),
      "watchAppVersion": Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0.1.0",
      "capabilities": [
        "audioCodecs": ["ima_adpcm", "pcm16"],
        "supportsWatchAudio": true,
        "supportsHardwareAec": true,
        "maxPacketBytes": CindyWatchVoiceConstants.maxPacketBytes,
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
      case .stopCapture:
        audioEngine.stop(preservingInterruption: core.state.audioInterrupted)
      case .setCaptureMuted(let muted):
        audioEngine.setMuted(muted)
      case .stopPlayback:
        audioEngine.stopPlayback(nextGeneration: core.state.playbackGeneration)
      case .sendInterrupt(let callId, let gen, let itemId, let playedMs):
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
      case .sendEndCall(let callId, let reason):
        sendCommand(["type": "end_call", "callId": callId, "reason": reason])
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
            hostOnline: (row["hostOnline"] as? Bool) ?? true
          )
        }
        if let selected = companions.first(where: { $0.id == selectedCompanionId }) {
          activeCompanionName = selected.name
          activeHostName = selected.hostName ?? ""
        }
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
                let text = row["text"] as? String else {
            return nil
          }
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
    default:
      break
    }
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
