import ExpoModulesCore
import UIKit
import UIKit.UIGestureRecognizerSubclass

public final class CindyHoldToTalkModule: Module {
  public func definition() -> ModuleDefinition {
    Name("CindyHoldToTalk")
    Constant("voiceKeyboardTrace") { VoiceKeyboardEvents.enabled }
    Function("markVoiceKeyboard") { (round: String, stage: String) in
      DispatchQueue.main.async {
        let window = stage == "beforeTap" ? UIApplication.shared.connectedScenes
          .compactMap { $0 as? UIWindowScene }
          .first { $0.activationState == .foregroundActive }?.windows.first { $0.isKeyWindow } : nil
        VoiceKeyboardEvents.post(round, stage, window: window)
      }
    }
    Events("onPcmTranscript", "onPcmError", "onOverlayAction", "onHoldInterruption")
    Constant("holdInterruptionDiagnosticsSupported") {
      if #available(iOS 18.0, *) { return true }
      return false
    }
    OnStartObserving("onHoldInterruption") { [weak self] in
      DispatchQueue.main.async { [weak self] in
        guard #available(iOS 18.0, *) else { return }
        HoldToTalkDriver.shared.onInterruption = { [weak self] fields in
          self?.sendEvent("onHoldInterruption", fields)
        }
      }
    }
    OnStopObserving("onHoldInterruption") {
      DispatchQueue.main.async {
        guard #available(iOS 18.0, *) else { return }
        HoldToTalkDriver.shared.onInterruption = nil
      }
    }
    Constant("supported") { () -> Bool in
      if #available(iOS 26.0, *) { return true }
      return false
    }
    Constant("pcmSpeechSupported") { () -> Bool in
      if #available(iOS 26.0, *) { return true }
      return false
    }
    Constant("externalOverlaySupported") { () -> Bool in
      if #available(iOS 18.0, *) { return true }
      return false
    }
    Constant("tapOverlaySupported") { () -> Bool in
      if #available(iOS 18.0, *) { return true }
      return false
    }
    Constant("tapOverlayMinimizeSupported") { () -> Bool in
      if #available(iOS 18.0, *) { return true }
      return false
    }
    AsyncFunction("availability") { (locale: String) async -> String in
      guard #available(iOS 26.0, *) else { return HoldToTalkAvailability.unsupported.rawValue }
      return await HoldToTalkRecognizer.availability(locale: CindyHoldToTalkTarget.resolveLocale(locale)).rawValue
    }
    AsyncFunction("prepareAssets") { (locale: String) async -> Bool in
      guard #available(iOS 26.0, *) else { return false }
      return await HoldToTalkPcmSessionManager.shared.prepareAssets(locale: CindyHoldToTalkTarget.resolveLocale(locale))
    }
    AsyncFunction("startPcmTranscription") { [weak self] (sessionId: String, locale: String, sampleRate: Double, allowDownload: Bool) async -> Bool in
      guard #available(iOS 26.0, *) else { return false }
      return await HoldToTalkPcmSessionManager.shared.start(
        sessionId: sessionId,
        locale: CindyHoldToTalkTarget.resolveLocale(locale),
        sampleRate: sampleRate,
        allowDownload: allowDownload,
        onUpdate: { [weak self] id, transcript, isFinal in
          self?.sendEvent("onPcmTranscript", [
            "sessionId": id,
            "settled": transcript.settled,
            "pending": transcript.pending,
            "text": transcript.text,
            "isFinal": isFinal,
          ])
        },
        onError: { [weak self] id, failure in
          self?.sendEvent("onPcmError", [
            "sessionId": id,
            "reason": failure.code,
          ])
        }
      )
    }
    Function("appendPcm16") { (sessionId: String, base64Pcm16: String) in
      guard #available(iOS 26.0, *) else { return }
      DispatchQueue.main.async {
        MainActor.assumeIsolated {
          HoldToTalkPcmSessionManager.shared.append(sessionId: sessionId, base64Pcm16: base64Pcm16)
        }
      }
    }
    AsyncFunction("finishPcmTranscription") { (sessionId: String, timeoutMs: Double) async -> String in
      guard #available(iOS 26.0, *) else { return "" }
      return await HoldToTalkPcmSessionManager.shared.finish(sessionId: sessionId, timeoutMs: timeoutMs)
    }
    Function("cancelPcmTranscription") { (sessionId: String) in
      guard #available(iOS 26.0, *) else { return }
      DispatchQueue.main.async {
        MainActor.assumeIsolated {
          HoldToTalkPcmSessionManager.shared.cancel(sessionId: sessionId)
        }
      }
    }
    AsyncFunction("presentExternalTapOverlay") { [weak self] (sessionId: String, limitSeconds: Double, strings: HoldToTalkStrings, palette: HoldToTalkPalette, elapsedSeconds: Double?) async -> Bool in
      guard #available(iOS 18.0, *) else { return false }
      return await MainActor.run {
        let limit = limitSeconds > 0 ? limitSeconds : HoldToTalkLimit.configured
        let started = HoldToTalkDriver.shared.beginExternalStandalone(
          sessionId: sessionId,
          limit: limit,
          strings: strings,
          palette: palette,
          elapsedSeconds: elapsedSeconds
        ) { [weak self] action in
          self?.sendEvent("onOverlayAction", action.payload(sessionId: sessionId))
        }
        if started {
          UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        }
        return started
      }
    }
    Function("updateExternalOverlay") { (settled: String, pending: String, level: Double, phase: String, sessionId: String?) in
      guard #available(iOS 18.0, *) else { return }
      DispatchQueue.main.async {
        MainActor.assumeIsolated {
          HoldToTalkDriver.shared.updateExternal(
            settled: settled,
            pending: pending,
            level: Float(level),
            phase: phase,
            sessionId: sessionId
          )
        }
      }
    }
    Function("dismissExternalOverlay") { (sessionId: String?) in
      guard #available(iOS 18.0, *) else { return }
      DispatchQueue.main.async {
        MainActor.assumeIsolated {
          HoldToTalkDriver.shared.dismissExternal(sessionId: sessionId)
        }
      }
    }
    View(CindyHoldToTalkTarget.self) {
      Events("onHoldStart", "onOutcome", "onExternalAction")
      Prop("enabled") { (view: CindyHoldToTalkTarget, value: Bool) in view.enabled = value }
      Prop("externalEngine") { (view: CindyHoldToTalkTarget, value: Bool) in view.externalEngine = value }
      Prop("limitSeconds") { (view: CindyHoldToTalkTarget, value: Double) in view.limitSeconds = value }
      Prop("locale") { (view: CindyHoldToTalkTarget, value: String) in view.localeIdentifier = value }
      Prop("strings") { (view: CindyHoldToTalkTarget, value: HoldToTalkStrings) in view.strings = value }
      Prop("palette") { (view: CindyHoldToTalkTarget, value: HoldToTalkPalette) in view.palette = value }
    }
  }
}

