import AVFoundation
import ExpoModulesCore

private let onAudioChunk = "onAudioChunk"
private let onAudioError = "onAudioError"
private let onCaptureRouteChange = "onCaptureRouteChange"
private let onPlaybackLevel = "onPlaybackLevel"
private let onPlaybackFinished = "onPlaybackFinished"

#if compiler(>=6.2)
private let bluetoothHfpOption: AVAudioSession.CategoryOptions = .allowBluetoothHFP
#else
private let bluetoothHfpOption: AVAudioSession.CategoryOptions = .allowBluetooth
#endif

private let captureSessionCategory: AVAudioSession.Category = .playAndRecord
private let captureSessionMode: AVAudioSession.Mode = .default
private let captureSessionOptions: AVAudioSession.CategoryOptions = [
  .duckOthers,
  .defaultToSpeaker,
  bluetoothHfpOption,
]

private func elapsedMilliseconds(since start: DispatchTime) -> Double {
  Double(DispatchTime.now().uptimeNanoseconds - start.uptimeNanoseconds) / 1_000_000
}

private func diagnosticPort(_ port: AVAudioSessionPortDescription) -> [String: Any] {
  var fields: [String: Any] = [
    "portType": port.portType.rawValue,
    "hasHardwareVoiceCallProcessing": port.hasHardwareVoiceCallProcessing,
    "isSpatialAudioEnabled": port.isSpatialAudioEnabled
  ]
  if let channels = port.channels {
    fields["channelCount"] = channels.count
  }
  return fields
}

public class XdtMobileRealtimeAudioModule: Module {
  private let capture = XdtAudioCapture()
  private var dictationEndPlayer: AVAudioPlayer?
  private var drainTimer: DispatchSourceTimer?
  private var recentChunks: [[String: Any]] = []
  private var captureId = ""
  private var sessionActivatedAt = 0.0
  private var sessionActivatedUptime: UInt64?
  private var engineStartedAt = 0.0
  private var isCapturing = false
  private var allowBackgroundCapture = false
  private var interruptionReason: UInt?
  private var awaitingResumedChunk = false
  private var interruptedVoiceCall = false
  private var voicePlaybackSampleRate = 24_000.0
  private var ownsAudioSession = false
  private var ownedVoiceProcessing = false
  private var ownedSessionMode: AVAudioSession.Mode?
  private var previousRecordingHaptics: Bool?
  private var targetSampleRate = 16_000.0
  private var interruptionObserver: NSObjectProtocol?
  private var routeChangeObserver: NSObjectProtocol?
  private var engineConfigObserver: NSObjectProtocol?
  private var interruptionTimeoutWorkItem: DispatchWorkItem?
  private let voiceInterruptionMaxSeconds: TimeInterval = 15
  private var recoveryState = XdtDictationRecoveryState()
  private let firstChunkWatchdogSeconds: TimeInterval = 2.5
  private var firstChunkWatchdogWorkItem: DispatchWorkItem?
  private var voiceCallRecoveryWorkItem: DispatchWorkItem?
  private var voiceCallRecoveryRound = 0
  private var voiceCallAwaitedRecoveryRound: Int?
  private var voiceCallRecovery = XdtVoiceCallRecoveryTrace()
  private var deactivateWorkItem: DispatchWorkItem?
  private let sessionKeepAliveSeconds: TimeInterval = 10
  private let sessionStateQueue = DispatchQueue(label: "com.xdtmaker.realtime-audio.session-state")

