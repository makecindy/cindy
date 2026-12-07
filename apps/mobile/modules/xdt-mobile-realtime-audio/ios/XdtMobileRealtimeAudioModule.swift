import AVFoundation
import ExpoModulesCore

private let onAudioChunk = "onAudioChunk"
private let onAudioError = "onAudioError"
private let onPlaybackLevel = "onPlaybackLevel"
private let onPlaybackFinished = "onPlaybackFinished"

#if compiler(>=6.2)
private let bluetoothHfpOption: AVAudioSession.CategoryOptions = .allowBluetoothHFP
#else
private let bluetoothHfpOption: AVAudioSession.CategoryOptions = .allowBluetooth
#endif

// Use .default (not .measurement) so iOS keeps its speech high-pass filter and
// input dynamics/gain processing enabled; .measurement disables them, leaving
// recordings ~20-25 dB quieter and dominated by sub-100 Hz handling rumble, and
// .duckOthers is only documented valid with .default.
private let captureSessionCategory: AVAudioSession.Category = .playAndRecord
private let captureSessionMode: AVAudioSession.Mode = .default
private let captureSessionOptions: AVAudioSession.CategoryOptions = [
  .duckOthers,
  .defaultToSpeaker,
  bluetoothHfpOption,
]

public class XdtMobileRealtimeAudioModule: Module {
  private let capture = XdtAudioCapture()
  private var drainTimer: DispatchSourceTimer?
  private var recentChunks: [[String: Any]] = []
  private var captureId = ""
  private var sessionActivatedAt = 0.0
  private var engineStartedAt = 0.0
  private var isCapturing = false
  private var allowBackgroundCapture = false
  private var interruptionReason: UInt?
  private var awaitingResumedChunk = false
  private var interruptedVoiceCall = false
  private var voiceCaptureMutedBeforeInterruption = false
  private var voicePlaybackSampleRate = 24_000.0
  private var chunkIndexBase = 0
  private var highestChunkIndex = -1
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
  // Deferred AVAudioSession deactivation (keep-alive). Activating the session in
  // .playAndRecord/.default mode costs ~100-150ms of mic warm-up; consecutive
  // dictations are common, so after a stop we keep the session active for a short
  // window instead of deactivating immediately. The next start()/prewarm() then
  // skips most of the warm-up. The window is short on purpose: while the session
  // stays active with .duckOthers, other apps' audio remains ducked.
  private var deactivateWorkItem: DispatchWorkItem?
  private let sessionKeepAliveSeconds: TimeInterval = 10
  // Serializes every session-state mutation (start / stop / prewarm bodies AND
  // the deferred deactivate work item). Expo AsyncFunction bodies run on the
  // module's background queue while the keep-alive timer would otherwise fire
  // on another queue; DispatchWorkItem.cancel() cannot abort a block that has
  // already started, so an unserialized timer firing exactly at the keep-alive
  // boundary could observe a stale isCapturing == false and deactivate the
  // session right after a concurrent start re-activated it — silently killing
  // the new capture. With every mutation on this one queue that interleaving
  // cannot happen.
  private let sessionStateQueue = DispatchQueue(label: "com.xdtmaker.realtime-audio.session-state")

