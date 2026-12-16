@preconcurrency import AVFAudio
import Foundation
import OSLog
import Speech

struct HoldToTalkTranscript: Equatable, Sendable {
  var settled = ""
  var pending = ""
  var text: String { settled + pending }
}

enum HoldToTalkFailure: Error, Equatable, Sendable {
  case microphoneDenied
  case microphoneUnavailable
  case unsupported
  case recognition

  var code: String {
    switch self {
    case .microphoneDenied: return "micDenied"
    case .microphoneUnavailable: return "micUnavailable"
    case .unsupported: return "unsupported"
    case .recognition: return "recognition"
    }
  }
}

enum HoldToTalkAvailability: String, Sendable {
  case ready
  case needsDownload
  case unsupported
}

enum HoldToTalkSpeechUpdate: Sendable, Equatable {
  case preparing
  case listening
  case text(HoldToTalkTranscript)
}

struct HoldToTalkAudioChunk: @unchecked Sendable {
  let buffer: AVAudioPCMBuffer
  let level: Float
}

struct HoldToTalkAudioFormat: @unchecked Sendable {
  let format: AVAudioFormat
}

struct HoldToTalkPiece: Sendable, Equatable {
  enum Lane: Sendable, Equatable {
    case live
    case accurate
    case only
  }

  var lane: Lane
  var isFinal: Bool
  var text: String
  var start: Double
  var end: Double

  func isCovered(by covered: Double) -> Bool { (start + end) / 2 < covered }
}

struct HoldToTalkTranscriptMerger {
  private var accurate = ""
  private var covered = 0.0
  private var liveFinals: [HoldToTalkPiece] = []
  private var liveVolatile: HoldToTalkPiece?

  mutating func add(_ piece: HoldToTalkPiece) -> HoldToTalkTranscript {
    switch (piece.lane, piece.isFinal) {
    case (.accurate, true), (.only, true):
      accurate += piece.text
      covered = max(covered, piece.end)
      if piece.lane == .only { liveVolatile = nil }
    case (.accurate, false):
      break
    case (.live, true):
      liveFinals.append(piece)
      liveVolatile = nil
    case (.live, false), (.only, false):
      liveVolatile = piece
    }
    liveFinals.removeAll { $0.isCovered(by: covered) }
    if let volatile = liveVolatile, volatile.isCovered(by: covered) { liveVolatile = nil }
    return HoldToTalkTranscript(settled: accurate + liveFinals.map(\.text).joined(), pending: liveVolatile?.text ?? "")
  }
}

@available(iOS 26.0, *)
enum HoldToTalkRecognizer {
  private static let log = Logger(subsystem: "app.cindy.holdtotalk", category: "Recognizer")

  struct Lane: @unchecked Sendable {
    let module: any SpeechModule
    let read: @Sendable (AsyncThrowingStream<HoldToTalkPiece, Error>.Continuation) async throws -> Void
  }

  static func availability(locale: Locale) async -> HoldToTalkAvailability {
    guard let module = await lanes(for: locale).first?.module else { return .unsupported }
    switch await AssetInventory.status(forModules: [module]) {
    case .installed: return .ready
    case .supported, .downloading: return .needsDownload
    case .unsupported: return .unsupported
    @unknown default: return .needsDownload
    }
  }

  static func installAssets(locale: Locale) async throws {
    let modules = await lanes(for: locale).map(\.module)
    guard !modules.isEmpty else { throw HoldToTalkFailure.unsupported }
    guard let request = try await AssetInventory.assetInstallationRequest(supporting: modules) else { return }
    let download = HoldToTalkUncheckedRequest(request: request)
    try await Task.detached { try await download.request.downloadAndInstall() }.value
  }