  public func definition() -> ModuleDefinition {
    Name("XdtMobileRealtimeAudio")

    Events(onAudioChunk, onAudioError, onPlaybackLevel, onPlaybackFinished, onCaptureRouteChange)

    Function("supportsRouteDiagnostics") { true }

    AsyncFunction("start") { (options: [String: Any]?) in
      return try self.sessionStateQueue.sync { () -> [String: Any] in
        let startupTiming = try self.startCaptureLocked(options: options)
        let session = AVAudioSession.sharedInstance()
        let route = session.currentRoute
        var input: [String: Any] = [
          "backend": "ios-native",
          "inputPortTypes": route.inputs.map { $0.portType.rawValue },
          "routeInputs": route.inputs.map(diagnosticPort),
          "routeOutputs": route.outputs.map(diagnosticPort),
          "inputSampleRate": session.sampleRate,
          "inputChannels": session.inputNumberOfChannels,
          "sessionCategory": session.category.rawValue,
          "sessionMode": session.mode.rawValue,
          "ioBufferDurationMs": session.ioBufferDuration * 1000,
          "sessionActivatedAt": self.sessionActivatedAt,
          "engineStartedAt": self.engineStartedAt,
          "voiceProcessingActive": self.capture.voiceProcessingActive,
          "captureRound": self.capture.captureRound
        ]
        if let availableInputs = session.availableInputs {
          input["availableInputPortTypes"] = availableInputs.map { $0.portType.rawValue }
        }
        if let startupTiming {
          input["setCategoryMs"] = startupTiming.setCategoryMs
          input["setActiveMs"] = startupTiming.setActiveMs
          input["captureStartMs"] = startupTiming.captureStartMs
          input.merge(startupTiming.activationDiagnostics) { current, _ in current }
        }
        return input
      }
    }

    AsyncFunction("stop") {
      self.stopCapture()
    }

    AsyncFunction("enqueuePlayback") { (itemId: String, base64Pcm16: String, sampleRate: Double, done: Bool) in
      return self.sessionStateQueue.sync { () -> Bool in
        self.enqueuePlaybackLocked(
          itemId,
          pcm16: Data(base64Encoded: base64Pcm16) ?? Data(),
          sampleRate: sampleRate,
          done: done
        )
      }
    }

    AsyncFunction("stopPlayback") { () -> [String: Any] in
      return self.sessionStateQueue.sync { () -> [String: Any] in
        return self.capture.stopPlayback() as? [String: Any] ?? ["playedMs": 0]
      }
    }

    AsyncFunction("setCaptureMuted") { (muted: Bool, requestedRound: Double?) in
      try self.sessionStateQueue.sync {
        let round: Int64?
        if let requestedRound {
          round = validCaptureRound(requestedRound)
        } else {
          round = self.capture.captureRound + (muted == self.capture.captureMuted ? 0 : 1)
        }
        guard let round, self.capture.updateCaptureMuted(muted, round: round) else {
          throw Exception(name: "ERR_CAPTURE_ROUND", description: "Microphone mute request is out of date.")
        }
      }
    }

    AsyncFunction("setAllowBackground") { (allow: Bool) in
      self.sessionStateQueue.sync {
        self.allowBackgroundCapture = self.ownedVoiceProcessing && allow
      }
    }

    AsyncFunction("playCue") { (kind: String) in
      self.sessionStateQueue.sync {
        guard self.isCapturing else { return }
        self.capture.playCueKind(kind)
      }
    }

    AsyncFunction("playDictationStartCue") { (captureId: String) -> Bool in
      self.sessionStateQueue.sync {
        guard self.isCapturing, !self.ownedVoiceProcessing, self.captureId == captureId else { return false }
        return self.capture.playDictationStartCue()
      }
    }

    AsyncFunction("playDictationEndCue") { (wav: Data) -> String in
      self.sessionStateQueue.sync {
        guard self.ownsAudioSession else { return "unowned" }
        guard !self.ownedVoiceProcessing, !self.isCapturing,
              self.sessionMatchesCaptureConfiguration(AVAudioSession.sharedInstance()),
              let player = try? AVAudioPlayer(data: wav) else { return "skipped" }
        self.dictationEndPlayer = player
        return player.play() ? "played" : "skipped"
      }
    }

    AsyncFunction("stopAndDrain") { (afterIndex: Int, stoppedAt: Double) in
      return try self.sessionStateQueue.sync { () -> [[String: Any]] in
        self.stopCaptureLocked(deactivateImmediately: false)
        defer { self.recentChunks.removeAll() }
        guard stoppedAt.isFinite else {
          throw Exception(name: "ERR_AUDIO_STOP_TIME", description: "Invalid microphone stop time.")
        }
        if self.capture.overflowed || (self.recentChunks.first?["chunkIndex"] as? Int ?? 0) > afterIndex + 1 {
          throw Exception(name: "ERR_AUDIO_OVERFLOW", description: "Realtime microphone delivery fell behind.")
        }
        return self.recentChunks.compactMap { chunk in
          guard let index = chunk["chunkIndex"] as? Int, index > afterIndex,
                let capturedAt = chunk["capturedAt"] as? Double,
                let sampleRate = chunk["sampleRate"] as? Double,
                let base64 = chunk["base64Pcm16"] as? String,
                var pcm = Data(base64Encoded: base64) else { return nil }
          let retainedFrames = min(Double(pcm.count / 2), max(0, ((stoppedAt - capturedAt) * sampleRate / 1000).rounded(.down)))
          let frames = Int(retainedFrames)
          guard frames > 0 else { return nil }
          pcm = pcm.prefix(frames * 2)
          var result = chunk
          result["base64Pcm16"] = pcm.base64EncodedString()
          result["durationMs"] = Double(frames) / sampleRate * 1000
          return result
        }
      }
    }

    AsyncFunction("prewarm") {
      self.prewarmAudioSession()
    }

    OnAppEntersBackground {
      self.sessionStateQueue.sync {
        guard !((self.isCapturing || self.interruptedVoiceCall) && self.allowBackgroundCapture) else { return }
        self.stopCaptureLocked(deactivateImmediately: true)
      }
    }

    OnDestroy {
      self.stopCapture(deactivateImmediately: true)
    }
  }

  private func prewarmAudioSession() {
    sessionStateQueue.sync {
      self.prewarmAudioSessionLocked()
    }
  }

  private func prewarmAudioSessionLocked() {
    cancelScheduledDeactivateLocked()
    if isCapturing {
      return
    }
    defer { scheduleDeactivateLocked() }
    let session = AVAudioSession.sharedInstance()
    if session.recordPermission == .denied {
      return
    }
    do {
      try activateAudioSessionLocked(session, voiceProcessing: false)
      installAudioSessionObservers()
    } catch {
    }
  }

  private func scheduleDeactivateLocked() {
    cancelScheduledDeactivateLocked()
    let workItem = DispatchWorkItem { [weak self] in
      guard let self else {
        return
      }
      self.deactivateWorkItem = nil
      if self.isCapturing || self.interruptedVoiceCall {
        return
      }
      self.deactivateOwnedSessionLocked()
      self.removeAudioSessionObservers()
    }
    deactivateWorkItem = workItem
    sessionStateQueue.asyncAfter(deadline: .now() + sessionKeepAliveSeconds, execute: workItem)
  }

  private func cancelScheduledDeactivateLocked() {
    deactivateWorkItem?.cancel()
    deactivateWorkItem = nil
  }

  private func cancelInterruptionTimeoutLocked() {
    interruptionTimeoutWorkItem?.cancel()
    interruptionTimeoutWorkItem = nil
  }

  private func isCarAudioRoute(_ session: AVAudioSession) -> Bool {
    session.currentRoute.inputs.contains { $0.portType == .carAudio }
      || session.currentRoute.outputs.contains { $0.portType == .carAudio }
  }

  private func stopDictationEndCueLocked() {
    dictationEndPlayer?.stop()
    dictationEndPlayer = nil
  }

