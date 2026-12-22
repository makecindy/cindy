@preconcurrency import AVFoundation
import Foundation
import Speech

private let outputLock = NSLock()

private func emitJSON(_ object: [String: Any]) {
  guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]) else {
    return
  }
  outputLock.withLock {
    FileHandle.standardOutput.write(data + Data([10]))
  }
}

private func resolveLocale(_ identifier: String) -> Locale {
  let trimmed = identifier.trimmingCharacters(in: .whitespacesAndNewlines)
  return trimmed.isEmpty ? Locale.current : Locale(identifier: trimmed)
}

struct TranscriptSnapshot: Equatable, Sendable {
  var settled = ""
  var pending = ""
  var previewTail = ""
  var submission: String { settled + pending }
  var text: String { submission + previewTail }

  func transcriptEvent(sessionId: String) -> [String: Any] {
    var event: [String: Any] = [
      "type": "transcript",
      "sessionId": sessionId,
      "settled": settled,
      "pending": pending + previewTail,
      "text": text,
      "isFinal": false,
    ]
    if !previewTail.isEmpty { event["submissionText"] = submission }
    return event
  }
}

struct SpeechTranscriptStream {
  enum Phase { case listening, finishing, closed }
  private(set) var phase: Phase = .listening
  private var snapshot = TranscriptSnapshot()

  mutating func update(_ next: TranscriptSnapshot) -> Bool {
    guard phase != .closed, snapshot != next else { return false }
    snapshot = next
    return true
  }

  mutating func finishInput() {
    if phase == .listening { phase = .finishing }
  }

  @discardableResult
  mutating func close() -> String {
    phase = .closed
    return snapshot.submission
  }
}

private final class OneShotBuffer: @unchecked Sendable {
  private var buffer: AVAudioPCMBuffer?
  init(_ buffer: AVAudioPCMBuffer) { self.buffer = buffer }
  func take() -> AVAudioPCMBuffer? {
    defer { buffer = nil }
    return buffer
  }
}

private final class PcmConverter: @unchecked Sendable {
  private let converter: AVAudioConverter
  private let output: AVAudioFormat

  init?(from input: AVAudioFormat, to output: AVAudioFormat) {
    guard let converter = AVAudioConverter(from: input, to: output) else { return nil }
    self.converter = converter
    self.output = output
  }

  func convert(_ buffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
    let ratio = output.sampleRate / buffer.format.sampleRate
    let capacity = AVAudioFrameCount((Double(buffer.frameLength) * ratio).rounded(.up)) + 1
    guard let converted = AVAudioPCMBuffer(pcmFormat: output, frameCapacity: capacity) else { return nil }
    let once = OneShotBuffer(buffer)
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
    return converted
  }
}

private func makeInt16Buffer(data: Data, format: AVAudioFormat) -> AVAudioPCMBuffer? {
  let frameCount = data.count / MemoryLayout<Int16>.size
  guard frameCount > 0,
        let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(frameCount)),
        let destination = buffer.int16ChannelData?[0] else {
    return nil
  }
  buffer.frameLength = AVAudioFrameCount(frameCount)
  data.withUnsafeBytes { raw in
    guard let base = raw.baseAddress else { return }
    memcpy(destination, base, frameCount * MemoryLayout<Int16>.size)
  }
  return buffer
}

struct SpeechPiece: Sendable, Equatable {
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
}

struct SpeechTranscriptMerger {
  private var aligned = ""
  private var alignedEnd = 0.0
  private var accurate: [SpeechPiece] = []
  private var live: [SpeechPiece] = []

  private var preview = TranscriptSnapshot()
  private var previewEnd = 0.0

