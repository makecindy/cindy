import AVFAudio
import ExpoModulesCore
import Foundation
import OSLog
import UIKit

struct HoldToTalkStrings: Record {
  @Field var releaseToSend = "Release to send"
  @Field var releaseToCancel = "Release to cancel"
  @Field var releaseToEdit = "Release to edit"
  @Field var secondsLeft = "{count}s left"
  @Field var tapToSend = "Tap Send when you're done"
  @Field var tapLimitReached = "{count}s limit reached. Tap Send"
  @Field var cancel = "Cancel"
  @Field var edit = "Edit"
  @Field var send = "Send"
  @Field var listening = "Listening"
  @Field var preparing = "Preparing speech recognition…"
  @Field var minimize = "Collapse"
  @Field var accessibilityAction = "Hold to talk"
}

struct HoldToTalkPalette: Record {
  @Field var dark = false
  @Field var background: UIColor = .systemBackground
  @Field var raised: UIColor = .secondarySystemBackground
  @Field var text: UIColor = .label
  @Field var secondary: UIColor = .secondaryLabel
  @Field var tertiary: UIColor = .tertiaryLabel
  @Field var border: UIColor = .separator
  @Field var accent: UIColor = .label
  @Field var onAccent: UIColor = .systemBackground
}

enum HoldToTalkZone: Equatable, Sendable {
  case send, cancel, edit

  static func at(_ point: CGPoint, cancel: CGRect, edit: CGRect, slack: CGFloat = 14) -> HoldToTalkZone {
    if cancel.insetBy(dx: -slack, dy: -slack).contains(point) { return .cancel }
    if edit.insetBy(dx: -slack, dy: -slack).contains(point) { return .edit }
    return .send
  }
}

enum HoldToTalkOutcome: Equatable, Sendable {
  case send(String)
  case edit(String)
  case cancelled
  case empty
  case interrupted(String)
  case failed(HoldToTalkFailure)

  var payload: [String: Any] {
    switch self {
    case let .send(text): return ["kind": "send", "text": text]
    case let .edit(text): return ["kind": "edit", "text": text]
    case .cancelled: return ["kind": "cancelled"]
    case .empty: return ["kind": "empty"]
    case let .interrupted(text): return ["kind": "interrupted", "text": text]
    case let .failed(failure): return ["kind": "failed", "reason": failure.code]
    }
  }
}

enum HoldToTalkLimit {
  static let seconds: TimeInterval = 60
  static let countdown = 10

  static var configured: TimeInterval {
    #if DEBUG
    if let raw = ProcessInfo.processInfo.environment["CINDY_HOLD_TO_TALK_LIMIT"], let value = TimeInterval(raw), value > 0 {
      return value
    }
    #endif
    return seconds
  }

  static func hint(zone: HoldToTalkZone, elapsed: TimeInterval, limit: TimeInterval, strings: HoldToTalkStrings) -> String {
    let left = Int(limit.rounded()) - Int(elapsed.rounded(.down))
    switch zone {
    case .cancel: return strings.releaseToCancel
    case .edit: return strings.releaseToEdit
    case .send:
      guard left <= countdown, left > 0 else { return strings.releaseToSend }
      return strings.secondsLeft.replacingOccurrences(of: "{count}", with: String(left))
    }
  }

  static func tapHint(elapsed: TimeInterval, limit: TimeInterval, held: Bool, strings: HoldToTalkStrings) -> String {
    let total = Int(limit.rounded())
    if held { return strings.tapLimitReached.replacingOccurrences(of: "{count}", with: String(total)) }
    let left = total - Int(elapsed.rounded(.down))
    guard left <= countdown, left > 0 else { return strings.tapToSend }
    return strings.secondsLeft.replacingOccurrences(of: "{count}", with: String(left))
  }
}

enum HoldToTalkInterruptionSource: String {
  case touchCancelled, gestureCancelled, gestureFailed
  case windowDetached, windowChanged, releaseWhileDetached
  case appBackground, audioInterruption
}

enum HoldToTalkExternalAction: String, Equatable, Sendable {
  case send
  case edit
  case cancel
  case interrupted
  case limitReached
  case minimize

  func payload(sessionId: String) -> [String: Any] {
    ["kind": rawValue, "sessionId": sessionId]
  }
}

