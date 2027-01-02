import Foundation

enum XdtDictationWatchdogAction: Equatable {
  case ignore
  case recover(reason: String, forceReactivate: Bool, countAgainstConfigLimit: Bool)
  case fail(reason: String)
}

enum XdtDictationRecoveryDecision: Equatable {
  case ignore
  case proceed
  case fail(reason: String)
}

enum XdtEngineConfigChangeAction: Equatable {
  case ignore
  case failVoiceCall(reason: String)
  case recoverDictation(reason: String)
  case recoverVoiceCall(reason: String)
}

struct XdtDictationRecoveryState {
  static let noAudioFramesReason = "Microphone capture produced no audio frames."
  static let routeConfigChangedReason = "Realtime audio route configuration changed."

  private(set) var chunkIndexBase: Int = 0
  private(set) var highestChunkIndex: Int = -1
  private(set) var currentEngineReceivedChunk: Bool = false
  private(set) var configRecoveryAttempts: Int = 0
  private(set) var firstChunkRecoveryAttempted: Bool = false
  private(set) var voiceCallStartupEndsAt: TimeInterval?
  private(set) var voiceCallRecoveryDeadline: TimeInterval?
  private(set) var voiceCallRestarts: Int = 0
  private(set) var voiceCallEngineStartedAt: TimeInterval?
  let maxConfigRecoveryAttempts: Int
  let maxVoiceCallRestarts: Int
  let voiceCallRecoverySeconds: TimeInterval
  let voiceCallFirstFrameSeconds: TimeInterval

  init(
    maxConfigRecoveryAttempts: Int = 2,
    maxVoiceCallRestarts: Int = 5,
    voiceCallRecoverySeconds: TimeInterval = 3,
    voiceCallFirstFrameSeconds: TimeInterval = 0.5
  ) {
    self.maxConfigRecoveryAttempts = maxConfigRecoveryAttempts
    self.maxVoiceCallRestarts = maxVoiceCallRestarts
    self.voiceCallRecoverySeconds = voiceCallRecoverySeconds
    self.voiceCallFirstFrameSeconds = voiceCallFirstFrameSeconds
  }

  mutating func reset() {
    chunkIndexBase = 0
    highestChunkIndex = -1
    currentEngineReceivedChunk = false
    configRecoveryAttempts = 0
    firstChunkRecoveryAttempted = false
    endVoiceCallRecovery()
  }

  mutating func beginVoiceCallStartup(now: TimeInterval) {
    endVoiceCallRecovery()
    voiceCallStartupEndsAt = now + voiceCallRecoverySeconds
  }

  mutating func endVoiceCallRecovery() {
    voiceCallStartupEndsAt = nil
    voiceCallRecoveryDeadline = nil
    voiceCallRestarts = 0
    voiceCallEngineStartedAt = nil
  }

  mutating func recordVoiceCallEngineStart(now: TimeInterval) {
    voiceCallEngineStartedAt = now
  }

  func remainingFirstFrameWait(now: TimeInterval) -> TimeInterval? {
    guard let voiceCallEngineStartedAt else { return nil }
    let remaining = voiceCallEngineStartedAt + voiceCallFirstFrameSeconds - now
    return remaining > 0 ? remaining : nil
  }

  mutating func recordDeliveredChunk(effectiveIndex: Int) -> Bool {
    if effectiveIndex > highestChunkIndex {
      highestChunkIndex = effectiveIndex
    }
    if effectiveIndex >= chunkIndexBase {
      let shouldCancelWatchdog = !currentEngineReceivedChunk
      currentEngineReceivedChunk = true
      return shouldCancelWatchdog
    }
    return false
  }

  mutating func advanceBaseForNextEngine(resetFirstChunkBudget: Bool) {
    let previousEngineDeliveredChunk = currentEngineReceivedChunk
    chunkIndexBase = highestChunkIndex + 1
    currentEngineReceivedChunk = false
    if resetFirstChunkBudget && previousEngineDeliveredChunk {
      firstChunkRecoveryAttempted = false
    }
  }

  mutating func handleFirstChunkWatchdog(
    isCapturing: Bool,
    ownedVoiceProcessing: Bool
  ) -> XdtDictationWatchdogAction {
    guard isCapturing, !ownedVoiceProcessing, !currentEngineReceivedChunk else {
      return .ignore
    }
    if !firstChunkRecoveryAttempted {
      firstChunkRecoveryAttempted = true
      return .recover(
        reason: Self.noAudioFramesReason,
        forceReactivate: true,
        countAgainstConfigLimit: false
      )
    }
    return .fail(reason: Self.noAudioFramesReason)
  }

