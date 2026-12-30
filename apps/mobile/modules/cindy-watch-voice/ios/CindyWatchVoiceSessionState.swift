import Foundation

public enum CindyWatchAudioMode: String, Sendable, Equatable {
  case watchAudio = "watch_audio"
  case phoneAudio = "phone_audio"
}

public enum CindyWatchAudioRoute: String, Sendable, Equatable {
  case watchSpeaker = "watch_speaker"
  case bluetoothHeadphones = "bluetooth_headphones"
  case phoneSpeaker = "phone_speaker"
}

public enum CindyWatchWristState: String, Sendable, Equatable {
  case raised = "raised"
  case lowered = "lowered"
  case alwaysOnDimmed = "always_on_dimmed"
}

public enum CindyWatchPhoneProximity: String, Sendable, Equatable {
  case notPaired = "not_paired"
  case appNotInstalled = "app_not_installed"
  case nearbyReachable = "nearby_reachable"
  case nearbyPairedUnreachable = "nearby_paired_unreachable"
  case awayStandalone = "away_standalone"
}

public enum CindyWatchTransportMode: String, Sendable, Equatable {
  case phoneCompanion = "phone_companion"
  case standaloneDirect = "standalone_direct"
  case offline = "offline"
}

public enum CindyWatchApprovalDecision: String, Sendable, Equatable {
  case allowOnce = "allow_once"
  case alwaysAllow = "always_allow"
  case deny = "deny"
}

public enum CindyWatchSessionStatus: String, Sendable, Equatable {
  case running = "running"
  case waitingApproval = "waiting_approval"
  case idle = "idle"
  case error = "error"
}

public enum CindyWatchVoicePhase: String, Sendable, Equatable {
  case idle
  case connecting
  case listening
  case thinking
  case preparing
  case speaking
  case reconnecting
  case paused
  case error

  public var isLive: Bool {
    switch self {
    case .connecting, .listening, .thinking, .preparing, .speaking, .reconnecting:
      return true
    case .idle, .paused, .error:
      return false
    }
  }
}

public enum CindyWatchVoiceErrorCode: String, Sendable, Equatable {
  case phoneNotPaired = "phone_not_paired"
  case phoneUnreachable = "phone_unreachable"
  case phoneAway = "phone_away"
  case phoneSignInRequired = "phone_sign_in_required"
  case standaloneAuthExpired = "standalone_auth_expired"
  case standaloneNetworkUnavailable = "standalone_network_unavailable"
  case hostOffline = "host_offline"
  case unsupportedHost = "unsupported_host"
  case unsupportedNative = "unsupported_native"
  case modelUnavailable = "model_unavailable"
  case micPermission = "mic_permission"
  case microphone = "microphone"
  case busy = "busy"
  case invalidCompanion = "invalid_companion"
  case connection = "connection"
}

public struct CindyWatchVadChunk: Sendable, Equatable {
  public let pcm16: Data
  public let durationMs: Int
  public let speechActive: Bool
  public let bargeIn: Bool
  public let dtxSilence: Bool
  public let rms: Double
  public let level: Double
}

public struct CindyWatchChunkerResult: Sendable, Equatable {
  public let chunks: [CindyWatchVadChunk]
  public let speechActive: Bool
  public let speechStarted: Bool
  public let speechEnded: Bool
  public let bargeInTriggered: Bool
  public let level: Double
  public let noiseFloorRms: Double
}

public final class CindyWatchAudioChunker {
  private let sampleRate: Int
  private let frameMs: Int
  private let frameBytes: Int
  private let preRollFrames: Int
  private let hangoverMs: Int
  private let attackMs: Int
  private let dtxEnabled: Bool
  private let dtxHeartbeatMs: Int
  private let maxPendingBytes: Int

  public private(set) var route: CindyWatchAudioRoute
  public private(set) var assistantSpeaking = false
  public private(set) var muted = false
  public private(set) var speechActive = false
  public private(set) var noiseFloorRms: Double = 80.0

  private var pendingBytes = Data()
  private var preRollRing: [Data] = []
  private var attackAccumMs = 0
  private var silenceAccumMs = 0
  private var bargeInAccumMs = 0
  private var dtxSilenceAccumMs = 0
  private var bargeInFiredForCurrentPlayback = false

  public init(
    sampleRate: Int = 16_000,
    frameMs: Int = 80,
    preRollMs: Int = 240,
    hangoverMs: Int = 1_400,
    attackMs: Int = 120,
    dtxEnabled: Bool = true,
    dtxHeartbeatMs: Int = 2_000,
    maxPendingMs: Int = 480,
    route: CindyWatchAudioRoute = .watchSpeaker
  ) {
    self.sampleRate = sampleRate
    self.frameMs = frameMs
    self.frameBytes = Int((Double(sampleRate * frameMs) / 1_000.0).rounded()) * 2
    self.preRollFrames = max(0, Int((Double(preRollMs) / Double(frameMs)).rounded()))
    self.hangoverMs = hangoverMs
    self.attackMs = attackMs
    self.dtxEnabled = dtxEnabled
    self.dtxHeartbeatMs = dtxHeartbeatMs
    self.maxPendingBytes = max(self.frameBytes * 2, Int((Double(sampleRate * maxPendingMs) / 1_000.0).rounded()) * 2)
    self.route = route
  }

  public func setRoute(_ next: CindyWatchAudioRoute) {
    route = next
  }

  public func setAssistantSpeaking(_ speaking: Bool) {
    guard assistantSpeaking != speaking else { return }
    assistantSpeaking = speaking
    bargeInAccumMs = 0
    bargeInFiredForCurrentPlayback = false
  }

