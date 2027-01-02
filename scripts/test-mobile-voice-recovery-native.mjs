import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ios = new URL('../apps/mobile/modules/xdt-mobile-realtime-audio/ios/', import.meta.url);
const read = (name) => readFileSync(new URL(name, ios), 'utf8');

const stubs = String.raw`
import Foundation

@resultBuilder enum ModuleDefinitionBuilder {
  static func buildBlock(_ parts: (String, Any)...) -> ModuleDefinition { ModuleDefinition(parts: parts) }
}
struct ModuleDefinition { let parts: [(String, Any)] }
protocol AnyModule { @ModuleDefinitionBuilder func definition() -> ModuleDefinition }
class BaseModule {
  var events: [(name: String, body: [String: Any])] = []
  let eventLock = NSLock()
  init() {}
  func sendEvent(_ name: String, _ body: [String: Any]) { eventLock.withLock { events.append((name, body)) } }
}
typealias Module = AnyModule & BaseModule
struct Exception: Error { let name: String; let description: String }
func Name(_ name: String) -> (String, Any) { ("name", name) }
func Events(_ names: String...) -> (String, Any) { ("events", names) }
func Function<R>(_ name: String, _ body: @escaping () throws -> R) -> (String, Any) { (name, body) }
func AsyncFunction<R>(_ name: String, _ body: @escaping () throws -> R) -> (String, Any) { (name, body) }
func AsyncFunction<A, R>(_ name: String, _ body: @escaping (A) throws -> R) -> (String, Any) { (name, body) }
func AsyncFunction<A, B, R>(_ name: String, _ body: @escaping (A, B) throws -> R) -> (String, Any) { (name, body) }
func AsyncFunction<A, B, C, D, R>(_ name: String, _ body: @escaping (A, B, C, D) throws -> R) -> (String, Any) { (name, body) }
func OnAppEntersBackground(_ body: @escaping () -> Void) -> (String, Any) { ("background", body) }
func OnDestroy(_ body: @escaping () -> Void) -> (String, Any) { ("destroy", body) }

struct Port { let rawValue: String
  static let carAudio = Port(rawValue: "CarAudio"); static let builtInMic = Port(rawValue: "MicrophoneBuiltIn") }
extension Port: Equatable {}
final class AVAudioSessionPortDescription {
  let portType: Port; let hasHardwareVoiceCallProcessing = false; let isSpatialAudioEnabled = false
  let channels: [Int]? = nil
  init(_ port: Port) { portType = port }
}
final class AVAudioSessionRouteDescription { var inputs = [AVAudioSessionPortDescription(.builtInMic)]; var outputs: [AVAudioSessionPortDescription] = [] }
final class AVAudioSession {
  enum Category: String { case playAndRecord, playback }
  enum Mode: String { case standard, voiceChat
    static let ${'`default`'} = Mode.standard }
  enum RecordPermission { case granted, denied }
  enum InterruptionType: UInt { case ended = 0, began = 1 }
  enum InterruptionReason: UInt { case builtIn = 0, appWasSuspended = 1 }
  enum RouteChangeReason: UInt { case oldDeviceUnavailable = 2 }
  struct InterruptionOptions: OptionSet { let rawValue: UInt; static let shouldResume = InterruptionOptions(rawValue: 1) }
  struct CategoryOptions: OptionSet { let rawValue: UInt
    static let mixWithOthers = CategoryOptions(rawValue: 1), duckOthers = CategoryOptions(rawValue: 2)
    static let defaultToSpeaker = CategoryOptions(rawValue: 4), allowBluetooth = CategoryOptions(rawValue: 8)
    static let allowBluetoothHFP = CategoryOptions(rawValue: 8), allowBluetoothA2DP = CategoryOptions(rawValue: 16) }
  struct SetActiveOptions: OptionSet { let rawValue: UInt; static let notifyOthersOnDeactivation = SetActiveOptions(rawValue: 1) }
  static let interruptionNotification = Notification.Name("interruption"), routeChangeNotification = Notification.Name("route")
  static var current = AVAudioSession()
  static func sharedInstance() -> AVAudioSession { current }
  var category = Category.playback, mode = Mode.standard, categoryOptions: CategoryOptions = []
  var allowHapticsAndSystemSoundsDuringRecording = false, recordPermission = RecordPermission.granted
  var currentRoute = AVAudioSessionRouteDescription(), availableInputs: [AVAudioSessionPortDescription]?
  var sampleRate = 48_000.0, inputNumberOfChannels = 1, ioBufferDuration = 0.02
  var activations = 0
  func setCategory(_ c: Category, mode m: Mode, options: CategoryOptions) throws { category = c; mode = m; categoryOptions = options }
  func setPreferredIOBufferDuration(_: Double) throws {}
  func setAllowHapticsAndSystemSoundsDuringRecording(_ on: Bool) throws { allowHapticsAndSystemSoundsDuringRecording = on }
  func setActive(_ on: Bool, options: SetActiveOptions = []) throws { if on { activations += 1 } }
}
let AVAudioSessionInterruptionTypeKey = "type", AVAudioSessionInterruptionReasonKey = "reason"
let AVAudioSessionInterruptionOptionKey = "option", AVAudioSessionRouteChangeReasonKey = "routeReason"
let AVAudioSessionRouteChangePreviousRouteKey = "previousRoute"
extension Notification.Name { static let AVAudioEngineConfigurationChange = Notification.Name("engineChange") }
final class AVAudioPlayer { init(data: Data) throws {}; func play() -> Bool { true }; func stop() {} }
final class AVAudioEngine { var isRunning = false }
enum XdtPlaybackEnqueueResult { case queued, engineStopped, interrupted, failed }

final class XdtAudioCapture {
  enum Stop { case none, notified, silent, withoutNotification, immediately(notifications: Int) }
  static var latest: XdtAudioCapture!
  static var newEngineAlwaysStops = false
  static var stops: [Stop] = []
  static var everyStop: Stop?
  static var voiceProcessingAfterRestart = true
  static var firstFrameDelay = 0.01
  static var startSeconds = 0.0
  var playbackBroken = false, chunksToInterrupt = 0, restartError: Error?, startError: Error?, failAfterRestarts: Int?
  var stopAfterFirstFrameOnEnqueue = false, enqueueDelay = 0.0, drainedWhileDropped = false
  var unfinished = Set<String>(), done = Set<String>(), dropped = Set<String>()
  var hasUnfinishedPlayback: Bool { !unfinished.isEmpty }
  var engine = AVAudioEngine()
  var engines = 0, restarts = 0, queued: [String] = []
  var overflowed = false, voiceProcessingActive = false
  var captureMuted = false, captureRound: Int64 = 0, dictationStartCueEnabled = false
  var onPlaybackLevel: ((String, Double, Double) -> Void)?, onPlaybackFinished: ((String, Double) -> Void)?
  var chunks: [[String: Any]] = [], chunkIndex = 0
  var firstFrameAt: Double?, delivered = false
  init() { XdtAudioCapture.latest = self }

  var receivedFrames: Bool { deliverIfDue(); return delivered }
  private func run(_ next: Stop) {
    Thread.sleep(forTimeInterval: Self.startSeconds)
    let stop = Self.everyStop ?? next
    delivered = false
    firstFrameAt = nil
    engine.isRunning = true
    let engine = engine
    switch stop {
    case .none: firstFrameAt = ProcessInfo.processInfo.systemUptime + Self.firstFrameDelay
    case .silent: break
    case .withoutNotification: engine.isRunning = false
    case .notified:
      DispatchQueue.global().asyncAfter(deadline: .now() + 0.02) { engine.isRunning = false; post(engine) }
    case .immediately(let notifications):
      engine.isRunning = false
      DispatchQueue.global().async { for _ in 0..<notifications { post(engine) } }
    }
  }
  private func deliverIfDue() {
    guard engine.isRunning, !delivered, let firstFrameAt, ProcessInfo.processInfo.systemUptime >= firstFrameAt else { return }
    delivered = true
    guard !captureMuted else { return }
    chunks.append(["chunkIndex": chunkIndex, "fromVoiceProcessing": voiceProcessingActive, "base64Pcm16": "", "capturedAt": 0.0, "sampleRate": 16_000.0, "durationMs": 10.0])
    chunkIndex += 1
  }
  func start(withSampleRate: Double, voiceProcessing: Bool, playbackSampleRate: Double, allowCarRouteFallback: Bool) throws -> Bool {
    tearDownEngine(); engine = AVAudioEngine(); engines += 1; chunkIndex = 0
    if let startError { throw startError }
    if let limit = failAfterRestarts, restarts > limit { throw NSError(domain: "test", code: -10875) }
    voiceProcessingActive = voiceProcessing
    run(Self.newEngineAlwaysStops ? .notified : Self.stops.isEmpty ? .none : Self.stops.removeFirst())
    return true
  }
  func restartAfterConfigurationChange() throws {
    restarts += 1
    dropped.formUnion(done)
    if let limit = failAfterRestarts, restarts > limit { throw NSError(domain: "test", code: -10875) }
    if let restartError { throw restartError }
    voiceProcessingActive = Self.voiceProcessingAfterRestart
    run(Self.stops.isEmpty ? .none : Self.stops.removeFirst())
  }
  func stop() { unfinished.removeAll(); done.removeAll(); dropped.removeAll(); tearDownEngine() }
  func tearDownEngine() { deliverIfDue(); dropped.formUnion(done); engine.isRunning = false }
  func finish(_ id: String) {
    done.remove(id); dropped.remove(id)
    guard unfinished.remove(id) != nil else { return }
    onPlaybackFinished?(id, 0)
  }
  func recordDroppedPlaybackItemId(_ id: String, done isLast: Bool) {
    guard !id.isEmpty else { return }
    unfinished.insert(id)
    if isLast { done.insert(id); dropped.insert(id) }
  }
  func finishInterruptedPlayback() { for id in dropped { finish(id) } }
  func drain() -> [Any] { if !dropped.isEmpty { drainedWhileDropped = true }; deliverIfDue(); defer { chunks.removeAll() }; return chunks }
  func enqueuePlaybackItemId(_ id: String, pcm16: Data, sampleRate: Double, done isLast: Bool) -> XdtPlaybackEnqueueResult {
    if playbackBroken { return .failed }
    unfinished.insert(id)
    guard engine.isRunning else { return .engineStopped }
    if stopAfterFirstFrameOnEnqueue {
      stopAfterFirstFrameOnEnqueue = false
      deliverIfDue()
      if enqueueDelay > 0 { Thread.sleep(forTimeInterval: enqueueDelay) }
      engine.isRunning = false
      if chunksToInterrupt > 0 {
        if isLast { done.insert(id) }
        chunksToInterrupt -= 1
        return .interrupted
      }
      return .engineStopped
    }
    if isLast { done.insert(id) }
    if chunksToInterrupt > 0 { chunksToInterrupt -= 1; engine.isRunning = false; return .interrupted }
    queued.append(id); return .queued
  }
  func stopPlayback() -> [AnyHashable: Any] { unfinished.removeAll(); done.removeAll(); dropped.removeAll(); return [:] }
  func playDictationStartCue() -> Bool { false }
  func playCueKind(_: String) {}
  func resetCaptureMuted(_ muted: Bool, round: Int64) { captureMuted = muted; captureRound = round }
  func updateCaptureMuted(_ muted: Bool, round: Int64) -> Bool { captureMuted = muted; captureRound = round; return true }
}
func post(_ engine: AVAudioEngine) { NotificationCenter.default.post(name: .AVAudioEngineConfigurationChange, object: engine) }
`;