  mutating func add(_ piece: SpeechPiece) -> TranscriptSnapshot {
    if piece.lane == .accurate {
      guard piece.isFinal, piece.end > (accurate.last?.end ?? alignedEnd),
            !piece.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return preview }
    }
    var next = merge(piece)
    if piece.end < previewEnd, !next.submission.isEmpty, preview.text.hasPrefix(next.submission) {
      next.previewTail = String(preview.text.dropFirst(next.submission.count))
    } else {
      previewEnd = max(piece.end, live.last?.end ?? 0, accurate.last?.end ?? alignedEnd)
    }
    preview = next
    return next
  }

  private mutating func merge(_ piece: SpeechPiece) -> TranscriptSnapshot {
    if piece.lane == .only {
      if piece.isFinal { aligned += piece.text }
      return TranscriptSnapshot(settled: aligned, pending: piece.isFinal ? "" : piece.text)
    }
    if piece.lane == .accurate {
      accurate.append(piece)
    } else if piece.end > alignedEnd {
      live.removeAll { !$0.isFinal && $0.start < piece.end && piece.start < $0.end }
      let index = live.firstIndex { $0.start >= piece.start } ?? live.endIndex
      if index == live.endIndex || live[index].start != piece.start {
        live.insert(piece, at: index)
      }
    }

    let covered = accurate.last?.end ?? alignedEnd
    guard let tail = live.first(where: { $0.end > covered }) else {
      return TranscriptSnapshot(settled: aligned + accurate.map(\.text).joined())
    }

    if let boundary = accurate.lastIndex(where: { candidate in
      candidate.end <= tail.start && !live.contains { $0.start < candidate.end && candidate.end < $0.end }
    }) {
      alignedEnd = accurate[boundary].end
      aligned += accurate[...boundary].map(\.text).joined()
      accurate.removeFirst(boundary + 1)
      live.removeAll { $0.end <= alignedEnd }
    }
    let pending = live.firstIndex { !$0.isFinal } ?? live.endIndex
    return TranscriptSnapshot(
      settled: aligned + live[..<pending].map(\.text).joined(),
      pending: live[pending...].map(\.text).joined()
    )
  }
}

#if compiler(>=6.2)
@available(macOS 26.0, *)
private struct UncheckedAssetRequest: @unchecked Sendable {
  let request: AssetInstallationRequest
}

@available(macOS 26.0, *)
private enum ModernSpeechBackend {
  struct Lane: @unchecked Sendable {
    let module: any SpeechModule
    let read: @Sendable (AsyncThrowingStream<SpeechPiece, Error>.Continuation) async throws -> Void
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

  static func availability(locale: Locale) async -> String {
    guard let module = await lanes(for: locale).first?.module else { return "unsupported" }
    switch await AssetInventory.status(forModules: [module]) {
    case .installed: return "ready"
    case .supported, .downloading: return "needsDownload"
    case .unsupported: return "unsupported"
    @unknown default: return "needsDownload"
    }
  }

  static func prepareAssets(locale: Locale) async -> Bool {
    let modules = await lanes(for: locale).map(\.module)
    guard !modules.isEmpty else { return false }
    do {
      guard let request = try await AssetInventory.assetInstallationRequest(supporting: modules) else { return true }
      let download = UncheckedAssetRequest(request: request)
      try await Task.detached { try await download.request.downloadAndInstall() }.value
      return true
    } catch {
      return false
    }
  }

  private static func read<Results: AsyncSequence>(
    _ results: Results,
    lane: SpeechPiece.Lane,
    into sink: AsyncThrowingStream<SpeechPiece, Error>.Continuation
  ) async throws where Results.Element: SpeechModuleResult {
    for try await result in results {
      sink.yield(SpeechPiece(
        lane: lane,
        isFinal: result.isFinal,
        text: text(of: result),
        start: result.range.start.seconds,
        end: result.range.end.seconds
      ))
    }
  }

  private static func text(of result: some SpeechModuleResult) -> String {
    if let result = result as? SpeechTranscriber.Result { return String(result.text.characters) }
    if let result = result as? DictationTranscriber.Result { return String(result.text.characters) }
    return ""
  }

  static func merge(
    _ lanes: [Lane],
    onUpdate: @escaping @Sendable (TranscriptSnapshot) -> Void
  ) async throws {
    let (pieces, sink) = AsyncThrowingStream.makeStream(of: SpeechPiece.self)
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
    var merger = SpeechTranscriptMerger()
    for try await piece in pieces {
      onUpdate(merger.add(piece))
    }
  }
}
#endif

private final class FirstWaiter: @unchecked Sendable {
  private let lock = NSLock()
  private var continuation: CheckedContinuation<Bool, Never>?