  static func audioFormat(locale: Locale) async -> HoldToTalkAudioFormat? {
    let modules = await lanes(for: locale).map(\.module)
    guard !modules.isEmpty, let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: modules) else { return nil }
    return HoldToTalkAudioFormat(format: format)
  }

  static func transcribe(_ audio: AsyncStream<HoldToTalkAudioChunk>, locale: Locale) -> AsyncThrowingStream<HoldToTalkSpeechUpdate, Error> {
    AsyncThrowingStream { continuation in
      let work = Task {
        do {
          try await run(audio, locale: locale, continuation: continuation)
          continuation.finish()
        } catch is CancellationError {
          continuation.finish()
        } catch let failure as HoldToTalkFailure {
          continuation.finish(throwing: failure)
        } catch {
          log.error("recognition failed: \(error.localizedDescription, privacy: .public)")
          continuation.finish(throwing: HoldToTalkFailure.recognition)
        }
      }
      continuation.onTermination = { _ in work.cancel() }
    }
  }

  static func lanes(for locale: Locale) async -> [Lane] {
    if SpeechTranscriber.isAvailable, let supported = await SpeechTranscriber.supportedLocale(equivalentTo: locale) {
      let live = SpeechTranscriber(locale: supported, transcriptionOptions: [], reportingOptions: [.volatileResults, .fastResults], attributeOptions: [])
      let accurate = SpeechTranscriber(locale: supported, transcriptionOptions: [], reportingOptions: [], attributeOptions: [])
      return [
        Lane(module: live) { try await read(live.results, lane: .live, into: $0) },
        Lane(module: accurate) { try await read(accurate.results, lane: .accurate, into: $0) },
      ]
    }
    if let supported = await DictationTranscriber.supportedLocale(equivalentTo: locale) {
      let dictation = DictationTranscriber(locale: supported, preset: .progressiveShortDictation)
      return [Lane(module: dictation) { try await read(dictation.results, lane: .only, into: $0) }]
    }
    return []
  }

  private static func run(_ audio: AsyncStream<HoldToTalkAudioChunk>, locale: Locale,
                          continuation: AsyncThrowingStream<HoldToTalkSpeechUpdate, Error>.Continuation) async throws {
    let lanes = await lanes(for: locale)
    let modules = lanes.map(\.module)
    guard !modules.isEmpty else { throw HoldToTalkFailure.unsupported }
    if let request = try await AssetInventory.assetInstallationRequest(supporting: modules) {
      continuation.yield(.preparing)
      try await request.downloadAndInstall()
    }
    let analyzers = modules.map { SpeechAnalyzer(modules: [$0]) }
    let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: modules)
    for analyzer in analyzers {
      try await analyzer.prepareToAnalyze(in: format)
    }
    continuation.yield(.listening)
    let feeds = analyzers.map { _ in AsyncStream.makeStream(of: AnalyzerInput.self) }
    let pump = Task {
      for await chunk in audio {
        for feed in feeds { feed.continuation.yield(AnalyzerInput(buffer: chunk.buffer)) }
      }
      for feed in feeds { feed.continuation.finish() }
    }
    let reader = Task { try await merge(lanes, into: continuation) }
    do {
      for (analyzer, feed) in zip(analyzers, feeds) { try await analyzer.start(inputSequence: feed.stream) }
      await pump.value
      try Task.checkCancellation()
      try await withThrowingTaskGroup(of: Void.self) { group in
        for analyzer in analyzers { group.addTask { try await analyzer.finalizeAndFinishThroughEndOfInput() } }
        try await group.waitForAll()
      }
      try await reader.value
    } catch {
      pump.cancel()
      reader.cancel()
      for analyzer in analyzers { await analyzer.cancelAndFinishNow() }
      throw error
    }
  }

  private static func merge(_ lanes: [Lane], into continuation: AsyncThrowingStream<HoldToTalkSpeechUpdate, Error>.Continuation) async throws {
    let (pieces, sink) = AsyncThrowingStream.makeStream(of: HoldToTalkPiece.self)
    let readers = Task {
      do {
        try await withThrowingTaskGroup(of: Void.self) { group in
          for lane in lanes { group.addTask { try await lane.read(sink) } }
          try await group.waitForAll()
        }
        sink.finish()
      } catch {
        sink.finish(throwing: error)
      }
    }
    defer { readers.cancel() }
    var merger = HoldToTalkTranscriptMerger()
    for try await piece in pieces {
      continuation.yield(.text(merger.add(piece)))
    }
  }

  private static func read<Results: AsyncSequence>(_ results: Results, lane: HoldToTalkPiece.Lane,
                                                   into sink: AsyncThrowingStream<HoldToTalkPiece, Error>.Continuation) async throws
  where Results.Element: SpeechModuleResult {
    for try await result in results {
      sink.yield(HoldToTalkPiece(lane: lane, isFinal: result.isFinal, text: text(of: result),
                                 start: result.range.start.seconds, end: result.range.end.seconds))
    }
  }

  private static func text(of result: some SpeechModuleResult) -> String {
    if let result = result as? SpeechTranscriber.Result { return String(result.text.characters) }
    if let result = result as? DictationTranscriber.Result { return String(result.text.characters) }
    return ""
  }
}