@available(iOS 18.0, *)
@MainActor @Observable
final class HoldToTalkController {
  let voice: (any HoldToTalkVoiceBackend)?
  let externalMode: Bool
  private(set) var tapMode: Bool
  let minimizeSupported: Bool
  let strings: HoldToTalkStrings
  let palette: HoldToTalkPalette
  private(set) var zone: HoldToTalkZone = .send
  private(set) var elapsed: TimeInterval = 0
  private(set) var closing = false
  private(set) var held = false
  private(set) var heldText: String?
  private(set) var externalSettled = ""
  private(set) var externalPending = ""
  private(set) var externalLevel: Float = 0
  private(set) var externalPreparing = true
  @ObservationIgnored var cancelFrame: CGRect = .null
  @ObservationIgnored var editFrame: CGRect = .null
  @ObservationIgnored private var started = Date()
  @ObservationIgnored private var ticker: Task<Void, Never>?
  @ObservationIgnored private var heldTask: Task<String, Never>?
  @ObservationIgnored private var externalSafetyDismiss: Task<Void, Never>?
  @ObservationIgnored private var interruptedWhileClosing = false
  @ObservationIgnored private var finished = false
  @ObservationIgnored private let limit: TimeInterval
  @ObservationIgnored private let onOutcome: ((HoldToTalkOutcome) -> Void)?
  @ObservationIgnored private let onExternalAction: ((HoldToTalkExternalAction) -> Void)?
  @ObservationIgnored private let onExternalTimeoutDismiss: (() -> Void)?

  init(voice: any HoldToTalkVoiceBackend, tapMode: Bool, strings: HoldToTalkStrings, palette: HoldToTalkPalette,
       limit: TimeInterval = HoldToTalkLimit.configured, onOutcome: @escaping (HoldToTalkOutcome) -> Void) {
    self.voice = voice
    self.externalMode = false
    self.minimizeSupported = false
    self.tapMode = tapMode
    self.strings = strings
    self.palette = palette
    self.limit = limit
    self.onOutcome = onOutcome
    self.onExternalAction = nil
    self.onExternalTimeoutDismiss = nil
  }

  init(tapMode: Bool, strings: HoldToTalkStrings, palette: HoldToTalkPalette,
       limit: TimeInterval = HoldToTalkLimit.configured,
       elapsedSeconds: TimeInterval? = nil,
       onExternalAction: @escaping (HoldToTalkExternalAction) -> Void,
       onExternalTimeoutDismiss: @escaping () -> Void) {
    self.voice = nil
    self.externalMode = true
    self.minimizeSupported = tapMode && elapsedSeconds != nil
    self.tapMode = tapMode
    self.strings = strings
    self.palette = palette
    self.limit = limit > 0 ? limit : HoldToTalkLimit.configured
    self.onOutcome = nil
    self.onExternalAction = onExternalAction
    self.onExternalTimeoutDismiss = onExternalTimeoutDismiss
    self.elapsed = min(max(0, elapsedSeconds ?? 0), self.limit)
  }

  var displaySettled: String {
    if let heldText { return heldText }
    if let voice { return voice.transcript.settled }
    return externalSettled
  }

  var displayPending: String {
    if heldText != nil { return "" }
    if let voice { return voice.transcript.pending }
    return externalPending
  }

  var displayLevel: Float {
    if held { return 0 }
    if let voice { return voice.level }
    return externalLevel
  }

  var displayPreparing: Bool {
    if heldText != nil { return false }
    if let voice { return voice.phase == .preparing }
    return externalPreparing
  }

  var hint: String {
    tapMode
      ? HoldToTalkLimit.tapHint(elapsed: elapsed, limit: limit, held: held, strings: strings)
      : HoldToTalkLimit.hint(zone: zone, elapsed: elapsed, limit: limit, strings: strings)
  }

  func updateExternal(settled: String, pending: String, level: Float, phase: String) {
    guard externalMode, !finished else { return }
    externalSettled = settled
    externalPending = pending
    externalLevel = min(1, max(0, level))
    externalPreparing = phase == "preparing"
    if held {
      let combined = (settled + pending).trimmingCharacters(in: .whitespacesAndNewlines)
      if !combined.isEmpty { heldText = combined }
    }
  }