  init(_ continuation: CheckedContinuation<Bool, Never>) {
    self.continuation = continuation
  }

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

private func waitForTask(_ task: Task<Void, Never>, upToMs timeoutMs: Double) async {
  let clamped = max(150, min(timeoutMs.isFinite ? timeoutMs : 1_200, 5_000))
  _ = await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
    let first = FirstWaiter(continuation)
    let timer = Task {
      try? await Task.sleep(nanoseconds: UInt64(clamped * 1_000_000))
      if first.resolve(false) { task.cancel() }
    }
    Task {
      await task.value
      if first.resolve(true) { timer.cancel() }
    }
  }
}

private protocol ActiveSpeechSession: AnyObject, Sendable {
  func append(pcm16: Data)
  func finish(timeoutMs: Double) async -> String
  func cancel()
}

#if compiler(>=6.2)
@available(macOS 26.0, *)
private final class ModernActiveSession: ActiveSpeechSession, @unchecked Sendable {
  private let sessionId: String
  private let inputFormat: AVAudioFormat
  private let outputFormat: AVAudioFormat
  private let converter: PcmConverter?
  private let lock = NSLock()
  private var continuation: AsyncStream<AVAudioPCMBuffer>.Continuation?
  private var work: Task<Void, Never>?
  private var transcript = SpeechTranscriptStream()

  init?(
    sessionId: String,
    locale: Locale,
    sampleRate: Double,
    lanes: [ModernSpeechBackend.Lane],
    outputFormat: AVAudioFormat
  ) {
    let normalizedRate = sampleRate > 0 ? sampleRate : 16_000
    guard let pcmFormat = AVAudioFormat(
      commonFormat: .pcmFormatInt16,
      sampleRate: normalizedRate,
      channels: 1,
      interleaved: true
    ) else {
      return nil
    }
    let audioConverter = pcmFormat.isEqual(outputFormat) ? nil : PcmConverter(from: pcmFormat, to: outputFormat)
    if !pcmFormat.isEqual(outputFormat), audioConverter == nil {
      return nil
    }
    self.sessionId = sessionId
    self.inputFormat = pcmFormat
    self.outputFormat = outputFormat
    self.converter = audioConverter

    let (stream, continuation) = AsyncStream.makeStream(of: AVAudioPCMBuffer.self, bufferingPolicy: .bufferingNewest(200))
    self.continuation = continuation

    let modules = lanes.map(\.module)
    self.work = Task { [weak self] in
      let analyzers = modules.map { SpeechAnalyzer(modules: [$0]) }
      let feeds = analyzers.map { _ in AsyncStream.makeStream(of: AnalyzerInput.self) }
      let pump = Task {
        for await buffer in stream {
          for feed in feeds { feed.continuation.yield(AnalyzerInput(buffer: buffer)) }
        }
        for feed in feeds { feed.continuation.finish() }
      }
      let reader = Task {
        try await ModernSpeechBackend.merge(lanes) { [weak self] next in
          guard let self else { return }
          let active = self.lock.withLock { self.transcript.update(next) }
          if active {
            emitJSON(next.transcriptEvent(sessionId: self.sessionId))
          }
        }
      }
      do {
        for analyzer in analyzers {
          try await analyzer.prepareToAnalyze(in: outputFormat)
        }
        for (analyzer, feed) in zip(analyzers, feeds) {
          try await analyzer.start(inputSequence: feed.stream)
        }
        await pump.value
        try Task.checkCancellation()
        try await withThrowingTaskGroup(of: Void.self) { group in
          for analyzer in analyzers {
            group.addTask { try await analyzer.finalizeAndFinishThroughEndOfInput() }
          }
          try await group.waitForAll()
        }
        try await reader.value
      } catch is CancellationError {
        pump.cancel()
        reader.cancel()
        for analyzer in analyzers { await analyzer.cancelAndFinishNow() }
      } catch {
        pump.cancel()
        reader.cancel()
        for analyzer in analyzers { await analyzer.cancelAndFinishNow() }
        let shouldReport = self?.lock.withLock { self?.transcript.phase == .listening } ?? false
        if shouldReport {
          emitJSON([
            "type": "error",
            "sessionId": sessionId,
            "reason": error.localizedDescription,
          ])
        }
      }
    }
  }

  func append(pcm16: Data) {
    guard !pcm16.isEmpty else { return }
    let target = lock.withLock { continuation }
    guard let target, let buffer = makeInt16Buffer(data: pcm16, format: inputFormat) else { return }
    if let converter {
      if let converted = converter.convert(buffer) {
        target.yield(converted)
      }
    } else if buffer.format.isEqual(outputFormat) {
      target.yield(buffer)
    }
  }

  func finish(timeoutMs: Double) async -> String {
    let (cont, task) = lock.withLock { () -> (AsyncStream<AVAudioPCMBuffer>.Continuation?, Task<Void, Never>?) in
      transcript.finishInput()
      let c = continuation
      continuation = nil
      return (c, work)
    }
    cont?.finish()
    if let task {
      await waitForTask(task, upToMs: timeoutMs)
    }
    return lock.withLock { transcript.close() }
  }