protocol HoldToTalkAudioSource: AnyObject, Sendable {
  func start(format: HoldToTalkAudioFormat) async throws -> AsyncStream<HoldToTalkAudioChunk>
  func stop()
}

final class HoldToTalkAudioConverter: @unchecked Sendable {
  private let converter: AVAudioConverter
  private let output: AVAudioFormat

  init?(from input: AVAudioFormat, to output: AVAudioFormat) {
    guard let converter = AVAudioConverter(from: input, to: output) else { return nil }
    self.converter = converter
    self.output = output
  }

  func convert(_ buffer: AVAudioPCMBuffer) -> HoldToTalkAudioChunk? {
    let ratio = output.sampleRate / buffer.format.sampleRate
    let capacity = AVAudioFrameCount((Double(buffer.frameLength) * ratio).rounded(.up)) + 1
    guard let converted = AVAudioPCMBuffer(pcmFormat: output, frameCapacity: capacity) else { return nil }
    let once = HoldToTalkOneShot(buffer)
    var error: NSError?
    converter.convert(to: converted, error: &error) { _, status in
      guard let input = once.take() else {
        status.pointee = .noDataNow
        return nil
      }
      status.pointee = .haveData
      return input
    }
    guard error == nil, converted.frameLength > 0 else { return nil }
    return HoldToTalkAudioChunk(buffer: converted, level: Self.level(of: converted))
  }

  static func level(of buffer: AVAudioPCMBuffer) -> Float {
    let frames = Int(buffer.frameLength)
    guard frames > 0 else { return 0 }
    var sum: Float = 0
    if let data = buffer.floatChannelData?[0] {
      for index in 0..<frames { sum += data[index] * data[index] }
    } else if let data = buffer.int16ChannelData?[0] {
      for index in 0..<frames {
        let sample = Float(data[index]) / Float(Int16.max)
        sum += sample * sample
      }
    } else {
      return 0
    }
    let rms = (sum / Float(frames)).squareRoot()
    guard rms > 0 else { return 0 }
    let decibels = 20 * log10(rms)
    return min(1, max(0, (decibels + 50) / 40))
  }
}

@available(iOS 26.0, *)
final class HoldToTalkMicrophone: HoldToTalkAudioSource, @unchecked Sendable {
  static let tapFrames: AVAudioFrameCount = 4_800
  private static let log = Logger(subsystem: "app.cindy.holdtotalk", category: "Microphone")
  private let lock = NSLock()
  private var engine: AVAudioEngine?
  private var continuation: AsyncStream<HoldToTalkAudioChunk>.Continuation?
  private var previous: (category: AVAudioSession.Category, mode: AVAudioSession.Mode, options: AVAudioSession.CategoryOptions)?

