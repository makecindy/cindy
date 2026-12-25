import ExpoModulesCore
import UIKit

public class CindyComposerMorphModule: Module {
  public func definition() -> ModuleDefinition {
    Name("CindyComposerMorph")
    View(CindyComposerMorphSource.self) {
      Events("onAction", "onGeometry")
      Prop("actionDisabled") { (view: CindyComposerMorphSource, disabled: Bool) in view.actionDisabled = disabled }
    }
    View(CindyComposerMorphTarget.self) {
      Events("onComplete")
      Prop("transitionId") { (view: CindyComposerMorphTarget, id: String) in view.transitionId = id; view.setNeedsLayout() }
      Prop("cornerRadius") { (view: CindyComposerMorphTarget, value: Double) in view.targetCornerRadius = value }
      Prop("expandToken") { (view: CindyComposerMorphTarget, token: String) in view.expandToken = token }
      Prop("expanded") { (view: CindyComposerMorphTarget, value: Bool) in view.expanded = value }
    }
  }
}

final class CindyComposerMorphSource: ExpoView {
  let onAction = EventDispatcher()
  let onGeometry = EventDispatcher()
  var actionDisabled = false { didSet { shield.isHidden = actionDisabled } }
  private let shield = CindyActionShield()
  private var pressOrigin: [String: Any]?
  private var lastFrame = CGRect.null

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    shield.onPressBegan = { [weak self] in self?.pressBegan() }
    shield.onPressEnded = { [weak self] inside in self?.pressEnded(inside: inside) }
    addSubview(shield)
  }
  override func layoutSubviews() {
    super.layoutSubviews()
    shield.frame = bounds
    bringSubviewToFront(shield)
    reportGeometry()
  }
  override func didMoveToWindow() {
    super.didMoveToWindow()
    lastFrame = .null
    if window == nil {
      if pressOrigin != nil { CindyComposerMorphAnimation.current?.cancel() }
      pressOrigin = nil
    } else { setNeedsLayout() }
  }
  private func reportGeometry() {
    guard let window, !bounds.isEmpty else { return }
    let rect = convert(bounds, to: window)
    guard rect != lastFrame else { return }
    lastFrame = rect
    onGeometry(CindyComposerMorphAnimation.geometry(rect, in: window, id: "layout"))
  }
  private func pressBegan() {
    guard !actionDisabled, let window, CindyComposerMorphAnimation.current == nil else { return }
    pressOrigin = CindyComposerMorphAnimation.begin(source: self, window: window)
    if pressOrigin == nil { pressOrigin = [:] }
  }
  private func pressEnded(inside: Bool) {
    guard let origin = pressOrigin else { return }
    pressOrigin = nil
    guard inside, !actionDisabled, window != nil else { CindyComposerMorphAnimation.current?.cancel(); return }
    if origin.isEmpty { onAction([:]); return }
    CindyComposerMorphAnimation.current?.commit()
    onAction(["origin": origin])
  }
}

@MainActor private final class CindyComposerMorphAnimation {
  static var current: CindyComposerMorphAnimation?
  private static var landing: (window: CGSize, rect: CGRect, radius: CGFloat, style: UIUserInterfaceStyle)?
  private static let stiffness: CGFloat = 305
  private static let dampingRatio: CGFloat = 0.67
  private static let omega = stiffness.squareRoot()
  let id = UUID().uuidString
  weak var window: UIWindow?
  weak var glass: UIVisualEffectView?
  weak var content: UIView?
  private var originalCorners: Any?
  private var originalContentAlpha: CGFloat = 1
  private var originalContentClips = false
  private var originalContentRadius: CGFloat = 0
  private(set) var morphSize = CGSize.zero
  let sourceRect: CGRect
  let overlay: UIView
  let backdrop: UIView
  let sourceImage: UIView
  private var lead: UIVisualEffectView?
  private var leadRadius: CGFloat = 0
  private var leadStartedAt: CFTimeInterval = 0
  var timeout: DispatchWorkItem?
  var animator: UIViewPropertyAnimator?
  var leadAnimator: UIViewPropertyAnimator?
  var reveal: UIViewPropertyAnimator?
  var controls: UIViewPropertyAnimator?
  var dissolve: UIViewPropertyAnimator?
  var backgroundObserver: NSObjectProtocol?