  func cancel() {
    let (cont, task) = lock.withLock { () -> (AsyncStream<AVAudioPCMBuffer>.Continuation?, Task<Void, Never>?) in
      transcript.close()
      let c = continuation
      continuation = nil
      let t = work
      work = nil
      return (c, t)
    }
    cont?.finish()
    task?.cancel()
  }
}
#endif

private final class LegacySfSpeechSession: ActiveSpeechSession, @unchecked Sendable {
  private let sessionId: String
  private let recognizer: SFSpeechRecognizer
  private let callbackQueue: OperationQueue
  private let inputFormat: AVAudioFormat
  private let request: SFSpeechAudioBufferRecognitionRequest
  private let lock = NSLock()
  private var task: SFSpeechRecognitionTask?
  private var latestText = ""
  private var stopped = false
  private var finished = false
  private var finishWaiters: [CheckedContinuation<String, Never>] = []

  init?(sessionId: String, recognizer: SFSpeechRecognizer, sampleRate: Double) {
    let normalizedRate = sampleRate > 0 ? sampleRate : 16_000
    guard let pcmFormat = AVAudioFormat(
      commonFormat: .pcmFormatInt16,
      sampleRate: normalizedRate,
      channels: 1,
      interleaved: true
    ) else {
      return nil
    }
    self.sessionId = sessionId
    self.recognizer = recognizer
    let queue = OperationQueue()
    queue.name = "com.cindy.speech.legacy"
    queue.maxConcurrentOperationCount = 1
    recognizer.queue = queue
    self.callbackQueue = queue
    self.inputFormat = pcmFormat
    let req = SFSpeechAudioBufferRecognitionRequest()
    req.requiresOnDeviceRecognition = true
    req.shouldReportPartialResults = true
    self.request = req
    self.task = recognizer.recognitionTask(with: req) { [weak self] result, error in
      guard let self else { return }
      if let result {
        let text = result.bestTranscription.formattedString
        let isFinal = result.isFinal
        let (shouldEmit, waiters) = self.lock.withLock { () -> (Bool, [CheckedContinuation<String, Never>]) in
          self.latestText = text
          if isFinal {
            self.finished = true
            let w = self.finishWaiters
            self.finishWaiters.removeAll()
            return (!self.stopped, w)
          }
          return (!self.stopped, [])
        }
        if shouldEmit {
          emitJSON([
            "type": "transcript",
            "sessionId": self.sessionId,
            "settled": isFinal ? text : "",
            "pending": isFinal ? "" : text,
            "text": text,
            "isFinal": isFinal,
          ])
        }
        for waiter in waiters { waiter.resume(returning: text) }
        return
      }
      if let error {
        let (shouldEmit, text, waiters) = self.lock.withLock { () -> (Bool, String, [CheckedContinuation<String, Never>]) in
          self.finished = true
          let w = self.finishWaiters
          self.finishWaiters.removeAll()
          return (!self.stopped, self.latestText, w)
        }
        if shouldEmit {
          emitJSON([
            "type": "error",
            "sessionId": self.sessionId,
            "reason": error.localizedDescription,
          ])
        }
        for waiter in waiters { waiter.resume(returning: text) }
      }
    }
  }

  func append(pcm16: Data) {
    guard !pcm16.isEmpty else { return }
    let canAppend = lock.withLock { !stopped && !finished }
    guard canAppend, let buffer = makeInt16Buffer(data: pcm16, format: inputFormat) else { return }
    request.append(buffer)
  }

  func finish(timeoutMs: Double) async -> String {
    let clamped = max(150, min(timeoutMs.isFinite ? timeoutMs : 1_200, 5_000))
    let immediate: String? = lock.withLock {
      stopped = true
      if finished { return latestText }
      return nil
    }
    request.endAudio()
    if let immediate {
      task?.cancel()
      task = nil
      return immediate
    }
    let result = await withCheckedContinuation { (continuation: CheckedContinuation<String, Never>) in
      let alreadyDone: String? = lock.withLock {
        if finished { return latestText }
        finishWaiters.append(continuation)
        return nil
      }
      if let alreadyDone {
        continuation.resume(returning: alreadyDone)
        return
      }
      Task { [weak self] in
        try? await Task.sleep(nanoseconds: UInt64(clamped * 1_000_000))
        guard let self else { return }
        let (text, waiters) = self.lock.withLock { () -> (String, [CheckedContinuation<String, Never>]) in
          self.finished = true
          let w = self.finishWaiters
          self.finishWaiters.removeAll()
          return (self.latestText, w)
        }
        for waiter in waiters { waiter.resume(returning: text) }
      }
    }
    task?.cancel()
    task = nil
    return result
  }