const scenarios = String.raw`
final class Call {
  let module = XdtMobileRealtimeAudioModule()
  let session = AVAudioSession()
  var capture: XdtAudioCapture { XdtAudioCapture.latest }
  init(stops: [XdtAudioCapture.Stop] = [], newEngineAlwaysStops: Bool = false, muted: Bool = false) {
    AVAudioSession.current = session
    XdtAudioCapture.stops = stops
    XdtAudioCapture.newEngineAlwaysStops = newEngineAlwaysStops
    XdtAudioCapture.voiceProcessingAfterRestart = true
    XdtAudioCapture.firstFrameDelay = 0.01
    XdtAudioCapture.startSeconds = 0
    XdtAudioCapture.everyStop = nil
    XdtAudioCapture.latest = module.testCapture
    let start = function("start") as! ([String: Any]?) throws -> [String: Any]
    _ = try! start(["voiceProcessing": true, "captureId": "1", "captureMuted": muted, "captureRound": 1.0])
  }
  func function(_ name: String) -> Any { module.definition().parts.first { $0.0 == name }!.1 }
  func play(_ id: String, done: Bool = false) -> Bool {
    try! (function("enqueuePlayback") as! (String, String, Double, Bool) throws -> Bool)(id, "", 24_000, done)
  }
  func stopPlayback() { _ = try! (function("stopPlayback") as! () throws -> [String: Any])() }
  func stop() { _ = try! (function("stop") as! () throws -> Void)() }
  func enterBackground() { (function("background") as! () -> Void)() }
  func stopEngine(notify: Bool = true) { let engine = capture.engine; engine.isRunning = false; if notify { post(engine) } }
  var finished: Int { events("onPlaybackFinished").count }
  func events(_ name: String) -> [[String: Any]] { module.eventLock.withLock { module.events.filter { $0.name == name }.map(\.body) } }
  var errors: [[String: Any]] { events("onAudioError") }
  var chunks: [[String: Any]] { events("onAudioChunk") }
}
func wait(_ seconds: Double) { RunLoop.main.run(until: Date().addingTimeInterval(seconds)) }
var failures = 0
func check(_ ok: Bool, _ message: String) { if !ok { failures += 1; print("  FAIL: \(message)") } }
func scenario(_ name: String, _ body: () -> Void) { print(name); body() }

scenario("a new engine that always stops is kept and restarted") {
  let call = Call(newEngineAlwaysStops: true); wait(0.3)
  check(call.errors.isEmpty, "call reported \(call.errors)")
  check(!call.chunks.isEmpty, "no audio")
  check(call.capture.engines == 1, "engines created: \(call.capture.engines)")
  check(call.session.activations == 1, "session activated \(call.session.activations) times")
  call.stop()
}
scenario("five stops in a row still recover, and stay recovered past the deadline") {
  let call = Call(stops: [.notified, .notified, .notified, .notified, .notified]); wait(3.4)
  check(call.errors.isEmpty, "call reported \(call.errors)")
  check(!call.chunks.isEmpty, "no audio")
  check(call.capture.restarts == 5, "restarts: \(call.capture.restarts)")
  call.stop()
}
scenario("a reply that arrives before the stop notification is played once") {
  let call = Call(stops: [.silent]); wait(0.05)
  call.capture.engine.isRunning = false
  check(call.play("greeting", done: true), "reply refused")
  post(call.capture.engine); wait(0.1)
  check(call.errors.isEmpty, "call reported \(call.errors)")
  check(call.capture.queued == ["greeting"], "queued \(call.capture.queued)")
  check(call.capture.restarts == 1, "restarts: \(call.capture.restarts)")
  call.stop()
}
scenario("a reply is finished when the engine stops again before it is queued") {
  let call = Call(stops: [.silent, .withoutNotification]); wait(0.05)
  call.capture.engine.isRunning = false
  check(call.play("greeting", done: true), "reply refused")
  wait(0.1)
  check(call.finished == 1, "the call bar would stay on preparing")
  check(call.errors.isEmpty, "call reported \(call.errors)")
  call.stopEngine(); wait(0.1)
  check(call.finished == 1, "finished \(call.finished) times")
  check(!call.chunks.isEmpty, "no audio")
  call.stop()
}
scenario("a stop before the observer exists is noticed") {
  let call = Call(stops: [.withoutNotification]); wait(0.1)
  check(!call.chunks.isEmpty, "no audio")
  call.stop()
}
scenario("a stop right after the first audio is restarted in place") {
  let call = Call(); wait(0.05)
  check(!call.chunks.isEmpty, "no first audio")
  call.capture.engine.isRunning = false; post(call.capture.engine); wait(0.1)
  check(call.errors.isEmpty, "call reported \(call.errors)")
  let indices = call.chunks.compactMap { $0["chunkIndex"] as? Int }
  check(indices.count == 2 && indices == indices.sorted() && Set(indices).count == 2, "indices \(indices)")
  call.stop()
}
scenario("hanging up during recovery leaves nothing behind") {
  let call = Call(stops: [.silent]); wait(0.05)
  let engine = call.capture.engine
  XdtAudioCapture.stops = [.notified]
  engine.isRunning = false; post(engine)
  call.stop()
  let restarts = call.capture.restarts
  wait(3.2)
  check(call.capture.restarts == restarts && call.capture.engines == 1, "restarted after hang-up")
  check(!call.capture.engine.isRunning, "engine left running")
  check(call.errors.isEmpty, "call reported \(call.errors)")
}
scenario("a restarted engine without microphone frames ends the attempt") {
  let call = Call(stops: [.notified, .silent]); wait(3.4)
  check(call.errors.count == 1, "errors: \(call.errors)")
  check((call.errors.first?["captureRecovery"] as? [String: Any])?["failure"] as? String == "deadline", "missing stage")
}
scenario("a muted call that recovered is not mistaken for a silent engine") {
  let call = Call(stops: [.notified], muted: true); wait(3.4)
  check(call.errors.isEmpty, "call reported \(call.errors)")
  check(call.capture.restarts == 1, "restarts: \(call.capture.restarts)")
  call.stop()
}
scenario("a failed recovery tells a muted call that a reply is waiting") {
  let call = Call(stops: [.notified, .silent], muted: true); wait(0.2)
  _ = call.play("reply"); wait(3.2)
  check(call.errors.first?["playbackFailed"] as? Bool == true, "errors: \(call.errors)")
}
scenario("a call never continues without voice processing") {
  let call = Call(stops: [.notified])
  XdtAudioCapture.voiceProcessingAfterRestart = false
  XdtAudioCapture.firstFrameDelay = 0
  wait(0.2)
  check(call.capture.engines == 2 && call.capture.voiceProcessingActive, "kept the engine without echo cancellation")
  check(!call.chunks.isEmpty && call.chunks.allSatisfy { $0["fromVoiceProcessing"] as? Bool == true }, "sent audio without echo cancellation")
  check(call.errors.isEmpty, "call reported \(call.errors)")
  call.stop()
}
scenario("a muted call whose reply was queued before the failure is reopened") {
  let call = Call(stops: [.silent, .silent], muted: true); wait(0.05)
  check(call.play("reply"), "reply refused")
  call.capture.engine.isRunning = false; post(call.capture.engine); wait(3.2)
  check(call.errors.count == 1 && call.errors.first?["playbackFailed"] as? Bool == true, "errors: \(call.errors)")
}
scenario("a muted call with no reply left to hear waits for unmute") {
  for cancelled in [true, false] {
    let call = Call(stops: [.silent, .silent], muted: true); wait(0.05)
    call.capture.engine.isRunning = false; post(call.capture.engine); wait(0.05)
    check(call.play("reply", done: true), "reply refused")
    if cancelled { call.stopPlayback() } else { call.capture.finish("reply") }
    wait(3.2)
    check(call.errors.count == 1 && call.errors.first?["playbackFailed"] == nil, "errors: \(call.errors)")
  }
}
scenario("a chunk interrupted while it was queued is not submitted twice") {
  let call = Call(); wait(0.05)
  call.capture.chunksToInterrupt = 1
  check(call.play("reply"), "reply refused")
  check(call.capture.queued.isEmpty && call.capture.restarts == 1, "queued \(call.capture.queued), restarts \(call.capture.restarts)")
  check(call.play("reply") && call.capture.queued == ["reply"], "next chunk lost")
  check(call.errors.isEmpty, "call reported \(call.errors)")
  call.stop()
}
scenario("a reply interrupted on its second try is finished once, after the call recovered") {
  let call = Call(stops: [.silent]); wait(0.05)
  call.stopEngine(notify: false)
  call.capture.chunksToInterrupt = 1
  check(call.play("greeting", done: true), "reply refused")
  wait(0.1)
  check(call.finished == 1, "finished \(call.finished) times")
  call.stopEngine(); wait(0.1)
  check(call.finished == 1, "finished \(call.finished) times after another stop")
  check(call.errors.isEmpty && call.capture.queued.isEmpty, "errors \(call.errors), queued \(call.capture.queued)")
  call.stop()
}
scenario("a dropped reply is not finished when a muted call cannot recover") {
  for interrupted in [false, true] {
    let call = Call(muted: true); wait(0.05)
    if interrupted {
      call.stopEngine(notify: false)
      call.capture.chunksToInterrupt = 1
      XdtAudioCapture.everyStop = .silent
    }
    check(call.play("reply", done: true), "reply refused")
    call.capture.restartError = NSError(domain: "test", code: -10875)
    XdtAudioCapture.everyStop = .notified
    call.stopEngine(); wait(0.5)
    check(call.errors.count == 1 && call.errors.first?["playbackFailed"] as? Bool == true, "errors: \(call.errors)")
  }
}
scenario("a drain tick after a second stop does not finish a dropped reply before recovery fails") {
  for interrupted in [false, true] {
    let call = Call(muted: true); wait(0.05)
    XdtAudioCapture.firstFrameDelay = 0
    call.stopEngine(notify: false)
    call.capture.stopAfterFirstFrameOnEnqueue = true
    call.capture.enqueueDelay = 0.03
    call.capture.failAfterRestarts = 1
    if interrupted { call.capture.chunksToInterrupt = 1 }
    check(call.play("reply", done: true), "interrupted \(interrupted): reply refused")
    wait(0.2)
    check(call.capture.drainedWhileDropped, "interrupted \(interrupted): drain did not run before recovery failed")
    check(call.finished == 0, "interrupted \(interrupted): finished \(call.finished) times")
    check(call.errors.count == 1 && call.errors.first?["playbackFailed"] as? Bool == true, "interrupted \(interrupted): errors \(call.errors)")
  }
}
scenario("a system interruption before the first recovered frame keeps a dropped reply until resumed unless cancelled") {
  for cancel in ["none", "stopPlayback", "cancelAfterResume", "hangUp"] {
    let call = Call(); wait(0.05)
    check(call.play("reply", done: true), "cancel \(cancel): reply refused")
    XdtAudioCapture.stops = [.silent]
    call.stopEngine(); wait(0.05)
    check(call.capture.restarts == 1 && call.finished == 0, "cancel \(cancel): restarted \(call.capture.restarts), finished \(call.finished)")
    NotificationCenter.default.post(
      name: AVAudioSession.interruptionNotification,
      object: call.session,
      userInfo: [AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.began.rawValue]
    )
    wait(0.05)
    check(call.finished == 0, "cancel \(cancel): finished \(call.finished) during interruption")
    if cancel == "stopPlayback" { call.stopPlayback() }
    if cancel == "hangUp" { call.stop() }
    XdtAudioCapture.firstFrameDelay = 0.08
    NotificationCenter.default.post(
      name: AVAudioSession.interruptionNotification,
      object: call.session,
      userInfo: [
        AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.ended.rawValue,
        AVAudioSessionInterruptionOptionKey: AVAudioSession.InterruptionOptions.shouldResume.rawValue,
      ]
    )
    wait(0.03)
    check(call.finished == 0, "cancel \(cancel): finished \(call.finished) before resumed first frame")
    if cancel == "cancelAfterResume" { call.stopPlayback() }
    wait(0.12)
    let expected = cancel == "none" ? 1 : 0
    check(call.finished == expected, "cancel \(cancel): expected \(expected) finish(es), got \(call.finished)")
    check(call.errors.isEmpty, "cancel \(cancel): errors \(call.errors)")
    call.stop()
  }
}
scenario("a reply whose final chunk arrives during a system interruption finishes once after resume") {
  for mode in ["partial", "newReply", "cancelled"] {
    let call = Call(); wait(0.05)
    if mode != "newReply" { check(call.play("reply", done: false), "mode \(mode): initial chunk refused") }
    NotificationCenter.default.post(
      name: AVAudioSession.interruptionNotification,
      object: call.session,
      userInfo: [AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.began.rawValue]
    )
    wait(0.05)
    check(call.play("reply", done: true), "mode \(mode): done chunk during interruption refused")
    check(call.finished == 0, "mode \(mode): finished \(call.finished) during interruption")
    if mode == "cancelled" { call.stopPlayback() }
    XdtAudioCapture.firstFrameDelay = 0.08
    NotificationCenter.default.post(
      name: AVAudioSession.interruptionNotification,
      object: call.session,
      userInfo: [
        AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.ended.rawValue,
        AVAudioSessionInterruptionOptionKey: AVAudioSession.InterruptionOptions.shouldResume.rawValue,
      ]
    )
    wait(0.03)
    check(call.finished == 0, "mode \(mode): finished \(call.finished) before resumed first frame")
    wait(0.12)
    let expected = mode == "cancelled" ? 0 : 1
    check(call.finished == expected, "mode \(mode): expected \(expected) finish(es), got \(call.finished)")
    check(call.errors.isEmpty, "mode \(mode): errors \(call.errors)")
    call.stop()
  }
}
scenario("a resumed engine that stays silent after a system interruption fails within the deadline") {
  let call = Call(); wait(0.05)
  check(call.play("reply", done: true), "reply refused")
  XdtAudioCapture.stops = [.silent]
  call.stopEngine(); wait(0.05)
  check(call.capture.restarts == 1 && call.finished == 0, "restarted \(call.capture.restarts), finished \(call.finished)")
  NotificationCenter.default.post(
    name: AVAudioSession.interruptionNotification,
    object: call.session,
    userInfo: [AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.began.rawValue]
  )
  wait(0.05)
  XdtAudioCapture.stops = [.silent]
  NotificationCenter.default.post(
    name: AVAudioSession.interruptionNotification,
    object: call.session,
    userInfo: [
      AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.ended.rawValue,
      AVAudioSessionInterruptionOptionKey: AVAudioSession.InterruptionOptions.shouldResume.rawValue,
    ]
  )
  wait(3.4)
  check(call.finished == 0, "finished \(call.finished) times while resumed engine stayed silent")
  check(call.errors.count == 1 && call.errors.first?["playbackFailed"] as? Bool == true, "errors: \(call.errors)")
}
scenario("a failed interruption resume reports playbackFailed for a muted call only while a reply is unfinished") {
  for done in [false, true] {
    for cancelled in [false, true] {
      let call = Call(muted: true); wait(0.05)
      NotificationCenter.default.post(
        name: AVAudioSession.interruptionNotification,
        object: call.session,
        userInfo: [AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.began.rawValue]
      )
      wait(0.05)
      check(call.play("reply", done: done), "done \(done) cancelled \(cancelled): chunk during interruption refused")
      if cancelled { call.stopPlayback() }
      call.capture.startError = NSError(domain: "test", code: -10875)
      NotificationCenter.default.post(
        name: AVAudioSession.interruptionNotification,
        object: call.session,
        userInfo: [
          AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.ended.rawValue,
          AVAudioSessionInterruptionOptionKey: AVAudioSession.InterruptionOptions.shouldResume.rawValue,
        ]
      )
      wait(0.1)
      check(call.finished == 0, "done \(done) cancelled \(cancelled): finished \(call.finished) times")
      check(call.errors.count == 1, "done \(done) cancelled \(cancelled): errors \(call.errors)")
      check(call.errors.first?["interruptionOutcome"] as? String == "resume_failed", "done \(done) cancelled \(cancelled): errors \(call.errors)")
      if cancelled {
        check(call.errors.first?["playbackFailed"] == nil, "done \(done) cancelled \(cancelled): expected nil playbackFailed, got \(call.errors)")
      } else {
        check(call.errors.first?["playbackFailed"] as? Bool == true, "done \(done) cancelled \(cancelled): expected playbackFailed true, got \(call.errors)")
      }
    }
  }
}
scenario("a config change near the end of an interruption resume gets its own recovery window") {
  for delayedFirstFrame in [false, true] {
    let call = Call(); wait(0.05)
    check(call.play("reply", done: true), "delayed \(delayedFirstFrame): reply refused")
    NotificationCenter.default.post(
      name: AVAudioSession.interruptionNotification,
      object: call.session,
      userInfo: [AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.began.rawValue]
    )
    wait(0.05)
    XdtAudioCapture.stops = delayedFirstFrame ? [.silent] : []
    NotificationCenter.default.post(
      name: AVAudioSession.interruptionNotification,
      object: call.session,
      userInfo: [
        AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.ended.rawValue,
        AVAudioSessionInterruptionOptionKey: AVAudioSession.InterruptionOptions.shouldResume.rawValue,
      ]
    )
    wait(2.85)
    if delayedFirstFrame {
      XdtAudioCapture.firstFrameDelay = 0.7
      call.stopEngine()
      wait(0.9)
      check(call.errors.isEmpty, "delayedFirstFrame: call reported \(call.errors)")
      check(call.finished == 1, "delayedFirstFrame: finished \(call.finished) times")
    } else {
      call.stopEngine()
      wait(0.3)
      call.stopEngine()
      wait(0.1)
      check(call.errors.isEmpty, "secondStop: call reported \(call.errors)")
      check(call.capture.restarts == 2, "secondStop: restarts \(call.capture.restarts)")
      check(call.finished == 1, "secondStop: finished \(call.finished) times")
    }
    call.stop()
  }
}
scenario("an engine restarted just before the deadline gets time for its first frame") {
  for rebuilt in [false, true] {
    let call = Call(stops: [.notified]); wait(2.95)
    XdtAudioCapture.firstFrameDelay = 0.2
    if rebuilt { call.capture.restartError = NSError(domain: "test", code: 1) }
    let before = call.chunks.count
    call.stopEngine(); wait(0.6)
    check(call.errors.isEmpty, "rebuilt \(rebuilt): call reported \(call.errors)")
    check(call.chunks.count == before + 1, "rebuilt \(rebuilt): no audio")
    check(call.capture.engines == (rebuilt ? 2 : 1), "engines created: \(call.capture.engines)")
    call.stop()
  }
}
scenario("the extra time ends the attempt once and accepts no further restart") {
  for stopsAgain in [false, true] {
    let call = Call(stops: [.notified]); wait(2.95)
    XdtAudioCapture.stops = [.silent]
    call.stopEngine(); wait(0.15)
    check(call.errors.isEmpty, "gave up before the first frame was due: \(call.errors)")
    let restarts = call.capture.restarts
    if stopsAgain { call.stopEngine(); wait(0.05) } else { wait(0.5) }
    check(call.errors.count == 1, "stopsAgain \(stopsAgain): errors \(call.errors)")
    check(call.capture.restarts == restarts, "restarted after the deadline")
  }
}
scenario("an unrelated error long after a recovery does not mention it") {
  let call = Call(stops: [.notified]); wait(3.3)
  check(call.chunks.first?["captureRecovery"] != nil, "recovery not recorded")
  call.capture.overflowed = true; wait(0.05)
  check(call.errors.count == 1 && call.errors.first?["captureRecovery"] == nil, "errors: \(call.errors)")
}
scenario("an engine that keeps stopping ends the attempt after five restarts") {
  let call = Call(); wait(0.05)
  XdtAudioCapture.everyStop = .immediately(notifications: 1)
  call.stopEngine(); wait(0.3)
  check(call.capture.restarts == 5 && call.capture.engines == 1, "restarts \(call.capture.restarts), engines \(call.capture.engines)")
  check(call.errors.count == 1 && (call.errors.first?["captureRecovery"] as? [String: Any])?["failure"] as? String == "restart_limit", "errors: \(call.errors)")
}
struct Wait { var ms = 0.0, restarts = 0 }
func longestWait(notifications: Int, chunks: Bool, background: Bool) -> Wait {
  var longest = Wait()
  for attempt in 0..<12 {
    let call = Call(); wait(0.03)
    XdtAudioCapture.startSeconds = 0.025
    XdtAudioCapture.everyStop = .immediately(notifications: notifications)
    call.stopEngine()
    let calls = DispatchQueue(label: "calls")
    if chunks { for _ in 0..<40 { calls.async { _ = call.play("reply") } } }
    wait(0.03 + Double(attempt) * 0.006)
    let before = call.capture.restarts, began = ProcessInfo.processInfo.systemUptime
    if background { call.enterBackground() } else if chunks { calls.sync { call.stop() } } else { call.stop() }
    longest.ms = max(longest.ms, (ProcessInfo.processInfo.systemUptime - began) * 1000)
    longest.restarts = max(longest.restarts, call.capture.restarts - before)
    calls.sync {}
  }
  return longest
}
scenario("hanging up and leaving the app do not wait behind a pile of restarts") {
  for notifications in [1, 2, 40] {
    for chunks in [false, true] {
      for background in [false, true] {
        let longest = longestWait(notifications: notifications, chunks: chunks, background: background)
        print("  \(notifications) notification(s), \(chunks ? "with" : "no") chunks, \(background ? "background" : "hang-up"): \(Int(longest.ms)) ms, \(longest.restarts) restarts")
        check(longest.restarts <= 5, "waited behind \(longest.restarts) restarts")
      }
    }
  }
}
scenario("a playback failure on a running engine still ends the capture") {
  let call = Call(); wait(0.05)
  call.capture.playbackBroken = true
  check(!call.play("reply"), "failure reported as success")
  wait(0.05)
  check(call.errors.count == 1 && call.errors.first?["playbackFailed"] as? Bool == true, "errors: \(call.errors)")
  check(call.capture.restarts == 0 && !call.capture.engine.isRunning, "capture kept running")
}
scenario("a failed restart is rebuilt at most twice and says why") {
  let call = Call(newEngineAlwaysStops: true)
  call.capture.restartError = NSError(domain: "test", code: -10875)
  wait(0.5)
  check(call.capture.engines == 3, "engines created: \(call.capture.engines)")
  let trace = call.errors.first?["captureRecovery"] as? [String: Any]
  check(call.errors.count == 1 && trace?["failure"] as? String == "rebuild_limit", "errors: \(call.errors)")
  check(trace?["rebuildReason"] as? String == "restart_failed" && trace?["errorCode"] as? Int == -10875, "trace: \(String(describing: trace))")
}
if failures > 0 { print("\(failures) check(s) failed"); exit(1) }
print("PASS")
`;

const directory = mkdtempSync(join(tmpdir(), 'cindy-voice-recovery-'));
try {
  const source = read('XdtMobileRealtimeAudioModule.swift')
    .replace(/^import .*$/gm, '')
    .replaceAll('public ', '')
    .replace('private let capture = XdtAudioCapture()', 'private let capture = XdtAudioCapture()\n  var testCapture: XdtAudioCapture { capture }');
  const files = {
    'Stubs.swift': stubs,
    'State.swift': read('XdtDictationRecoveryState.swift'),
    'Module.swift': `import Foundation\n${source}`,
    'main.swift': `import Foundation\n${scenarios}`,
  };
  for (const [name, text] of Object.entries(files)) writeFileSync(join(directory, name), text);
  const binary = join(directory, 'test');
  execFileSync('xcrun', ['swiftc', '-swift-version', '5', '-suppress-warnings',
    ...Object.keys(files).map((name) => join(directory, name)), '-o', binary], { stdio: 'inherit' });
  execFileSync(binary, [], { stdio: 'inherit' });
} finally {
  rmSync(directory, { recursive: true, force: true });
}