  static func geometry(_ rect: CGRect, in window: UIWindow, id: String) -> [String: Any] {
    ["id": id, "x": rect.minX, "y": rect.minY, "width": rect.width, "height": rect.height,
      "windowWidth": window.bounds.width, "windowHeight": window.bounds.height]
  }
  private static let liquidGlassAvailable: Bool = {
    #if compiler(>=6.2)
    if #available(iOS 26.0, *) {
      return (Bundle.main.infoDictionary?["UIDesignRequiresCompatibility"] as? Bool) != true
    }
    #endif
    return false
  }()
  static func begin(source: UIView, window: UIWindow) -> [String: Any]? {
    current?.finish()
    guard liquidGlassAvailable else { return nil }
    let rect = source.convert(source.bounds, to: window)
    guard window.bounds.contains(rect), !rect.isEmpty,
      let backdrop = window.snapshotView(afterScreenUpdates: false),
      let sourceImage = source.snapshotView(afterScreenUpdates: false) else { return nil }
    let transition = CindyComposerMorphAnimation(window: window, rect: rect, backdrop: backdrop, sourceImage: sourceImage)
    current = transition
    if #available(iOS 26.0, *), !UIAccessibility.isReduceMotionEnabled {
      if let landing, landing.window == window.bounds.size, abs(landing.rect.maxY - rect.maxY) < 2 {
        transition.startLead(to: landing.rect, radius: landing.radius, style: landing.style)
      } else {
        let guess = CGRect(x: 16, y: rect.minY, width: window.bounds.width - 32, height: rect.height)
        transition.startLead(to: guess, radius: rect.height / 2, style: source.traitCollection.userInterfaceStyle)
      }
    }
    return geometry(rect, in: window, id: transition.id)
  }
  init(window: UIWindow, rect: CGRect, backdrop: UIView, sourceImage: UIView) {
    self.window = window; sourceRect = rect; self.backdrop = backdrop; self.sourceImage = sourceImage
    overlay = UIView(frame: window.bounds)
    overlay.accessibilityElementsHidden = true
    overlay.isUserInteractionEnabled = true
    backdrop.frame = overlay.bounds
    overlay.addSubview(backdrop)
    sourceImage.frame = rect
    overlay.addSubview(sourceImage)
    window.addSubview(overlay)
    backgroundObserver = NotificationCenter.default.addObserver(forName: UIApplication.willResignActiveNotification,
      object: nil, queue: .main) { [weak self] _ in MainActor.assumeIsolated { self?.finish() } }
  }
  private static func spring(velocity: CGFloat) -> UISpringTimingParameters {
    UISpringTimingParameters(mass: 1, stiffness: stiffness, damping: 2 * dampingRatio * omega,
      initialVelocity: CGVector(dx: velocity, dy: velocity))
  }
  private static func springState(_ t: CFTimeInterval) -> (progress: CGFloat, velocity: CGFloat) {
    let damped = omega * (1 - dampingRatio * dampingRatio).squareRoot()
    let decay = CGFloat(exp(-Double(dampingRatio * omega) * t)), phase = damped * CGFloat(t)
    let progress = 1 - decay * (cos(phase) + dampingRatio * omega / damped * sin(phase))
    return (progress, decay * omega * omega / damped * sin(phase))
  }
  func commit() {
    guard timeout == nil else { return }
    let timeout = DispatchWorkItem { [weak self] in self?.finish() }
    self.timeout = timeout
    DispatchQueue.main.asyncAfter(deadline: .now() + 1.6, execute: timeout)
  }
  func cancel() {
    guard let lead, let leadAnimator else { finish(); return }
    leadAnimator.stopAnimation(true)
    self.leadAnimator = nil
    let back = UIViewPropertyAnimator(duration: 0.4, timingParameters: Self.spring(velocity: 0))
    back.addAnimations {
      lead.frame = self.sourceRect
      if #available(iOS 26.0, *) { lead.cornerConfiguration = .corners(radius: .fixed(min(self.sourceRect.width, self.sourceRect.height) / 2)) }
      self.sourceImage.alpha = 1
    }
    back.addCompletion { [weak self] _ in self?.finish() }
    animator = back
    back.startAnimation()
  }
  @available(iOS 26.0, *)
  private func startLead(to rect: CGRect, radius: CGFloat, style: UIUserInterfaceStyle) {
    let lead = UIVisualEffectView(effect: UIGlassEffect(style: .regular))
    lead.overrideUserInterfaceStyle = style
    lead.isUserInteractionEnabled = false
    lead.frame = sourceRect
    lead.cornerConfiguration = .corners(radius: .fixed(min(sourceRect.width, sourceRect.height) / 2))
    overlay.insertSubview(lead, belowSubview: sourceImage)
    self.lead = lead; leadRadius = radius
    let animator = UIViewPropertyAnimator(duration: 0.5, timingParameters: Self.spring(velocity: 0))
    animator.addAnimations {
      lead.frame = rect
      lead.cornerConfiguration = .corners(radius: .fixed(radius))
    }
    leadAnimator = animator
    leadStartedAt = CACurrentMediaTime()
    animator.startAnimation()
    UIViewPropertyAnimator(duration: 0.16, curve: .easeOut) { self.sourceImage.alpha = 0 }.startAnimation()
  }
  func run(target: UIView, rect: CGRect, cornerRadius: CGFloat, completion: @escaping () -> Void) {
    guard let window, target.window === window, overlay.bounds.size == window.bounds.size,
      abs(rect.maxY - sourceRect.maxY) < 2 else { finish(); completion(); return }
    guard #available(iOS 26.0, *), !UIAccessibility.isReduceMotionEnabled,
      let glass = target.superview as? UIVisualEffectView, let host = glass.superview,
      glass.effect is UIGlassEffect else { finish(); completion(); return }
    let style = glass.overrideUserInterfaceStyle == .unspecified ? glass.traitCollection.userInterfaceStyle : glass.overrideUserInterfaceStyle
    let cornerRadius = min(cornerRadius, rect.height / 2)
    Self.landing = (window.bounds.size, rect, cornerRadius, style)
    self.glass = glass
    content = target
    morphSize = host.bounds.size
    originalCorners = glass.cornerConfiguration
    originalContentAlpha = target.alpha
    originalContentClips = target.clipsToBounds
    originalContentRadius = target.layer.cornerRadius
    var from = sourceRect
    var fromRadius = min(sourceRect.width, sourceRect.height) / 2
    var velocity: CGFloat = 0
    if let lead, let leadAnimator {
      let state = Self.springState(CACurrentMediaTime() - leadStartedAt)
      leadAnimator.stopAnimation(true)
      self.leadAnimator = nil
      from = lead.frame
      fromRadius += (leadRadius - fromRadius) * state.progress
      velocity = abs(1 - state.progress) > 0.01 ? state.velocity / (1 - state.progress) : 0
    }
    let start = host.convert(from, from: window)
    let end = host.bounds
    UIView.performWithoutAnimation {
      glass.frame = start
      glass.cornerConfiguration = .corners(radius: .fixed(fromRadius))
      target.bounds.origin = CGPoint(x: start.minX - end.minX, y: start.minY - end.minY)
      target.clipsToBounds = true
      target.layer.cornerCurve = .continuous
      target.layer.cornerRadius = fromRadius
      target.alpha = 0
      lead?.frame = from
      lead?.cornerConfiguration = .corners(radius: .fixed(fromRadius))
      glass.layoutIfNeeded()
    }
    let animator = UIViewPropertyAnimator(duration: 0.5, timingParameters: Self.spring(velocity: velocity))
    animator.addAnimations {
      glass.frame = end
      if let corners = self.originalCorners as? UICornerConfiguration { glass.cornerConfiguration = corners }
      target.bounds.origin = .zero
      target.layer.cornerRadius = cornerRadius
      self.lead?.frame = rect
      self.lead?.cornerConfiguration = .corners(radius: .fixed(cornerRadius))
    }
    animator.addCompletion { [weak self] position in
      self?.finish()
      if position == .end { completion() }
    }
    self.animator = animator
    let reveal = UIViewPropertyAnimator(duration: 0.18, curve: .easeOut) {
      self.backdrop.alpha = 0
      self.sourceImage.alpha = 0
    }
    if let lead {
      let dissolve = UIViewPropertyAnimator(duration: 0.22, curve: .easeInOut) { lead.effect = nil }
      dissolve.addCompletion { [weak self] _ in lead.removeFromSuperview(); if self?.lead === lead { self?.lead = nil } }
      self.dissolve = dissolve
      dissolve.startAnimation(afterDelay: 0.06)
    }
    let controls = UIViewPropertyAnimator(duration: 0.24, curve: .easeOut) { target.alpha = self.originalContentAlpha }
    self.reveal = reveal
    self.controls = controls
    animator.startAnimation()
    reveal.startAnimation()
    controls.startAnimation(afterDelay: 0.1)
  }
  func finish() {
    timeout?.cancel(); timeout = nil
    for running in [animator, leadAnimator, reveal, controls, dissolve] where running?.state == .active { running?.stopAnimation(true) }
    animator = nil; leadAnimator = nil; reveal = nil; controls = nil; dissolve = nil
    UIView.performWithoutAnimation {
      if let glass, let host = glass.superview {
        glass.frame = host.bounds
        if #available(iOS 26.0, *), let corners = originalCorners as? UICornerConfiguration {
          glass.cornerConfiguration = corners
        }
      }
      if let content {
        content.bounds.origin = .zero
        content.clipsToBounds = originalContentClips
        content.layer.cornerRadius = originalContentRadius
        content.alpha = originalContentAlpha
      }
    }
    glass = nil; content = nil; lead = nil
    overlay.removeFromSuperview()
    if let backgroundObserver { NotificationCenter.default.removeObserver(backgroundObserver) }
    backgroundObserver = nil
    if Self.current === self { Self.current = nil }
  }
}