  func start(format: HoldToTalkAudioFormat) async throws -> AsyncStream<HoldToTalkAudioChunk> {
    switch AVAudioApplication.shared.recordPermission {
    case .denied: throw HoldToTalkFailure.microphoneDenied
    case .undetermined:
      guard await AVAudioApplication.requestRecordPermission() else { throw HoldToTalkFailure.microphoneDenied }
    default: break
    }
    stop()
    let session = AVAudioSession.sharedInstance()
    let saved = (category: session.category, mode: session.mode, options: session.categoryOptions)
    do {
      try session.setCategory(.playAndRecord, mode: .spokenAudio, options: [.duckOthers, .defaultToSpeaker])
      try session.setActive(true, options: .notifyOthersOnDeactivation)
    } catch {
      Self.log.error("audio session unavailable: \(error.localizedDescription, privacy: .public)")
      restore(saved)
      throw HoldToTalkFailure.microphoneUnavailable
    }
    let engine = AVAudioEngine()
    var inputNode: AVAudioInputNode?
    var hardwareFormat: AVAudioFormat?
    do {
      try CindyHoldToTalkObjCException.tryExecute {
        let node = engine.inputNode
        inputNode = node
        hardwareFormat = node.outputFormat(forBus: 0)
      }
    } catch {
      Self.log.error("microphone input unavailable: \(error.localizedDescription, privacy: .public)")
      deactivate(saved)
      throw HoldToTalkFailure.microphoneUnavailable
    }
    guard let input = inputNode,
          let hardware = hardwareFormat,
          hardware.sampleRate > 0, hardware.channelCount > 0,
          let converter = HoldToTalkAudioConverter(from: hardware, to: format.format) else {
      deactivate(saved)
      throw HoldToTalkFailure.microphoneUnavailable
    }
    let (stream, continuation) = AsyncStream.makeStream(of: HoldToTalkAudioChunk.self)
    do {
      try CindyHoldToTalkObjCException.tryExecute {
        input.removeTap(onBus: 0)
        input.installTap(onBus: 0, bufferSize: Self.tapFrames, format: hardware) { buffer, _ in
          if let chunk = converter.convert(buffer) { continuation.yield(chunk) }
        }
        engine.prepare()
      }
      var startError: Error?
      try CindyHoldToTalkObjCException.tryExecute {
        do {
          try engine.start()
        } catch {
          startError = error
        }
      }
      if let startError {
        throw startError
      }
    } catch {
      try? CindyHoldToTalkObjCException.tryExecute {
        input.removeTap(onBus: 0)
        engine.stop()
      }
      deactivate(saved)
      Self.log.error("microphone failed to start: \(error.localizedDescription, privacy: .public)")
      throw HoldToTalkFailure.microphoneUnavailable
    }
    lock.withLock {
      self.engine = engine
      self.continuation = continuation
      self.previous = saved
    }
    return stream
  }

  func stop() {
    let (engine, continuation, saved) = lock.withLock {
      defer {
        self.engine = nil
        self.continuation = nil
        self.previous = nil
      }
      return (self.engine, self.continuation, self.previous)
    }
    guard let engine else { return }
    try? CindyHoldToTalkObjCException.tryExecute {
      engine.inputNode.removeTap(onBus: 0)
      engine.stop()
    }
    continuation?.finish()
    if let saved { deactivate(saved) }
  }

  private func deactivate(_ saved: (category: AVAudioSession.Category, mode: AVAudioSession.Mode, options: AVAudioSession.CategoryOptions)) {
    do {
      try AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    } catch {
      Self.log.warning("audio session deactivate failed: \(error.localizedDescription, privacy: .public)")
    }
    restore(saved)
  }

  private func restore(_ saved: (category: AVAudioSession.Category, mode: AVAudioSession.Mode, options: AVAudioSession.CategoryOptions)) {
    try? AVAudioSession.sharedInstance().setCategory(saved.category, mode: saved.mode, options: saved.options)
  }
}

#if DEBUG
@available(iOS 26.0, *)
final class HoldToTalkFileAudio: HoldToTalkAudioSource, @unchecked Sendable {
  static let chunkSeconds = 0.1
  private let url: URL
  private let lock = NSLock()
  private var task: Task<Void, Never>?
  private var continuation: AsyncStream<HoldToTalkAudioChunk>.Continuation?

  init(url: URL) { self.url = url }

  static func fromEnvironment() -> HoldToTalkFileAudio? {
    guard let path = ProcessInfo.processInfo.environment["CINDY_HOLD_TO_TALK_AUDIO_FILE"], !path.isEmpty else { return nil }
    return HoldToTalkFileAudio(url: URL(fileURLWithPath: path))
  }