  private func deactivateOwnedSessionLocked() {
    stopDictationEndCueLocked()
    guard ownsAudioSession else { return }
    let wasVoiceProcessing = ownedVoiceProcessing
    let previousMode = ownedSessionMode
    ownsAudioSession = false
    ownedVoiceProcessing = false
    ownedSessionMode = nil
    let session = AVAudioSession.sharedInstance()
    let previousHaptics = previousRecordingHaptics
    previousRecordingHaptics = nil
    defer {
      if let previousHaptics { try? session.setAllowHapticsAndSystemSoundsDuringRecording(previousHaptics) }
    }
    if wasVoiceProcessing {
      guard session.category == .playAndRecord, previousMode == nil || session.mode == previousMode else { return }
      try? session.setActive(false, options: .notifyOthersOnDeactivation)
      return
    }
    guard sessionMatchesCaptureConfiguration(session) else { return }
    try? session.setActive(false, options: .notifyOthersOnDeactivation)
  }

  private func sessionMatchesCaptureConfiguration(_ session: AVAudioSession) -> Bool {
    return session.category == captureSessionCategory
      && session.mode == captureSessionMode
      && session.categoryOptions.subtracting(.mixWithOthers) == captureSessionOptions
  }

  private func startCaptureLocked(options: [String: Any]?) throws
    -> (setCategoryMs: Double, setActiveMs: Double, captureStartMs: Double, activationDiagnostics: [String: Any])? {
    cancelScheduledDeactivateLocked()
    cancelInterruptionTimeoutLocked()
    if isCapturing {
      return nil
    }
    stopDictationEndCueLocked()
    cancelFirstChunkWatchdogLocked()
    interruptedVoiceCall = false
    interruptionReason = nil
    awaitingResumedChunk = false
    recoveryState.reset()
    voiceCallRecovery = XdtVoiceCallRecoveryTrace()

    if let sampleRate = numericOption(options, key: "sampleRate"), sampleRate > 0 {
      targetSampleRate = sampleRate
    }
    let voiceProcessing = (options?["voiceProcessing"] as? Bool) ?? false
    capture.resetCaptureMuted(
      voiceProcessing && (options?["captureMuted"] as? Bool ?? false),
      round: voiceProcessing ? numericOption(options, key: "captureRound").flatMap(validCaptureRound) ?? 0 : 0
    )
    capture.dictationStartCueEnabled = !voiceProcessing && (options?["enableStartCue"] as? Bool == true)
    let allowBackground = voiceProcessing && ((options?["allowBackground"] as? Bool) ?? false)
    let allowKeyboardBackground = (Bundle.main.object(forInfoDictionaryKey: "CindyVoiceKeyboardEnabled") as? Bool == true)
      && ((options?["allowKeyboardBackground"] as? Bool) ?? false)
    let playbackSampleRate = numericOption(options, key: "playbackSampleRate") ?? 24_000.0
    voicePlaybackSampleRate = playbackSampleRate
    captureId = options?["captureId"] as? String ?? ""
    recentChunks.removeAll()

    let session = AVAudioSession.sharedInstance()
    if session.recordPermission == .denied {
      scheduleDeactivateLocked()
      throw Exception(name: "ERR_MIC_PERMISSION_DENIED", description: "Microphone permission is required for realtime voice input.")
    }

    let sessionTiming: (setCategoryMs: Double, setActiveMs: Double, activationDiagnostics: [String: Any])
    do {
      sessionTiming = try activateAudioSessionLocked(
        session,
        voiceProcessing: voiceProcessing,
        allowCarRouteFallback: allowBackground,
        collectRouteDiagnostics: !voiceProcessing
      )
    } catch {
      scheduleDeactivateLocked()
      throw Exception(name: "ERR_AUDIO_SESSION", description: "Failed to configure audio session: \(error.localizedDescription)")
    }

    installAudioSessionObservers()

    capture.onPlaybackLevel = { [weak self] itemId, level, playedMs in
      self?.sendEvent(onPlaybackLevel, ["itemId": itemId, "level": level, "playedMs": playedMs])
    }
    capture.onPlaybackFinished = { [weak self] itemId, playedMs in
      self?.sendEvent(onPlaybackFinished, ["itemId": itemId, "playedMs": playedMs])
    }

    do {
      let carRouteFallback = isCarAudioRoute(session)
      let engineStart = DispatchTime.now()
      _ = try capture.start(
        withSampleRate: targetSampleRate,
        voiceProcessing: voiceProcessing,
        playbackSampleRate: playbackSampleRate,
        allowCarRouteFallback: carRouteFallback
      )
      let captureStartMs = elapsedMilliseconds(since: engineStart)
      engineStartedAt = Date().timeIntervalSince1970 * 1000
      isCapturing = true
      allowBackgroundCapture = allowBackground || allowKeyboardBackground
      if voiceProcessing { recoveryState.beginVoiceCallStartup(now: ProcessInfo.processInfo.systemUptime) }
      installEngineConfigurationObserver()
      startDrainTimerLocked()
      if !voiceProcessing {
        scheduleFirstChunkWatchdogLocked()
      }
      return (sessionTiming.setCategoryMs, sessionTiming.setActiveMs, captureStartMs, sessionTiming.activationDiagnostics)
    } catch {
      removeAudioSessionObservers()
      capture.stop()
      scheduleDeactivateLocked()
      throw Exception(name: "ERR_AUDIO_ENGINE_START", description: "Failed to start realtime audio engine: \(error.localizedDescription)")
    }
  }

