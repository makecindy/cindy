import UIKit

enum SnowArt: CaseIterable {
  case powder, tuft, crystal, haze

  func image(dark: Bool, ice: UIColor) -> CGImage? {
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    let renderer = UIGraphicsImageRenderer(size: CGSize(width: 48, height: 48), format: format)
    return renderer.image { surface in
      let context = surface.cgContext
      context.translateBy(x: 24, y: 24)
      let edge = dark ? UIColor.white : ice
      if self == .crystal {
        let branches = UIBezierPath()
        branches.lineCapStyle = .round
        branches.lineJoinStyle = .round
        for arm in 0..<6 {
          let axis = CGAffineTransform(rotationAngle: CGFloat(arm) * .pi / 3)
          branches.move(to: .zero)
          branches.addLine(to: CGPoint(x: 0, y: 20).applying(axis))
          branches.move(to: CGPoint(x: -5, y: 15).applying(axis))
          branches.addLine(to: CGPoint(x: 0, y: 10).applying(axis))
          branches.addLine(to: CGPoint(x: 5, y: 15).applying(axis))
        }
        edge.withAlphaComponent(0.68).setStroke()
        branches.lineWidth = 5
        branches.stroke()
        UIColor.white.withAlphaComponent(dark ? 0.94 : 0.7).setStroke()
        branches.lineWidth = 2.5
        branches.stroke()
        return
      }
      let fog = self == .haze
      let colors = [UIColor.white, dark ? .white : edge.withAlphaComponent(fog ? 0.72 : 0.96),
                    edge.withAlphaComponent(0.38), edge.withAlphaComponent(0)]
      let stops: [CGFloat] = fog ? [0, 0.19, 0.44, 1] : [0, 0.43, 0.65, 1]
      guard let gradient = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(),
                                      colors: colors.map(\.cgColor) as CFArray, locations: stops) else { return }
      func lobe(_ x: CGFloat, _ y: CGFloat, _ radius: CGFloat) {
        let p = CGPoint(x: x, y: y)
        context.drawRadialGradient(gradient, startCenter: p, startRadius: 0,
                                   endCenter: p, endRadius: radius, options: [])
      }
      if self == .tuft {
        lobe(-6, 2, 16)
        lobe(7, -4, 14)
        lobe(4, 6, 13)
      } else {
        lobe(0, 0, 24)
      }
    }.cgImage
  }
}