@MainActor private final class CindyComposerExpand {
  private static var running: [ObjectIdentifier: CindyComposerExpand] = [:]
  private weak var glass: UIVisualEffectView?
  private weak var content: UIView?
  private var corners: Any?
  private var contentClips = false
  private var contentRadius: CGFloat = 0
  private var animator: UIViewPropertyAnimator?

  @available(iOS 26.0, *)
  static func run(content: UIView, from: CGRect, cornerRadius: CGFloat) {
    guard !UIAccessibility.isReduceMotionEnabled, let glass = content.superview as? UIVisualEffectView,
      let host = glass.superview, let window = host.window, glass.effect is UIGlassEffect else { return }
    running[ObjectIdentifier(glass)]?.finish()
    let expand = CindyComposerExpand()
    expand.glass = glass; expand.content = content
    expand.corners = glass.cornerConfiguration
    expand.contentClips = content.clipsToBounds
    expand.contentRadius = content.layer.cornerRadius
    let start = host.convert(from, from: window), end = host.bounds
    let startRadius = min(start.width, start.height) / 2
    UIView.performWithoutAnimation {
      glass.frame = start
      glass.cornerConfiguration = .corners(radius: .fixed(startRadius))
      content.bounds.origin = CGPoint(x: start.minX - end.minX, y: start.minY - end.minY)
      content.clipsToBounds = true
      content.layer.cornerCurve = .continuous
      content.layer.cornerRadius = startRadius
      glass.layoutIfNeeded()
    }
    let stiffness: CGFloat = 320
    let spring = UISpringTimingParameters(mass: 1, stiffness: stiffness, damping: 2 * stiffness.squareRoot(), initialVelocity: .zero)
    let animator = UIViewPropertyAnimator(duration: 0.35, timingParameters: spring)
    animator.addAnimations {
      glass.frame = end
      if let corners = expand.corners as? UICornerConfiguration { glass.cornerConfiguration = corners }
      content.bounds.origin = .zero
      content.layer.cornerRadius = min(cornerRadius, end.height / 2)
    }
    animator.addCompletion { _ in expand.finish() }
    expand.animator = animator
    running[ObjectIdentifier(glass)] = expand
    animator.startAnimation()
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { [weak content] in
      guard let content, content.window != nil, let input = firstTextInput(in: content), !input.isFirstResponder else { return }
      input.becomeFirstResponder()
    }
  }
  @available(iOS 26.0, *)
  static func runCollapse(content: UIView, from: CGRect, cornerRadius: CGFloat) {
    guard !UIAccessibility.isReduceMotionEnabled, let glass = content.superview as? UIVisualEffectView,
      let host = glass.superview, let window = host.window, glass.effect is UIGlassEffect else { return }
    running[ObjectIdentifier(glass)]?.finish()
    let collapse = CindyComposerExpand()
    collapse.glass = glass; collapse.content = content
    collapse.corners = glass.cornerConfiguration
    collapse.contentClips = content.clipsToBounds
    collapse.contentRadius = content.layer.cornerRadius
    let start = host.convert(from, from: window), end = host.bounds
    let startRadius = min(cornerRadius, start.height / 2)
    let endRadius = min(end.width, end.height) / 2
    UIView.performWithoutAnimation {
      glass.frame = start
      glass.cornerConfiguration = .corners(radius: .fixed(startRadius))
      content.bounds.origin = .zero
      content.clipsToBounds = true
      content.layer.cornerCurve = .continuous
      content.layer.cornerRadius = startRadius
      glass.layoutIfNeeded()
    }
    let stiffness: CGFloat = 360
    let spring = UISpringTimingParameters(mass: 1, stiffness: stiffness, damping: 2 * stiffness.squareRoot(), initialVelocity: .zero)
    let animator = UIViewPropertyAnimator(duration: 0.28, timingParameters: spring)
    animator.addAnimations {
      glass.frame = end
      if let corners = collapse.corners as? UICornerConfiguration { glass.cornerConfiguration = corners }
      else { glass.cornerConfiguration = .corners(radius: .fixed(endRadius)) }
      content.layer.cornerRadius = endRadius
    }
    animator.addCompletion { _ in collapse.finish() }
    collapse.animator = animator
    running[ObjectIdentifier(glass)] = collapse
    animator.startAnimation()
  }
  private static func firstTextInput(in view: UIView) -> UIView? {
    if let text = view as? UITextView, text.isEditable { return text }
    if let field = view as? UITextField, field.isEnabled { return field }
    for child in view.subviews { if let found = firstTextInput(in: child) { return found } }
    return nil
  }
  func finish() {
    if animator?.state == .active { animator?.stopAnimation(true) }
    animator = nil
    UIView.performWithoutAnimation {
      if let glass, let host = glass.superview {
        glass.frame = host.bounds
        if #available(iOS 26.0, *), let corners = corners as? UICornerConfiguration { glass.cornerConfiguration = corners }
      }
      if let content {
        content.bounds.origin = .zero
        content.clipsToBounds = contentClips
        content.layer.cornerRadius = contentRadius
      }
    }
    if let glass { Self.running[ObjectIdentifier(glass)] = nil }
  }
  static func finish(glassOf content: UIView) {
    guard let glass = content.superview else { return }
    running[ObjectIdentifier(glass)]?.finish()
  }
}