  private func startDrainTimerLocked() {
    drainTimer?.cancel()
    let timer = DispatchSource.makeTimerSource(queue: sessionStateQueue)
    timer.schedule(deadline: .now(), repeating: .milliseconds(5), leeway: .milliseconds(1))
    timer.setEventHandler { [weak self] in
      guard let self else { return }
      self.collectChunksLocked(emit: true)
      self.finishInterruptedPlaybackLocked()
      if self.capture.overflowed {
        self.emitError("Realtime microphone delivery fell behind.")
        self.stopCaptureLocked(deactivateImmediately: true)
      }
    }
    drainTimer = timer
    timer.resume()
  }

  @discardableResult
  private func activateAudioSessionLocked(
    _ session: AVAudioSession,
    voiceProcessing: Bool,
    allowCarRouteFallback: Bool = false,
    forceReactivate: Bool = false,
    collectRouteDiagnostics: Bool = false
  ) throws -> (setCategoryMs: Double, setActiveMs: Double, activationDiagnostics: [String: Any]) {
    var setCategoryMs = 0.0
    var setActiveMs = 0.0
    var activationDiagnostics: [String: Any] = [:]
    func measure(_ elapsed: inout Double, operation: () throws -> Void) throws {
      let start = DispatchTime.now()
      defer { elapsed += elapsedMilliseconds(since: start) }
      try operation()
    }
    let matches: Bool
    if forceReactivate {
      matches = false
    } else if voiceProcessing {
      matches = ownsAudioSession && ownedVoiceProcessing
        && session.category == .playAndRecord
        && (ownedSessionMode == nil || session.mode == ownedSessionMode)
    } else {
      matches = ownsAudioSession && !ownedVoiceProcessing
        && sessionMatchesCaptureConfiguration(session)
    }
    if !matches {
      let previousHaptics = previousRecordingHaptics ?? session.allowHapticsAndSystemSoundsDuringRecording
      let activatedMode: AVAudioSession.Mode
      if voiceProcessing {
        let useCarFallback = allowCarRouteFallback || isCarAudioRoute(session)
        let voiceOptions: AVAudioSession.CategoryOptions = useCarFallback
          ? [bluetoothHfpOption, .defaultToSpeaker]
          : [bluetoothHfpOption, .allowBluetoothA2DP, .defaultToSpeaker]
        do {
          try measure(&setCategoryMs) {
            try session.setCategory(.playAndRecord, mode: .voiceChat, options: voiceOptions)
          }
          try? session.setPreferredIOBufferDuration(0.020)
          try? session.setAllowHapticsAndSystemSoundsDuringRecording(true)
          try measure(&setActiveMs) { try session.setActive(true) }
          activatedMode = .voiceChat
        } catch {
          guard useCarFallback else {
            try? session.setAllowHapticsAndSystemSoundsDuringRecording(previousHaptics)
            throw error
          }
          do {
            try measure(&setCategoryMs) {
              try session.setCategory(.playAndRecord, mode: .default, options: voiceOptions)
            }
            try? session.setPreferredIOBufferDuration(0.020)
            try? session.setAllowHapticsAndSystemSoundsDuringRecording(true)
            try measure(&setActiveMs) { try session.setActive(true) }
            activatedMode = .default
          } catch {
            try? session.setAllowHapticsAndSystemSoundsDuringRecording(previousHaptics)
            throw error
          }
        }
      } else {
        if collectRouteDiagnostics {
          let route = session.currentRoute
          activationDiagnostics["beforeCategoryInputs"] = route.inputs.map(diagnosticPort)
          activationDiagnostics["beforeCategoryOutputs"] = route.outputs.map(diagnosticPort)
        }
        try measure(&setCategoryMs) {
          try session.setCategory(captureSessionCategory, mode: captureSessionMode, options: captureSessionOptions)
        }
        try? session.setPreferredIOBufferDuration(0.010)
        try? session.setAllowHapticsAndSystemSoundsDuringRecording(true)
        if collectRouteDiagnostics {
          let route = session.currentRoute
          activationDiagnostics["beforeActivationInputs"] = route.inputs.map(diagnosticPort)
          activationDiagnostics["beforeActivationOutputs"] = route.outputs.map(diagnosticPort)
          activationDiagnostics["beforeActivationAvailableInputs"] = session.availableInputs?.map(diagnosticPort)
        }
        do {
          try measure(&setActiveMs) { try session.setActive(true) }
        } catch {
          try? session.setAllowHapticsAndSystemSoundsDuringRecording(previousHaptics)
          throw error
        }
        activatedMode = captureSessionMode
      }
      sessionActivatedUptime = DispatchTime.now().uptimeNanoseconds
      previousRecordingHaptics = previousHaptics
      ownsAudioSession = true
      ownedVoiceProcessing = voiceProcessing
      ownedSessionMode = activatedMode
    } else if !voiceProcessing {
      try measure(&setActiveMs) { try session.setActive(true) }
      sessionActivatedUptime = DispatchTime.now().uptimeNanoseconds
    }
    sessionActivatedAt = Date().timeIntervalSince1970 * 1000
    return (setCategoryMs, setActiveMs, activationDiagnostics)
  }

  private func collectChunksLocked(emit: Bool) {
    for raw in capture.drain() {
      var chunk = raw as! [String: Any]
      let rawIndex = (chunk["chunkIndex"] as? Int) ?? 0
      let effectiveIndex = recoveryState.chunkIndexBase + rawIndex
      chunk["chunkIndex"] = effectiveIndex
      if emit && recoveryState.highestChunkIndex < 0 && capture.dictationStartCueEnabled {
        chunk["startCueInputPortTypes"] = AVAudioSession.sharedInstance().currentRoute.inputs.map { $0.portType.rawValue }
      }
      if recoveryState.recordDeliveredChunk(effectiveIndex: effectiveIndex) {
        cancelFirstChunkWatchdogLocked()
      }
      chunk["captureId"] = captureId
      recentChunks.append(chunk)
      if recentChunks.count > 128 { recentChunks.removeFirst() }
      if emit {
        if awaitingResumedChunk {
          chunk["resumedAfterInterruption"] = true
          chunk["interruptionReason"] = interruptionReason
          awaitingResumedChunk = false
          interruptionReason = nil
        }
        if let trace = voiceCallRecovery.takeForDeliveredChunk() { chunk["captureRecovery"] = trace }
        let payload = chunk
        DispatchQueue.main.async { [weak self] in self?.sendEvent(onAudioChunk, payload) }
      }
    }
  }