  public func setMuted(_ nextMuted: Bool) {
    guard muted != nextMuted else { return }
    muted = nextMuted
    if nextMuted {
      pendingBytes.removeAll(keepingCapacity: true)
      preRollRing.removeAll(keepingCapacity: true)
      attackAccumMs = 0
      silenceAccumMs = 0
      bargeInAccumMs = 0
      speechActive = false
      bargeInFiredForCurrentPlayback = false
    }
  }

  public func reset() {
    pendingBytes.removeAll(keepingCapacity: true)
    preRollRing.removeAll(keepingCapacity: true)
    noiseFloorRms = 80.0
    attackAccumMs = 0
    silenceAccumMs = 0
    bargeInAccumMs = 0
    dtxSilenceAccumMs = 0
    speechActive = false
    bargeInFiredForCurrentPlayback = false
  }

  public func pushPcm16(_ pcm: Data) -> CindyWatchChunkerResult {
    guard !muted, pcm.count >= 2 else {
      return CindyWatchChunkerResult(
        chunks: [],
        speechActive: false,
        speechStarted: false,
        speechEnded: false,
        bargeInTriggered: false,
        level: 0,
        noiseFloorRms: noiseFloorRms
      )
    }

    let alignedLen = pcm.count - (pcm.count % 2)
    pendingBytes.append(pcm.prefix(alignedLen))
    if pendingBytes.count > maxPendingBytes {
      let drop = pendingBytes.count - maxPendingBytes
      let alignedDrop = drop + (drop % 2)
      pendingBytes.removeFirst(min(alignedDrop, pendingBytes.count))
    }

    var chunks: [CindyWatchVadChunk] = []
    var speechStarted = false
    var speechEnded = false
    var bargeInTriggered = false
    var lastLevel = 0.0

    while pendingBytes.count >= frameBytes {
      let frame = Data(pendingBytes.prefix(frameBytes))
      pendingBytes.removeFirst(frameBytes)
      let step = processFrame(frame)
      chunks.append(contentsOf: step.chunks)
      if step.speechStarted { speechStarted = true }
      if step.speechEnded { speechEnded = true }
      if step.bargeInTriggered { bargeInTriggered = true }
      lastLevel = step.level
    }

    return CindyWatchChunkerResult(
      chunks: chunks,
      speechActive: speechActive,
      speechStarted: speechStarted,
      speechEnded: speechEnded,
      bargeInTriggered: bargeInTriggered,
      level: lastLevel,
      noiseFloorRms: noiseFloorRms
    )
  }

  private func processFrame(_ frame: Data) -> (
    chunks: [CindyWatchVadChunk],
    speechStarted: Bool,
    speechEnded: Bool,
    bargeInTriggered: Bool,
    level: Double
  ) {
    let energy = CindyWatchPcmEnergy.measure(pcm16: frame)
    let rms = energy.rms
    let level = energy.level

    let onsetThreshold = max(260.0, noiseFloorRms * 3.0)
    let sustainThreshold = max(170.0, noiseFloorRms * 1.9)
    let isSound = rms >= (speechActive ? sustainThreshold : onsetThreshold)

    let bargeInMinRms: Double = route == .bluetoothHeadphones ? 420.0 : 900.0
    let bargeInMultiplier: Double = route == .bluetoothHeadphones ? 3.2 : 4.5
    let bargeInHoldMs: Int = route == .bluetoothHeadphones ? 160 : 240
    let bargeInThreshold = max(bargeInMinRms, noiseFloorRms * bargeInMultiplier)

    var emitted: [CindyWatchVadChunk] = []
    var speechStarted = false
    var speechEnded = false
    var bargeInTriggered = false

    if assistantSpeaking && !bargeInFiredForCurrentPlayback {
      if rms >= bargeInThreshold {
        bargeInAccumMs += frameMs
        if bargeInAccumMs >= bargeInHoldMs {
          bargeInTriggered = true
          bargeInFiredForCurrentPlayback = true
          assistantSpeaking = false
          speechActive = true
          silenceAccumMs = 0
          dtxSilenceAccumMs = 0
          speechStarted = true
          flushPreRoll(into: &emitted, bargeIn: true)
          emitted.append(CindyWatchVadChunk(
            pcm16: frame,
            durationMs: frameMs,
            speechActive: true,
            bargeIn: true,
            dtxSilence: false,
            rms: rms,
            level: level
          ))
          return (emitted, speechStarted, speechEnded, bargeInTriggered, level)
        }
      } else {
        bargeInAccumMs = 0
      }
      pushPreRoll(frame)
      if !dtxEnabled {
        emitted.append(CindyWatchVadChunk(
          pcm16: frame,
          durationMs: frameMs,
          speechActive: false,
          bargeIn: false,
          dtxSilence: false,
          rms: rms,
          level: level
        ))
      }
      return (emitted, speechStarted, speechEnded, bargeInTriggered, level)
    }

    if !speechActive && !isSound {
      noiseFloorRms = noiseFloorRms * 0.96 + min(rms, 420.0) * 0.04
    }

    if isSound {
      attackAccumMs += frameMs
      silenceAccumMs = 0
      dtxSilenceAccumMs = 0
      if !speechActive && attackAccumMs >= attackMs {
        speechActive = true
        speechStarted = true
        flushPreRoll(into: &emitted, bargeIn: false)
      }
      if speechActive {
        emitted.append(CindyWatchVadChunk(
          pcm16: frame,
          durationMs: frameMs,
          speechActive: true,
          bargeIn: false,
          dtxSilence: false,
          rms: rms,
          level: level
        ))
      } else {
        pushPreRoll(frame)
        if !dtxEnabled {
          emitted.append(CindyWatchVadChunk(
            pcm16: frame,
            durationMs: frameMs,
            speechActive: false,
            bargeIn: false,
            dtxSilence: false,
            rms: rms,
            level: level
          ))
        }
      }
      return (emitted, speechStarted, speechEnded, bargeInTriggered, level)
    }

    attackAccumMs = 0
    if speechActive {
      silenceAccumMs += frameMs
      if silenceAccumMs >= hangoverMs {
        speechActive = false
        speechEnded = true
      }
      emitted.append(CindyWatchVadChunk(
        pcm16: frame,
        durationMs: frameMs,
        speechActive: !speechEnded,
        bargeIn: false,
        dtxSilence: false,
        rms: rms,
        level: level
      ))
      return (emitted, speechStarted, speechEnded, bargeInTriggered, level)
    }

    pushPreRoll(frame)
    if !dtxEnabled {
      emitted.append(CindyWatchVadChunk(
        pcm16: frame,
        durationMs: frameMs,
        speechActive: false,
        bargeIn: false,
        dtxSilence: false,
        rms: rms,
        level: level
      ))
    } else {
      dtxSilenceAccumMs += frameMs
      if dtxSilenceAccumMs >= dtxHeartbeatMs {
        dtxSilenceAccumMs = 0
        emitted.append(CindyWatchVadChunk(
          pcm16: Data(),
          durationMs: frameMs,
          speechActive: false,
          bargeIn: false,
          dtxSilence: true,
          rms: rms,
          level: level
        ))
      }
    }
    return (emitted, speechStarted, speechEnded, bargeInTriggered, level)
  }

