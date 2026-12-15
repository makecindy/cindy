#if os(watchOS)
import AVFoundation
import Foundation

final class WatchVoiceAudioEngine {
  var onUplinkFrame: ((Data) -> Void)?
  var onVadSpeech: ((Bool, Double) -> Void)?
  var onBargeIn: (() -> Void)?
  var onPlaybackProgress: ((String, UInt32, String, Int, Double, Bool) -> Void)?
  var onAudioError: ((CindyWatchVoiceErrorCode) -> Void)?
  var onAudioInterruption: ((Bool, Bool) -> Void)?
  var onRouteChanged: ((CindyWatchAudioRoute) -> Void)?

  private let queue = DispatchQueue(label: "app.cindy.watch.voice.audio")
  private let engine = AVAudioEngine()
  private let player = AVAudioPlayerNode()
  private let chunker = CindyWatchAudioChunker(sampleRate: 16_000, frameMs: 80, dtxEnabled: true)
  private let jitterBuffer = CindyWatchPlaybackJitterBuffer()

  private var playbackTimer: DispatchSourceTimer?
  private var interruptionObserver: NSObjectProtocol?
  private var routeObserver: NSObjectProtocol?
  private var configChangeObserver: NSObjectProtocol?
  private var isRunning = false
  private var inputTapInstalled = false
  private var playbackEpoch: UInt64 = 0
  private var scheduledBuffers = 0
  private var callId = ""
  private var negotiatedCodec: CindyWatchAudioCodec = .imaAdpcm
  private var inputGeneration: UInt32 = 0
  private var uplinkSeq: UInt32 = 0
  private var outputVolume: Float = 1.0
  private var callStartedAt = Date()
  private var activePlaybackFormat: AVAudioFormat?
  private var inputConverter: AVAudioConverter?
  private let targetCaptureFormat = AVAudioFormat(
    commonFormat: .pcmFormatInt16,
    sampleRate: 16_000,
    channels: 1,
    interleaved: true
  )!

  func start(callId: String, codec: CindyWatchAudioCodec, inputGeneration: UInt32, playbackGeneration: UInt32) {
    queue.async { [weak self] in
      self?.startLocked(callId: callId, codec: codec, inputGeneration: inputGeneration, playbackGeneration: playbackGeneration)
    }
  }

  func stop(preservingInterruption: Bool = false) {
    queue.async { [weak self] in
      self?.stopLocked(preservingInterruption: preservingInterruption)
    }
  }

  func setMuted(_ muted: Bool) {
    queue.async { [weak self] in
      self?.chunker.setMuted(muted)
    }
  }

  func setInputGeneration(_ generation: UInt32) {
    queue.async { [weak self] in
      self?.inputGeneration = generation
    }
  }

  func setOutputVolume(_ volume: Double) {
    let clamped = Float(max(0.0, min(1.0, volume)))
    queue.async { [weak self] in
      guard let self else { return }
      self.outputVolume = clamped
      self.player.volume = clamped
      self.engine.mainMixerNode.outputVolume = clamped
    }
  }

  func enqueueDownlinkFrame(_ frame: CindyWatchAudioFrame) {
    queue.async { [weak self] in
      guard let self, self.isRunning else { return }
      if self.jitterBuffer.enqueue(frame) {
        self.chunker.setAssistantSpeaking(true)
        self.drainJitterLocked()
      } else if self.jitterBuffer.overflowed {
        self.stopLocked()
        self.onAudioError?(.connection)
      }
    }
  }

  func stopPlayback(nextGeneration: UInt32) {
    queue.sync {
      self.stopPlaybackLocked(nextGeneration: nextGeneration)
    }
  }

  private func stopPlaybackLocked(nextGeneration: UInt32) {
    playbackEpoch &+= 1
    scheduledBuffers = 0
    if engine.attachedNodes.contains(player) {
      player.stop()
      player.reset()
    }
    chunker.setAssistantSpeaking(false)
    jitterBuffer.reset(generation: nextGeneration)
  }

  func currentRoute() -> CindyWatchAudioRoute {
    resolveRoute(AVAudioSession.sharedInstance())
  }

  private func resolveRoute(_ session: AVAudioSession) -> CindyWatchAudioRoute {
    let outputs = session.currentRoute.outputs
    for port in outputs {
      if port.portType == .bluetoothHFP || port.portType == .bluetoothA2DP || port.portType == .bluetoothLE {
        return .bluetoothHeadphones
      }
    }
    return .watchSpeaker
  }

