import ExpoModulesCore
import QuartzCore
import UIKit

/// Hardware-composited confetti overlay backed by Core Animation layers.
///
/// Once the CAAnimationGroup is committed to the active key UIWindow's layer,
/// Core Animation's out-of-process GPU render server drives all particle motion,
/// 3D paper tumble, spin, and fade at native 120Hz ProMotion with 0% app CPU
/// and zero React Native / UIView hierarchy overhead.
public final class CindyConfettiModule: Module {
  private struct ActiveBurst {
    let container: CALayer
    let cleanup: DispatchWorkItem
  }

  private static let confettiTicks: Double = 140.0
  private static let decay: Double = 0.9
  private static let invOneMinusDecay: Double = 1.0 / (1.0 - 0.9)
  private static let gravityPerTick: Double = 4.4
  private static let phoneParticleCount = 72
  private static let wideParticleCount = 108
  private static let wideBreakpoint: Double = 600.0
  private static let tiltMinSpeed = 0.12
  private static let tiltSpeedRange = 0.14
  private static let tiltSegments = Int(ceil(confettiTicks * (tiltMinSpeed + tiltSpeedRange)))
  private static let tiltFractions = (0...tiltSegments).map { Double($0) / Double(tiltSegments) }
  private static let tiltKeyTimes = tiltFractions.map { NSNumber(value: $0) }
  private static let positionFractions: [Double] = [
    0.0, 0.03, 0.06, 0.10, 0.15, 0.21, 0.28, 0.36, 0.45, 0.55, 0.65, 0.75, 0.85, 0.93, 1.0,
  ]
  private static let positionKeyTimes = positionFractions.map { NSNumber(value: $0) }

  private var activeBursts: [String: ActiveBurst] = [:]
  private var resignObserver: NSObjectProtocol?

  public func definition() -> ModuleDefinition {
    Name("CindyConfetti")

    AsyncFunction("burst") { (id: String, x: Double, y: Double, durationMs: Double, colors: [String]) -> Bool in
      self.startBurst(id: id, x: x, y: y, durationMs: durationMs, colors: colors)
    }.runOnQueue(.main)

    AsyncFunction("cancel") { (id: String) in
      self.cancelBurst(id: id)
    }.runOnQueue(.main)

    OnDestroy { [weak self] in
      guard let self else { return }
      DispatchQueue.main.async {
        self.cancelAllBursts()
        if let observer = self.resignObserver {
          NotificationCenter.default.removeObserver(observer)
          self.resignObserver = nil
        }
      }
    }
  }

  private func ensureResignObserver() {
    guard resignObserver == nil else { return }
    resignObserver = NotificationCenter.default.addObserver(
      forName: UIApplication.willResignActiveNotification,
      object: nil,
      queue: .main
    ) { [weak self] _ in
      self?.cancelAllBursts()
    }
  }

  private func activeKeyWindow() -> UIWindow? {
    let scenes = UIApplication.shared.connectedScenes
      .compactMap { $0 as? UIWindowScene }
    let foregroundScene = scenes.first { $0.activationState == .foregroundActive }
      ?? scenes.first { $0.activationState == .foregroundInactive }
    guard let scene = foregroundScene else { return nil }
    return scene.windows.first { $0.isKeyWindow && !$0.isHidden }
      ?? scene.windows.first { !$0.isHidden }
  }