  private func pushPreRoll(_ frame: Data) {
    guard preRollFrames > 0 else { return }
    preRollRing.append(frame)
    if preRollRing.count > preRollFrames {
      preRollRing.removeFirst()
    }
  }

  private func flushPreRoll(into target: inout [CindyWatchVadChunk], bargeIn: Bool) {
    guard !preRollRing.isEmpty else { return }
    let buffered = preRollRing
    preRollRing.removeAll(keepingCapacity: true)
    for frame in buffered {
      let energy = CindyWatchPcmEnergy.measure(pcm16: frame)
      target.append(CindyWatchVadChunk(
        pcm16: frame,
        durationMs: frameMs,
        speechActive: true,
        bargeIn: bargeIn,
        dtxSilence: false,
        rms: energy.rms,
        level: energy.level
      ))
    }
  }
}

public struct CindyWatchJitterChunk: Sendable, Equatable {
  public let itemId: String
  public let seq: UInt32
  public let generation: UInt32
  public let sampleRate: Int
  public let pcm16: Data
  public let durationMs: Int
  public let done: Bool
}

public final class CindyWatchPlaybackJitterBuffer {
  private let prebufferMs: Int
  private let maxQueuedMs: Int
  public private(set) var generation: UInt32 = 0
  public private(set) var itemId: String?
  public private(set) var playedMs: Int = 0
  public private(set) var overflowed = false
  private var primed = false
  private var queuedMs = 0
  private var queuedBytes = 0
  private var queued: [CindyWatchJitterChunk] = []

  public init(prebufferMs: Int = 80, maxQueuedMs: Int = 120_000) {
    self.prebufferMs = prebufferMs
    self.maxQueuedMs = maxQueuedMs
  }

  @discardableResult
  public func enqueue(_ frame: CindyWatchAudioFrame) -> Bool {
    guard frame.direction == .downlink else { return false }
    if frame.generation < generation { return false }
    if frame.generation > generation {
      reset(generation: frame.generation)
    }
    guard !overflowed else { return false }
    let pcm16: Data
    if frame.codec == .imaAdpcm {
      guard let decoded = CindyWatchImaAdpcm.decode(packet: frame.payload) else { return false }
      pcm16 = decoded
    } else {
      pcm16 = frame.payload
    }
    let done = frame.flags.contains(.done)
    let sr = Int(frame.sampleRate)
    let durationMs = pcm16.isEmpty ? 0 : Int((Double(pcm16.count / 2) / Double(sr) * 1_000.0).rounded())
    if !pcm16.isEmpty || done {
      guard queuedMs + durationMs <= maxQueuedMs,
            queuedBytes + pcm16.count <= 8 * 1_024 * 1_024,
            queued.count < 4_096 else {
        overflowed = true
        return false
      }
      let chunk = CindyWatchJitterChunk(
        itemId: frame.itemId.isEmpty ? "item" : frame.itemId,
        seq: frame.seq,
        generation: frame.generation,
        sampleRate: sr,
        pcm16: pcm16,
        durationMs: durationMs,
        done: done
      )
      if let last = queued.last, last.seq > chunk.seq {
        let index = queued.firstIndex { $0.seq > chunk.seq } ?? queued.endIndex
        queued.insert(chunk, at: index)
      } else {
        queued.append(chunk)
      }
      queuedMs += durationMs
      queuedBytes += pcm16.count
      if queuedMs >= prebufferMs || done { primed = true }
    }
    return true
  }

  public func pullNext(allowEmptyEnd: Bool = true) -> (chunk: CindyWatchJitterChunk, playedMs: Int, level: Double, finished: Bool)? {
    guard primed, !queued.isEmpty else { return nil }
    guard allowEmptyEnd || !queued[0].pcm16.isEmpty else { return nil }
    let chunk = queued.removeFirst()
    queuedMs = max(0, queuedMs - chunk.durationMs)
    queuedBytes -= chunk.pcm16.count
    if itemId != chunk.itemId {
      itemId = chunk.itemId
      playedMs = 0
    }
    playedMs += chunk.durationMs
    let level = CindyWatchPcmEnergy.measure(pcm16: chunk.pcm16).level
    let finished = chunk.done
    if finished && queued.isEmpty { primed = false }
    return (chunk, playedMs, level, finished)
  }