  private func stopCapture(deactivateImmediately: Bool = false) {
    sessionStateQueue.sync {
      self.stopCaptureLocked(deactivateImmediately: deactivateImmediately)
    }
  }

  private func stopCaptureLocked(deactivateImmediately: Bool) {
    cancelInterruptionTimeoutLocked()
    cancelFirstChunkWatchdogLocked()
    cancelVoiceCallRecoveryLocked()
    if deactivateImmediately { removeAudioSessionObservers() }
    drainTimer?.cancel()
    drainTimer = nil
    capture.stop()
    collectChunksLocked(emit: false)
    isCapturing = false
    interruptedVoiceCall = false
    interruptionReason = nil
    awaitingResumedChunk = false
    recoveryState.reset()
    allowBackgroundCapture = false
    if deactivateImmediately || ownedVoiceProcessing {
      cancelScheduledDeactivateLocked()
      deactivateOwnedSessionLocked()
      removeAudioSessionObservers()
    } else {
      scheduleDeactivateLocked()
    }
  }

  private func emitError(_ message: String, interruptionOutcome: String? = nil, playbackFailed: Bool = false) {
    var fields: [String: Any] = ["message": message, "captureId": captureId]
    if playbackFailed || (ownedVoiceProcessing && capture.hasUnfinishedPlayback) {
      fields["playbackFailed"] = true
    }
    if let trace = voiceCallRecovery.fields { fields["captureRecovery"] = trace }
    if let interruptionOutcome {
      fields["interruptionOutcome"] = interruptionOutcome
      fields["interruptionReason"] = interruptionReason
    }
    let payload = fields
    DispatchQueue.main.async { [weak self] in
      self?.sendEvent(onAudioError, payload)
    }
  }

  private func installAudioSessionObservers() {
    removeAudioSessionObservers()
    let center = NotificationCenter.default
    let session = AVAudioSession.sharedInstance()
    interruptionObserver = center.addObserver(
      forName: AVAudioSession.interruptionNotification,
      object: session,
      queue: .main
    ) { [weak self] notification in
      self?.handleAudioSessionInterruption(notification)
    }
    routeChangeObserver = center.addObserver(
      forName: AVAudioSession.routeChangeNotification,
      object: session,
      queue: .main
    ) { [weak self] notification in
      self?.handleAudioRouteChange(notification)
    }
  }

  private func installEngineConfigurationObserver() {
    let center = NotificationCenter.default
    if let observer = engineConfigObserver {
      center.removeObserver(observer)
      engineConfigObserver = nil
    }
    let observedEngine = capture.engine
    engineConfigObserver = center.addObserver(
      forName: .AVAudioEngineConfigurationChange,
      object: observedEngine,
      queue: .main
    ) { [weak self, weak observedEngine] _ in
      guard let observedEngine else { return }
      self?.handleEngineConfigurationChange(for: observedEngine)
    }
    if ownedVoiceProcessing { handleEngineConfigurationChange(for: observedEngine) }
  }

  private func removeAudioSessionObservers() {
    let center = NotificationCenter.default
    if let observer = interruptionObserver {
      center.removeObserver(observer)
      interruptionObserver = nil
    }
    if let observer = routeChangeObserver {
      center.removeObserver(observer)
      routeChangeObserver = nil
    }
    if let observer = engineConfigObserver {
      center.removeObserver(observer)
      engineConfigObserver = nil
    }
  }

  private func handleAudioSessionInterruption(_ notification: Notification) {
    let rawType = unsignedIntegerValue(notification.userInfo?[AVAudioSessionInterruptionTypeKey])
    let rawReason = unsignedIntegerValue(notification.userInfo?[AVAudioSessionInterruptionReasonKey])
    let rawOptions = unsignedIntegerValue(notification.userInfo?[AVAudioSessionInterruptionOptionKey])
    if rawType == AVAudioSession.InterruptionType.began.rawValue {
      sessionStateQueue.async { [weak self] in
        guard let self else { return }
        if self.ownedVoiceProcessing && (self.isCapturing || self.interruptedVoiceCall) {
          if rawReason == AVAudioSession.InterruptionReason.appWasSuspended.rawValue {
            return
          }
          self.interruptionReason = rawReason
          if self.isCapturing {
            self.cancelVoiceCallRecoveryLocked()
            self.drainTimer?.cancel()
            self.drainTimer = nil
            self.capture.tearDownEngine()
            self.collectChunksLocked(emit: false)
            self.isCapturing = false
            self.interruptedVoiceCall = true
          }
          self.cancelInterruptionTimeoutLocked()
          let timeout = DispatchWorkItem { [weak self] in
            guard let self, self.interruptedVoiceCall else { return }
            self.interruptedVoiceCall = false
            self.interruptionTimeoutWorkItem = nil
            self.emitError("Realtime voice input was interrupted by the system.", interruptionOutcome: "timed_out")
            self.stopCaptureLocked(deactivateImmediately: true)
          }
          self.interruptionTimeoutWorkItem = timeout
          self.sessionStateQueue.asyncAfter(
            deadline: .now() + self.voiceInterruptionMaxSeconds,
            execute: timeout
          )
          return
        }
        if self.isCapturing { self.emitError("Realtime voice input was interrupted by the system.") }
        self.stopCaptureLocked(deactivateImmediately: true)
      }
      return
    }
    if rawType == AVAudioSession.InterruptionType.ended.rawValue {
      let shouldResume = rawOptions.map {
        AVAudioSession.InterruptionOptions(rawValue: $0).contains(.shouldResume)
      } ?? false
      sessionStateQueue.async { [weak self] in
        guard let self, self.interruptedVoiceCall else { return }
        self.interruptedVoiceCall = false
        self.cancelInterruptionTimeoutLocked()
        guard shouldResume else {
          self.emitError("Realtime voice input was interrupted by the system.", interruptionOutcome: "resume_denied")
          self.stopCaptureLocked(deactivateImmediately: true)
          return
        }
        self.resumeInterruptedVoiceCallLocked()
      }
    }
  }