  func begin() {
    started = Date(timeIntervalSinceNow: -elapsed)
    voice?.begin()
    if tapMode && elapsed >= limit {
      hold()
      return
    }
    ticker = Task { @MainActor [weak self] in
      while !Task.isCancelled {
        try? await Task.sleep(for: .milliseconds(250))
        guard let self, !self.closing, !self.held else { return }
        self.elapsed = min(Date().timeIntervalSince(self.started), self.limit)
        if let voice = self.voice, case let .failed(failure) = voice.phase {
          self.finish(.failed(failure))
          return
        }
        if self.elapsed >= self.limit {
          if self.tapMode { self.hold() } else { self.release() }
          return
        }
      }
    }
  }

  private func hold() {
    guard !closing, !held else { return }
    held = true
    ticker?.cancel()
    guard let voice else {
      heldText = (externalSettled + externalPending).trimmingCharacters(in: .whitespacesAndNewlines)
      onExternalAction?(.limitReached)
      return
    }
    let heard = voice.phase != .preparing
    let task = Task { @MainActor in await voice.finish().trimmingCharacters(in: .whitespacesAndNewlines) }
    heldTask = task
    Task { @MainActor in
      let text = await task.value
      guard !closing else { return }
      if case let .failed(failure) = voice.phase { finish(.failed(failure)); return }
      guard !text.isEmpty else { finish(heard ? .empty : .cancelled); return }
      heldText = text
    }
  }

  private func finalText() async -> String {
    if let heldTask { return await heldTask.value }
    guard let voice else { return (externalSettled + externalPending).trimmingCharacters(in: .whitespacesAndNewlines) }
    return await voice.finish().trimmingCharacters(in: .whitespacesAndNewlines)
  }

  func move(to point: CGPoint) {
    guard !closing, !tapMode else { return }
    let next = HoldToTalkZone.at(point, cancel: cancelFrame, edit: editFrame)
    if next != zone { zone = next }
  }

  func continueHandsFree() -> Bool {
    guard !finished, !closing, !tapMode else { return false }
    zone = .send
    tapMode = true
    return true
  }

  func release(at point: CGPoint? = nil) {
    if let point { move(to: point) }
    choose(zone)
  }

  func minimize() {
    guard minimizeSupported, !closing else { return }
    closing = true
    ticker?.cancel()
    finishExternal(.minimize, immediateDismiss: true)
  }

  func choose(_ zone: HoldToTalkZone) {
    guard !closing else { return }
    self.zone = zone
    closing = true
    ticker?.cancel()
    if externalMode {
      switch zone {
      case .cancel:
        finishExternal(.cancel, immediateDismiss: true)
      case .edit:
        finishExternal(.edit, immediateDismiss: true)
      case .send:
        finishExternal(.send, immediateDismiss: false)
      }
      return
    }
    guard let voice else { return }
    switch zone {
    case .cancel:
      voice.cancel()
      finish(.cancelled)
    case .send, .edit:
      let heard = held || voice.phase != .preparing
      Task { @MainActor in
        let text = await finalText()
        guard !finished else { return }
        if interruptedWhileClosing {
          finish(text.isEmpty ? .cancelled : .interrupted(text))
          return
        }
        if case let .failed(failure) = voice.phase { finish(.failed(failure)); return }
        guard !text.isEmpty else { finish(heard ? .empty : .cancelled); return }
        finish(zone == .send ? .send(text) : .edit(text))
      }
    }
  }

  func interrupt() {
    guard !finished else { return }
    if externalMode {
      if closing {
        finished = true
        externalSafetyDismiss?.cancel()
        externalSafetyDismiss = nil
        onExternalTimeoutDismiss?()
        return
      }
      finishExternal(.interrupted, immediateDismiss: true)
      return
    }
    if closing {
      interruptedWhileClosing = true
      return
    }
    closing = true
    interruptedWhileClosing = true
    ticker?.cancel()
    Task { @MainActor in
      let text = await finalText()
      finish(text.isEmpty ? .cancelled : .interrupted(text))
    }
  }

  func fail(_ failure: HoldToTalkFailure) {
    voice?.cancel()
    finish(.failed(failure))
  }

  func completeExternalDismiss() {
    finished = true
    closing = true
    ticker?.cancel()
    externalSafetyDismiss?.cancel()
    externalSafetyDismiss = nil
  }

  private func finishExternal(_ action: HoldToTalkExternalAction, immediateDismiss: Bool) {
    guard !finished else { return }
    if immediateDismiss {
      finished = true
      externalSafetyDismiss?.cancel()
      externalSafetyDismiss = nil
      onExternalAction?(action)
      return
    }
    onExternalAction?(action)
    externalSafetyDismiss?.cancel()
    externalSafetyDismiss = Task { @MainActor [weak self] in
      try? await Task.sleep(for: .milliseconds(2_500))
      guard let self, !self.finished else { return }
      self.finished = true
      self.onExternalTimeoutDismiss?()
    }
  }