  @discardableResult
  public func stop(nextGeneration: UInt32? = nil) -> (itemId: String?, playedMs: Int) {
    let receipt = (itemId, playedMs)
    reset(generation: nextGeneration ?? (generation &+ 1))
    return receipt
  }

  public func reset(generation nextGeneration: UInt32) {
    generation = nextGeneration
    itemId = nil
    playedMs = 0
    queuedMs = 0
    queuedBytes = 0
    primed = false
    overflowed = false
    queued.removeAll(keepingCapacity: true)
  }
}

enum CindyWatchControlPayload {
  static func propertyList(_ payload: [String: Any]) -> [String: Any] {
    payload.compactMapValues(propertyListValue)
  }

  private static func propertyListValue(_ value: Any) -> Any? {
    switch value {
    case is NSNull: return nil
    case let dictionary as [String: Any]: return propertyList(dictionary)
    case let array as [Any]: return array.compactMap(propertyListValue)
    default: return value
    }
  }
}

public struct CindyWatchSessionSnapshot: Sendable, Equatable {
  public var phase: CindyWatchVoicePhase
  public var callId: String?
  public var audioMode: CindyWatchAudioMode
  public var phoneProximity: CindyWatchPhoneProximity
  public var standaloneReady: Bool
  public var transportMode: CindyWatchTransportMode {
    if phoneProximity == .nearbyReachable { return .phoneCompanion }
    if phoneProximity == .awayStandalone && standaloneReady { return .standaloneDirect }
    return .offline
  }
  public var wristState: CindyWatchWristState
  public var lowPowerUi: Bool
  public var emitLiveLevels: Bool
  public var route: CindyWatchAudioRoute
  public var outputVolume: Double
  public var audioInterrupted: Bool
  public var canResumeAfterInterruption: Bool
  public var muted: Bool
  public var playbackGeneration: UInt32
  public var activePlaybackItemId: String?
  public var activePlaybackPlayedMs: Int
  public var canResumeWhenPhoneReturns: Bool
  public var error: CindyWatchVoiceErrorCode?

  public init(
    phase: CindyWatchVoicePhase = .idle,
    callId: String? = nil,
    audioMode: CindyWatchAudioMode = .watchAudio,
    phoneProximity: CindyWatchPhoneProximity = .nearbyPairedUnreachable,
    standaloneReady: Bool = false,
    wristState: CindyWatchWristState = .raised,
    lowPowerUi: Bool = false,
    emitLiveLevels: Bool = true,
    route: CindyWatchAudioRoute = .watchSpeaker,
    outputVolume: Double = 1.0,
    audioInterrupted: Bool = false,
    canResumeAfterInterruption: Bool = false,
    muted: Bool = false,
    playbackGeneration: UInt32 = 0,
    activePlaybackItemId: String? = nil,
    activePlaybackPlayedMs: Int = 0,
    canResumeWhenPhoneReturns: Bool = false,
    error: CindyWatchVoiceErrorCode? = nil
  ) {
    self.phase = phase
    self.callId = callId
    self.audioMode = audioMode
    self.phoneProximity = phoneProximity
    self.standaloneReady = standaloneReady
    self.wristState = wristState
    self.lowPowerUi = lowPowerUi
    self.emitLiveLevels = emitLiveLevels
    self.route = route
    self.outputVolume = max(0.0, min(1.0, outputVolume))
    self.audioInterrupted = audioInterrupted
    self.canResumeAfterInterruption = canResumeAfterInterruption
    self.muted = muted
    self.playbackGeneration = playbackGeneration
    self.activePlaybackItemId = activePlaybackItemId
    self.activePlaybackPlayedMs = activePlaybackPlayedMs
    self.canResumeWhenPhoneReturns = canResumeWhenPhoneReturns
    self.error = error
  }
}

public enum CindyWatchSessionAction: Sendable, Equatable {
  case startCapture
  case stopCapture
  case setCaptureMuted(Bool)
  case setOutputVolume(Double)
  case stopPlayback
  case sendInterrupt(callId: String, playbackGeneration: UInt32, itemId: String?, playedMs: Int)
  case sendEndCall(callId: String, reason: String)
  case schedulePhoneReconnectGrace
  case cancelPhoneReconnectGrace
  case scheduleWristMutedIdle
  case cancelWristMutedIdle
}

public struct CindyWatchApprovalCardModel: Identifiable, Sendable, Equatable {
  public var id: String { requestId }
  public let requestId: String
  public let sessionId: String
  public let deviceId: String
  public let sessionTitle: String
  public let hostName: String?
  public let toolName: String
  public let title: String
  public let detail: String
  public let riskSummary: String?
  public let canAlwaysAllow: Bool
  public let createdAtMs: Int64
  public let requiresPhone: Bool

  public init(
    requestId: String,
    sessionId: String,
    deviceId: String,
    sessionTitle: String,
    hostName: String? = nil,
    toolName: String,
    title: String,
    detail: String,
    riskSummary: String? = nil,
    canAlwaysAllow: Bool,
    createdAtMs: Int64 = 0,
    requiresPhone: Bool = false
  ) {
    self.requestId = requestId
    self.sessionId = sessionId
    self.deviceId = deviceId
    self.sessionTitle = sessionTitle
    self.hostName = hostName
    self.toolName = toolName
    self.title = title
    self.detail = detail
    self.riskSummary = riskSummary
    let risky = riskSummary?.isEmpty == false
    self.requiresPhone = requiresPhone || risky
    self.canAlwaysAllow = canAlwaysAllow && !requiresPhone && !risky
    self.createdAtMs = createdAtMs
  }
}