  private func resumeInterruptedVoiceCallLocked() {
    let session = AVAudioSession.sharedInstance()
    recoveryState.advanceBaseForNextEngine(resetFirstChunkBudget: false)
    do {
      try activateAudioSessionLocked(
        session,
        voiceProcessing: true,
        allowCarRouteFallback: allowBackgroundCapture,
        forceReactivate: true
      )
      _ = try capture.start(
        withSampleRate: targetSampleRate,
        voiceProcessing: true,
        playbackSampleRate: voicePlaybackSampleRate,
        allowCarRouteFallback: isCarAudioRoute(session)
      )
      awaitingResumedChunk = true
      engineStartedAt = Date().timeIntervalSince1970 * 1000
      isCapturing = true
      let now = ProcessInfo.processInfo.systemUptime
      recoveryState.beginVoiceCallStartup(now: now)
      if capture.hasUnfinishedPlayback {
        voiceCallRecoveryRound += 1
        voiceCallEngineRecoveredLocked(now: now)
        scheduleVoiceCallRecoveryCheckLocked(
          reason: XdtDictationRecoveryState.noAudioFramesReason,
          after: recoveryState.voiceCallRecoverySeconds,
          replace: true
        )
      }
      installEngineConfigurationObserver()
      startDrainTimerLocked()
    } catch {
      emitError("Failed to resume realtime voice input after interruption: \(error.localizedDescription)", interruptionOutcome: "resume_failed")
      stopCaptureLocked(deactivateImmediately: true)
    }
  }

  private func cancelFirstChunkWatchdogLocked() {
    firstChunkWatchdogWorkItem?.cancel()
    firstChunkWatchdogWorkItem = nil
  }

  private func scheduleFirstChunkWatchdogLocked() {
    cancelFirstChunkWatchdogLocked()
    let workItem = DispatchWorkItem { [weak self] in
      guard let self else { return }
      self.firstChunkWatchdogWorkItem = nil
      switch self.recoveryState.handleFirstChunkWatchdog(
        isCapturing: self.isCapturing,
        ownedVoiceProcessing: self.ownedVoiceProcessing
      ) {
      case .ignore:
        return
      case .recover(let reason, let forceReactivate, let countAgainstConfigLimit):
        self.recoverDictationCaptureLocked(
          reason: reason,
          forceReactivate: forceReactivate,
          countAgainstConfigLimit: countAgainstConfigLimit
        )
      case .fail(let reason):
        self.emitError(reason)
        self.stopCaptureLocked(deactivateImmediately: true)
      }
    }
    firstChunkWatchdogWorkItem = workItem
    sessionStateQueue.asyncAfter(deadline: .now() + firstChunkWatchdogSeconds, execute: workItem)
  }

  private func recoverDictationCaptureLocked(
    reason: String,
    forceReactivate: Bool,
    countAgainstConfigLimit: Bool
  ) {
    switch recoveryState.beginDictationRecovery(
      isCapturing: isCapturing,
      ownedVoiceProcessing: ownedVoiceProcessing,
      reason: reason,
      countAgainstConfigLimit: countAgainstConfigLimit
    ) {
    case .ignore:
      return
    case .fail(let failReason):
      emitError(failReason)
      stopCaptureLocked(deactivateImmediately: true)
      return
    case .proceed:
      break
    }
    cancelFirstChunkWatchdogLocked()
    drainTimer?.cancel()
    drainTimer = nil
    capture.stop()
    collectChunksLocked(emit: true)
    recoveryState.advanceBaseForNextEngine(resetFirstChunkBudget: countAgainstConfigLimit)
    let session = AVAudioSession.sharedInstance()
    do {
      if forceReactivate {
        try activateAudioSessionLocked(session, voiceProcessing: false, forceReactivate: true)
      }
      _ = try capture.start(
        withSampleRate: targetSampleRate,
        voiceProcessing: false,
        playbackSampleRate: voicePlaybackSampleRate,
        allowCarRouteFallback: isCarAudioRoute(session)
      )
      engineStartedAt = Date().timeIntervalSince1970 * 1000
      installEngineConfigurationObserver()
      startDrainTimerLocked()
      scheduleFirstChunkWatchdogLocked()
    } catch {
      emitError(reason)
      stopCaptureLocked(deactivateImmediately: true)
    }
  }