  func cancel() {
    let (text, waiters) = lock.withLock { () -> (String, [CheckedContinuation<String, Never>]) in
      stopped = true
      finished = true
      let w = finishWaiters
      finishWaiters.removeAll()
      return (latestText, w)
    }
    request.endAudio()
    task?.cancel()
    task = nil
    for waiter in waiters { waiter.resume(returning: text) }
  }
}

private actor SpeechSessionCoordinator {
  private var sessions: [String: any ActiveSpeechSession] = [:]
  private var startingSessionIds: Set<String> = []
  private var cancelledSessionIds: Set<String> = []

  func registerPendingStart(sessionId: String) {
    if let existing = sessions.removeValue(forKey: sessionId) {
      existing.cancel()
    }
    cancelledSessionIds.remove(sessionId)
    startingSessionIds.insert(sessionId)
  }

  func availability(localeIdentifier: String) async -> (String, String) {
    let locale = resolveLocale(localeIdentifier)
    #if compiler(>=6.2)
    if #available(macOS 26.0, *) {
      let status = await ModernSpeechBackend.availability(locale: locale)
      return (status, "speechAnalyzer")
    }
    #endif
    if SFSpeechRecognizer.authorizationStatus() == .authorized,
       let recognizer = SFSpeechRecognizer(locale: locale),
       recognizer.isAvailable,
       recognizer.supportsOnDeviceRecognition {
      return ("ready", "sfSpeech")
    }
    return ("unsupported", "none")
  }

  func prepare(localeIdentifier: String) async -> Bool {
    let locale = resolveLocale(localeIdentifier)
    #if compiler(>=6.2)
    if #available(macOS 26.0, *) {
      return await ModernSpeechBackend.prepareAssets(locale: locale)
    }
    #endif
    return false
  }

  func start(
    sessionId: String,
    localeIdentifier: String,
    sampleRate: Double,
    allowDownload: Bool
  ) async -> (Bool, String) {
    defer {
      startingSessionIds.remove(sessionId)
      cancelledSessionIds.remove(sessionId)
    }
    if cancelledSessionIds.remove(sessionId) != nil {
      return (false, "none")
    }
    let locale = resolveLocale(localeIdentifier)
    #if compiler(>=6.2)
    if #available(macOS 26.0, *) {
      let status = await ModernSpeechBackend.availability(locale: locale)
      if cancelledSessionIds.remove(sessionId) != nil { return (false, "speechAnalyzer") }
      if status == "unsupported" { return (false, "speechAnalyzer") }
      if status == "needsDownload" && !allowDownload { return (false, "speechAnalyzer") }
      let lanes = await ModernSpeechBackend.lanes(for: locale)
      if cancelledSessionIds.remove(sessionId) != nil { return (false, "speechAnalyzer") }
      let modules = lanes.map(\.module)
      guard !modules.isEmpty else { return (false, "speechAnalyzer") }
      var format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: modules)
      if cancelledSessionIds.remove(sessionId) != nil { return (false, "speechAnalyzer") }
      if format == nil {
        guard allowDownload else { return (false, "speechAnalyzer") }
        let installed = await ModernSpeechBackend.prepareAssets(locale: locale)
        if cancelledSessionIds.remove(sessionId) != nil { return (false, "speechAnalyzer") }
        guard installed else { return (false, "speechAnalyzer") }
        format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: modules)
        if cancelledSessionIds.remove(sessionId) != nil { return (false, "speechAnalyzer") }
      }
      guard let audioFormat = format,
            let session = ModernActiveSession(
              sessionId: sessionId,
              locale: locale,
              sampleRate: sampleRate,
              lanes: lanes,
              outputFormat: audioFormat
            ) else {
        return (false, "speechAnalyzer")
      }
      if cancelledSessionIds.remove(sessionId) != nil {
        session.cancel()
        return (false, "speechAnalyzer")
      }
      sessions[sessionId] = session
      return (true, "speechAnalyzer")
    }
    #endif
    if cancelledSessionIds.remove(sessionId) != nil { return (false, "none") }
    if SFSpeechRecognizer.authorizationStatus() == .authorized,
       let recognizer = SFSpeechRecognizer(locale: locale),
       recognizer.isAvailable,
       recognizer.supportsOnDeviceRecognition,
       let session = LegacySfSpeechSession(sessionId: sessionId, recognizer: recognizer, sampleRate: sampleRate) {
      sessions[sessionId] = session
      return (true, "sfSpeech")
    }
    return (false, "none")
  }

  func append(sessionId: String, base64Pcm16: String) {
    guard let session = sessions[sessionId],
          let data = Data(base64Encoded: base64Pcm16) else {
      return
    }
    session.append(pcm16: data)
  }

  func finish(sessionId: String, timeoutMs: Double) async -> String {
    guard let session = sessions.removeValue(forKey: sessionId) else { return "" }
    return await session.finish(timeoutMs: timeoutMs)
  }

  func cancel(sessionId: String) {
    if let session = sessions.removeValue(forKey: sessionId) {
      session.cancel()
    } else if startingSessionIds.contains(sessionId) {
      cancelledSessionIds.insert(sessionId)
    }
  }

  func cancelAll() {
    for sessionId in startingSessionIds {
      cancelledSessionIds.insert(sessionId)
    }
    let active = Array(sessions.values)
    sessions.removeAll()
    for session in active {
      session.cancel()
    }
  }
}