  func start(format: HoldToTalkAudioFormat) async throws -> AsyncStream<HoldToTalkAudioChunk> {
    guard let file = try? AVAudioFile(forReading: url),
          let converter = HoldToTalkAudioConverter(from: file.processingFormat, to: format.format) else {
      throw HoldToTalkFailure.microphoneUnavailable
    }
    let (stream, continuation) = AsyncStream.makeStream(of: HoldToTalkAudioChunk.self)
    let frames = AVAudioFrameCount(file.processingFormat.sampleRate * Self.chunkSeconds)
    let silenceFrames = AVAudioFrameCount(format.format.sampleRate * Self.chunkSeconds)
    let output = format.format
    let reader = HoldToTalkUncheckedFile(file: file)
    let task = Task.detached {
      while !Task.isCancelled {
        if let buffer = AVAudioPCMBuffer(pcmFormat: reader.file.processingFormat, frameCapacity: frames),
           (try? reader.file.read(into: buffer, frameCount: frames)) != nil, buffer.frameLength > 0,
           let chunk = converter.convert(buffer) {
          continuation.yield(chunk)
        } else if let silence = AVAudioPCMBuffer(pcmFormat: output, frameCapacity: silenceFrames) {
          silence.frameLength = silenceFrames
          continuation.yield(HoldToTalkAudioChunk(buffer: silence, level: 0))
        }
        try? await Task.sleep(nanoseconds: UInt64(Self.chunkSeconds * 1_000_000_000))
      }
    }
    lock.withLock {
      self.task = task
      self.continuation = continuation
    }
    return stream
  }

  func stop() {
    let (task, continuation) = lock.withLock {
      defer {
        self.task = nil
        self.continuation = nil
      }
      return (self.task, self.continuation)
    }
    task?.cancel()
    continuation?.finish()
  }
}

private struct HoldToTalkUncheckedFile: @unchecked Sendable {
  let file: AVAudioFile
}

enum HoldToTalkScript {
  static func fromEnvironment() -> String? {
    guard let text = ProcessInfo.processInfo.environment["CINDY_HOLD_TO_TALK_TRANSCRIPT"], !text.isEmpty else { return nil }
    return text
  }
}
#endif

@available(iOS 26.0, *)
private struct HoldToTalkUncheckedRequest: @unchecked Sendable {
  let request: AssetInstallationRequest
}

private final class HoldToTalkOneShot: @unchecked Sendable {
  private var buffer: AVAudioPCMBuffer?
  init(_ buffer: AVAudioPCMBuffer) { self.buffer = buffer }
  func take() -> AVAudioPCMBuffer? {
    defer { buffer = nil }
    return buffer
  }
}

enum HoldToTalkPhase: Equatable, Sendable {
  case idle
  case preparing
  case listening
  case finishing
  case failed(HoldToTalkFailure)
}

@available(iOS 18.0, *)
@MainActor
protocol HoldToTalkVoiceBackend: AnyObject {
  var phase: HoldToTalkPhase { get }
  var transcript: HoldToTalkTranscript { get }
  var level: Float { get }
  func begin()
  func finish() async -> String
  func cancel()
}

@available(iOS 26.0, *)
@MainActor @Observable
final class HoldToTalkDictation: HoldToTalkVoiceBackend {
  static let finishWait: Duration = .milliseconds(1_500)
  static let pendingChunks = 100

  private(set) var phase: HoldToTalkPhase = .idle
  private(set) var transcript = HoldToTalkTranscript()
  private(set) var level: Float = 0

  @ObservationIgnored private let source: any HoldToTalkAudioSource
  @ObservationIgnored private let locale: Locale
  @ObservationIgnored private var work: Task<Void, Never>?
  @ObservationIgnored private var stopped = false

  init(source: any HoldToTalkAudioSource, locale: Locale) {
    self.source = source
    self.locale = locale
  }

  func begin() {
    guard phase == .idle, work == nil else { return }
    phase = .preparing
    work = Task { await run() }
  }

  func finish() async -> String {
    if case .failed = phase { return "" }
    guard let work else { return transcript.text }
    if phase != .idle { phase = .finishing }
    stopped = true
    source.stop()
    _ = await Self.wait(for: work, upTo: Self.finishWait)
    if case .failed = phase { return "" }
    phase = .idle
    level = 0
    return transcript.text
  }

