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
  private var ownsAudioSession = false
  private var ownedVoiceProcessing = false
  private var previousRecordingHaptics: Bool?
  private var targetSampleRate = 16_000.0
  private var interruptionObserver: NSObjectProtocol?
  private var routeChangeObserver: NSObjectProtocol?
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
        self.capture.captureMuted = muted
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
        guard !(self.isCapturing && self.allowBackgroundCapture) else { return }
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
      if self.isCapturing {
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

  // AVAudioSession is shared with remote desktop PiP and other playback. A
  // background notification is not ownership: never release a session we did
  // not activate, or one whose configuration has since been taken over.
  private func deactivateOwnedSessionLocked() {
    guard ownsAudioSession else { return }
    let wasVoiceProcessing = ownedVoiceProcessing
    ownsAudioSession = false
    ownedVoiceProcessing = false
    let session = AVAudioSession.sharedInstance()
    let previousHaptics = previousRecordingHaptics
    previousRecordingHaptics = nil
    defer {
      if let previousHaptics { try? session.setAllowHapticsAndSystemSoundsDuringRecording(previousHaptics) }
    }
    if wasVoiceProcessing {
      guard session.category == .playAndRecord, session.mode == .voiceChat else { return }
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
    if isCapturing {
      return
    }

    if let sampleRate = numericOption(options, key: "sampleRate"), sampleRate > 0 {
      targetSampleRate = sampleRate
    }
    let voiceProcessing = (options?["voiceProcessing"] as? Bool) ?? false
    let allowBackground = voiceProcessing && ((options?["allowBackground"] as? Bool) ?? false)
    let playbackSampleRate = numericOption(options, key: "playbackSampleRate") ?? 24_000.0
    captureId = options?["captureId"] as? String ?? ""
    recentChunks.removeAll()

    let session = AVAudioSession.sharedInstance()
    if session.recordPermission == .denied {
      scheduleDeactivateLocked()
      throw Exception(name: "ERR_MIC_PERMISSION_DENIED", description: "Microphone permission is required for realtime voice input.")
    }

    do {
      try activateAudioSessionLocked(session, voiceProcessing: voiceProcessing)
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
      _ = try capture.start(withSampleRate: targetSampleRate, voiceProcessing: voiceProcessing, playbackSampleRate: playbackSampleRate)
      engineStartedAt = Date().timeIntervalSince1970 * 1000
      isCapturing = true
      allowBackgroundCapture = allowBackground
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
    } catch {
      removeAudioSessionObservers()
      capture.stop()
      scheduleDeactivateLocked()
      throw Exception(name: "ERR_AUDIO_ENGINE_START", description: "Failed to start realtime audio engine: \(error.localizedDescription)")
    }
  }

  private func activateAudioSessionLocked(_ session: AVAudioSession, voiceProcessing: Bool) throws {
    // Reuse only our live, unchanged session. Interruptions and route loss clear
    // ownership; another playback feature's configuration never counts as warm.
    let matches: Bool
    if voiceProcessing {
      matches = ownsAudioSession && ownedVoiceProcessing
        && session.category == .playAndRecord && session.mode == .voiceChat
    } else {
      matches = ownsAudioSession && !ownedVoiceProcessing
        && sessionMatchesCaptureConfiguration(session)
    }
    if !matches {
      if voiceProcessing {
        try session.setCategory(
          .playAndRecord,
          mode: .voiceChat,
          options: [bluetoothHfpOption, .allowBluetoothA2DP, .defaultToSpeaker]
        )
        try? session.setPreferredIOBufferDuration(0.020)
      } else {
        try session.setCategory(captureSessionCategory, mode: captureSessionMode, options: captureSessionOptions)
        // A preference, not a promise: report the actual period after activation.
        try? session.setPreferredIOBufferDuration(0.010)
      }
      // A playback takeover can be followed by another recording before the
      // keep-alive cleanup. Preserve the first snapshot across that reacquisition.
      let previousHaptics = previousRecordingHaptics ?? session.allowHapticsAndSystemSoundsDuringRecording
      try? session.setAllowHapticsAndSystemSoundsDuringRecording(true)
      do {
        try session.setActive(true)
      } catch {
        try? session.setAllowHapticsAndSystemSoundsDuringRecording(previousHaptics)
        throw error
      }
      previousRecordingHaptics = previousHaptics
      ownsAudioSession = true
      ownedVoiceProcessing = voiceProcessing
    }
    sessionActivatedAt = Date().timeIntervalSince1970 * 1000
  }

  private func collectChunksLocked(emit: Bool) {
    for raw in capture.drain() {
      var chunk = raw as! [String: Any]
      chunk["captureId"] = captureId
      recentChunks.append(chunk)
      if recentChunks.count > 128 { recentChunks.removeFirst() }
      if emit {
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
    if deactivateImmediately { removeAudioSessionObservers() }
    drainTimer?.cancel()
    drainTimer = nil
    capture.stop()
    collectChunksLocked(emit: false)
    isCapturing = false
    allowBackgroundCapture = false
    if deactivateImmediately || ownedVoiceProcessing {
      cancelScheduledDeactivateLocked()
      deactivateOwnedSessionLocked()
      removeAudioSessionObservers()
    } else {
      scheduleDeactivateLocked()
    }
  }

  private func emitError(_ message: String) {
    let id = captureId
    DispatchQueue.main.async { [weak self] in
      self?.sendEvent(onAudioError, ["message": message, "captureId": id])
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
  }

  private func handleAudioSessionInterruption(_ notification: Notification) {
    let rawType = unsignedIntegerValue(notification.userInfo?[AVAudioSessionInterruptionTypeKey])
    guard rawType == AVAudioSession.InterruptionType.began.rawValue else {
      return
    }
    sessionStateQueue.async { [weak self] in
      guard let self else { return }
      if self.isCapturing { self.emitError("Realtime voice input was interrupted by the system.") }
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
      if self.isCapturing { self.emitError("Realtime voice input microphone route became unavailable.") }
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