public final class CindyWatchApprovalQueue {
  public private(set) var items: [CindyWatchApprovalCardModel] = []
  public private(set) var submittingIds: Set<String> = []

  public init() {}

  public func firstPending(deviceId: String, sessionId: String) -> CindyWatchApprovalCardModel? {
    items.first { $0.deviceId == deviceId && $0.sessionId == sessionId }
  }

  @discardableResult
  public func replace(with next: [CindyWatchApprovalCardModel]) -> Bool {
    let prevIds = Set(items.map(\.requestId))
    let nextIds = Set(next.map(\.requestId))
    let hasNew = next.contains { !prevIds.contains($0.requestId) }
    items = next
    submittingIds = submittingIds.intersection(nextIds)
    return hasNew
  }

  public func beginSubmit(
    requestId: String,
    decision: CindyWatchApprovalDecision
  ) -> (item: CindyWatchApprovalCardModel, decision: CindyWatchApprovalDecision)? {
    guard !submittingIds.contains(requestId),
          let item = items.first(where: { $0.requestId == requestId }),
          decision == .deny || !item.requiresPhone else {
      return nil
    }
    submittingIds.insert(requestId)
    let safeDecision: CindyWatchApprovalDecision =
      (decision == .alwaysAllow && !item.canAlwaysAllow) ? .allowOnce : decision
    return (item, safeDecision)
  }

  public func finishSubmit(requestId: String, remove: Bool) {
    submittingIds.remove(requestId)
    if remove {
      items.removeAll { $0.requestId == requestId }
    }
  }
}

public final class CindyWatchSessionCore {
  public private(set) var state: CindyWatchSessionSnapshot
  private var captureRunning = false
  private var phaseBeforePhoneDrop: CindyWatchVoicePhase?
  private var phaseBeforeAudioInterrupt: CindyWatchVoicePhase?
  private var mutedBeforeAudioInterrupt = false

  public init(initial: CindyWatchSessionSnapshot = CindyWatchSessionSnapshot()) {
    self.state = initial
  }

  public var canSendCommands: Bool {
    state.transportMode != .offline
  }

  public func shouldAcceptDownlink(generation: UInt32) -> Bool {
    guard state.audioMode == .watchAudio,
          state.phase.isLive,
          state.phase != .reconnecting,
          !state.audioInterrupted else {
      return false
    }
    return generation == state.playbackGeneration
  }

  public func shouldStreamUplink() -> Bool {
    captureRunning
      && state.audioMode == .watchAudio
      && !state.muted
      && !state.audioInterrupted
      && canSendCommands
      && (state.phase == .listening || state.phase == .thinking || state.phase == .preparing || state.phase == .speaking)
  }

  @discardableResult
  public func setStandaloneReady(_ ready: Bool) -> [CindyWatchSessionAction] {
    guard state.standaloneReady != ready else { return [] }
    var actions: [CindyWatchSessionAction] = []
    state.standaloneReady = ready
    if ready && state.phoneProximity == .awayStandalone
        && state.phase == .error
        && (state.error == .phoneAway || state.error == .standaloneAuthExpired || state.error == .standaloneNetworkUnavailable) {
      state.phase = .idle
      state.error = nil
    } else if !ready && state.phoneProximity == .awayStandalone && state.phase.isLive {
      syncCapture(false, into: &actions)
      actions.append(.stopPlayback)
      state.phase = .paused
      state.error = .standaloneNetworkUnavailable
      state.canResumeWhenPhoneReturns = true
    }
    return actions
  }

  @discardableResult
  public func setOutputVolume(_ volume: Double) -> [CindyWatchSessionAction] {
    guard volume.isFinite else { return [] }
    let clamped = max(0.0, min(1.0, (volume * 100.0).rounded() / 100.0))
    guard clamped != state.outputVolume else { return [] }
    state.outputVolume = clamped
    return [.setOutputVolume(clamped)]
  }

  @discardableResult
  public func requestStartCall(audioMode: CindyWatchAudioMode = .watchAudio) -> [CindyWatchSessionAction] {
    var actions: [CindyWatchSessionAction] = []
    switch state.phoneProximity {
    case .notPaired, .appNotInstalled:
      state.phase = .error
      state.error = .phoneNotPaired
      return actions
    case .awayStandalone:
      if state.standaloneReady {
        state.phase = .connecting
        state.callId = nil
        state.audioMode = .watchAudio
        state.muted = false
        state.error = nil
        state.canResumeWhenPhoneReturns = false
        state.canResumeAfterInterruption = false
        actions.append(.cancelPhoneReconnectGrace)
        actions.append(.cancelWristMutedIdle)
        return actions
      }
      state.phase = .error
      state.error = .phoneAway
      state.canResumeWhenPhoneReturns = true
      return actions
    case .nearbyPairedUnreachable:
      state.phase = .error
      state.error = .phoneUnreachable
      state.canResumeWhenPhoneReturns = true
      return actions
    case .nearbyReachable:
      state.phase = .connecting
      state.callId = nil
      state.audioMode = audioMode
      state.muted = false
      state.error = nil
      state.canResumeWhenPhoneReturns = false
      state.canResumeAfterInterruption = false
      actions.append(.cancelPhoneReconnectGrace)
      actions.append(.cancelWristMutedIdle)
      return actions
    }
  }

  @discardableResult
  public func requestResumeCall(audioMode: CindyWatchAudioMode? = nil) -> [CindyWatchSessionAction] {
    requestStartCall(audioMode: audioMode ?? state.audioMode)
  }