  func cancel() {
    stopped = true
    source.stop()
    work?.cancel()
    phase = .idle
    level = 0
  }

  private func run() async {
    do {
      #if DEBUG
      if let script = HoldToTalkScript.fromEnvironment() {
        try await play(script)
        return
      }
      #endif
      if await HoldToTalkRecognizer.availability(locale: locale) == .unsupported { throw HoldToTalkFailure.unsupported }
      var format = await HoldToTalkRecognizer.audioFormat(locale: locale)
      if format == nil {
        try await HoldToTalkRecognizer.installAssets(locale: locale)
        format = await HoldToTalkRecognizer.audioFormat(locale: locale)
      }
      guard let format else { throw HoldToTalkFailure.unsupported }
      try Task.checkCancellation()
      if stopped { return }
      let audio = try await source.start(format: format)
      if stopped {
        source.stop()
        return
      }
      let (engineAudio, feed) = AsyncStream.makeStream(of: HoldToTalkAudioChunk.self, bufferingPolicy: .bufferingNewest(Self.pendingChunks))
      let pump = Task { @MainActor [weak self] in
        for await chunk in audio {
          self?.level = chunk.level
          feed.yield(chunk)
        }
        feed.finish()
      }
      defer { pump.cancel() }
      for try await update in HoldToTalkRecognizer.transcribe(engineAudio, locale: locale) {
        switch update {
        case .preparing: if phase == .preparing || phase == .listening { phase = .preparing }
        case .listening: if phase == .preparing { phase = .listening }
        case let .text(next):
          transcript = next
          if phase == .preparing { phase = .listening }
        }
      }
    } catch is CancellationError {
      return
    } catch {
      source.stop()
      phase = .failed((error as? HoldToTalkFailure) ?? .recognition)
    }
  }

  #if DEBUG
  private func play(_ script: String) async throws {
    phase = .listening
    var shown = ""
    for character in script {
      try await Task.sleep(for: .milliseconds(90))
      if stopped { return }
      shown.append(character)
      transcript = HoldToTalkTranscript(settled: "", pending: shown)
      level = Float.random(in: 0.25...0.8)
    }
    transcript = HoldToTalkTranscript(settled: shown, pending: "")
    while !stopped {
      try await Task.sleep(for: .milliseconds(100))
      level = Float.random(in: 0.05...0.2)
    }
  }
  #endif

  private static func wait(for task: Task<Void, Never>, upTo limit: Duration) async -> Bool {
    await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
      let first = HoldToTalkFirstResult(continuation)
      let timer = Task {
        guard (try? await Task.sleep(for: limit)) != nil, first.resolve(false) else { return }
        task.cancel()
      }
      Task {
        await task.value
        if first.resolve(true) { timer.cancel() }
      }
    }
  }
}

private final class HoldToTalkFirstResult: @unchecked Sendable {
  private let lock = NSLock()
  private var continuation: CheckedContinuation<Bool, Never>?

  init(_ continuation: CheckedContinuation<Bool, Never>) { self.continuation = continuation }

  func resolve(_ value: Bool) -> Bool {
    let pending = lock.withLock { () -> CheckedContinuation<Bool, Never>? in
      defer { continuation = nil }
      return continuation
    }
    guard let pending else { return false }
    pending.resume(returning: value)
    return true
  }
}

@available(iOS 26.0, *)
final class HoldToTalkPcmAudioSource: HoldToTalkAudioSource, @unchecked Sendable {
  private let inputSampleRate: Double
  private let lock = NSLock()
  private var converter: HoldToTalkAudioConverter?
  private var inputFormat: AVAudioFormat?
  private var outputFormat: AVAudioFormat?
  private var continuation: AsyncStream<HoldToTalkAudioChunk>.Continuation?
  private var pendingChunks: [Data] = []
  private var stopped = false

  init(inputSampleRate: Double) {
    self.inputSampleRate = inputSampleRate > 0 ? inputSampleRate : 16_000
  }