  mutating func beginDictationRecovery(
    isCapturing: Bool,
    ownedVoiceProcessing: Bool,
    reason: String,
    countAgainstConfigLimit: Bool
  ) -> XdtDictationRecoveryDecision {
    guard isCapturing, !ownedVoiceProcessing else {
      return .ignore
    }
    if countAgainstConfigLimit {
      guard configRecoveryAttempts < maxConfigRecoveryAttempts else {
        return .fail(reason: reason)
      }
      configRecoveryAttempts += 1
    }
    return .proceed
  }

  mutating func beginVoiceCallRecovery(
    isCapturing: Bool,
    ownedVoiceProcessing: Bool,
    reason: String,
    now: TimeInterval
  ) -> XdtDictationRecoveryDecision {
    guard isCapturing, ownedVoiceProcessing else {
      return .ignore
    }
    let deadline = voiceCallRecoveryDeadline ?? now + voiceCallRecoverySeconds
    voiceCallRecoveryDeadline = deadline
    guard now < deadline, voiceCallRestarts < maxVoiceCallRestarts else {
      return .fail(reason: reason)
    }
    voiceCallRestarts += 1
    return .proceed
  }

  mutating func beginVoiceCallRebuild() -> Bool {
    guard configRecoveryAttempts < maxConfigRecoveryAttempts else {
      return false
    }
    configRecoveryAttempts += 1
    return true
  }

  func canContinueVoiceCallRecovery(
    isCapturing: Bool,
    ownedVoiceProcessing: Bool,
    voiceProcessingActive: Bool,
    allowCarRouteFallback: Bool
  ) -> Bool {
    guard isCapturing, ownedVoiceProcessing else {
      return false
    }
    return voiceProcessingActive || allowCarRouteFallback
  }

  func handleEngineConfigurationChange(
    isCapturing: Bool,
    ownedVoiceProcessing: Bool,
    matchesCurrentEngine: Bool,
    engineIsRunning: Bool,
    now: TimeInterval = 0
  ) -> XdtEngineConfigChangeAction {
    guard isCapturing, matchesCurrentEngine, !engineIsRunning else {
      return .ignore
    }
    if ownedVoiceProcessing {
      let isSettling = voiceCallRecoveryDeadline != nil || now < (voiceCallStartupEndsAt ?? now)
      return currentEngineReceivedChunk && !isSettling
        ? .failVoiceCall(reason: Self.routeConfigChangedReason)
        : .recoverVoiceCall(reason: Self.routeConfigChangedReason)
    }
    return .recoverDictation(reason: Self.routeConfigChangedReason)
  }

  func shouldRecoverOnRouteChange(
    isCapturing: Bool,
    ownedVoiceProcessing: Bool,
    engineIsRunning: Bool
  ) -> Bool {
    return isCapturing && !ownedVoiceProcessing && !engineIsRunning
  }
}

struct XdtVoiceCallRecoveryTrace {
  enum Trigger: String { case engine, playback }
  enum Failure: String {
    case deadline
    case restartLimit = "restart_limit"
    case rebuildLimit = "rebuild_limit"
    case rebuildFailed = "rebuild_failed"
    case voiceProcessingOff = "voice_processing_off"
  }
  enum RebuildReason: String {
    case restartFailed = "restart_failed"
    case voiceProcessingOff = "voice_processing_off"
  }

  var trigger = Trigger.engine
  var rebuilds = 0
  var rebuildReason: RebuildReason?
  var errorCode: Int?
  var failure: Failure?
  private(set) var restarts = 0
  private var lastRestartAt: TimeInterval?
  private var reported = false

  mutating func restarted(at now: TimeInterval) {
    restarts += 1
    lastRestartAt = now
    reported = false
  }

  var fields: [String: Any]? {
    guard restarts > 0 else { return nil }
    var fields: [String: Any] = ["trigger": trigger.rawValue, "restarts": restarts, "rebuilds": rebuilds]
    fields["rebuildReason"] = rebuildReason?.rawValue
    fields["errorCode"] = errorCode
    fields["failure"] = failure?.rawValue
    return fields
  }

  mutating func takeForDeliveredChunk(now: TimeInterval = ProcessInfo.processInfo.systemUptime) -> [String: Any]? {
    guard !reported, let lastRestartAt, var fields else { return nil }
    reported = true
    fields["firstChunkMs"] = (now - lastRestartAt) * 1000
    return fields
  }
}