  private func startLocked(callId: String, codec: CindyWatchAudioCodec, inputGeneration: UInt32, playbackGeneration: UInt32) {
    stopLocked()
    jitterBuffer.reset(generation: playbackGeneration)
    self.negotiatedCodec = codec
    if self.callId != callId {
      self.callId = callId
      self.uplinkSeq = 0
      self.callStartedAt = Date()
    }
    self.inputGeneration = inputGeneration
    self.chunker.reset()

    let session = AVAudioSession.sharedInstance()
    do {
      if #available(watchOS 11.0, *) {
        try session.setCategory(.playAndRecord, mode: .voiceChat, options: [.allowBluetoothHFP])
      } else {
        try session.setCategory(.playAndRecord, mode: .voiceChat, options: [])
      }
      try session.setActive(true)
    } catch {
      onAudioError?(.microphone)
      return
    }

    let route = resolveRoute(session)
    chunker.setRoute(route)
    onRouteChanged?(route)
    installObservers(session)

    let inputNode = engine.inputNode
    let hwFormat = inputNode.inputFormat(forBus: 0)
    guard hwFormat.sampleRate > 0, hwFormat.channelCount > 0 else {
      stopLocked()
      onAudioError?(.microphone)
      return
    }
    inputConverter = AVAudioConverter(from: hwFormat, to: targetCaptureFormat)

    if !engine.attachedNodes.contains(player) {
      engine.attach(player)
    }
    let playbackFormat = AVAudioFormat(
      commonFormat: .pcmFormatFloat32,
      sampleRate: 16_000,
      channels: 1,
      interleaved: false
    )!
    activePlaybackFormat = playbackFormat
    engine.connect(player, to: engine.mainMixerNode, format: playbackFormat)
    player.volume = outputVolume
    engine.mainMixerNode.outputVolume = outputVolume

    inputNode.removeTap(onBus: 0)
    inputNode.installTap(onBus: 0, bufferSize: 1_024, format: hwFormat) { [weak self] buffer, _ in
      self?.handleCapturedBuffer(buffer)
    }
    inputTapInstalled = true