  private func enqueuePlaybackLocked(_ itemId: String, pcm16: Data, sampleRate: Double, done: Bool) -> Bool {
    if interruptedVoiceCall {
      capture.recordDroppedPlaybackItemId(itemId, done: done)
      return true
    }
    guard isCapturing else { return false }
    var result = capture.enqueuePlaybackItemId(itemId, pcm16: pcm16, sampleRate: sampleRate, done: done)
    if result == .engineStopped || result == .interrupted {
      handleStoppedEngineLocked(capture.engine, trigger: .playback)
      guard isCapturing else { return false }
      if result == .interrupted { return true }
      result = capture.enqueuePlaybackItemId(itemId, pcm16: pcm16, sampleRate: sampleRate, done: done)
    }
    switch result {
    case .queued:
      return true
    case .engineStopped, .interrupted:
      voiceCallRecoveryRound += 1
      voiceCallAwaitedRecoveryRound = nil
      if done { capture.recordDroppedPlaybackItemId(itemId, done: true) }
      handleEngineConfigurationChange(for: capture.engine)
      return true
    default:
      emitError("Realtime audio playback failed.", playbackFailed: true)
      stopCaptureLocked(deactivateImmediately: true)
      return false
    }
  }

  private func recoverVoiceCallCaptureLocked(reason: String, trigger: XdtVoiceCallRecoveryTrace.Trigger) {
    let now = ProcessInfo.processInfo.systemUptime
    let startedRecoveryWindow = recoveryState.voiceCallRecoveryDeadline == nil
    voiceCallRecovery.trigger = trigger
    switch recoveryState.beginVoiceCallRecovery(
      isCapturing: isCapturing,
      ownedVoiceProcessing: ownedVoiceProcessing,
      reason: reason,
      now: now
    ) {
    case .ignore:
      return
    case .fail(let failReason):
      let reachedLimit = recoveryState.voiceCallRestarts >= recoveryState.maxVoiceCallRestarts
      failVoiceCallRecoveryLocked(failReason, reachedLimit ? .restartLimit : .deadline)
      return
    case .proceed:
      break
    }
    voiceCallRecoveryRound += 1
    voiceCallAwaitedRecoveryRound = nil
    scheduleVoiceCallRecoveryCheckLocked(
      reason: reason,
      after: recoveryState.voiceCallRecoverySeconds,
      replace: startedRecoveryWindow
    )
    collectChunksLocked(emit: true)
    voiceCallRecovery.restarted(at: now)
    do {
      try capture.restartAfterConfigurationChange()
      if voiceCallCanContinueLocked() {
        voiceCallEngineRecoveredLocked()
        return
      }
      voiceCallRecovery.rebuildReason = .voiceProcessingOff
    } catch {
      voiceCallRecovery.rebuildReason = .restartFailed
      voiceCallRecovery.errorCode = (error as NSError).code
    }
    rebuildVoiceCallCaptureLocked(reason: reason)
  }

  private func rebuildVoiceCallCaptureLocked(reason: String) {
    guard recoveryState.beginVoiceCallRebuild() else {
      failVoiceCallRecoveryLocked(reason, .rebuildLimit)
      return
    }
    voiceCallRecovery.rebuilds += 1
    drainTimer?.cancel()
    drainTimer = nil
    capture.tearDownEngine()
    collectChunksLocked(emit: false)
    recoveryState.advanceBaseForNextEngine(resetFirstChunkBudget: false)
    let session = AVAudioSession.sharedInstance()
    do {
      try activateAudioSessionLocked(
        session,
        voiceProcessing: true,
        allowCarRouteFallback: allowBackgroundCapture,
        forceReactivate: true
      )
      let carRouteFallback = isCarAudioRoute(session)
      _ = try capture.start(
        withSampleRate: targetSampleRate,
        voiceProcessing: true,
        playbackSampleRate: voicePlaybackSampleRate,
        allowCarRouteFallback: carRouteFallback
      )
      guard voiceCallCanContinueLocked(allowCarRouteFallback: carRouteFallback) else {
        failVoiceCallRecoveryLocked(reason, .voiceProcessingOff)
        return
      }
      voiceCallEngineRecoveredLocked()
      installEngineConfigurationObserver()
      startDrainTimerLocked()
    } catch {
      voiceCallRecovery.errorCode = (error as NSError).code
      failVoiceCallRecoveryLocked(reason, .rebuildFailed)
    }
  }

  private func voiceCallEngineRecoveredLocked(now: TimeInterval = ProcessInfo.processInfo.systemUptime) {
    engineStartedAt = Date().timeIntervalSince1970 * 1000
    recoveryState.recordVoiceCallEngineStart(now: now)
    voiceCallAwaitedRecoveryRound = voiceCallRecoveryRound
  }

  private func finishInterruptedPlaybackLocked() {
    guard voiceCallAwaitedRecoveryRound == voiceCallRecoveryRound,
          capture.engine.isRunning,
          capture.receivedFrames else { return }
    voiceCallAwaitedRecoveryRound = nil
    capture.finishInterruptedPlayback()
  }

  private func voiceCallCanContinueLocked(allowCarRouteFallback: Bool? = nil) -> Bool {
    recoveryState.canContinueVoiceCallRecovery(
      isCapturing: isCapturing,
      ownedVoiceProcessing: ownedVoiceProcessing,
      voiceProcessingActive: capture.voiceProcessingActive,
      allowCarRouteFallback: allowCarRouteFallback ?? isCarAudioRoute(AVAudioSession.sharedInstance())
    )
  }

  private func failVoiceCallRecoveryLocked(_ reason: String, _ failure: XdtVoiceCallRecoveryTrace.Failure) {
    voiceCallRecovery.failure = failure
    emitError(reason)
    stopCaptureLocked(deactivateImmediately: true)
  }