  @discardableResult
  public func applyPhoneCallState(
    callId: String?,
    phase: CindyWatchVoicePhase,
    muted: Bool,
    playbackGeneration: UInt32,
    error: CindyWatchVoiceErrorCode? = nil,
    audioMode: CindyWatchAudioMode? = nil
  ) -> [CindyWatchSessionAction] {
    var actions: [CindyWatchSessionAction] = []
    let callChanged = state.callId != callId
    let nextAudioMode = audioMode ?? state.audioMode
    let audioChanged = callChanged || nextAudioMode != state.audioMode
    let nextGeneration = callChanged ? playbackGeneration : max(state.playbackGeneration, playbackGeneration)
    if audioChanged {
      if state.audioInterrupted && !captureRunning { actions.append(.stopCapture) }
      state.audioInterrupted = false
      state.canResumeWhenPhoneReturns = false
      phaseBeforeAudioInterrupt = nil
      phaseBeforePhoneDrop = nil
      actions.append(.cancelPhoneReconnectGrace)
      syncCapture(false, into: &actions)
    }
    let resetPlayback = audioChanged || nextGeneration != state.playbackGeneration || !phase.isLive || phase == .reconnecting
    state.callId = callId
    state.audioMode = nextAudioMode
    state.phase = phase
    state.muted = muted
    state.playbackGeneration = nextGeneration
    state.error = error

    let shouldRunCapture = phase.isLive
      && state.audioMode == .watchAudio
      && phase != .connecting
      && phase != .reconnecting
      && !state.audioInterrupted
    if resetPlayback {
      actions.append(.stopPlayback)
      state.activePlaybackItemId = nil
      state.activePlaybackPlayedMs = 0
    }
    syncCapture(shouldRunCapture, into: &actions)
    if shouldRunCapture {
      actions.append(.setCaptureMuted(muted))
    }
    syncWristMutedIdle(into: &actions)
    return actions
  }

  public func applyEmptyPhoneSnapshot() -> [CindyWatchSessionAction] {
    guard state.callId != nil else { return [] }
    return applyPhoneCallState(callId: nil, phase: .idle, muted: false, playbackGeneration: 0)
  }

  @discardableResult
  public func handleWristChanged(_ wrist: CindyWatchWristState) -> [CindyWatchSessionAction] {
    guard state.wristState != wrist else { return [] }
    var actions: [CindyWatchSessionAction] = []
    state.wristState = wrist
    state.lowPowerUi = wrist != .raised
    state.emitLiveLevels = wrist == .raised
    syncWristMutedIdle(into: &actions)
    return actions
  }

  @discardableResult
  public func handleProximityChanged(_ proximity: CindyWatchPhoneProximity) -> [CindyWatchSessionAction] {
    guard state.phoneProximity != proximity else { return [] }
    var actions: [CindyWatchSessionAction] = []
    state.phoneProximity = proximity

    if proximity == .nearbyReachable {
      actions.append(.cancelPhoneReconnectGrace)
      if state.phase == .reconnecting {
        state.phase = phaseBeforePhoneDrop ?? .listening
        phaseBeforePhoneDrop = nil
        state.error = nil
        state.canResumeWhenPhoneReturns = false
        if state.audioMode == .watchAudio && !state.audioInterrupted {
          syncCapture(true, into: &actions)
          if state.muted { actions.append(.setCaptureMuted(true)) }
        }
      } else if state.phase == .error && (state.error == .phoneAway || state.error == .phoneUnreachable || state.error == .phoneNotPaired) {
        state.phase = .idle
        state.error = nil
      }
      return actions
    }

    if state.phase.isLive {
      if proximity == .notPaired || proximity == .appNotInstalled {
        syncCapture(false, into: &actions)
        actions.append(.stopPlayback)
        state.phase = .error
        state.error = .phoneNotPaired
        return actions
      }
      if state.phase != .reconnecting {
        phaseBeforePhoneDrop = (state.phase == .speaking || state.phase == .preparing) ? .listening : state.phase
      }
      syncCapture(false, into: &actions)
      actions.append(.stopPlayback)
      actions.append(.schedulePhoneReconnectGrace)
      state.phase = .reconnecting
      state.activePlaybackItemId = nil
      state.activePlaybackPlayedMs = 0
      state.canResumeWhenPhoneReturns = true
    }
    return actions
  }

  @discardableResult
  public func handlePhoneReconnectGraceExpired() -> [CindyWatchSessionAction] {
    guard state.phase == .reconnecting else { return [] }
    var actions: [CindyWatchSessionAction] = []
    phaseBeforePhoneDrop = nil
    syncCapture(false, into: &actions)
    actions.append(.stopPlayback)
    state.phase = .paused
    state.error = state.phoneProximity == .awayStandalone ? .phoneAway : .phoneUnreachable
    state.canResumeWhenPhoneReturns = true
    return actions
  }

  @discardableResult
  public func handleBargeInOrInterrupt() -> [CindyWatchSessionAction] {
    guard let callId = state.callId,
          state.phase == .speaking || state.phase == .preparing || state.phase == .thinking else {
      return []
    }
    state.playbackGeneration &+= 1
    let itemId = state.activePlaybackItemId
    let playedMs = state.activePlaybackPlayedMs
    state.activePlaybackItemId = nil
    state.activePlaybackPlayedMs = 0
    state.phase = .listening
    return [
      .stopPlayback,
      .sendInterrupt(callId: callId, playbackGeneration: state.playbackGeneration, itemId: itemId, playedMs: playedMs),
    ]
  }

