import ImageIO
import UIKit

/// Renders display-ready Light/Dark circular companion avatars for CarPlay `CPVoiceControlState`
/// (up to 150x150 pt) and `CPListItem` rows. Reads only sandbox-validated local image files.
@available(iOS 26.4, *)
enum CindyCarPlayAvatar {
  private static let voiceCanvasSize = CGSize(width: 132, height: 132)
  private static let voiceAvatarRect = CGRect(x: 10, y: 10, width: 112, height: 112)

  static func signature(for row: [String: String]) -> String {
    [
      row["name"] ?? "",
      row["avatarUri"] ?? "",
      row["avatarEmoji"] ?? "",
      row["avatarText"] ?? "",
    ].joined(separator: "\u{1F}")
  }

  static func voiceStateImage(for row: [String: String], state: String, scale: CGFloat) -> UIImage {
    let effectiveScale = max(scale, 2.0)
    let source = loadThumbnail(uri: row["avatarUri"], maxPixels: Int(ceil(voiceAvatarRect.width * effectiveScale * 1.5)))
    let emoji = trimmed(row["avatarEmoji"])
    let monogram = resolvedMonogram(row)
    return dynamicImage(scale: effectiveScale) { traits in
      let format = UIGraphicsImageRendererFormat()
      format.scale = effectiveScale
      format.opaque = false
      return UIGraphicsImageRenderer(size: voiceCanvasSize, format: format).image { ctx in
        let cg = ctx.cgContext
        drawCircularAvatar(
          in: voiceAvatarRect,
          source: source,
          emoji: emoji,
          monogram: monogram,
          borderWidth: 1.5,
          traits: traits,
          context: cg
        )
        drawVoiceOverlay(state: state, avatarRect: voiceAvatarRect, traits: traits, context: cg)
      }
    }
  }

  static func listItemImage(for row: [String: String], maxSize: CGSize, scale: CGFloat) -> UIImage {
    let effectiveScale = max(scale, 2.0)
    let side = max(24, min(maxSize.width, maxSize.height, 44))
    let canvasSize = CGSize(width: side, height: side)
    let avatarRect = CGRect(x: 1, y: 1, width: side - 2, height: side - 2)
    let source = loadThumbnail(uri: row["avatarUri"], maxPixels: Int(ceil(side * effectiveScale * 1.5)))
    let emoji = trimmed(row["avatarEmoji"])
    let monogram = resolvedMonogram(row)
    return dynamicImage(scale: effectiveScale) { traits in
      let format = UIGraphicsImageRendererFormat()
      format.scale = effectiveScale
      format.opaque = false
      return UIGraphicsImageRenderer(size: canvasSize, format: format).image { ctx in
        drawCircularAvatar(
          in: avatarRect,
          source: source,
          emoji: emoji,
          monogram: monogram,
          borderWidth: 1.0,
          traits: traits,
          context: ctx.cgContext
        )
      }
    }
  }

