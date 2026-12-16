import UIKit

enum SnowFlight {
  static func layers(scene: SnowScene, size: CGSize, dark: Bool, ice: UIColor, saving: Bool) -> [CALayer] {
    let count: Int
    switch scene {
    case .field: count = max(10, min(44, Int((size.width * size.height / 11000).rounded())))
    case .rim: count = size.width > 380 ? 3 : 2
    case .button: count = 1
    }
    var sprites = [SnowArt: CGImage]()
    return (0..<(saving ? max(1, count / 2) : count)).map { i in
      let landing = scene != .field
      let seed = CGFloat(i + (scene == .button ? 701 : landing ? 401 : 1))
      func random(_ salt: CGFloat) -> CGFloat {
        let v = sin(seed * 71.317 + salt * 37.137) * 13753.91
        return v - floor(v)
      }
      let depth = landing ? 0.62 : random(1)
      let art: SnowArt
      let side: CGFloat
      switch depth {
      case ..<0.38: art = .powder; side = 3 + 2 * random(2)
      case ..<0.76: art = .tuft; side = 6 + 3 * random(2)
      case ..<0.9: art = .crystal; side = 10 + 4 * random(2)
      default: art = .haze; side = 14 + 5 * random(2)
      }
      if sprites[art] == nil { sprites[art] = art.image(dark: dark, ice: ice) }
      let flake = CALayer()
      flake.contents = sprites[art]
      flake.bounds = CGRect(x: 0, y: 0, width: side, height: side)
      flake.opacity = 0
      let phase = random(3) * 2 * .pi
      let spin = (random(4) - 0.5) * 5
      let speed = (29 + depth * 42) * (0.88 + random(5) * 0.24)
      let duration = landing ? 3.6 + random(6) * 2.4 : (size.height + side * 2) / speed
      let x: CGFloat
      switch scene {
      case .button: x = size.width * 0.47
      case .rim: x = size.width * [0.19, 0.79, 0.47][i]
      case .field: x = size.width * (0.03 + 0.94 * (seed * 0.618034).truncatingRemainder(dividingBy: 1))
      }
      let endY = landing ? size.height - 12 : size.height + side
      let drift = landing ? 8 : (9 + depth * 16)
      let path = CAKeyframeAnimation(keyPath: "position")
      let steps = landing ? 12 : 40
      var points = [NSValue]()
      for step in 0...steps {
        let t = CGFloat(step) / CGFloat(steps)
        let wave = phase + t * duration * (0.92 + 0.38 * random(7))
        let wind = drift * (sin(wave) + 0.35 * sin(wave * 1.71 + phase))
        let dx = wind * (landing ? 1 - t : 1)
        let dy = 2.3 * sin(wave * 2) * sin(.pi * t)
        points.append(NSValue(cgPoint: CGPoint(x: x + dx, y: -side + (endY + side) * t + dy)))
      }
      path.values = points
      path.duration = landing ? duration * 0.54 : duration
      path.fillMode = .forwards
      path.isRemovedOnCompletion = false
      let turn = CABasicAnimation(keyPath: "transform.rotation.z")
      turn.fromValue = phase
      turn.toValue = phase + spin
      turn.duration = duration
      let fade = CAKeyframeAnimation(keyPath: "opacity")
      let peak: CGFloat = (art == .haze ? 0.39 : 0.5 + depth * 0.4) * (dark ? 1 : 0.92)
      if landing {
        fade.keyTimes = [0, 0.22, 0.52, 0.56, 0.64, 1]
        fade.values = [0, peak * 0.72, peak, peak, 0, 0]
      } else {
        fade.keyTimes = [0, 0.06, 0.38, 0.64, 0.95, 1]
        fade.values = [0, peak, peak * 0.76, peak, peak * 0.85, 0]
      }
      fade.duration = duration
      let loop = CAAnimationGroup()
      loop.animations = [path, turn, fade]
      loop.duration = duration
      loop.repeatCount = .infinity
      loop.timeOffset = duration * random(8)
      loop.preferredFrameRateRange = CAFrameRateRange(minimum: 15, maximum: saving ? 24 : 60, preferred: saving ? 24 : 60)
      flake.add(loop, forKey: "fall")
      return flake
    }
  }
}