  @discardableResult
  public func handlePlaybackProgress(itemId: String, playedMs: Int, finished: Bool) -> [CindyWatchSessionAction] {
    guard state.phase.isLive else { return [] }
    if finished {
      if state.activePlaybackItemId == itemId || state.phase == .speaking {
        state.phase = .listening
        state.activePlaybackItemId = nil
        state.activePlaybackPlayedMs = 0
      }
    } else {
      state.phase = .speaking
      state.activePlaybackItemId = itemId
      state.activePlaybackPlayedMs = playedMs
    }
    return []
  }

  @discardableResult
  public func handleAudioInterruptionBegan() -> [CindyWatchSessionAction] {
    guard state.phase.isLive, state.audioMode == .watchAudio, !state.audioInterrupted else { return [] }
    var actions: [CindyWatchSessionAction] = []
    phaseBeforeAudioInterrupt = (state.phase == .speaking || state.phase == .preparing) ? .listening : state.phase
    mutedBeforeAudioInterrupt = state.muted
    state.audioInterrupted = true
    state.activePlaybackItemId = nil
    state.activePlaybackPlayedMs = 0
    syncCapture(false, into: &actions)
    actions.append(.stopPlayback)
    return actions
  }

  @discardableResult
  public func handleAudioInterruptionEnded(shouldResume: Bool) -> [CindyWatchSessionAction] {
    guard state.audioInterrupted else { return [] }
    var actions: [CindyWatchSessionAction] = []
    state.audioInterrupted = false
    if !shouldResume {
      if let callId = state.callId {
        actions.append(.sendEndCall(callId: callId, reason: "audio_interrupted"))
      }
      state.phase = .paused
      state.canResumeAfterInterruption = true
      state.callId = nil
      phaseBeforeAudioInterrupt = nil
      actions.append(.stopCapture)
      return actions
    }
    let restored = phaseBeforeAudioInterrupt ?? .listening
    phaseBeforeAudioInterrupt = nil
    guard canSendCommands, state.phase.isLive else {
      return [.stopCapture]
    }
    state.phase = restored
    state.canResumeAfterInterruption = false
    state.muted = mutedBeforeAudioInterrupt
    if restored.isLive && restored != .connecting && restored != .reconnecting {
      syncCapture(true, into: &actions)
      if state.muted { actions.append(.setCaptureMuted(true)) }
    }
    return actions
  }

  @discardableResult
  public func handleWristMutedIdleExpired() -> [CindyWatchSessionAction] {
    guard state.phase.isLive, state.muted, state.wristState != .raised else { return [] }
    var actions: [CindyWatchSessionAction] = []
    syncCapture(false, into: &actions)
    actions.append(.stopPlayback)
    if let callId = state.callId {
      actions.append(.sendEndCall(callId: callId, reason: "wrist_idle"))
    }
    state.phase = .paused
    state.callId = nil
    state.muted = false
    return actions
  }

  private func syncCapture(_ running: Bool, into actions: inout [CindyWatchSessionAction]) {
    guard captureRunning != running else { return }
    captureRunning = running
    actions.append(running ? .startCapture : .stopCapture)
  }

  private func syncWristMutedIdle(into actions: inout [CindyWatchSessionAction]) {
    if state.phase.isLive && state.muted && state.wristState != .raised {
      actions.append(.scheduleWristMutedIdle)
    } else {
      actions.append(.cancelWristMutedIdle)
    }
  }
}

public enum CindyWatchPendingEndCommand: Sendable, Equatable {
  case endCall(callId: String, reason: String)
  case cancelStart(startRequestId: String)

  public var payload: [String: Any] {
    switch self {
    case .endCall(let callId, let reason):
      return ["type": "end_call", "callId": callId, "reason": reason]
    case .cancelStart(let startRequestId):
      return ["type": "cancel_start", "startRequestId": startRequestId]
    }
  }

  public func matches(callId: String?, startRequestId: String?) -> Bool {
    switch self {
    case .endCall(let pendingCallId, _):
      return callId == pendingCallId
    case .cancelStart(let pendingStartRequestId):
      return startRequestId == pendingStartRequestId
    }
  }
}

public struct CindyWatchPendingMuteCommand: Sendable, Equatable {
  public let callId: String
  public let muted: Bool
  public let sequence: UInt64

  public init(callId: String, muted: Bool, sequence: UInt64 = 0) {
    self.callId = callId
    self.muted = muted
    self.sequence = sequence
  }

  public var payload: [String: Any] {
    ["type": "set_muted", "callId": callId, "muted": muted]
  }
}

public enum CindyWatchPhoneCallReconciliation: Sendable, Equatable {
  case accept
  case ignoreEndedCall(retryEnd: CindyWatchPendingEndCommand?)
}

public struct CindyWatchMutedReconciliation: Sendable, Equatable {
  public let muted: Bool
  public let retryMute: CindyWatchPendingMuteCommand?
}

public struct CindyWatchPendingPhoneCallControls: Sendable, Equatable {
  public static let maxMuteReconcileRetries = 2
  public private(set) var pendingEnd: CindyWatchPendingEndCommand?
  public private(set) var lastEndedCommand: CindyWatchPendingEndCommand?
  public private(set) var pendingMute: CindyWatchPendingMuteCommand?
  public private(set) var muteNeedsSend = false
  public private(set) var remainingMuteRetries = 0
  private var nextMuteSequence: UInt64 = 0
  private var inFlightCurrentMuteSends = 0
  private var inFlightOppositeMute: CindyWatchPendingMuteCommand?
  private var inFlightOppositeMuteSends = 0
  private var matchedAfterSend = false

  public init() {}

  @discardableResult
  public mutating func recordEnd(_ command: CindyWatchPendingEndCommand) -> CindyWatchPendingEndCommand {
    clearPendingMute()
    pendingEnd = command
    lastEndedCommand = command
    return command
  }