final class CindyHoldToTalkTarget: ExpoView {
  let onHoldStart = EventDispatcher()
  let onOutcome = EventDispatcher()
  let onExternalAction = EventDispatcher()
  var enabled = false { didSet { if enabled != oldValue { refreshAccessibilityAction() } } }
  var externalEngine = false { didSet { if externalEngine != oldValue { refreshAccessibilityAction() } } }
  var limitSeconds: Double = HoldToTalkLimit.seconds
  var localeIdentifier = ""
  var strings = HoldToTalkStrings() { didSet { refreshAccessibilityAction() } }
  var palette = HoldToTalkPalette()
  private weak var host: UIView?
  private lazy var pressDelegate = HoldToTalkPressDelegate(owner: self)
  private lazy var press: HoldToTalkGesture = {
    let gesture = HoldToTalkGesture(target: self, action: #selector(handle(_:)))
    gesture.delegate = pressDelegate
    return gesture
  }()

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    backgroundColor = .clear
    isAccessibilityElement = false
    accessibilityElementsHidden = true
  }

  static func resolveLocale(_ identifier: String) -> Locale {
    identifier.isEmpty ? Locale.current : Locale(identifier: identifier)
  }

  override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? { nil }

  override func point(inside point: CGPoint, with event: UIEvent?) -> Bool { false }

  override func didMoveToSuperview() {
    super.didMoveToSuperview()
    attach()
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    attach()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    refreshAccessibilityAction()
  }

  private func attach() {
    if window == nil, press.view != nil {
      DispatchQueue.main.async { [self] in
        if window == nil { bind(to: nil) }
      }
      return
    }
    bind(to: window)
  }

