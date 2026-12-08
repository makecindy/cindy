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

@available(iOS 26.0, *)
@MainActor @Observable
final class HoldToTalkController {
  let voice: HoldToTalkDictation
  let tapMode: Bool
  let strings: HoldToTalkStrings
  let palette: HoldToTalkPalette
  private(set) var zone: HoldToTalkZone = .send
  private(set) var elapsed: TimeInterval = 0
  private(set) var closing = false
  private(set) var held = false
  private(set) var heldText: String?
  @ObservationIgnored var cancelFrame: CGRect = .null
  @ObservationIgnored var editFrame: CGRect = .null
  @ObservationIgnored private var started = Date()
  @ObservationIgnored private var ticker: Task<Void, Never>?
  @ObservationIgnored private var heldTask: Task<String, Never>?
  @ObservationIgnored private var interruptedWhileClosing = false
  @ObservationIgnored private var finished = false
  @ObservationIgnored private let limit: TimeInterval
  @ObservationIgnored private let onOutcome: (HoldToTalkOutcome) -> Void

  init(voice: HoldToTalkDictation, tapMode: Bool, strings: HoldToTalkStrings, palette: HoldToTalkPalette,
       limit: TimeInterval = HoldToTalkLimit.configured, onOutcome: @escaping (HoldToTalkOutcome) -> Void) {
    self.voice = voice
    self.tapMode = tapMode
    self.strings = strings
    self.palette = palette
    self.limit = limit
    self.onOutcome = onOutcome
  }

  var hint: String {
    tapMode
      ? HoldToTalkLimit.tapHint(elapsed: elapsed, limit: limit, held: held, strings: strings)
      : HoldToTalkLimit.hint(zone: zone, elapsed: elapsed, limit: limit, strings: strings)
  }

  func begin() {
    started = Date()
    voice.begin()
    ticker = Task { @MainActor [weak self] in
      while !Task.isCancelled {
        try? await Task.sleep(for: .milliseconds(250))
        guard let self, !self.closing, !self.held else { return }
        self.elapsed = min(Date().timeIntervalSince(self.started), self.limit)
        if case let .failed(failure) = self.voice.phase { self.finish(.failed(failure)); return }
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
    let heard = voice.phase != .preparing
    let voice = voice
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
    return await voice.finish().trimmingCharacters(in: .whitespacesAndNewlines)
  }

  func move(to point: CGPoint) {
    guard !closing, !tapMode else { return }
    let next = HoldToTalkZone.at(point, cancel: cancelFrame, edit: editFrame)
    if next != zone { zone = next }
  }

  func release(at point: CGPoint? = nil) {
    if let point { move(to: point) }
    choose(zone)
  }

  func choose(_ zone: HoldToTalkZone) {
    guard !closing else { return }
    self.zone = zone
    closing = true
    ticker?.cancel()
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
    voice.cancel()
    finish(.failed(failure))
  }

  private func finish(_ outcome: HoldToTalkOutcome) {
    guard !finished else { return }
    finished = true
    closing = true
    ticker?.cancel()
    onOutcome(outcome)
  }
}

@available(iOS 26.0, *)
@MainActor
final class HoldToTalkDriver {
  static let shared = HoldToTalkDriver()
  private static let log = Logger(subsystem: "app.cindy.holdtotalk", category: "Driver")
  private var current: HoldToTalkController?
  private weak var owner: AnyObject?
  private var watchers: [NSObjectProtocol] = []

  var active: Bool { current != nil }

  func isOwned(by candidate: AnyObject) -> Bool { current != nil && owner === candidate }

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

  func move(owner: AnyObject, to point: CGPoint) {
    guard owner === self.owner else { return }
    current?.move(to: point)
  }

  func release(owner: AnyObject, at point: CGPoint) {
    guard owner === self.owner else { return }
    current?.release(at: point)
  }

  func interrupt(owner: AnyObject) {
    guard owner === self.owner else { return }
    current?.interrupt()
  }

  private static func makeSource() -> any HoldToTalkAudioSource {
    #if DEBUG
    if let file = HoldToTalkFileAudio.fromEnvironment() { return file }
    #endif
    return HoldToTalkMicrophone()
  }

  private func watchInterruptions() {
    let center = NotificationCenter.default
    watchers = [
      center.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
        MainActor.assumeIsolated { self?.current?.interrupt() }
      },
      center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
        let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
        guard raw.flatMap(AVAudioSession.InterruptionType.init(rawValue:)) == .began else { return }
        MainActor.assumeIsolated { self?.current?.interrupt() }
      },
    ]
  }

  private func unwatch() {
    watchers.forEach(NotificationCenter.default.removeObserver)
    watchers = []
  }
}