  public func definition() -> ModuleDefinition {
    Name("XdtMobileRealtimeAudio")

    Events(onAudioChunk, onAudioError, onPlaybackLevel, onPlaybackFinished)

    AsyncFunction("start") { (options: [String: Any]?) in
      return try self.sessionStateQueue.sync { () -> [String: Any] in
        try self.startCaptureLocked(options: options)
        let session = AVAudioSession.sharedInstance()
        // Port types only: names and UIDs can contain personal information.
        return [
          "backend": "ios-native",
          "inputPortTypes": session.currentRoute.inputs.map { $0.portType.rawValue },
          "inputSampleRate": session.sampleRate,
          "inputChannels": session.inputNumberOfChannels,
          "sessionCategory": session.category.rawValue,
          "sessionMode": session.mode.rawValue,
          "ioBufferDurationMs": session.ioBufferDuration * 1000,
          "sessionActivatedAt": self.sessionActivatedAt,
          "engineStartedAt": self.engineStartedAt,
          "voiceProcessingActive": self.capture.voiceProcessingActive
        ]
      }
    }

    AsyncFunction("stop") {
      self.stopCapture()
    }

    // Additive full-duplex voice-call playback methods (probed by JS for old binaries).
    AsyncFunction("enqueuePlayback") { (itemId: String, base64Pcm16: String, sampleRate: Double, done: Bool) in
      return self.sessionStateQueue.sync { () -> Bool in
        guard self.isCapturing else { return false }
        let pcmData = Data(base64Encoded: base64Pcm16) ?? Data()
        return self.capture.enqueuePlaybackItemId(itemId, pcm16: pcmData, sampleRate: sampleRate, done: done)
      }
    }

    AsyncFunction("stopPlayback") { () -> [String: Any] in
      return self.sessionStateQueue.sync { () -> [String: Any] in
        return self.capture.stopPlayback() as? [String: Any] ?? ["playedMs": 0]
      }
    }

    AsyncFunction("setCaptureMuted") { (muted: Bool) in
      self.sessionStateQueue.sync {
        self.voiceCaptureMutedBeforeInterruption = muted
        self.capture.captureMuted = muted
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

    // Additive: old installed binaries still use stop(). Only audio not already
    // delivered to JS is returned; trim to the user's stop time, not bridge arrival.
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

    // Best-effort audio-session warm-up, called on touch-down of the mic button
    // (before the tap that actually starts recording). Configuring + activating
    // the session here means the ~100-150ms warm-up happens while the finger is
    // still down, so capture is live almost immediately on start(). Never throws:
    // a real failure will surface from start() itself.
    AsyncFunction("prewarm") {
      self.prewarmAudioSession()
    }

    // Voice input and phone-origin calls are foreground-only. Stop both live capture
    // and a speculative prewarm immediately when the app reaches the background unless
    // an active CarPlay voice-processing call explicitly opted into background capture.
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

  // Must run on sessionStateQueue.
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
      // Best-effort only; start() reports configuration failures.
    }
  }

  // Must run on sessionStateQueue.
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

  // AVAudioSession is shared with remote desktop PiP and other playback. A
  // background notification is not ownership: never release a session we did
  // not activate, or one whose configuration has since been taken over.
  private func deactivateOwnedSessionLocked() {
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
    // iOS may add mixWithOthers implicitly when duckOthers is requested.
    guard sessionMatchesCaptureConfiguration(session) else { return }
    try? session.setActive(false, options: .notifyOthersOnDeactivation)
  }

  private func sessionMatchesCaptureConfiguration(_ session: AVAudioSession) -> Bool {
    return session.category == captureSessionCategory
      && session.mode == captureSessionMode
      && session.categoryOptions.subtracting(.mixWithOthers) == captureSessionOptions
  }

  // Must run on sessionStateQueue.
  private func startCaptureLocked(options: [String: Any]?) throws {
    cancelScheduledDeactivateLocked()
    cancelInterruptionTimeoutLocked()
    if isCapturing {
      return
    }
    interruptedVoiceCall = false
    interruptionReason = nil
    awaitingResumedChunk = false
    voiceCaptureMutedBeforeInterruption = false
    chunkIndexBase = 0
    highestChunkIndex = -1

    if let sampleRate = numericOption(options, key: "sampleRate"), sampleRate > 0 {
      targetSampleRate = sampleRate
    }
    let voiceProcessing = (options?["voiceProcessing"] as? Bool) ?? false
    let allowBackground = voiceProcessing && ((options?["allowBackground"] as? Bool) ?? false)
    let playbackSampleRate = numericOption(options, key: "playbackSampleRate") ?? 24_000.0
    voicePlaybackSampleRate = playbackSampleRate
    captureId = options?["captureId"] as? String ?? ""
    recentChunks.removeAll()

    let session = AVAudioSession.sharedInstance()
    if session.recordPermission == .denied {
      scheduleDeactivateLocked()
      throw Exception(name: "ERR_MIC_PERMISSION_DENIED", description: "Microphone permission is required for realtime voice input.")
    }

    do {
      try activateAudioSessionLocked(
        session,
        voiceProcessing: voiceProcessing,
        allowCarRouteFallback: allowBackground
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
      _ = try capture.start(
        withSampleRate: targetSampleRate,
        voiceProcessing: voiceProcessing,
        playbackSampleRate: playbackSampleRate,
        allowCarRouteFallback: isCarAudioRoute(session)
      )
      engineStartedAt = Date().timeIntervalSince1970 * 1000
      isCapturing = true
      allowBackgroundCapture = allowBackground
      installEngineConfigurationObserver()
      startDrainTimerLocked()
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
      if self.capture.overflowed {
        self.emitError("Realtime microphone delivery fell behind.")
        self.stopCaptureLocked(deactivateImmediately: true)
      }
    }
    drainTimer = timer
    timer.resume()
  }

  private func activateAudioSessionLocked(
    _ session: AVAudioSession,
    voiceProcessing: Bool,
    allowCarRouteFallback: Bool = false,
    forceReactivate: Bool = false
  ) throws {
    // Reuse only our live, unchanged session. Interruptions and route loss clear
    // ownership; another playback feature's configuration never counts as warm.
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
      // A playback takeover can be followed by another recording before the
      // keep-alive cleanup. Preserve the first snapshot across that reacquisition.
      let previousHaptics = previousRecordingHaptics ?? session.allowHapticsAndSystemSoundsDuringRecording
      let activatedMode: AVAudioSession.Mode
      if voiceProcessing {
        let useCarFallback = allowCarRouteFallback || isCarAudioRoute(session)
        let voiceOptions: AVAudioSession.CategoryOptions = useCarFallback
          ? [bluetoothHfpOption, .defaultToSpeaker]
          : [bluetoothHfpOption, .allowBluetoothA2DP, .defaultToSpeaker]
        do {
          try session.setCategory(.playAndRecord, mode: .voiceChat, options: voiceOptions)
          try? session.setPreferredIOBufferDuration(0.020)
          try? session.setAllowHapticsAndSystemSoundsDuringRecording(true)
          try session.setActive(true)
          activatedMode = .voiceChat
        } catch {
          guard useCarFallback else {
            try? session.setAllowHapticsAndSystemSoundsDuringRecording(previousHaptics)
            throw error
          }
          // CarPlay / CarAudio routes can reject .voiceChat during session activation;
          // fall back to standard full-duplex .default mode only on CarAudio routes.
          do {
            try session.setCategory(.playAndRecord, mode: .default, options: voiceOptions)
            try? session.setPreferredIOBufferDuration(0.020)
            try? session.setAllowHapticsAndSystemSoundsDuringRecording(true)
            try session.setActive(true)
            activatedMode = .default
          } catch {
            try? session.setAllowHapticsAndSystemSoundsDuringRecording(previousHaptics)
            throw error
          }
        }
      } else {
        try session.setCategory(captureSessionCategory, mode: captureSessionMode, options: captureSessionOptions)
        // A preference, not a promise: report the actual period after activation.
        try? session.setPreferredIOBufferDuration(0.010)
        try? session.setAllowHapticsAndSystemSoundsDuringRecording(true)
        do {
          try session.setActive(true)
        } catch {
          try? session.setAllowHapticsAndSystemSoundsDuringRecording(previousHaptics)
          throw error
        }
        activatedMode = captureSessionMode
      }
      previousRecordingHaptics = previousHaptics
      ownsAudioSession = true
      ownedVoiceProcessing = voiceProcessing
      ownedSessionMode = activatedMode
    }
    sessionActivatedAt = Date().timeIntervalSince1970 * 1000
  }

  private func collectChunksLocked(emit: Bool) {
    for raw in capture.drain() {
      var chunk = raw as! [String: Any]
      let rawIndex = (chunk["chunkIndex"] as? Int) ?? 0
      let effectiveIndex = chunkIndexBase + rawIndex
      chunk["chunkIndex"] = effectiveIndex
      if effectiveIndex > highestChunkIndex {
        highestChunkIndex = effectiveIndex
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

  // Must run on sessionStateQueue.
  private func stopCaptureLocked(deactivateImmediately: Bool) {
    cancelInterruptionTimeoutLocked()
    if deactivateImmediately { removeAudioSessionObservers() }
    drainTimer?.cancel()
    drainTimer = nil
    capture.stop()
    collectChunksLocked(emit: false)
    isCapturing = false
    interruptedVoiceCall = false
    interruptionReason = nil
    awaitingResumedChunk = false
    voiceCaptureMutedBeforeInterruption = false
    chunkIndexBase = 0
    highestChunkIndex = -1
    allowBackgroundCapture = false
    if deactivateImmediately || ownedVoiceProcessing {
      cancelScheduledDeactivateLocked()
      deactivateOwnedSessionLocked()
      removeAudioSessionObservers()
    } else {
      scheduleDeactivateLocked()
    }
  }

  private func emitError(_ message: String, interruptionOutcome: String? = nil) {
    var fields: [String: Any] = ["message": message, "captureId": captureId]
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
    engineConfigObserver = center.addObserver(
      forName: .AVAudioEngineConfigurationChange,
      object: capture.engine,
      queue: .main
    ) { [weak self] _ in
      self?.handleEngineConfigurationChange()
    }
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
          // Pause cleanly for transient interruptions (e.g. CarPlay turn-by-turn navigation
          // prompts) and auto-resume when iOS delivers `.ended` with `.shouldResume`.
          if self.isCapturing {
            self.drainTimer?.cancel()
            self.drainTimer = nil
            self.voiceCaptureMutedBeforeInterruption = self.capture.captureMuted
            self.capture.stop()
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

  // Must run on sessionStateQueue.
  private func resumeInterruptedVoiceCallLocked() {
    let session = AVAudioSession.sharedInstance()
    chunkIndexBase = highestChunkIndex + 1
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
      capture.captureMuted = voiceCaptureMutedBeforeInterruption
      engineStartedAt = Date().timeIntervalSince1970 * 1000
      isCapturing = true
      installEngineConfigurationObserver()
      startDrainTimerLocked()
    } catch {
      emitError("Failed to resume realtime voice input after interruption: \(error.localizedDescription)", interruptionOutcome: "resume_failed")
      stopCaptureLocked(deactivateImmediately: true)
    }
  }

  private func handleEngineConfigurationChange() {
    sessionStateQueue.async { [weak self] in
      guard let self, self.isCapturing, self.ownedVoiceProcessing else { return }
      guard !self.capture.engine.isRunning else { return }
      self.emitError("Realtime audio route configuration changed.")
      self.stopCaptureLocked(deactivateImmediately: true)
    }
  }

  private func handleAudioRouteChange(_ notification: Notification) {
    let rawReason = unsignedIntegerValue(notification.userInfo?[AVAudioSessionRouteChangeReasonKey])
    guard rawReason == AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue else {
      return
    }
    sessionStateQueue.async { [weak self] in
      guard let self else { return }
      if self.isCapturing || self.interruptedVoiceCall {
        self.emitError("Realtime voice input microphone route became unavailable.")
      }
      self.stopCaptureLocked(deactivateImmediately: true)
    }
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