  private func bind(to window: UIWindow?) {
    let next = window == nil ? nil : superview
    if press.view !== window {
      if #available(iOS 18.0, *) {
        HoldToTalkDriver.shared.interrupt(owner: self, source: window == nil ? .windowDetached : .windowChanged)
      }
      press.view?.removeGestureRecognizer(press)
      window?.addGestureRecognizer(press)
    }
    guard next !== host else { return }
    if let host { Self.setAccessibilityAction(nil, in: host) }
    host = next
    refreshAccessibilityAction()
  }

  private var runtimeSupported: Bool {
    if externalEngine {
      if #available(iOS 18.0, *) { return true }
      return false
    }
    if #available(iOS 26.0, *) { return true }
    return false
  }

  private func refreshAccessibilityAction() {
    guard let host else { return }
    guard runtimeSupported, enabled else {
      Self.setAccessibilityAction(nil, in: host)
      return
    }
    let action = HoldToTalkAccessibilityAction(name: strings.accessibilityAction) { [weak self] _ in
      self?.startTapMode() ?? false
    }
    Self.setAccessibilityAction(action, in: host)
  }

  private static func setAccessibilityAction(_ action: HoldToTalkAccessibilityAction?, in view: UIView) {
    guard view is UITextView || view is UITextField else {
      view.subviews.forEach { setAccessibilityAction(action, in: $0) }
      return
    }
    let existing = view.accessibilityCustomActions ?? []
    let current = existing.first { $0 is HoldToTalkAccessibilityAction }
    if current?.name == action?.name { return }
    let next = existing.filter { !($0 is HoldToTalkAccessibilityAction) } + (action.map { [$0] } ?? [])
    view.accessibilityCustomActions = next.isEmpty ? nil : next
  }

  fileprivate var engageable: Bool {
    guard runtimeSupported, enabled, let host, window != nil else { return false }
    if #available(iOS 18.0, *), HoldToTalkDriver.shared.active { return false }
    return Self.textInputsAreEmpty(in: host)
  }

  fileprivate func owns(_ gesture: UIGestureRecognizer) -> Bool { gesture === press }

  fileprivate var hostView: UIView? { host }

  var touchStartedAt: TimeInterval? { press.touchStartedAt }

  var touchDiagnostics: [String: Any] { press.touchDiagnostics }

  static func textInputsAreEmpty(in view: UIView) -> Bool {
    if let text = view as? UITextView, !text.text.isEmpty || text.markedTextRange != nil { return false }
    if let field = view as? UITextField, !(field.text ?? "").isEmpty || field.markedTextRange != nil { return false }
    return view.subviews.allSatisfy(textInputsAreEmpty(in:))
  }

  static func belongsToTextInput(_ view: UIView, within host: UIView) -> Bool {
    var current: UIView? = view
    while let candidate = current, candidate !== host {
      if candidate is UITextView || candidate is UITextField { return true }
      current = candidate.superview
    }
    return false
  }

  @objc private func handle(_ gesture: HoldToTalkGesture) {
    guard #available(iOS 18.0, *) else { return }
    let point = gesture.location(in: nil)
    if window == nil, gesture.state == .ended {
      HoldToTalkDriver.shared.interrupt(owner: self, source: .releaseWhileDetached)
      return
    }
    switch gesture.state {
    case .began:
      UIImpactFeedbackGenerator(style: .medium).impactOccurred()
      _ = begin(tapMode: false)
    case .changed: HoldToTalkDriver.shared.move(owner: self, to: point)
    case .ended: HoldToTalkDriver.shared.release(owner: self, at: point)
    case .cancelled:
      if gesture.touchCancelled {
        HoldToTalkDriver.shared.touchCancelled(owner: self)
      } else {
        HoldToTalkDriver.shared.interrupt(owner: self, source: .gestureCancelled)
      }
    case .failed: HoldToTalkDriver.shared.interrupt(owner: self, source: .gestureFailed)
    default: break
    }
  }

  func startTapMode() -> Bool {
    guard runtimeSupported, engageable else { return false }
    return begin(tapMode: true)
  }

  private func begin(tapMode: Bool) -> Bool {
    guard let window else { return false }
    window.endEditing(true)
    cancelReactTouches()
    if externalEngine {
      guard #available(iOS 18.0, *) else { return false }
      let limit = limitSeconds > 0 ? limitSeconds : HoldToTalkLimit.configured
      let sessionId = UUID().uuidString
      let module = appContext?.moduleRegistry.get(moduleWithName: "CindyHoldToTalk") as? CindyHoldToTalkModule
      let started = HoldToTalkDriver.shared.beginExternal(
        owner: self,
        window: window,
        tapMode: tapMode,
        limit: limit,
        strings: strings,
        palette: palette,
        sessionId: sessionId
      ) { [weak self, weak module] action in
        let payload = action.payload(sessionId: sessionId)
        module?.sendEvent("onOverlayAction", payload)
        self?.onExternalAction(payload)
      }
      if started {
        let payload: [String: Any] = [
          "tapMode": tapMode, "sessionId": sessionId,
          "interruptionDiagnosticsActive": HoldToTalkDriver.shared.onInterruption != nil
        ]
        onHoldStart(payload.merging(touchDiagnostics) { kept, _ in kept })
      }
      return started
    }
    guard #available(iOS 26.0, *) else { return false }
    onHoldStart(["tapMode": tapMode])
    return HoldToTalkDriver.shared.begin(owner: self, window: window, tapMode: tapMode,
                                         locale: Self.resolveLocale(localeIdentifier),
                                         strings: strings, palette: palette) { [weak self] outcome in
      self?.onOutcome(outcome.payload)
    }
  }

  private func cancelReactTouches() {
    var current: UIView? = host
    while let view = current {
      for recognizer in view.gestureRecognizers ?? [] where recognizer !== press
        && NSStringFromClass(type(of: recognizer)).hasSuffix("TouchHandler") && recognizer.isEnabled {
        recognizer.isEnabled = false
        recognizer.isEnabled = true
      }
      current = view.superview
    }
  }
}

