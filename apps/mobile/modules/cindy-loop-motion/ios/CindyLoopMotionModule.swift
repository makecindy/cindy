import ExpoModulesCore
import UIKit

public final class CindyLoopMotionModule: Module {
  private var powerObserver: NSObjectProtocol?

  public func definition() -> ModuleDefinition {
    Name("CindyLoopMotion")
    Events("onLowPowerModeChange")

    Function("isLowPowerModeEnabled") { () -> Bool in
      ProcessInfo.processInfo.isLowPowerModeEnabled
    }

    OnStartObserving("onLowPowerModeChange") { [weak self] in
      self?.observePowerState()
    }
    OnStopObserving("onLowPowerModeChange") { [weak self] in
      self?.stopObservingPowerState()
    }
    OnDestroy { [weak self] in
      self?.stopObservingPowerState()
    }

    View(CindyLoopMotionView.self) {
      Prop("animation") { (view: CindyLoopMotionView, animation: LoopMotionAnimation?) in
        view.animation = animation
      }
    }
  }

  private func observePowerState() {
    stopObservingPowerState()
    powerObserver = NotificationCenter.default.addObserver(
      forName: .NSProcessInfoPowerStateDidChange, object: nil, queue: .main
    ) { [weak self] _ in
      self?.sendEvent("onLowPowerModeChange", ["enabled": ProcessInfo.processInfo.isLowPowerModeEnabled])
    }
  }

  private func stopObservingPowerState() {
    if let powerObserver { NotificationCenter.default.removeObserver(powerObserver) }
    powerObserver = nil
  }
}

struct LoopMotionTrack: Record {
  @Field var property: String = ""
  @Field var values: [Double] = []
  @Field var times: [Double] = []
}

struct LoopMotionAnimation: Record {
  @Field var duration: Double = 0
  @Field var delay: Double = 0
  @Field var tracks: [LoopMotionTrack] = []
}

final class CindyLoopMotionView: ExpoView {
  private static let animationKey = "cindy.loopMotion"

  var animation: LoopMotionAnimation? {
    didSet { restart() }
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    restart()
  }

  private func restart() {
    layer.removeAnimation(forKey: Self.animationKey)
    guard window != nil, let animation, animation.duration > 0 else { return }
    let duration = animation.duration / 1_000
    let keyframes = animation.tracks.compactMap { Self.keyframes($0, duration: duration) }
    guard !keyframes.isEmpty else { return }
    let moves = animation.tracks.contains { $0.property == "translateX" }
    let frameRate = moves
      ? CAFrameRateRange(minimum: 30, maximum: 60, preferred: 60)
      : CAFrameRateRange(minimum: 15, maximum: 30, preferred: 30)
    keyframes.forEach { $0.preferredFrameRateRange = frameRate }
    let group = CAAnimationGroup()
    group.animations = keyframes
    group.duration = duration
    group.repeatCount = .infinity
    group.isRemovedOnCompletion = false
    group.preferredFrameRateRange = frameRate
    let delay = animation.delay / 1_000
    let cycleStart = ((CACurrentMediaTime() - delay) / duration).rounded(.down) * duration + delay
    group.beginTime = layer.convertTime(cycleStart, from: nil)
    layer.add(group, forKey: Self.animationKey)
  }

  private static func keyframes(_ track: LoopMotionTrack, duration: Double) -> CAKeyframeAnimation? {
    guard track.values.count > 1, track.values.count == track.times.count else { return nil }
    let keyPath: String
    var values = track.values
    switch track.property {
    case "opacity": keyPath = "opacity"
    case "scale": keyPath = "transform.scale"
    case "translateX": keyPath = "transform.translation.x"
    case "rotate":
      keyPath = "transform.rotation.z"
      values = values.map { $0 * .pi / 180 }
    default: return nil
    }
    let keyframes = CAKeyframeAnimation(keyPath: keyPath)
    keyframes.values = values
    keyframes.keyTimes = track.times.map { NSNumber(value: $0) }
    keyframes.calculationMode = .linear
    keyframes.duration = duration
    return keyframes
  }
}