private func runMainLoop() async {
  let coordinator = SpeechSessionCoordinator()
  emitJSON(["type": "ready"])

  let stdinStream = AsyncStream<String> { continuation in
    DispatchQueue.global(qos: .userInitiated).async {
      while let line = readLine() {
        continuation.yield(line)
      }
      continuation.finish()
    }
  }

  for await line in stdinStream {
    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { continue }
    guard let data = trimmed.data(using: .utf8),
          let payload = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let cmd = payload["cmd"] as? String else {
      continue
    }
    let id = payload["id"] as? String ?? ""
    switch cmd {
    case "availability":
      let locale = payload["locale"] as? String ?? ""
      Task {
        let (status, engine) = await coordinator.availability(localeIdentifier: locale)
        emitJSON(["type": "availability", "id": id, "status": status, "engine": engine])
      }
    case "prepare":
      let locale = payload["locale"] as? String ?? ""
      Task {
        let ok = await coordinator.prepare(localeIdentifier: locale)
        emitJSON(["type": "prepared", "id": id, "ok": ok])
      }
    case "start":
      let sessionId = payload["sessionId"] as? String ?? ""
      let locale = payload["locale"] as? String ?? ""
      let sampleRate = (payload["sampleRate"] as? NSNumber)?.doubleValue ?? 16_000
      let allowDownload = (payload["allowDownload"] as? Bool) ?? false
      await coordinator.registerPendingStart(sessionId: sessionId)
      Task {
        let (ok, engine) = await coordinator.start(
          sessionId: sessionId,
          localeIdentifier: locale,
          sampleRate: sampleRate,
          allowDownload: allowDownload
        )
        emitJSON(["type": "started", "id": id, "sessionId": sessionId, "ok": ok, "engine": engine])
      }
    case "audio":
      if let sessionId = payload["sessionId"] as? String,
         let pcm16 = payload["pcm16"] as? String {
        await coordinator.append(sessionId: sessionId, base64Pcm16: pcm16)
      }
    case "finish":
      let sessionId = payload["sessionId"] as? String ?? ""
      let timeoutMs = (payload["timeoutMs"] as? NSNumber)?.doubleValue ?? 1_200
      Task {
        let text = await coordinator.finish(sessionId: sessionId, timeoutMs: timeoutMs)
        emitJSON(["type": "finished", "id": id, "sessionId": sessionId, "text": text])
      }
    case "cancel":
      if let sessionId = payload["sessionId"] as? String {
        await coordinator.cancel(sessionId: sessionId)
      }
    case "shutdown":
      await coordinator.cancelAll()
      return
    default:
      break
    }
  }

  await coordinator.cancelAll()
}

private final class MainLoopExitState: @unchecked Sendable {
  private let lock = NSLock()
  private var exited = false

  var shouldExit: Bool {
    lock.withLock { exited }
  }

  func markExit() {
    lock.withLock { exited = true }
  }
}

#if MAC_SPEECH_MERGER_TEST
validateSpeechMerger()
#else
private let exitState = MainLoopExitState()
private let keepAlive = Port()
RunLoop.main.add(keepAlive, forMode: .default)
Task.detached {
  await runMainLoop()
  DispatchQueue.main.async {
    exitState.markExit()
    CFRunLoopStop(CFRunLoopGetMain())
  }
}
while !exitState.shouldExit {
  RunLoop.main.run(mode: .default, before: .distantFuture)
}
#endif