  private func finish(_ outcome: HoldToTalkOutcome) {
    guard !finished else { return }
    finished = true
    closing = true
    ticker?.cancel()
    onOutcome?(outcome)
  }
}

enum VoiceKeyboardEvents {
  static let enabled = ProcessInfo.processInfo.environment["CINDY_VOICE_KEYBOARD_TRACE"] == "1"

  static func post(_ round: String?, _ stage: String, window: UIWindow? = nil) {
    guard enabled, let round, round.hasPrefix("ios-tap-") else { return }
    NotificationCenter.default.post(name: Notification.Name("CindyVoiceKeyboardTrace"), object: window,
                                    userInfo: ["round": round, "stage": stage])
  }
}

@available(iOS 18.0, *)
@MainActor
final class HoldToTalkDriver {
  static let shared = HoldToTalkDriver()
  private static let log = Logger(subsystem: "app.cindy.holdtotalk", category: "Driver")
  private var current: HoldToTalkController?
  private weak var owner: AnyObject?
  private var activeExternalSessionId: String?
  private var watchers: [NSObjectProtocol] = []
  private var overlayStartedAt: TimeInterval = 0
  var onInterruption: (([String: Any]) -> Void)?

  var active: Bool { current != nil }

  func isOwned(by candidate: AnyObject) -> Bool { current != nil && owner === candidate }

  @available(iOS 26.0, *)
  @discardableResult
  func begin(owner: AnyObject, window: UIWindow?, tapMode: Bool, locale: Locale, strings: HoldToTalkStrings,
             palette: HoldToTalkPalette, finish: @escaping @MainActor (HoldToTalkOutcome) -> Void) -> Bool {
    guard current == nil else { return false }
    let dictation = HoldToTalkDictation(source: Self.makeSource(), locale: locale)
    let controller = HoldToTalkController(voice: dictation, tapMode: tapMode, strings: strings, palette: palette) { [weak self] outcome in
      HoldToTalkPresenter.shared.dismiss()
      self?.unwatch()
      self?.current = nil
      self?.owner = nil
      finish(outcome)
    }
    current = controller
    self.owner = owner
    guard HoldToTalkPresenter.shared.show(controller, over: window) else {
      current = nil
      self.owner = nil
      finish(.failed(.microphoneUnavailable))
      return false
    }
    watchInterruptions()
    controller.begin()
    return true
  }

  @discardableResult
  func beginExternal(owner: AnyObject, window: UIWindow?, tapMode: Bool, limit: TimeInterval,
                     strings: HoldToTalkStrings, palette: HoldToTalkPalette,
                     sessionId: String? = nil,
                     elapsedSeconds: TimeInterval? = nil,
                     onAction: @escaping @MainActor (HoldToTalkExternalAction) -> Void) -> Bool {
    guard current == nil else { return false }
    let controller = HoldToTalkController(
      tapMode: tapMode,
      strings: strings,
      palette: palette,
      limit: limit,
      elapsedSeconds: elapsedSeconds,
      onExternalAction: { [weak self] action in
        if action == .cancel || action == .edit || action == .interrupted || action == .minimize {
          self?.dismissExternal(sessionId: sessionId)
        }
        onAction(action)
      },
      onExternalTimeoutDismiss: { [weak self] in
        self?.dismissExternal(sessionId: sessionId)
      }
    )
    current = controller
    self.owner = owner
    activeExternalSessionId = sessionId
    guard HoldToTalkPresenter.shared.show(controller, over: window) else {
      current = nil
      self.owner = nil
      activeExternalSessionId = nil
      return false
    }
    watchInterruptions()
    controller.begin()
    return true
  }

  @discardableResult
  func beginExternalStandalone(sessionId: String, limit: TimeInterval, strings: HoldToTalkStrings, palette: HoldToTalkPalette,
                               elapsedSeconds: TimeInterval? = nil,
                               onAction: @escaping @MainActor (HoldToTalkExternalAction) -> Void) -> Bool {
    let scene = UIApplication.shared.connectedScenes
      .compactMap { $0 as? UIWindowScene }
      .first { $0.activationState == .foregroundActive }
    let window = scene?.windows.first { $0.isKeyWindow } ?? scene?.windows.first
    VoiceKeyboardEvents.post(sessionId, "beforeTap", window: window)
    window?.endEditing(true)
    VoiceKeyboardEvents.post(sessionId, "afterEndEditing")
    return beginExternal(
      owner: self,
      window: window,
      tapMode: true,
      limit: limit,
      strings: strings,
      palette: palette,
      sessionId: sessionId,
      elapsedSeconds: elapsedSeconds,
      onAction: onAction
    )
  }

