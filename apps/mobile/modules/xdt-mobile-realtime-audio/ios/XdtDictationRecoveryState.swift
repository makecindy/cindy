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
  private(set) var standardCaptureActive: Bool = false
  let maxConfigRecoveryAttempts: Int

  init(maxConfigRecoveryAttempts: Int = 2) {
    self.maxConfigRecoveryAttempts = maxConfigRecoveryAttempts
  }

  mutating func reset() {
    chunkIndexBase = 0
    highestChunkIndex = -1
    currentEngineReceivedChunk = false
    configRecoveryAttempts = 0
    firstChunkRecoveryAttempted = false
    standardCaptureActive = false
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
    reason: String
  ) -> XdtDictationRecoveryDecision {
    guard isCapturing, ownedVoiceProcessing else {
      return .ignore
    }
    guard configRecoveryAttempts < maxConfigRecoveryAttempts else {
      return fallBackToStandardCapture() ? .proceed : .fail(reason: reason)
    }
    configRecoveryAttempts += 1
    return .proceed
  }

  mutating func fallBackToStandardCapture() -> Bool {
    guard !standardCaptureActive else { return false }
    standardCaptureActive = true
    configRecoveryAttempts = 0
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
    return voiceProcessingActive || allowCarRouteFallback || standardCaptureActive
  }

  func handleEngineConfigurationChange(
    isCapturing: Bool,
    ownedVoiceProcessing: Bool,
    matchesCurrentEngine: Bool,
    engineIsRunning: Bool
  ) -> XdtEngineConfigChangeAction {
    guard isCapturing, matchesCurrentEngine, !engineIsRunning else {
      return .ignore
    }
    if ownedVoiceProcessing {
      return currentEngineReceivedChunk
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