  public mutating func markEndSent(_ command: CindyWatchPendingEndCommand) {
    if pendingEnd == command {
      pendingEnd = nil
    }
  }

  public mutating func requeueFailedEnd(_ command: CindyWatchPendingEndCommand) {
    if lastEndedCommand == command, pendingEnd == nil {
      pendingEnd = command
    }
  }

  @discardableResult
  public mutating func recordMute(callId: String, muted: Bool) -> CindyWatchPendingMuteCommand {
    let sameCall = pendingMute?.callId == callId
    if sameCall, let previous = pendingMute, previous.muted != muted, inFlightCurrentMuteSends > 0 {
      inFlightOppositeMute = previous
      inFlightOppositeMuteSends = inFlightCurrentMuteSends
    } else if !(sameCall && pendingMute?.muted == muted) {
      inFlightOppositeMute = nil
      inFlightOppositeMuteSends = 0
    }
    nextMuteSequence &+= 1
    let command = CindyWatchPendingMuteCommand(callId: callId, muted: muted, sequence: nextMuteSequence)
    pendingMute = command
    muteNeedsSend = true
    inFlightCurrentMuteSends = 0
    matchedAfterSend = false
    remainingMuteRetries = Self.maxMuteReconcileRetries
    return command
  }

  public mutating func markMuteSent(_ command: CindyWatchPendingMuteCommand) {
    if pendingMute == command {
      muteNeedsSend = false
      inFlightCurrentMuteSends += 1
    }
  }

  public mutating func markMuteNeedsSend(_ command: CindyWatchPendingMuteCommand) {
    if pendingMute == command {
      muteNeedsSend = true
      matchedAfterSend = false
    }
  }

  public mutating func markMuteSendFailed(_ command: CindyWatchPendingMuteCommand) {
    if pendingMute == command {
      muteNeedsSend = true
      matchedAfterSend = false
      inFlightCurrentMuteSends = max(0, inFlightCurrentMuteSends - 1)
    } else if inFlightOppositeMute == command {
      inFlightOppositeMuteSends = max(0, inFlightOppositeMuteSends - 1)
      if inFlightOppositeMuteSends == 0 {
        inFlightOppositeMute = nil
        if matchedAfterSend && !muteNeedsSend {
          clearPendingMute()
        }
      }
    }
  }

  public mutating func clearPendingMute() {
    pendingMute = nil
    muteNeedsSend = false
    inFlightCurrentMuteSends = 0
    inFlightOppositeMute = nil
    inFlightOppositeMuteSends = 0
    matchedAfterSend = false
    remainingMuteRetries = 0
  }

  public mutating func handleEmptyLiveSnapshot() {
    clearPendingMute()
    if case .endCall = lastEndedCommand, pendingEnd == nil {
      lastEndedCommand = nil
    }
  }

  public mutating func reconcilePhoneCall(
    callId: String?,
    startRequestId: String?,
    phase: CindyWatchVoicePhase
  ) -> CindyWatchPhoneCallReconciliation {
    if phase.isLive {
      if let pendingEnd, pendingEnd.matches(callId: callId, startRequestId: startRequestId) {
        return .ignoreEndedCall(retryEnd: pendingEnd)
      }
      if let lastEndedCommand, lastEndedCommand.matches(callId: callId, startRequestId: startRequestId) {
        return .ignoreEndedCall(retryEnd: nil)
      }
      return .accept
    }
    if let lastEndedCommand, lastEndedCommand.matches(callId: callId, startRequestId: startRequestId) {
      self.lastEndedCommand = nil
      if let pendingEnd, pendingEnd.matches(callId: callId, startRequestId: startRequestId) {
        self.pendingEnd = nil
      }
    }
    return .accept
  }

  public mutating func noteAcceptedPhoneCall(callId: String?, startRequestId: String?) {
    guard pendingEnd == nil, let lastEndedCommand else { return }
    if !lastEndedCommand.matches(callId: callId, startRequestId: startRequestId) {
      self.lastEndedCommand = nil
    }
  }

  public mutating func reconcileMuted(
    callId: String?,
    phase: CindyWatchVoicePhase,
    reportedMuted: Bool
  ) -> CindyWatchMutedReconciliation {
    guard let pendingMute else {
      return CindyWatchMutedReconciliation(muted: reportedMuted, retryMute: nil)
    }
    if !phase.isLive || pendingMute.callId != callId {
      clearPendingMute()
      return CindyWatchMutedReconciliation(muted: reportedMuted, retryMute: nil)
    }
    if pendingMute.muted == reportedMuted {
      if muteNeedsSend {
        return CindyWatchMutedReconciliation(muted: pendingMute.muted, retryMute: pendingMute)
      }
      if inFlightOppositeMute != nil {
        matchedAfterSend = true
        return CindyWatchMutedReconciliation(muted: pendingMute.muted, retryMute: nil)
      }
      clearPendingMute()
      return CindyWatchMutedReconciliation(muted: reportedMuted, retryMute: nil)
    }
    inFlightOppositeMute = nil
    inFlightOppositeMuteSends = 0
    matchedAfterSend = false
    if muteNeedsSend {
      return CindyWatchMutedReconciliation(muted: pendingMute.muted, retryMute: pendingMute)
    }
    if remainingMuteRetries > 0 {
      remainingMuteRetries -= 1
      return CindyWatchMutedReconciliation(muted: pendingMute.muted, retryMute: pendingMute)
    }
    return CindyWatchMutedReconciliation(muted: pendingMute.muted, retryMute: nil)
  }

  public mutating func reset() {
    pendingEnd = nil
    lastEndedCommand = nil
    clearPendingMute()
  }
}