  private func scheduleVoiceCallRecoveryCheckLocked(reason: String, after delay: TimeInterval, replace: Bool = false) {
    if replace {
      voiceCallRecoveryWorkItem?.cancel()
      voiceCallRecoveryWorkItem = nil
    }
    guard voiceCallRecoveryWorkItem == nil else { return }
    let workItem = DispatchWorkItem { [weak self] in
      guard let self else { return }
      self.voiceCallRecoveryWorkItem = nil
      guard self.isCapturing, self.ownedVoiceProcessing else { return }
      let isRunning = self.capture.engine.isRunning
      if isRunning && self.capture.receivedFrames {
        self.collectChunksLocked(emit: true)
        self.finishInterruptedPlaybackLocked()
        self.cancelVoiceCallRecoveryLocked()
      } else if isRunning, let wait = self.recoveryState.remainingFirstFrameWait(now: ProcessInfo.processInfo.systemUptime) {
        self.scheduleVoiceCallRecoveryCheckLocked(reason: reason, after: wait)
      } else {
        self.failVoiceCallRecoveryLocked(reason, .deadline)
      }
    }
    voiceCallRecoveryWorkItem = workItem
    sessionStateQueue.asyncAfter(deadline: .now() + delay, execute: workItem)
  }

  private func cancelVoiceCallRecoveryLocked() {
    voiceCallRecoveryWorkItem?.cancel()
    voiceCallRecoveryWorkItem = nil
    voiceCallRecoveryRound += 1
    voiceCallAwaitedRecoveryRound = nil
    voiceCallRecovery = XdtVoiceCallRecoveryTrace()
    recoveryState.endVoiceCallRecovery()
  }

  private func handleEngineConfigurationChange(for engine: AVAudioEngine) {
    sessionStateQueue.async { [weak self, weak engine] in
      guard let self, let engine else { return }
      self.handleStoppedEngineLocked(engine, trigger: .engine)
    }
  }

  private func handleStoppedEngineLocked(_ engine: AVAudioEngine, trigger: XdtVoiceCallRecoveryTrace.Trigger) {
    switch recoveryState.handleEngineConfigurationChange(
      isCapturing: isCapturing,
      ownedVoiceProcessing: ownedVoiceProcessing,
      matchesCurrentEngine: capture.engine === engine,
      engineIsRunning: capture.engine.isRunning,
      now: ProcessInfo.processInfo.systemUptime
    ) {
    case .ignore:
      return
    case .failVoiceCall(let reason):
      emitError(reason)
      stopCaptureLocked(deactivateImmediately: true)
    case .recoverDictation(let reason):
      recoverDictationCaptureLocked(
        reason: reason,
        forceReactivate: false,
        countAgainstConfigLimit: true
      )
    case .recoverVoiceCall(let reason):
      recoverVoiceCallCaptureLocked(reason: reason, trigger: trigger)
    }
  }

  private func handleAudioRouteChange(_ notification: Notification) {
    let rawReason = unsignedIntegerValue(notification.userInfo?[AVAudioSessionRouteChangeReasonKey])
    let previousRoute = notification.userInfo?[AVAudioSessionRouteChangePreviousRouteKey] as? AVAudioSessionRouteDescription
    let currentRoute = AVAudioSession.sharedInstance().currentRoute
    let changedAt = DispatchTime.now().uptimeNanoseconds
    var fields: [String: Any] = [
      "routeInputPortTypes": currentRoute.inputs.map { $0.portType.rawValue },
      "routeOutputPortTypes": currentRoute.outputs.map { $0.portType.rawValue }
    ]
    fields["reason"] = rawReason
    fields["previousInputPortTypes"] = previousRoute?.inputs.map { $0.portType.rawValue }
    fields["previousOutputPortTypes"] = previousRoute?.outputs.map { $0.portType.rawValue }
    let routeFields = fields
    if rawReason == AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue {
      sessionStateQueue.async { [weak self] in
        guard let self else { return }
        self.emitCaptureRouteChangeLocked(routeFields, changedAt: changedAt)
        if self.isCapturing || self.interruptedVoiceCall {
          self.emitError("Realtime voice input microphone route became unavailable.")
        }
        self.stopCaptureLocked(deactivateImmediately: true)
      }
      return
    }
    sessionStateQueue.async { [weak self] in
      guard let self else { return }
      self.emitCaptureRouteChangeLocked(routeFields, changedAt: changedAt)
      guard self.recoveryState.shouldRecoverOnRouteChange(
        isCapturing: self.isCapturing,
        ownedVoiceProcessing: self.ownedVoiceProcessing,
        engineIsRunning: self.capture.engine.isRunning
      ) else { return }
      self.recoverDictationCaptureLocked(
        reason: XdtDictationRecoveryState.routeConfigChangedReason,
        forceReactivate: false,
        countAgainstConfigLimit: true
      )
    }
  }

  private func emitCaptureRouteChangeLocked(_ routeFields: [String: Any], changedAt: UInt64) {
    guard isCapturing, !ownedVoiceProcessing else { return }
    var fields = routeFields
    fields["captureId"] = captureId
    if let sessionActivatedUptime {
      fields["afterSessionActivationMs"] = Double(max(changedAt, sessionActivatedUptime) - sessionActivatedUptime) / 1_000_000
    }
    sendEvent(onCaptureRouteChange, fields)
  }
}

private func numericOption(_ options: [String: Any]?, key: String) -> Double? {
  if let value = options?[key] as? Double {
    return value
  }
  if let value = options?[key] as? Int {
    return Double(value)
  }
  if let value = options?[key] as? NSNumber {
    return value.doubleValue
  }
  return nil
}

private func validCaptureRound(_ value: Double) -> Int64? {
  guard value >= 0, value <= 9_007_199_254_740_991, value.rounded(.down) == value else { return nil }
  return Int64(value)
}

private func unsignedIntegerValue(_ value: Any?) -> UInt? {
  if let value = value as? UInt {
    return value
  }
  if let value = value as? Int {
    return UInt(value)
  }
  if let value = value as? NSNumber {
    return value.uintValue
  }
  return nil
}