    do {
      engine.prepare()
      try engine.start()
      isRunning = true
      startPlaybackDrainTimerLocked()
    } catch {
      stopLocked()
      onAudioError?(.microphone)
    }
  }

  private func stopLocked(preservingInterruption: Bool = false) {
    playbackTimer?.cancel()
    playbackTimer = nil
    stopPlaybackLocked(nextGeneration: jitterBuffer.generation)
    if !preservingInterruption { removeObservers() }
    if inputTapInstalled {
      engine.inputNode.removeTap(onBus: 0)
      inputTapInstalled = false
    }
    if engine.isRunning { engine.stop() }
    isRunning = false
    inputConverter = nil
    chunker.reset()
    if !preservingInterruption {
      try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
  }

  private func startPlaybackDrainTimerLocked() {
    playbackTimer?.cancel()
    let timer = DispatchSource.makeTimerSource(queue: queue)
    timer.schedule(deadline: .now() + .milliseconds(40), repeating: .milliseconds(40))
    timer.setEventHandler { [weak self] in
      self?.drainJitterLocked()
    }
    playbackTimer = timer
    timer.resume()
  }

  private func drainJitterLocked() {
    guard isRunning,
          engine.isRunning,
          engine.attachedNodes.contains(player),
          let format = activePlaybackFormat else {
      return
    }
    while scheduledBuffers < 2, let ready = jitterBuffer.pullNext(allowEmptyEnd: scheduledBuffers == 0) {
      let chunk = ready.chunk
      if !chunk.pcm16.isEmpty {
        let pcm16Data = chunk.sampleRate == 16_000
          ? chunk.pcm16
          : CindyWatchPcmResampler.resampleLinear(pcm16: chunk.pcm16, from: chunk.sampleRate, to: 16_000)
        let frameCount = AVAudioFrameCount(pcm16Data.count / 2)
        if frameCount > 0, let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frameCount) {
          buffer.frameLength = frameCount
          if let floatChannel = buffer.floatChannelData?[0] {
            let bytes = [UInt8](pcm16Data)
            for i in 0..<Int(frameCount) {
              let sample = Int16(bitPattern: UInt16(bytes[i * 2]) | (UInt16(bytes[i * 2 + 1]) << 8))
              floatChannel[i] = Float(sample) / 32_768.0
            }
          }
          let epoch = playbackEpoch
          scheduledBuffers += 1
          player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
            self?.queue.async { [weak self] in
              guard let self, self.playbackEpoch == epoch else { return }
              self.scheduledBuffers -= 1
              self.reportPlaybackLocked(chunk: chunk, playedMs: ready.playedMs, level: ready.level, finished: ready.finished)
              self.drainJitterLocked()
            }
          }
          if engine.isRunning && !player.isPlaying { player.play() }
        }
      } else {
        reportPlaybackLocked(chunk: chunk, playedMs: ready.playedMs, level: ready.level, finished: ready.finished)
      }
    }
  }

  private func reportPlaybackLocked(chunk: CindyWatchJitterChunk, playedMs: Int, level: Double, finished: Bool) {
    if finished && scheduledBuffers == 0 { chunker.setAssistantSpeaking(false) }
    onPlaybackProgress?(callId, chunk.generation, chunk.itemId, playedMs, level, finished)
  }

  private func handleCapturedBuffer(_ buffer: AVAudioPCMBuffer) {
    queue.async { [weak self] in
      guard let self, self.isRunning, let converter = self.inputConverter else { return }
      let ratio = self.targetCaptureFormat.sampleRate / max(1.0, buffer.format.sampleRate)
      let outFrames = AVAudioFrameCount(max(1, Int((Double(buffer.frameLength) * ratio).rounded(.up))))
      guard let converted = AVAudioPCMBuffer(pcmFormat: self.targetCaptureFormat, frameCapacity: outFrames) else {
        return
      }
      var provided = false
      var error: NSError?
      converter.convert(to: converted, error: &error) { _, outStatus in
        if provided {
          outStatus.pointee = .noDataNow
          return nil
        }
        provided = true
        outStatus.pointee = .haveData
        return buffer
      }
      guard error == nil, converted.frameLength > 0, let int16Ptr = converted.int16ChannelData?[0] else {
        return
      }
      let pcmData = Data(bytes: int16Ptr, count: Int(converted.frameLength) * 2)
      let result = self.chunker.pushPcm16(pcmData)
      if result.bargeInTriggered {
        self.onBargeIn?()
      } else {
        self.onVadSpeech?(result.speechActive, result.level)
      }
      for chunk in result.chunks {
        var flags: CindyWatchAudioFlags = []
        if chunk.speechActive { flags.insert(.speechActive) }
        if chunk.bargeIn { flags.insert(.bargeIn) }
        if chunk.dtxSilence { flags.insert(.silenceDtx) }
        let payload: Data
        if chunk.dtxSilence {
          payload = Data()
        } else if self.negotiatedCodec == .imaAdpcm {
          payload = CindyWatchImaAdpcm.encode(pcm16: chunk.pcm16)
        } else {
          payload = chunk.pcm16
        }
        let elapsedMs = UInt32(max(0, Int(Date().timeIntervalSince(self.callStartedAt) * 1_000.0)))
        let frame = CindyWatchAudioFrame(
          direction: .uplink,
          codec: self.negotiatedCodec,
          flags: flags,
          sampleRate: 16_000,
          seq: self.uplinkSeq,
          generation: self.inputGeneration,
          timestampMs: elapsedMs,
          payload: payload
        )
        self.uplinkSeq &+= 1
        if let wire = try? frame.encode() {
          self.onUplinkFrame?(wire)
        }
      }
    }
  }

  private func installObservers(_ session: AVAudioSession) {
    removeObservers()
    let center = NotificationCenter.default
    interruptionObserver = center.addObserver(
      forName: AVAudioSession.interruptionNotification,
      object: session,
      queue: .main
    ) { [weak self] note in
      guard let self,
            let rawType = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
            let type = AVAudioSession.InterruptionType(rawValue: rawType) else {
        return
      }
      if type == .began {
        self.onAudioInterruption?(true, false)
      } else if type == .ended {
        let rawOpts = (note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt) ?? 0
        let shouldResume = AVAudioSession.InterruptionOptions(rawValue: rawOpts).contains(.shouldResume)
        self.onAudioInterruption?(false, shouldResume)
      }
    }
    routeObserver = center.addObserver(
      forName: AVAudioSession.routeChangeNotification,
      object: session,
      queue: .main
    ) { [weak self] _ in
      guard let self else { return }
      let nextRoute = self.resolveRoute(AVAudioSession.sharedInstance())
      self.queue.async { self.chunker.setRoute(nextRoute) }
      self.onRouteChanged?(nextRoute)
    }
    configChangeObserver = center.addObserver(
      forName: .AVAudioEngineConfigurationChange,
      object: engine,
      queue: nil
    ) { [weak self] _ in
      guard let self else { return }
      self.queue.async { [weak self] in
        guard let self, self.isRunning, !self.engine.isRunning else { return }
        self.stopLocked(preservingInterruption: true)
        self.onAudioError?(.microphone)
      }
    }
  }

  private func removeObservers() {
    let center = NotificationCenter.default
    if let obs = interruptionObserver {
      center.removeObserver(obs)
      interruptionObserver = nil
    }
    if let obs = routeObserver {
      center.removeObserver(obs)
      routeObserver = nil
    }
    if let obs = configChangeObserver {
      center.removeObserver(obs)
      configChangeObserver = nil
    }
  }
}
#endif