  private static func loadThumbnail(uri: String?, maxPixels: Int) -> UIImage? {
    guard let fileURL = CindyCarPlayAvatarPath.validatedLocalFileURL(for: uri),
      let source = CGImageSourceCreateWithURL(fileURL as CFURL, nil) else {
      return nil
    }
    let options: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceShouldCacheImmediately: true,
      kCGImageSourceThumbnailMaxPixelSize: max(maxPixels, 64),
    ]
    guard let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else {
      return nil
    }
    return UIImage(cgImage: cgImage)
  }

  private static func drawCircularAvatar(
    in rect: CGRect,
    source: UIImage?,
    emoji: String?,
    monogram: String,
    borderWidth: CGFloat,
    traits: UITraitCollection,
    context: CGContext
  ) {
    let isDark = traits.userInterfaceStyle == .dark
    let clip = UIBezierPath(ovalIn: rect)
    context.saveGState()
    clip.addClip()

    if let source, source.size.width > 0, source.size.height > 0 {
      let fillScale = max(rect.width / source.size.width, rect.height / source.size.height)
      let drawWidth = source.size.width * fillScale
      let drawHeight = source.size.height * fillScale
      let drawRect = CGRect(
        x: rect.midX - drawWidth / 2,
        y: rect.midY - drawHeight / 2,
        width: drawWidth,
        height: drawHeight
      )
      source.draw(in: drawRect)
    } else {
      let fill = isDark ? UIColor(white: 0.22, alpha: 1.0) : UIColor(white: 0.90, alpha: 1.0)
      fill.setFill()
      context.fill(rect)

      let glyph = emoji ?? monogram
      let font: UIFont
      if emoji != nil {
        font = UIFont.systemFont(ofSize: rect.width * 0.52)
      } else if let descriptor = UIFont.systemFont(ofSize: rect.width * 0.44, weight: .semibold)
        .fontDescriptor.withDesign(.rounded) {
        font = UIFont(descriptor: descriptor, size: rect.width * 0.44)
      } else {
        font = UIFont.systemFont(ofSize: rect.width * 0.44, weight: .semibold)
      }
      let textColor = isDark ? UIColor(white: 0.96, alpha: 1.0) : UIColor(white: 0.12, alpha: 1.0)
      let attributes: [NSAttributedString.Key: Any] = [
        .font: font,
        .foregroundColor: textColor,
      ]
      let textSize = (glyph as NSString).size(withAttributes: attributes)
      let textRect = CGRect(
        x: rect.midX - textSize.width / 2,
        y: rect.midY - textSize.height / 2,
        width: textSize.width,
        height: textSize.height
      )
      (glyph as NSString).draw(in: textRect, withAttributes: attributes)
    }
    context.restoreGState()

    let borderRect = rect.insetBy(dx: borderWidth / 2, dy: borderWidth / 2)
    let borderPath = UIBezierPath(ovalIn: borderRect)
    borderPath.lineWidth = borderWidth
    let borderColor = isDark
      ? UIColor.white.withAlphaComponent(0.24)
      : UIColor.black.withAlphaComponent(0.12)
    borderColor.setStroke()
    borderPath.stroke()
  }

  private static func drawVoiceOverlay(
    state: String,
    avatarRect: CGRect,
    traits: UITraitCollection,
    context: CGContext
  ) {
    let isDark = traits.userInterfaceStyle == .dark
    let badgeSpec: (symbol: String, ring: UIColor, badge: UIColor)?
    switch state {
    case "listening":
      let green = UIColor.systemGreen.resolvedColor(with: traits)
      badgeSpec = ("waveform", green, green)
    case "speaking":
      let blue = UIColor.systemBlue.resolvedColor(with: traits)
      badgeSpec = ("speaker.wave.2.fill", blue, blue)
    case "processing":
      let neutral = isDark ? UIColor(white: 0.68, alpha: 0.9) : UIColor(white: 0.36, alpha: 0.85)
      badgeSpec = ("ellipsis", neutral, neutral)
    default:
      badgeSpec = nil
    }
    guard let spec = badgeSpec else { return }

    let ringRect = avatarRect.insetBy(dx: -4.5, dy: -4.5)
    let ring = UIBezierPath(ovalIn: ringRect)
    ring.lineWidth = 3.0
    spec.ring.withAlphaComponent(0.9).setStroke()
    ring.stroke()

    let badgeDiameter: CGFloat = 34
    let badgeRect = CGRect(
      x: avatarRect.maxX - badgeDiameter + 4,
      y: avatarRect.maxY - badgeDiameter + 4,
      width: badgeDiameter,
      height: badgeDiameter
    )
    // Punch a transparent gap so CarPlay's dynamic template surface shows through cleanly.
    context.saveGState()
    context.setBlendMode(.clear)
    UIBezierPath(ovalIn: badgeRect.insetBy(dx: -2.5, dy: -2.5)).fill()
    context.restoreGState()

    let badgePath = UIBezierPath(ovalIn: badgeRect)
    spec.badge.setFill()
    badgePath.fill()

    let config = UIImage.SymbolConfiguration(pointSize: 15, weight: .bold)
    if let symbol = UIImage(systemName: spec.symbol, withConfiguration: config)?
      .withTintColor(.white, renderingMode: .alwaysOriginal) {
      let size = symbol.size
      let iconRect = CGRect(
        x: badgeRect.midX - size.width / 2,
        y: badgeRect.midY - size.height / 2,
        width: size.width,
        height: size.height
      )
      context.saveGState()
      symbol.draw(in: iconRect)
      context.restoreGState()
    }
  }

  private static func dynamicImage(scale: CGFloat, render: (UITraitCollection) -> UIImage) -> UIImage {
    let asset = UIImageAsset()
    let lightTraits = UITraitCollection { traits in
      traits.userInterfaceStyle = .light
      traits.displayScale = scale
    }
    let darkTraits = UITraitCollection { traits in
      traits.userInterfaceStyle = .dark
      traits.displayScale = scale
    }
    asset.register(render(lightTraits), with: lightTraits)
    asset.register(render(darkTraits), with: darkTraits)
    return asset.image(with: lightTraits)
  }

  private static func trimmed(_ value: String?) -> String? {
    guard let s = value?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty else { return nil }
    return s
  }

  private static func resolvedMonogram(_ row: [String: String]) -> String {
    if let explicit = trimmed(row["avatarText"]) { return String(explicit.prefix(1)).uppercased() }
    if let name = trimmed(row["name"]), let first = name.first { return String(first).uppercased() }
    return "C"
  }
}