  func start(format: HoldToTalkAudioFormat) async throws -> AsyncStream<HoldToTalkAudioChunk> {
    guard let pcmFormat = AVAudioFormat(
      commonFormat: .pcmFormatInt16,
      sampleRate: inputSampleRate,
      channels: 1,
      interleaved: true
    ) else {
      throw HoldToTalkFailure.microphoneUnavailable
    }
    let audioConverter = pcmFormat.isEqual(format.format)
      ? nil
      : HoldToTalkAudioConverter(from: pcmFormat, to: format.format)
    if !pcmFormat.isEqual(format.format), audioConverter == nil {
      throw HoldToTalkFailure.microphoneUnavailable
    }
    let (stream, continuation) = AsyncStream.makeStream(of: HoldToTalkAudioChunk.self)
    let shouldFinish: Bool = lock.withLock {
      if self.stopped {
        return true
      }
      self.inputFormat = pcmFormat
      self.outputFormat = format.format
      self.converter = audioConverter
      self.continuation = continuation
      let buffered = self.pendingChunks
      self.pendingChunks.removeAll()
      for data in buffered {
        emitLocked(
          data: data,
          inputFormat: pcmFormat,
          outputFormat: format.format,
          converter: audioConverter,
          continuation: continuation
        )
      }
      return false
    }
    if shouldFinish {
      continuation.finish()
    }
    return stream
  }

  func append(pcm16: Data) {
    guard !pcm16.isEmpty else { return }
    lock.withLock {
      if self.stopped { return }
      guard let inputFormat = self.inputFormat,
            let outputFormat = self.outputFormat,
            let continuation = self.continuation else {
        if self.pendingChunks.count < 160 {
          self.pendingChunks.append(pcm16)
        }
        return
      }
      emitLocked(
        data: pcm16,
        inputFormat: inputFormat,
        outputFormat: outputFormat,
        converter: self.converter,
        continuation: continuation
      )
    }
  }

  func stop() {
    let continuation: AsyncStream<HoldToTalkAudioChunk>.Continuation? = lock.withLock {
      self.stopped = true
      self.pendingChunks.removeAll()
      self.converter = nil
      self.inputFormat = nil
      self.outputFormat = nil
      defer { self.continuation = nil }
      return self.continuation
    }
    continuation?.finish()
  }

  private func emitLocked(
    data: Data,
    inputFormat: AVAudioFormat,
    outputFormat: AVAudioFormat,
    converter: HoldToTalkAudioConverter?,
    continuation: AsyncStream<HoldToTalkAudioChunk>.Continuation
  ) {
    let frameCount = data.count / MemoryLayout<Int16>.size
    guard frameCount > 0,
          let buffer = AVAudioPCMBuffer(pcmFormat: inputFormat, frameCapacity: AVAudioFrameCount(frameCount)),
          let destination = buffer.int16ChannelData?[0] else { return }
    buffer.frameLength = AVAudioFrameCount(frameCount)
    data.withUnsafeBytes { raw in
      guard let base = raw.baseAddress else { return }
      memcpy(destination, base, frameCount * MemoryLayout<Int16>.size)
    }
    if let converter {
      if let chunk = converter.convert(buffer) {
        continuation.yield(chunk)
      }
    } else if buffer.format.isEqual(outputFormat) {
      continuation.yield(HoldToTalkAudioChunk(buffer: buffer, level: HoldToTalkAudioConverter.level(of: buffer)))
    }
  }
}

@available(iOS 26.0, *)
@MainActor
final class HoldToTalkPcmSessionManager {
  static let shared = HoldToTalkPcmSessionManager()

  private final class ActiveSession {
    let id: String
    let source: HoldToTalkPcmAudioSource
    var transcript = HoldToTalkTranscript()
    var work: Task<Void, Never>?
    var stopped = false

    init(id: String, source: HoldToTalkPcmAudioSource) {
      self.id = id
      self.source = source
    }
  }

  private var sessions: [String: ActiveSession] = [:]
  private var startingSessionIds: Set<String> = []
  private var cancelledSessionIds: Set<String> = []

  func prepareAssets(locale: Locale) async -> Bool {
    do {
      try await HoldToTalkRecognizer.installAssets(locale: locale)
      return true
    } catch {
      return false
    }
  }

