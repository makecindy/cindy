import ExpoModulesCore
import UIKit
import UIKit.UIGestureRecognizerSubclass

public final class CindyHoldToTalkModule: Module {
  public func definition() -> ModuleDefinition {
    Name("CindyHoldToTalk")
    Constant("supported") { () -> Bool in
      if #available(iOS 26.0, *) { return true }
      return false
    }
    AsyncFunction("availability") { (locale: String) async -> String in
      guard #available(iOS 26.0, *) else { return HoldToTalkAvailability.unsupported.rawValue }
      return await HoldToTalkRecognizer.availability(locale: CindyHoldToTalkTarget.resolveLocale(locale)).rawValue
    }
    View(CindyHoldToTalkTarget.self) {
      Events("onHoldStart", "onOutcome")
      Prop("enabled") { (view: CindyHoldToTalkTarget, value: Bool) in view.enabled = value }
      Prop("locale") { (view: CindyHoldToTalkTarget, value: String) in view.localeIdentifier = value }
      Prop("strings") { (view: CindyHoldToTalkTarget, value: HoldToTalkStrings) in view.strings = value }
      Prop("palette") { (view: CindyHoldToTalkTarget, value: HoldToTalkPalette) in view.palette = value }
    }
  }
}

final class CindyHoldToTalkTarget: ExpoView {
  let onHoldStart = EventDispatcher()
  let onOutcome = EventDispatcher()
  var enabled = false { didSet { if enabled != oldValue { refreshAccessibilityAction() } } }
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
    if window == nil, #available(iOS 26.0, *) { HoldToTalkDriver.shared.interrupt(owner: self) }
    attach()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    refreshAccessibilityAction()
  }

  private func attach() {
    let next = window == nil ? nil : superview
    guard next !== host else { return }
    if let host { Self.setAccessibilityAction(nil, in: host) }
    host?.removeGestureRecognizer(press)
    host = next
    next?.addGestureRecognizer(press)
    refreshAccessibilityAction()
  }

  private func refreshAccessibilityAction() {
    guard let host else { return }
    guard #available(iOS 26.0, *), enabled else {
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
    guard #available(iOS 26.0, *), enabled, let host, window != nil, !HoldToTalkDriver.shared.active else { return false }
    return Self.textInputsAreEmpty(in: host)
  }

  fileprivate func owns(_ gesture: UIGestureRecognizer) -> Bool { gesture === press }

  fileprivate var hostView: UIView? { host }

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
    guard #available(iOS 26.0, *) else { return }
    let point = gesture.location(in: nil)
    switch gesture.state {
    case .began:
      UIImpactFeedbackGenerator(style: .medium).impactOccurred()
      _ = begin(tapMode: false)
    case .changed: HoldToTalkDriver.shared.move(owner: self, to: point)
    case .ended: HoldToTalkDriver.shared.release(owner: self, at: point)
    case .cancelled, .failed: HoldToTalkDriver.shared.interrupt(owner: self)
    default: break
    }
  }

  func startTapMode() -> Bool {
    guard #available(iOS 26.0, *), engageable else { return false }
    return begin(tapMode: true)
  }

  @available(iOS 26.0, *)
  private func begin(tapMode: Bool) -> Bool {
    guard let window else { return false }
    window.endEditing(true)
    cancelReactTouches()
    onHoldStart([:])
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
  private weak var finger: UITouch?
  private var origin: CGPoint = .zero
  private var timer: Timer?

  override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
    super.touchesBegan(touches, with: event)
    guard finger == nil, let first = touches.first else {
      if state == .possible { state = .failed }
      return
    }
    finger = first
    origin = first.location(in: nil)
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
    switch state {
    case .possible:
      let point = finger.location(in: nil)
      if hypot(point.x - origin.x, point.y - origin.y) > allowableMovement { state = .failed }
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
    case .began, .changed: state = .cancelled
    default: break
    }
  }

  override func reset() {
    super.reset()
    timer?.invalidate()
    timer = nil
    finger = nil
  }
}