final class CindyComposerMorphTarget: ExpoView {
  let onComplete = EventDispatcher()
  var transitionId = ""
  var targetCornerRadius: Double = 0
  var expandToken = "" {
    didSet {
      guard expandToken != oldValue, !expandToken.isEmpty else { return }
      expandFrom = lastRect
      expandArmedAt = CACurrentMediaTime()
      collapseFrom = nil
    }
  }
  var expanded = false {
    didSet {
      guard oldValue && !expanded else { return }
      collapseFrom = lastRect
      collapseArmedAt = CACurrentMediaTime()
    }
  }
  private var lastRect: CGRect?
  private var expandFrom: CGRect?
  private var expandArmedAt: CFTimeInterval = 0
  private var collapseFrom: CGRect?
  private var collapseArmedAt: CFTimeInterval = 0
  private var started = ""
  private func expandIfArmed() {
    guard let window else { lastRect = nil; return }
    let rect = convert(bounds, to: window)
    if let from = expandFrom, rect.size != from.size {
      expandFrom = nil
      if #available(iOS 26.0, *), CACurrentMediaTime() - expandArmedAt < 0.6, rect.height > from.height + 1,
        abs(rect.maxY - from.maxY) < 2, CindyComposerMorphAnimation.current == nil, let content = superview {
        CindyComposerExpand.run(content: content, from: from, cornerRadius: targetCornerRadius)
      }
    } else if let from = collapseFrom, rect.size != from.size {
      collapseFrom = nil
      if #available(iOS 26.0, *), CACurrentMediaTime() - collapseArmedAt < 0.6, rect.height < from.height - 1,
        CindyComposerMorphAnimation.current == nil, let content = superview {
        CindyComposerExpand.runCollapse(content: content, from: from, cornerRadius: targetCornerRadius)
      }
    } else if rect.size != lastRect?.size, let content = superview {
      CindyComposerExpand.finish(glassOf: content)
    }
    lastRect = rect
  }
  override func layoutSubviews() {
    super.layoutSubviews()
    expandIfArmed()
    if started == transitionId, let window, let transition = CindyComposerMorphAnimation.current,
      transition.id == transitionId, (transition.overlay.bounds.size != window.bounds.size
        || (transition.glass != nil && transition.morphSize != bounds.size)) {
      transition.finish()
      onComplete([:])
    }
    guard !transitionId.isEmpty, started != transitionId, window != nil, !bounds.isEmpty else { return }
    let id = transitionId
    DispatchQueue.main.async { [weak self] in
      guard let self, self.started != id, self.transitionId == id, let window = self.window,
        let target = self.superview else { return }
      self.started = id
      let complete = { [weak self] in
        guard let self, self.window != nil else { return }
        self.onComplete([:])
      }
      guard let transition = CindyComposerMorphAnimation.current, transition.id == id else { complete(); return }
      transition.run(target: target, rect: self.convert(self.bounds, to: window), cornerRadius: self.targetCornerRadius, completion: complete)
    }
  }
  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window == nil, CindyComposerMorphAnimation.current?.id == transitionId { CindyComposerMorphAnimation.current?.finish() }
  }
}

private final class CindyActionShield: UIControl {
  var onPressBegan: (() -> Void)?
  var onPressEnded: ((Bool) -> Void)?
  override init(frame: CGRect) {
    super.init(frame: frame)
    isAccessibilityElement = false
    accessibilityElementsHidden = true
    addTarget(self, action: #selector(began), for: .touchDown)
    addTarget(self, action: #selector(endedInside), for: .touchUpInside)
    addTarget(self, action: #selector(endedOutside), for: [.touchUpOutside, .touchCancel])
  }
  required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }
  @objc private func began() { onPressBegan?() }
  @objc private func endedInside() { onPressEnded?(true) }
  @objc private func endedOutside() { onPressEnded?(false) }
}