  func start(
    sessionId: String,
    locale: Locale,
    sampleRate: Double,
    allowDownload: Bool,
    onUpdate: @escaping @MainActor (String, HoldToTalkTranscript, Bool) -> Void,
    onError: @escaping @MainActor (String, HoldToTalkFailure) -> Void
  ) async -> Bool {
    if let existing = sessions.removeValue(forKey: sessionId) {
      existing.stopped = true
      existing.source.stop()
      existing.work?.cancel()
    }
    cancelledSessionIds.remove(sessionId)
    startingSessionIds.insert(sessionId)
    defer {
      startingSessionIds.remove(sessionId)
      cancelledSessionIds.remove(sessionId)
    }

    let status = await HoldToTalkRecognizer.availability(locale: locale)
    if cancelledSessionIds.remove(sessionId) != nil { return false }
    switch status {
    case .unsupported:
      return false
    case .needsDownload:
      if !allowDownload { return false }
    case .ready:
      break
    }

    var format = await HoldToTalkRecognizer.audioFormat(locale: locale)
    if cancelledSessionIds.remove(sessionId) != nil { return false }
    if format == nil {
      guard allowDownload else { return false }
      do {
        try await HoldToTalkRecognizer.installAssets(locale: locale)
        if cancelledSessionIds.remove(sessionId) != nil { return false }
        format = await HoldToTalkRecognizer.audioFormat(locale: locale)
        if cancelledSessionIds.remove(sessionId) != nil { return false }
      } catch {
        return false
      }
    }
    guard let audioFormat = format else { return false }

    let source = HoldToTalkPcmAudioSource(inputSampleRate: sampleRate)
    let stream: AsyncStream<HoldToTalkAudioChunk>
    do {
      stream = try await source.start(format: audioFormat)
    } catch {
      return false
    }
    if cancelledSessionIds.remove(sessionId) != nil {
      source.stop()
      return false
    }

    let session = ActiveSession(id: sessionId, source: source)
    sessions[sessionId] = session

    session.work = Task { @MainActor [weak self, weak session] in
      do {
        for try await update in HoldToTalkRecognizer.transcribe(stream, locale: locale) {
          guard let self, let session, self.sessions[sessionId] === session else { return }
          if case let .text(next) = update {
            session.transcript = next
            onUpdate(sessionId, next, false)
          }
        }
      } catch is CancellationError {
        return
      } catch {
        guard let self, let session, self.sessions[sessionId] === session, !session.stopped else { return }
        onError(sessionId, (error as? HoldToTalkFailure) ?? .recognition)
      }
    }
    return true
  }

  func append(sessionId: String, base64Pcm16: String) {
    guard let session = sessions[sessionId],
          !session.stopped,
          let data = Data(base64Encoded: base64Pcm16) else { return }
    session.source.append(pcm16: data)
  }

  func finish(sessionId: String, timeoutMs: Double) async -> String {
    guard let session = sessions[sessionId] else { return "" }
    session.stopped = true
    session.source.stop()
    if let work = session.work {
      let clamped = max(150, min(timeoutMs.isFinite ? timeoutMs : 1_200, 5_000))
      _ = await Self.wait(for: work, upTo: .milliseconds(Int64(clamped)))
    }
    let finalText = session.transcript.text
    if sessions[sessionId] === session {
      sessions.removeValue(forKey: sessionId)
    }
    return finalText
  }

  func cancel(sessionId: String) {
    if let session = sessions.removeValue(forKey: sessionId) {
      session.stopped = true
      session.source.stop()
      session.work?.cancel()
    } else if startingSessionIds.contains(sessionId) {
      cancelledSessionIds.insert(sessionId)
    }
  }

  private static func wait(for task: Task<Void, Never>, upTo limit: Duration) async -> Bool {
    await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
      let first = HoldToTalkFirstResult(continuation)
      let timer = Task {
        guard (try? await Task.sleep(for: limit)) != nil, first.resolve(false) else { return }
        task.cancel()
      }
      Task {
        await task.value
        if first.resolve(true) { timer.cancel() }
      }
    }
  }
}