  private func startBurst(id: String, x: Double, y: Double, durationMs: Double, colors: [String]) -> Bool {
    guard !id.isEmpty,
          x.isFinite, y.isFinite, durationMs.isFinite,
          !UIAccessibility.isReduceMotionEnabled,
          UIApplication.shared.applicationState == .active,
          let window = activeKeyWindow() else {
      return false
    }

    let cgColors = colors.compactMap(Self.parseHexColor)
    guard !cgColors.isEmpty else { return false }

    ensureResignObserver()
    cancelBurst(id: id)

    let bounds = window.bounds
    let viewportWidth = Double(bounds.width)
    let viewportHeight = Double(bounds.height)
    guard viewportWidth > 0, viewportHeight > 0 else { return false }

    let originX = max(0.0, min(viewportWidth, x))
    let originY = max(0.0, min(viewportHeight, y))
    let clampedDurationSec = max(0.2, min(6.0, durationMs / 1000.0))

    let count = viewportWidth >= Self.wideBreakpoint ? Self.wideParticleCount : Self.phoneParticleCount
    let baseVelocity = max(15.0, min(28.0, viewportWidth * 0.056))
    let edgeRatio = originX / viewportWidth
    let edgeDriftX: Double = edgeRatio > 0.8 ? -0.9 : (edgeRatio < 0.2 ? 0.9 : 0.0)

    let container = CALayer()
    container.frame = bounds
    container.zPosition = 10_000
    container.masksToBounds = false
    container.allowsGroupOpacity = false

    CATransaction.begin()
    CATransaction.setDisableActions(true)

    let linearTiming = CAMediaTimingFunction(name: .linear)

    for i in 0..<count {
      let angle = Double.random(in: 0..<(Double.pi * 2.0))
      let cosAngle = cos(angle)
      let sinAngle = sin(angle)
      let velocity = baseVelocity * 0.45 + Double.random(in: 0..<1.0) * baseVelocity
      let driftX = edgeDriftX * (0.4 + Double.random(in: 0..<0.8)) + (Double.random(in: 0..<1.0) - 0.5) * 0.5
      let wobbleAmp = 5.0 + Double.random(in: 0..<6.0)
      let wobblePhase = Double.random(in: 0..<(Double.pi * 2.0))
      let wobbleSpeed = min(0.11, Double.random(in: 0..<0.1) + 0.05)
      let tiltPhase = Double.random(in: 0..<(Double.pi * 2.0))
      let tiltTravel = (Self.tiltMinSpeed + Double.random(in: 0..<Self.tiltSpeedRange)) * Self.confettiTicks
      let spinPhase = Double.random(in: 0..<(Double.pi * 2.0))
      let spinSpeed = (Double.random(in: 0..<1.0) - 0.5) * 0.24

      let shapeRoll = Double.random(in: 0..<1.0)
      let scale = 0.82 + Double.random(in: 0..<0.45)
      let isCircle = shapeRoll >= 0.8
      let rawW: Double = shapeRoll < 0.52 ? 9.0 : (shapeRoll < 0.8 ? 7.0 : 6.0)
      let rawH: Double = shapeRoll < 0.52 ? 5.0 : (shapeRoll < 0.8 ? 7.0 : 6.0)
      let width = (rawW * scale).rounded()
      let height = (rawH * scale).rounded()

      var positions: [NSValue] = []
      positions.reserveCapacity(Self.positionFractions.count)

      for fraction in Self.positionFractions {
        let k = fraction * Self.confettiTicks
        let travel = velocity * (1.0 - pow(Self.decay, k)) * Self.invOneMinusDecay
        let wobble = cos(wobblePhase + wobbleSpeed * k) * wobbleAmp
        let px = originX + cosAngle * travel + driftX * k + wobble
        let py = originY + sinAngle * travel + Self.gravityPerTick * k
        positions.append(NSValue(cgPoint: CGPoint(x: px, y: py)))
      }

      let particleLayer = CALayer()
      particleLayer.bounds = CGRect(x: 0, y: 0, width: width, height: height)
      particleLayer.position = CGPoint(x: originX, y: originY)
      particleLayer.backgroundColor = cgColors[i % cgColors.count]
      particleLayer.opacity = 0
      particleLayer.allowsEdgeAntialiasing = true
      if isCircle {
        particleLayer.cornerRadius = CGFloat(width / 2.0)
      }

      let posAnim = CAKeyframeAnimation(keyPath: "position")
      posAnim.values = positions
      posAnim.keyTimes = Self.positionKeyTimes
      posAnim.calculationMode = .linear

      let spinAnim = CABasicAnimation(keyPath: "transform.rotation.z")
      spinAnim.fromValue = spinPhase
      spinAnim.toValue = spinPhase + spinSpeed * Self.confettiTicks

      let tiltAnim = CAKeyframeAnimation(keyPath: "transform.scale.y")
      tiltAnim.values = Self.tiltFractions.map { NSNumber(value: cos(tiltPhase + tiltTravel * $0)) }
      tiltAnim.keyTimes = Self.tiltKeyTimes
      tiltAnim.calculationMode = .linear

      let fadeAnim = CABasicAnimation(keyPath: "opacity")
      fadeAnim.fromValue = 1.0
      fadeAnim.toValue = 0.0

      let group = CAAnimationGroup()
      group.animations = [posAnim, spinAnim, tiltAnim, fadeAnim]
      group.duration = clampedDurationSec
      group.timingFunction = linearTiming
      group.fillMode = .forwards
      group.isRemovedOnCompletion = false

      particleLayer.add(group, forKey: "confetti")
      container.addSublayer(particleLayer)
    }

    window.layer.addSublayer(container)
    CATransaction.commit()

    let cleanup = DispatchWorkItem { [weak self] in
      self?.removeBurst(id: id)
    }
    activeBursts[id] = ActiveBurst(container: container, cleanup: cleanup)
    DispatchQueue.main.asyncAfter(deadline: .now() + clampedDurationSec + 0.06, execute: cleanup)
    return true
  }

  private func cancelBurst(id: String) {
    guard let burst = activeBursts.removeValue(forKey: id) else { return }
    burst.cleanup.cancel()
    Self.teardownLayer(burst.container)
  }

  private func removeBurst(id: String) {
    guard let burst = activeBursts.removeValue(forKey: id) else { return }
    Self.teardownLayer(burst.container)
  }

  private func cancelAllBursts() {
    let bursts = activeBursts.values
    activeBursts.removeAll()
    for burst in bursts {
      burst.cleanup.cancel()
      Self.teardownLayer(burst.container)
    }
  }

  private static func teardownLayer(_ container: CALayer) {
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    container.sublayers?.forEach { $0.removeAllAnimations() }
    container.removeAllAnimations()
    container.removeFromSuperlayer()
    CATransaction.commit()
  }

  private static func parseHexColor(_ raw: String) -> CGColor? {
    var hex = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if hex.hasPrefix("#") { hex.removeFirst() }
    guard hex.count == 6, let rgb = UInt32(hex, radix: 16) else { return nil }
    let r = CGFloat((rgb >> 16) & 0xFF) / 255.0
    let g = CGFloat((rgb >> 8) & 0xFF) / 255.0
    let b = CGFloat(rgb & 0xFF) / 255.0
    return UIColor(red: r, green: g, blue: b, alpha: 1.0).cgColor
  }
}