  func updateExternal(settled: String, pending: String, level: Float, phase: String, sessionId: String? = nil) {
    if let sessionId, sessionId != activeExternalSessionId {
      return
    }
    current?.updateExternal(settled: settled, pending: pending, level: level, phase: phase)
  }

  func dismissExternal(sessionId: String? = nil) {
    if let sessionId, sessionId != activeExternalSessionId {
      return
    }
    guard let current, current.externalMode else { return }
    let round = activeExternalSessionId
    VoiceKeyboardEvents.post(round, "dismissRequest")
    current.completeExternalDismiss()
    HoldToTalkPresenter.shared.dismiss {
      VoiceKeyboardEvents.post(round, "dismissComplete")
    }
    unwatch()
    self.current = nil
    self.owner = nil
    activeExternalSessionId = nil
  }

  func move(owner: AnyObject, to point: CGPoint) {
    guard owner === self.owner else { return }
    current?.move(to: point)
  }

  func release(owner: AnyObject, at point: CGPoint) {
    guard owner === self.owner else { return }
    current?.release(at: point)
  }

  func interrupt(owner: AnyObject, source: HoldToTalkInterruptionSource) {
    guard owner === self.owner else { return }
    interruptCurrent(source: source)
  }

  func touchCancelled(owner: AnyObject) {
    guard owner === self.owner, let current else { return }
    var fields = interruptionFields(for: current, source: .touchCancelled)
    guard current.continueHandsFree() else {
      interruptCurrent(source: .touchCancelled)
      return
    }
    fields["resumed"] = true
    onInterruption?(fields)
    HoldToTalkPresenter.shared.announceTapControls()
  }

  private func interruptCurrent(source: HoldToTalkInterruptionSource, audioReason: UInt? = nil) {
    guard let current else { return }
    if let onInterruption, !current.closing {
      var fields = interruptionFields(for: current, source: source)
      if let audioReason { fields["audioReason"] = audioReason }
      onInterruption(fields)
    }
    current.interrupt()
  }

  private func interruptionFields(for controller: HoldToTalkController,
                                  source: HoldToTalkInterruptionSource) -> [String: Any] {
    let now = ProcessInfo.processInfo.systemUptime
    var fields: [String: Any] = [
      "source": source.rawValue,
      "tapMode": controller.tapMode,
      "nativeElapsedMs": Int(max(0, now - overlayStartedAt) * 1000)
    ]
    if let target = owner as? CindyHoldToTalkTarget {
      fields["targetInWindow"] = target.window != nil
      if !controller.tapMode, let start = target.touchStartedAt {
        fields["touchElapsedMs"] = Int(max(0, now - start) * 1000)
        fields.merge(target.touchDiagnostics) { kept, _ in kept }
      }
    }
    if let id = activeExternalSessionId, let uuid = UUID(uuidString: id) {
      fields["holdId"] = String(uuid.uuidString.prefix(8))
    }
    return fields
  }

  @available(iOS 26.0, *)
  private static func makeSource() -> any HoldToTalkAudioSource {
    #if DEBUG
    if let file = HoldToTalkFileAudio.fromEnvironment() { return file }
    #endif
    return HoldToTalkMicrophone()
  }

  private func watchInterruptions() {
    overlayStartedAt = ProcessInfo.processInfo.systemUptime
    let center = NotificationCenter.default
    watchers = [
      center.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
        MainActor.assumeIsolated { self?.interruptCurrent(source: .appBackground) }
      },
      center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
        let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
        guard raw.flatMap(AVAudioSession.InterruptionType.init(rawValue:)) == .began else { return }
        let reason = note.userInfo?[AVAudioSessionInterruptionReasonKey] as? UInt
        MainActor.assumeIsolated { self?.interruptCurrent(source: .audioInterruption, audioReason: reason) }
      },
    ]
  }

  private func unwatch() {
    watchers.forEach(NotificationCenter.default.removeObserver)
    watchers = []
  }
}