private final class HoldToTalkAccessibilityAction: UIAccessibilityCustomAction {}

private final class HoldToTalkPressDelegate: NSObject, UIGestureRecognizerDelegate {
  private weak var owner: CindyHoldToTalkTarget?

  init(owner: CindyHoldToTalkTarget) { self.owner = owner }

  func gestureRecognizer(_ gesture: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
    guard let owner, owner.owns(gesture), let host = owner.hostView,
          let view = touch.view, owner.window === gesture.view else { return false }
    return view.isDescendant(of: host)
  }

  func gestureRecognizerShouldBegin(_ gesture: UIGestureRecognizer) -> Bool {
    guard let owner, owner.owns(gesture) else { return false }
    return owner.engageable
  }

  func gestureRecognizer(_ gesture: UIGestureRecognizer, shouldBeRequiredToFailBy other: UIGestureRecognizer) -> Bool {
    guard let owner, owner.owns(gesture), other !== gesture, let host = owner.hostView, let view = other.view,
          view.isDescendant(of: host), CindyHoldToTalkTarget.belongsToTextInput(view, within: host) else { return false }
    return owner.engageable
  }
}

final class HoldToTalkGesture: UIGestureRecognizer {
  static let pressDuration: TimeInterval = 0.3
  var minimumDuration: TimeInterval = HoldToTalkGesture.pressDuration
  var allowableMovement: CGFloat = 24
  private(set) var touchStartedAt: TimeInterval?
  private(set) var touchCancelled = false
  private weak var finger: UITouch?
  private var origin: CGPoint = .zero
  private var latest: CGPoint = .zero
  private var travel: CGFloat = 0
  private var contactRadius: CGFloat = 0
  private var touchCount = 0
  private var timer: Timer?

  var touchDiagnostics: [String: Any] {
    guard touchStartedAt != nil, let bounds = view?.bounds else { return [:] }
    let values: [String: CGFloat] = [
      "touchX": latest.x, "touchY": latest.y, "touchTravel": travel,
      "touchRadius": contactRadius, "touchCount": CGFloat(touchCount),
      "windowWidth": bounds.width, "windowHeight": bounds.height
    ]
    return values.mapValues { Int(max(0, $0.rounded())) }
  }

  private func track(_ touch: UITouch, with event: UIEvent) {
    latest = touch.location(in: nil)
    travel = max(travel, hypot(latest.x - origin.x, latest.y - origin.y))
    contactRadius = max(contactRadius, touch.majorRadius)
    count(event)
  }

  private func count(_ event: UIEvent) {
    touchCount = max(touchCount, event.allTouches?.count ?? 1)
  }

  override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
    super.touchesBegan(touches, with: event)
    guard finger == nil, let first = touches.first else {
      count(event)
      if state == .possible { state = .failed }
      return
    }
    finger = first
    touchStartedAt = first.timestamp
    origin = first.location(in: nil)
    track(first, with: event)
    let timer = Timer(timeInterval: minimumDuration, repeats: false) { [weak self] _ in
      MainActor.assumeIsolated {
        guard let self, self.state == .possible, self.finger != nil else { return }
        self.state = .began
      }
    }
    RunLoop.main.add(timer, forMode: .common)
    self.timer = timer
  }

  override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
    super.touchesMoved(touches, with: event)
    guard let finger, touches.contains(finger) else { return }
    track(finger, with: event)
    switch state {
    case .possible:
      if hypot(latest.x - origin.x, latest.y - origin.y) > allowableMovement { state = .failed }
    case .began, .changed:
      state = .changed
    default: break
    }
  }

  override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
    super.touchesEnded(touches, with: event)
    guard let finger, touches.contains(finger) else { return }
    switch state {
    case .possible: state = .failed
    case .began, .changed: state = .ended
    default: break
    }
  }

  override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) {
    super.touchesCancelled(touches, with: event)
    guard let finger, touches.contains(finger) else { return }
    switch state {
    case .possible: state = .failed
    case .began, .changed:
      track(finger, with: event)
      touchCancelled = true
      state = .cancelled
    default: break
    }
  }

  override func reset() {
    super.reset()
    timer?.invalidate()
    timer = nil
    finger = nil
    touchStartedAt = nil
    touchCancelled = false
    travel = 0
    contactRadius = 0
    touchCount = 0
  }
}
