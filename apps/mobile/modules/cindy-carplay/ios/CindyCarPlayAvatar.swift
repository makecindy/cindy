import ImageIO
import UIKit

/// Renders display-ready Light/Dark artwork for CarPlay `CPVoiceControlTemplate` and `CPListTemplate`:
/// - Full-bleed ambient studio backdrops tinted gently from the buddy's portrait (iOS 27.0+)
/// - Sculpted 150×150 pt circular portraits and fluid animated voice-state medallions
/// - Balanced action button glyphs and list selection badges
/// Reads only sandbox-validated local image files via `CindyCarPlayAvatarPath`.
@available(iOS 26.4, *)
@MainActor
enum CindyCarPlayAvatar {
  enum ActionButtonKind {
    case start
    case mute
    case unmute
    case endCall
    case retry
  }

  private struct AccentHue {
    let hue: CGFloat        // 0...1
    let saturation: CGFloat // 0...1
  }

  private struct BotHuePair {
    let lightTop: UIColor
    let lightBottom: UIColor
    let darkTop: UIColor
    let darkBottom: UIColor
    let accentHue: CGFloat
  }

  private static let voiceCanvasSize = CGSize(width: 150, height: 150)
  private static let backdropCanvasSize = CGSize(width: 480, height: 288)
  private static let readyAvatarDiameter: CGFloat = 114
  private static let activeAvatarDiameter: CGFloat = 104
  private static let unavailableMedallionDiameter: CGFloat = 104
  private static let animationFrameCount = 16

  // Cindy registered semantic accents (docs/design-rules/exceptions/color.md).
  private static let tealLight = UIColor(red: 0x10 / 255.0, green: 0xB5 / 255.0, blue: 0xA6 / 255.0, alpha: 1)
  private static let tealDark = UIColor(red: 0x19 / 255.0, green: 0xD2 / 255.0, blue: 0xC1 / 255.0, alpha: 1)
  private static let thinkingOrange = UIColor(red: 0xEA / 255.0, green: 0x6B / 255.0, blue: 0x17 / 255.0, alpha: 1)
  private static let speakingBlueLight = UIColor(red: 0x35 / 255.0, green: 0x6F / 255.0, blue: 0xD4 / 255.0, alpha: 1)
  private static let speakingBlueDark = UIColor(red: 0x56 / 255.0, green: 0x92 / 255.0, blue: 0xF5 / 255.0, alpha: 1)
  private static let mutedSlateLight = UIColor(red: 0x76 / 255.0, green: 0x7B / 255.0, blue: 0x85 / 255.0, alpha: 1)
  private static let mutedSlateDark = UIColor(red: 0x98 / 255.0, green: 0x9E / 255.0, blue: 0xAA / 255.0, alpha: 1)
  private static let endCallRedLight = UIColor(red: 0xE5 / 255.0, green: 0x2B / 255.0, blue: 0x22 / 255.0, alpha: 1)
  private static let endCallRedDark = UIColor(red: 0xFF / 255.0, green: 0x45 / 255.0, blue: 0x3A / 255.0, alpha: 1)
  private static let errorTintLight = UIColor(red: 0xD9 / 255.0, green: 0x1F / 255.0, blue: 0x37 / 255.0, alpha: 1)
  private static let errorTintDark = UIColor(red: 0xFF / 255.0, green: 0x5A / 255.0, blue: 0x67 / 255.0, alpha: 1)
  private static let onlineGreenLight = UIColor(red: 0x24 / 255.0, green: 0xB8 / 255.0, blue: 0x4B / 255.0, alpha: 1)
  private static let onlineGreenDark = UIColor(red: 0x30 / 255.0, green: 0xD1 / 255.0, blue: 0x58 / 255.0, alpha: 1)

  // Registered Bot Avatar Hues for deterministic monogram/emoji medallions.
  private static let fallbackHues: [BotHuePair] = [
    BotHuePair(
      lightTop: UIColor(red: 0.98, green: 0.90, blue: 0.88, alpha: 1),
      lightBottom: UIColor(red: 0.95, green: 0.83, blue: 0.80, alpha: 1),
      darkTop: UIColor(red: 0.34, green: 0.21, blue: 0.19, alpha: 1),
      darkBottom: UIColor(red: 0.24, green: 0.14, blue: 0.13, alpha: 1),
      accentHue: 0.03
    ),
    BotHuePair(
      lightTop: UIColor(red: 0.98, green: 0.92, blue: 0.85, alpha: 1),
      lightBottom: UIColor(red: 0.95, green: 0.85, blue: 0.76, alpha: 1),
      darkTop: UIColor(red: 0.35, green: 0.24, blue: 0.16, alpha: 1),
      darkBottom: UIColor(red: 0.24, green: 0.16, blue: 0.11, alpha: 1),
      accentHue: 0.08
    ),
    BotHuePair(
      lightTop: UIColor(red: 0.97, green: 0.94, blue: 0.83, alpha: 1),
      lightBottom: UIColor(red: 0.93, green: 0.88, blue: 0.74, alpha: 1),
      darkTop: UIColor(red: 0.33, green: 0.28, blue: 0.16, alpha: 1),
      darkBottom: UIColor(red: 0.23, green: 0.19, blue: 0.11, alpha: 1),
      accentHue: 0.13
    ),
    BotHuePair(
      lightTop: UIColor(red: 0.87, green: 0.95, blue: 0.89, alpha: 1),
      lightBottom: UIColor(red: 0.78, green: 0.90, blue: 0.82, alpha: 1),
      darkTop: UIColor(red: 0.17, green: 0.31, blue: 0.22, alpha: 1),
      darkBottom: UIColor(red: 0.11, green: 0.22, blue: 0.15, alpha: 1),
      accentHue: 0.39
    ),
    BotHuePair(
      lightTop: UIColor(red: 0.85, green: 0.95, blue: 0.94, alpha: 1),
      lightBottom: UIColor(red: 0.75, green: 0.89, blue: 0.88, alpha: 1),
      darkTop: UIColor(red: 0.15, green: 0.31, blue: 0.30, alpha: 1),
      darkBottom: UIColor(red: 0.10, green: 0.22, blue: 0.21, alpha: 1),
      accentHue: 0.48
    ),
    BotHuePair(
      lightTop: UIColor(red: 0.87, green: 0.92, blue: 0.98, alpha: 1),
      lightBottom: UIColor(red: 0.78, green: 0.86, blue: 0.96, alpha: 1),
      darkTop: UIColor(red: 0.17, green: 0.25, blue: 0.37, alpha: 1),
      darkBottom: UIColor(red: 0.11, green: 0.17, blue: 0.27, alpha: 1),
      accentHue: 0.60
    ),
    BotHuePair(
      lightTop: UIColor(red: 0.92, green: 0.89, blue: 0.98, alpha: 1),
      lightBottom: UIColor(red: 0.85, green: 0.81, blue: 0.95, alpha: 1),
      darkTop: UIColor(red: 0.27, green: 0.21, blue: 0.37, alpha: 1),
      darkBottom: UIColor(red: 0.18, green: 0.14, blue: 0.27, alpha: 1),
      accentHue: 0.73
    ),
    BotHuePair(
      lightTop: UIColor(red: 0.98, green: 0.89, blue: 0.94, alpha: 1),
      lightBottom: UIColor(red: 0.94, green: 0.80, blue: 0.88, alpha: 1),
      darkTop: UIColor(red: 0.35, green: 0.19, blue: 0.28, alpha: 1),
      darkBottom: UIColor(red: 0.24, green: 0.13, blue: 0.19, alpha: 1),
      accentHue: 0.91
    ),
  ]

  private static var imageCache: [String: UIImage] = [:]
  private static let maxCacheEntries = 48

  static func signature(for row: [String: String]) -> String {
    [
      row["id"] ?? "",
      row["name"] ?? "",
      row["avatarUri"] ?? "",
      row["avatarEmoji"] ?? "",
      row["avatarText"] ?? "",
      row["hostName"] ?? "",
      row["hostOnline"] ?? "",
    ].joined(separator: "\u{1F}")
  }

  static func clearCache() {
    imageCache.removeAll()
  }

  // MARK: - Voice Control State Hero Artwork (150×150 pt)

  static func voiceStateImage(
    for row: [String: String]?,
    state: String,
    muted: Bool,
    reason: String,
    style: UIUserInterfaceStyle,
    scale: CGFloat
  ) -> (image: UIImage, repeats: Bool) {
    let effectiveScale = max(scale, 2.0)
    let isDark = style == .dark
    let sig = row.map { signature(for: $0) } ?? "none"
    let cacheKey = "hero|\(sig)|\(state)|\(muted ? 1 : 0)|\(reason)|\(isDark ? "d" : "l")|\(Int(effectiveScale))"
    if let cached = imageCache[cacheKey] {
      let repeats = isAnimatedState(state: state, muted: muted, reason: reason)
      return (cached, repeats)
    }

    let result: (image: UIImage, repeats: Bool)
    if state == "unavailable" {
      result = unavailableMedallionImage(reason: reason, isDark: isDark, scale: effectiveScale)
    } else if let row {
      let source = loadThumbnail(
        uri: row["avatarUri"],
        maxPixels: Int(ceil(readyAvatarDiameter * effectiveScale * 1.5))
      )
      let emoji = trimmed(row["avatarEmoji"])
      let monogram = resolvedMonogram(row)
      let huePair = fallbackHue(for: row)
      let accent = extractAccent(from: source, fallbackHue: huePair.accentHue)

      switch state {
      case "listening" where !muted:
        let frames = renderAnimatedFrames(count: animationFrameCount, scale: effectiveScale) { progress, cg in
          let rect = centeredRect(diameter: activeAvatarDiameter, in: voiceCanvasSize)
          drawListeningFrame(
            progress: progress,
            avatarRect: rect,
            source: source,
            emoji: emoji,
            monogram: monogram,
            huePair: huePair,
            isDark: isDark,
            context: cg
          )
        }
        let animated = UIImage.animatedImage(with: frames, duration: 1.6) ?? frames[0]
        result = (animated, true)

      case "listening" where muted:
        let img = dynamicImage(scale: effectiveScale) { traits in
          let dark = traits.userInterfaceStyle == .dark
          return renderImage(size: voiceCanvasSize, scale: effectiveScale) { cg in
            let rect = centeredRect(diameter: activeAvatarDiameter, in: voiceCanvasSize)
            drawMutedMedallion(
              avatarRect: rect,
              source: source,
              emoji: emoji,
              monogram: monogram,
              huePair: huePair,
              isDark: dark,
              context: cg
            )
          }
        }
        result = (img, false)

      case "processing":
        let frames = renderAnimatedFrames(count: animationFrameCount, scale: effectiveScale) { progress, cg in
          let rect = centeredRect(diameter: activeAvatarDiameter, in: voiceCanvasSize)
          drawProcessingFrame(
            progress: progress,
            avatarRect: rect,
            source: source,
            emoji: emoji,
            monogram: monogram,
            huePair: huePair,
            isDark: isDark,
            context: cg
          )
        }
        let animated = UIImage.animatedImage(with: frames, duration: 1.2) ?? frames[0]
        result = (animated, true)

      case "speaking":
        let frames = renderAnimatedFrames(count: animationFrameCount, scale: effectiveScale) { progress, cg in
          let rect = centeredRect(diameter: activeAvatarDiameter, in: voiceCanvasSize)
          drawSpeakingFrame(
            progress: progress,
            avatarRect: rect,
            source: source,
            emoji: emoji,
            monogram: monogram,
            huePair: huePair,
            accent: accent,
            isDark: isDark,
            context: cg
          )
        }
        let animated = UIImage.animatedImage(with: frames, duration: 1.1) ?? frames[0]
        result = (animated, true)

      default: // "ready"
        let img = dynamicImage(scale: effectiveScale) { traits in
          let dark = traits.userInterfaceStyle == .dark
          return renderImage(size: voiceCanvasSize, scale: effectiveScale) { cg in
            let rect = centeredRect(diameter: readyAvatarDiameter, in: voiceCanvasSize)
            drawReadyMedallion(
              avatarRect: rect,
              source: source,
              emoji: emoji,
              monogram: monogram,
              huePair: huePair,
              accent: accent,
              isDark: dark,
              context: cg
            )
          }
        }
        result = (img, false)
      }
    } else {
      result = unavailableMedallionImage(reason: reason, isDark: isDark, scale: effectiveScale)
    }

    storeInCache(key: cacheKey, image: result.image)
    return result
  }

  // MARK: - Full-Bleed Ambient Studio Backdrop (iOS 27.0+)

  /// Renders a soft buddy-tinted ambient backdrop sized for CarPlay's frosted `systemThinMaterial`
  /// voice-control background layer (which applies system blur and aspect-fill framing).
  static func voiceBackgroundImage(
    for row: [String: String]?,
    state: String,
    muted: Bool,
    reason: String,
    style: UIUserInterfaceStyle
  ) -> UIImage {
    let isDark = style == .dark
    let sig = row.map { signature(for: $0) } ?? "none"
    let cacheKey = "bg|\(sig)|\(state)|\(muted ? 1 : 0)|\(reason)|\(isDark ? "d" : "l")"
    if let cached = imageCache[cacheKey] { return cached }

    let source = row.flatMap { loadThumbnail(uri: $0["avatarUri"], maxPixels: 64) }
    let huePair = row.map { fallbackHue(for: $0) }
    let accent = extractAccent(from: source, fallbackHue: huePair?.accentHue ?? 0.49)

    let image = renderDitheredBackdrop(size: backdropCanvasSize) { cg in
      drawStudioBackdrop(
        in: CGRect(origin: .zero, size: backdropCanvasSize),
        state: state,
        muted: muted,
        reason: reason,
        accent: accent,
        isDark: isDark,
        context: cg
      )
    }
    storeInCache(key: cacheKey, image: image)
    return image
  }

  // MARK: - Action Button, Navigation Bar & List Artwork

  static func actionButtonImage(kind: ActionButtonKind, scale: CGFloat) -> UIImage {
    let effectiveScale = max(scale, 2.0)
    let cacheKey = "btn|\(kind)|\(Int(effectiveScale))"
    if let cached = imageCache[cacheKey] { return cached }

    // CarPlay scales raster CPButton images to fit its button container height.
    // Pad generously inside a 50×50 pt canvas (matching CPButtonMaximumImageSize)
    // so glyphs never clip against the Liquid Glass pill border and stay optically balanced.
    let canvas = CGSize(width: 50, height: 50)
    let image = dynamicImage(scale: effectiveScale) { traits in
      let isDark = traits.userInterfaceStyle == .dark
      let (symbolName, maxGlyphSize, color, mutedGlow): (String, CGSize, UIColor, Bool)
      switch kind {
      case .start:
        symbolName = "mic.fill"
        maxGlyphSize = CGSize(width: 24, height: 24)
        color = isDark ? UIColor(white: 0.97, alpha: 1) : UIColor(white: 0.08, alpha: 1)
        mutedGlow = false
      case .mute:
        // Matches MobileVoiceCallBar: show live Mic icon while unmuted (tap to mute).
        symbolName = "mic.fill"
        maxGlyphSize = CGSize(width: 23, height: 23)
        color = isDark ? UIColor(white: 0.96, alpha: 1) : UIColor(white: 0.10, alpha: 1)
        mutedGlow = false
      case .unmute:
        // Matches MobileVoiceCallBar: show Heart Orange MicOff icon while muted (tap to unmute).
        // Avoid nested circle borders inside CarPlay's capsule button; use a soft ambient glow instead.
        symbolName = "mic.slash.fill"
        maxGlyphSize = CGSize(width: 24, height: 23)
        color = thinkingOrange
        mutedGlow = true
      case .endCall:
        symbolName = "phone.down.fill"
        maxGlyphSize = CGSize(width: 29, height: 17)
        color = isDark ? endCallRedDark : endCallRedLight
        mutedGlow = false
      case .retry:
        symbolName = "arrow.clockwise"
        maxGlyphSize = CGSize(width: 23, height: 23)
        color = isDark ? UIColor(white: 0.96, alpha: 1) : UIColor(white: 0.09, alpha: 1)
        mutedGlow = false
      }

      return renderImage(size: canvas, scale: effectiveScale) { cg in
        if mutedGlow {
          drawRadialGlow(
            center: CGPoint(x: canvas.width / 2, y: canvas.height / 2),
            radius: 21,
            color: thinkingOrange,
            peakAlpha: isDark ? 0.24 : 0.16,
            context: cg
          )
        }
        let config = UIImage.SymbolConfiguration(pointSize: 24, weight: .semibold)
        guard let glyph = UIImage(systemName: symbolName, withConfiguration: config)?
          .withTintColor(color, renderingMode: .alwaysOriginal) else { return }
        let raw = glyph.size
        guard raw.width > 0, raw.height > 0 else { return }
        let fit = min(maxGlyphSize.width / raw.width, maxGlyphSize.height / raw.height, 1.0)
        let drawW = raw.width * fit
        let drawH = raw.height * fit
        let rect = CGRect(
          x: (canvas.width - drawW) / 2,
          y: (canvas.height - drawH) / 2,
          width: drawW,
          height: drawH
        )
        cg.saveGState()
        glyph.draw(in: rect)
        cg.restoreGState()
      }
    }
    storeInCache(key: cacheKey, image: image)
    return image
  }

  static func listItemImage(
    for row: [String: String],
    maxSize: CGSize,
    scale: CGFloat,
    showPresence: Bool = true
  ) -> UIImage {
    let effectiveScale = max(scale, 2.0)
    let side = max(24, min(maxSize.width, maxSize.height, 44))
    let presence = showPresence ? (row["hostOnline"] ?? "") : ""
    let sig = signature(for: row)
    let cacheKey = "list|\(sig)|\(Int(side))|\(Int(effectiveScale))|\(presence)"
    if let cached = imageCache[cacheKey] { return cached }

    let canvasSize = CGSize(width: side, height: side)
    let avatarRect = CGRect(x: 1.5, y: 1.5, width: side - 3, height: side - 3)
    let source = loadThumbnail(uri: row["avatarUri"], maxPixels: Int(ceil(side * effectiveScale * 1.5)))
    let emoji = trimmed(row["avatarEmoji"])
    let monogram = resolvedMonogram(row)
    let huePair = fallbackHue(for: row)
    let isOffline = presence == "0"
    let image = dynamicImage(scale: effectiveScale) { traits in
      let isDark = traits.userInterfaceStyle == .dark
      return renderImage(size: canvasSize, scale: effectiveScale) { cg in
        drawCircularAvatar(
          in: avatarRect,
          source: source,
          emoji: emoji,
          monogram: monogram,
          huePair: huePair,
          borderWidth: 1.0,
          isDark: isDark,
          context: cg
        )
        if isOffline {
          cg.saveGState()
          UIBezierPath(ovalIn: avatarRect).addClip()
          (isDark ? UIColor.black.withAlphaComponent(0.32) : UIColor.white.withAlphaComponent(0.34)).setFill()
          cg.fill(avatarRect)
          cg.restoreGState()
        }
        if presence == "1" || presence == "0" {
          let dotDiameter: CGFloat = max(9.5, side * 0.24)
          let dotRect = CGRect(
            x: avatarRect.maxX - dotDiameter + 0.5,
            y: avatarRect.maxY - dotDiameter + 0.5,
            width: dotDiameter,
            height: dotDiameter
          )
          // Crisp cutout ring separating the status dot from the circular portrait edge.
          cg.saveGState()
          cg.setBlendMode(.clear)
          UIBezierPath(ovalIn: dotRect.insetBy(dx: -1.8, dy: -1.8)).fill()
          cg.restoreGState()

          let dotColor: UIColor = presence == "1"
            ? (isDark ? onlineGreenDark : onlineGreenLight)
            : (isDark ? mutedSlateDark : mutedSlateLight)
          dotColor.setFill()
          UIBezierPath(ovalIn: dotRect).fill()
        }
      }
    }
    storeInCache(key: cacheKey, image: image)
    return image
  }

  static func navBarMuteImage(muted: Bool, scale: CGFloat) -> UIImage {
    let effectiveScale = max(scale, 2.0)
    let cacheKey = "navmute|\(muted ? 1 : 0)|\(Int(effectiveScale))"
    if let cached = imageCache[cacheKey] { return cached }
    let config = UIImage.SymbolConfiguration(pointSize: 17, weight: .semibold)
    if muted {
      let image = UIImage(systemName: "mic.slash.fill", withConfiguration: config)?
        .withTintColor(thinkingOrange, renderingMode: .alwaysOriginal)
        ?? UIImage()
      storeInCache(key: cacheKey, image: image)
      return image
    }
    let image = UIImage(systemName: "mic.fill", withConfiguration: config) ?? UIImage()
    storeInCache(key: cacheKey, image: image)
    return image
  }

  static func selectedAccessoryImage(scale: CGFloat) -> UIImage {
    let effectiveScale = max(scale, 2.0)
    let cacheKey = "selcheck|\(Int(effectiveScale))"
    if let cached = imageCache[cacheKey] { return cached }

    let canvas = CGSize(width: 24, height: 24)
    let image = dynamicImage(scale: effectiveScale) { traits in
      let isDark = traits.userInterfaceStyle == .dark
      let fill = isDark ? tealDark : tealLight
      let checkColor = isDark ? UIColor(white: 0.06, alpha: 1) : UIColor.white
      return renderImage(size: canvas, scale: effectiveScale) { cg in
        let circleRect = CGRect(x: 2, y: 2, width: 20, height: 20)
        cg.saveGState()
        fill.setFill()
        UIBezierPath(ovalIn: circleRect).fill()
        cg.restoreGState()

        let config = UIImage.SymbolConfiguration(pointSize: 11, weight: .bold)
        if let check = UIImage(systemName: "checkmark", withConfiguration: config)?
          .withTintColor(checkColor, renderingMode: .alwaysOriginal) {
          let size = check.size
          check.draw(in: CGRect(
            x: (canvas.width - size.width) / 2,
            y: (canvas.height - size.height) / 2,
            width: size.width,
            height: size.height
          ))
        }
      }
    }
    storeInCache(key: cacheKey, image: image)
    return image
  }

  static func navBarRefreshImage(scale: CGFloat) -> UIImage {
    let effectiveScale = max(scale, 2.0)
    let config = UIImage.SymbolConfiguration(pointSize: 17, weight: .semibold)
    return UIImage(systemName: "arrow.clockwise", withConfiguration: config)
      ?? actionButtonImage(kind: .retry, scale: effectiveScale)
  }

  // MARK: - Drawing Primitives (Studio Optics)

  private static func drawStudioBackdrop(
    in rect: CGRect,
    state: String,
    muted: Bool,
    reason: String,
    accent: AccentHue,
    isDark: Bool,
    context: CGContext
  ) {
    let baseTop: UIColor
    let baseBottom: UIColor
    if isDark {
      baseTop = UIColor(red: 0.085, green: 0.090, blue: 0.112, alpha: 1)
      baseBottom = UIColor(red: 0.045, green: 0.048, blue: 0.062, alpha: 1)
    } else {
      baseTop = UIColor(red: 0.975, green: 0.974, blue: 0.958, alpha: 1)
      baseBottom = UIColor(red: 0.925, green: 0.923, blue: 0.902, alpha: 1)
    }

    let colorSpace = CGColorSpaceCreateDeviceRGB()
    if let baseGrad = CGGradient(
      colorsSpace: colorSpace,
      colors: [baseTop.cgColor, baseBottom.cgColor] as CFArray,
      locations: [0.0, 1.0]
    ) {
      context.drawLinearGradient(
        baseGrad,
        start: CGPoint(x: rect.midX, y: 0),
        end: CGPoint(x: rect.midX, y: rect.maxY),
        options: []
      )
    }

    let buddyTint = UIColor(
      hue: accent.hue,
      saturation: min(max(accent.saturation, 0.28), isDark ? 0.62 : 0.48),
      brightness: isDark ? 0.72 : 0.86,
      alpha: 1
    )

    let primaryGlow: UIColor
    let secondaryGlow: UIColor
    let primaryPeak: CGFloat
    let secondaryPeak: CGFloat

    if state == "unavailable" {
      if reason == "connectionFailed" || reason == "voiceFailed" || reason == "saveFailed" {
        primaryGlow = isDark ? errorTintDark : errorTintLight
        secondaryGlow = buddyTint
        primaryPeak = isDark ? 0.20 : 0.08
        secondaryPeak = isDark ? 0.08 : 0.04
      } else if reason == "connecting" {
        primaryGlow = isDark ? tealDark : tealLight
        secondaryGlow = buddyTint
        primaryPeak = isDark ? 0.22 : 0.10
        secondaryPeak = isDark ? 0.10 : 0.05
      } else {
        primaryGlow = buddyTint
        secondaryGlow = isDark ? UIColor(white: 0.65, alpha: 1) : UIColor(white: 0.85, alpha: 1)
        primaryPeak = isDark ? 0.16 : 0.08
        secondaryPeak = isDark ? 0.08 : 0.05
      }
    } else if state == "listening" && muted {
      primaryGlow = isDark ? mutedSlateDark : mutedSlateLight
      secondaryGlow = buddyTint
      primaryPeak = isDark ? 0.20 : 0.09
      secondaryPeak = isDark ? 0.08 : 0.04
    } else if state == "listening" {
      primaryGlow = isDark ? tealDark : tealLight
      secondaryGlow = buddyTint
      primaryPeak = isDark ? 0.28 : 0.14
      secondaryPeak = isDark ? 0.15 : 0.07
    } else if state == "processing" {
      primaryGlow = thinkingOrange
      secondaryGlow = buddyTint
      primaryPeak = isDark ? 0.27 : 0.13
      secondaryPeak = isDark ? 0.14 : 0.06
    } else if state == "speaking" {
      primaryGlow = isDark ? speakingBlueDark : speakingBlueLight
      secondaryGlow = buddyTint
      primaryPeak = isDark ? 0.29 : 0.14
      secondaryPeak = isDark ? 0.18 : 0.09
    } else {
      // "ready" — serene gallery studio aura derived from the buddy portrait
      primaryGlow = buddyTint
      secondaryGlow = isDark ? tealDark : tealLight
      primaryPeak = isDark ? 0.25 : 0.13
      secondaryPeak = isDark ? 0.08 : 0.04
    }

    let center = CGPoint(x: rect.midX, y: rect.height * 0.43)
    drawRadialGlow(
      center: center,
      radius: rect.width * 0.56,
      color: primaryGlow,
      peakAlpha: primaryPeak,
      context: context
    )

    let offsetCenter = CGPoint(x: rect.width * 0.68, y: rect.height * 0.30)
    drawRadialGlow(
      center: offsetCenter,
      radius: rect.width * 0.42,
      color: secondaryGlow,
      peakAlpha: secondaryPeak,
      context: context
    )

    // Delicate luminous studio center lift directly behind the hero portrait.
    let liftColor = isDark ? UIColor.white : UIColor.white
    let liftAlpha: CGFloat = isDark ? 0.045 : 0.42
    drawRadialGlow(
      center: center,
      radius: rect.height * 0.48,
      color: liftColor,
      peakAlpha: liftAlpha,
      context: context
    )
  }

  private static func drawReadyMedallion(
    avatarRect: CGRect,
    source: UIImage?,
    emoji: String?,
    monogram: String,
    huePair: BotHuePair,
    accent: AccentHue,
    isDark: Bool,
    context: CGContext
  ) {
    let center = CGPoint(x: avatarRect.midX, y: avatarRect.midY)
    let glowColor = UIColor(
      hue: accent.hue,
      saturation: min(max(accent.saturation, 0.25), 0.55),
      brightness: isDark ? 0.85 : 0.72,
      alpha: 1
    )

    // Soft diffused ambient halo behind portrait
    drawRadialGlow(
      center: center,
      radius: 72,
      color: glowColor,
      peakAlpha: isDark ? 0.28 : 0.16,
      context: context
    )

    // Whisper-fine precision concentric hairline
    let haloRect = avatarRect.insetBy(dx: -7.5, dy: -7.5)
    let haloPath = UIBezierPath(ovalIn: haloRect)
    haloPath.lineWidth = 1.0
    let haloStroke = isDark
      ? UIColor.white.withAlphaComponent(0.14)
      : UIColor.black.withAlphaComponent(0.08)
    haloStroke.setStroke()
    haloPath.stroke()

    drawPortraitShadow(for: avatarRect, isDark: isDark, context: context)
    drawCircularAvatar(
      in: avatarRect,
      source: source,
      emoji: emoji,
      monogram: monogram,
      huePair: huePair,
      borderWidth: 1.5,
      isDark: isDark,
      context: context
    )
    drawSpecularRim(in: avatarRect, isDark: isDark, context: context)
  }

  private static func drawListeningFrame(
    progress: CGFloat,
    avatarRect: CGRect,
    source: UIImage?,
    emoji: String?,
    monogram: String,
    huePair: BotHuePair,
    isDark: Bool,
    context: CGContext
  ) {
    let center = CGPoint(x: avatarRect.midX, y: avatarRect.midY)
    let accent = isDark ? tealDark : tealLight
    let breath = 0.5 + 0.5 * sin(progress * 2 * .pi)

    // Breathing studio aura
    drawRadialGlow(
      center: center,
      radius: 66 + breath * 8,
      color: accent,
      peakAlpha: (isDark ? 0.30 : 0.20) + breath * 0.08,
      context: context
    )

    // Two phase-staggered seamless expanding acoustic ripples with soft luminous halo
    for phaseOffset in [CGFloat(0.0), CGFloat(0.5)] {
      let phase = (progress + phaseOffset).truncatingRemainder(dividingBy: 1.0)
      let eased = 1.0 - pow(1.0 - phase, 2.2)
      let radius = (avatarRect.width / 2) + 2.5 + eased * 18.0
      let alpha = sin(phase * .pi) * (isDark ? 0.56 : 0.46)
      if alpha > 0.02 {
        let waveRect = CGRect(x: center.x - radius, y: center.y - radius, width: radius * 2, height: radius * 2)
        // Soft diffused halo behind each wave line
        let glowPath = UIBezierPath(ovalIn: waveRect)
        glowPath.lineWidth = max(2.2, 5.0 * (1.0 - eased * 0.5))
        accent.withAlphaComponent(alpha * 0.24).setStroke()
        glowPath.stroke()

        let path = UIBezierPath(ovalIn: waveRect)
        path.lineWidth = max(0.8, 2.0 * (1.0 - eased * 0.62))
        accent.withAlphaComponent(alpha).setStroke()
        path.stroke()
      }
    }

    // Crisp breathing inner resonance ring
    let innerRadius = (avatarRect.width / 2) + 3.5 + breath * 1.6
    let innerRect = CGRect(x: center.x - innerRadius, y: center.y - innerRadius, width: innerRadius * 2, height: innerRadius * 2)
    let innerPath = UIBezierPath(ovalIn: innerRect)
    innerPath.lineWidth = 2.4
    accent.withAlphaComponent(isDark ? 0.92 : 0.86).setStroke()
    innerPath.stroke()

    drawPortraitShadow(for: avatarRect, isDark: isDark, context: context)
    drawCircularAvatar(
      in: avatarRect,
      source: source,
      emoji: emoji,
      monogram: monogram,
      huePair: huePair,
      borderWidth: 1.5,
      isDark: isDark,
      context: context
    )
    drawSpecularRim(in: avatarRect, isDark: isDark, context: context)
  }

  private static func drawMutedMedallion(
    avatarRect: CGRect,
    source: UIImage?,
    emoji: String?,
    monogram: String,
    huePair: BotHuePair,
    isDark: Bool,
    context: CGContext
  ) {
    let center = CGPoint(x: avatarRect.midX, y: avatarRect.midY)
    let slate = isDark ? mutedSlateDark : mutedSlateLight

    drawRadialGlow(
      center: center,
      radius: 66,
      color: slate,
      peakAlpha: isDark ? 0.22 : 0.12,
      context: context
    )

    // Calm dashed perimeter ring indicating paused microphone
    let ringRadius = (avatarRect.width / 2) + 6.5
    let ringRect = CGRect(x: center.x - ringRadius, y: center.y - ringRadius, width: ringRadius * 2, height: ringRadius * 2)
    let ring = UIBezierPath(ovalIn: ringRect)
    ring.lineWidth = 2.0
    ring.lineCapStyle = .round
    let pattern: [CGFloat] = [5.0, 5.5]
    ring.setLineDash(pattern, count: pattern.count, phase: 0)
    slate.withAlphaComponent(isDark ? 0.70 : 0.58).setStroke()
    ring.stroke()

    drawPortraitShadow(for: avatarRect, isDark: isDark, context: context)
    drawCircularAvatar(
      in: avatarRect,
      source: source,
      emoji: emoji,
      monogram: monogram,
      huePair: huePair,
      borderWidth: 1.5,
      isDark: isDark,
      context: context
    )

    // Subtle calming veil over portrait so muted state reads unmistakably
    context.saveGState()
    UIBezierPath(ovalIn: avatarRect).addClip()
    (isDark ? UIColor.black.withAlphaComponent(0.24) : UIColor.white.withAlphaComponent(0.22)).setFill()
    context.fill(avatarRect)
    context.restoreGState()
    drawSpecularRim(in: avatarRect, isDark: isDark, context: context)

    // Centered symmetric 6-o'clock micro-pill badge
    let badgeDiameter: CGFloat = 28
    let badgeRect = CGRect(
      x: center.x - badgeDiameter / 2,
      y: avatarRect.maxY - badgeDiameter / 2 + 4,
      width: badgeDiameter,
      height: badgeDiameter
    )
    context.saveGState()
    context.setBlendMode(.clear)
    UIBezierPath(ovalIn: badgeRect.insetBy(dx: -2.5, dy: -2.5)).fill()
    context.restoreGState()

    let pillFill = isDark
      ? UIColor(red: 0.20, green: 0.22, blue: 0.26, alpha: 0.96)
      : UIColor(red: 0.94, green: 0.94, blue: 0.92, alpha: 0.98)
    pillFill.setFill()
    UIBezierPath(ovalIn: badgeRect).fill()

    let pillBorder = UIBezierPath(ovalIn: badgeRect.insetBy(dx: 0.5, dy: 0.5))
    pillBorder.lineWidth = 1.0
    (isDark ? UIColor.white.withAlphaComponent(0.22) : UIColor.black.withAlphaComponent(0.12)).setStroke()
    pillBorder.stroke()

    let config = UIImage.SymbolConfiguration(pointSize: 13, weight: .semibold)
    let iconColor = isDark ? UIColor(white: 0.92, alpha: 1) : UIColor(white: 0.20, alpha: 1)
    if let glyph = UIImage(systemName: "mic.slash.fill", withConfiguration: config)?
      .withTintColor(iconColor, renderingMode: .alwaysOriginal) {
      let s = glyph.size
      glyph.draw(in: CGRect(x: badgeRect.midX - s.width / 2, y: badgeRect.midY - s.height / 2, width: s.width, height: s.height))
    }
  }

  private static func drawProcessingFrame(
    progress: CGFloat,
    avatarRect: CGRect,
    source: UIImage?,
    emoji: String?,
    monogram: String,
    huePair: BotHuePair,
    isDark: Bool,
    context: CGContext
  ) {
    let center = CGPoint(x: avatarRect.midX, y: avatarRect.midY)
    let breath = 0.5 + 0.5 * sin(progress * 2 * .pi)
    let orbitRadius = (avatarRect.width / 2) + 8.5

    drawRadialGlow(
      center: center,
      radius: 68 + breath * 5,
      color: thinkingOrange,
      peakAlpha: (isDark ? 0.28 : 0.16) + breath * 0.06,
      context: context
    )

    drawCometOrbit(
      center: center,
      radius: orbitRadius,
      progress: progress,
      color: thinkingOrange,
      trackAlpha: isDark ? 0.18 : 0.14,
      isDark: isDark,
      context: context
    )

    drawPortraitShadow(for: avatarRect, isDark: isDark, context: context)
    drawCircularAvatar(
      in: avatarRect,
      source: source,
      emoji: emoji,
      monogram: monogram,
      huePair: huePair,
      borderWidth: 1.5,
      isDark: isDark,
      context: context
    )
    drawSpecularRim(in: avatarRect, isDark: isDark, context: context)
  }

  private static func drawSpeakingFrame(
    progress: CGFloat,
    avatarRect: CGRect,
    source: UIImage?,
    emoji: String?,
    monogram: String,
    huePair: BotHuePair,
    accent: AccentHue,
    isDark: Bool,
    context: CGContext
  ) {
    let center = CGPoint(x: avatarRect.midX, y: avatarRect.midY)
    let primary = isDark ? speakingBlueDark : speakingBlueLight
    let secondary = UIColor(
      hue: accent.hue,
      saturation: min(max(accent.saturation, 0.35), 0.70),
      brightness: isDark ? 0.90 : 0.72,
      alpha: 1
    )
    let phase = progress * 2 * .pi
    let pulse = 0.5 + 0.5 * sin(phase)

    // Luminous breathing voice bloom
    drawRadialGlow(
      center: center,
      radius: 70 + pulse * 5,
      color: primary,
      peakAlpha: (isDark ? 0.34 : 0.22) + pulse * 0.08,
      context: context
    )

    // Outer organic harmonic voice ribbon (companion-tinted)
    drawHarmonicWaveLoop(
      center: center,
      baseRadius: (avatarRect.width / 2) + 12.5,
      amp1: 3.2,
      freq1: 3,
      amp2: 2.0,
      freq2: 5,
      phase: phase,
      lineWidth: 2.0,
      strokeColor: secondary.withAlphaComponent(isDark ? 0.55 : 0.45),
      fillColor: secondary.withAlphaComponent(isDark ? 0.08 : 0.06),
      context: context
    )

    // Inner organic harmonic voice ribbon (sapphire blue)
    drawHarmonicWaveLoop(
      center: center,
      baseRadius: (avatarRect.width / 2) + 7.5,
      amp1: 2.4,
      freq1: 4,
      amp2: 1.5,
      freq2: 2,
      phase: -phase + 0.8,
      lineWidth: 2.6,
      strokeColor: primary.withAlphaComponent(isDark ? 0.92 : 0.86),
      fillColor: primary.withAlphaComponent(isDark ? 0.12 : 0.08),
      context: context
    )

    drawPortraitShadow(for: avatarRect, isDark: isDark, context: context)
    drawCircularAvatar(
      in: avatarRect,
      source: source,
      emoji: emoji,
      monogram: monogram,
      huePair: huePair,
      borderWidth: 1.5,
      isDark: isDark,
      context: context
    )
    drawSpecularRim(in: avatarRect, isDark: isDark, context: context)
  }

  private static func unavailableMedallionImage(
    reason: String,
    isDark: Bool,
    scale: CGFloat
  ) -> (image: UIImage, repeats: Bool) {
    let spec = unavailableSpec(for: reason)
    if reason == "connecting" {
      let frames = renderAnimatedFrames(count: animationFrameCount, scale: scale) { progress, cg in
        let rect = centeredRect(diameter: unavailableMedallionDiameter, in: voiceCanvasSize)
        let center = CGPoint(x: rect.midX, y: rect.midY)
        let accent = isDark ? tealDark : tealLight
        drawRadialGlow(center: center, radius: 68, color: accent, peakAlpha: isDark ? 0.24 : 0.14, context: cg)
        drawCometOrbit(
          center: center,
          radius: (rect.width / 2) + 8.5,
          progress: progress,
          color: accent,
          trackAlpha: isDark ? 0.16 : 0.12,
          isDark: isDark,
          context: cg
        )
        drawFrostedEmblem(in: rect, symbol: spec.symbol, tint: accent, isDark: isDark, context: cg)
      }
      let animated = UIImage.animatedImage(with: frames, duration: 1.3) ?? frames[0]
      return (animated, true)
    }

    let img = dynamicImage(scale: scale) { traits in
      let dark = traits.userInterfaceStyle == .dark
      let tint = spec.tint(isDark: dark)
      return renderImage(size: voiceCanvasSize, scale: scale) { cg in
        let rect = centeredRect(diameter: unavailableMedallionDiameter, in: voiceCanvasSize)
        let center = CGPoint(x: rect.midX, y: rect.midY)
        drawRadialGlow(center: center, radius: 68, color: tint, peakAlpha: dark ? 0.20 : 0.11, context: cg)
        drawFrostedEmblem(in: rect, symbol: spec.symbol, tint: tint, isDark: dark, context: cg)
      }
    }
    return (img, false)
  }

  private struct UnavailableSpec {
    let symbol: String
    let isError: Bool
    let isWarning: Bool

    @MainActor
    func tint(isDark: Bool) -> UIColor {
      if isError { return isDark ? errorTintDark : errorTintLight }
      if isWarning { return thinkingOrange }
      return isDark ? UIColor(white: 0.90, alpha: 1) : UIColor(white: 0.22, alpha: 1)
    }
  }

  private static func unavailableSpec(for reason: String) -> UnavailableSpec {
    switch reason {
    case "connecting":
      return UnavailableSpec(symbol: "waveform", isError: false, isWarning: false)
    case "signIn":
      return UnavailableSpec(symbol: "iphone", isError: false, isWarning: false)
    case "unlock":
      return UnavailableSpec(symbol: "lock.fill", isError: false, isWarning: false)
    case "microphone":
      return UnavailableSpec(symbol: "mic.slash.fill", isError: false, isWarning: true)
    case "offline":
      return UnavailableSpec(symbol: "desktopcomputer", isError: false, isWarning: true)
    case "configureVoice":
      return UnavailableSpec(symbol: "waveform.badge.exclamationmark", isError: false, isWarning: true)
    case "upgradeHost":
      return UnavailableSpec(symbol: "arrow.down.circle", isError: false, isWarning: true)
    case "busy":
      return UnavailableSpec(symbol: "phone.fill", isError: false, isWarning: true)
    case "noCompanions":
      return UnavailableSpec(symbol: "person.2.fill", isError: false, isWarning: false)
    case "connectionFailed", "voiceFailed", "saveFailed":
      return UnavailableSpec(symbol: "exclamationmark.triangle.fill", isError: true, isWarning: false)
    default:
      return UnavailableSpec(symbol: "waveform", isError: false, isWarning: false)
    }
  }

  private static func drawFrostedEmblem(
    in rect: CGRect,
    symbol: String,
    tint: UIColor,
    isDark: Bool,
    context: CGContext
  ) {
    drawPortraitShadow(for: rect, isDark: isDark, context: context)
    context.saveGState()
    let clip = UIBezierPath(ovalIn: rect)
    clip.addClip()

    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let top = isDark
      ? UIColor(red: 0.20, green: 0.22, blue: 0.26, alpha: 0.92)
      : UIColor(red: 1.00, green: 1.00, blue: 0.99, alpha: 0.94)
    let bottom = isDark
      ? UIColor(red: 0.12, green: 0.13, blue: 0.16, alpha: 0.96)
      : UIColor(red: 0.92, green: 0.92, blue: 0.89, alpha: 0.96)
    if let grad = CGGradient(
      colorsSpace: colorSpace,
      colors: [top.cgColor, bottom.cgColor] as CFArray,
      locations: [0.0, 1.0]
    ) {
      context.drawLinearGradient(
        grad,
        start: CGPoint(x: rect.midX, y: rect.minY),
        end: CGPoint(x: rect.midX, y: rect.maxY),
        options: []
      )
    }
    context.restoreGState()

    let border = UIBezierPath(ovalIn: rect.insetBy(dx: 0.75, dy: 0.75))
    border.lineWidth = 1.5
    (isDark ? UIColor.white.withAlphaComponent(0.18) : UIColor.black.withAlphaComponent(0.09)).setStroke()
    border.stroke()
    drawSpecularRim(in: rect, isDark: isDark, context: context)

    let config = UIImage.SymbolConfiguration(pointSize: 36, weight: .medium)
    if let glyph = UIImage(systemName: symbol, withConfiguration: config)?
      .withTintColor(tint, renderingMode: .alwaysOriginal) {
      let size = glyph.size
      glyph.draw(in: CGRect(
        x: rect.midX - size.width / 2,
        y: rect.midY - size.height / 2,
        width: size.width,
        height: size.height
      ))
    }
  }

  private static func drawCometOrbit(
    center: CGPoint,
    radius: CGFloat,
    progress: CGFloat,
    color: UIColor,
    trackAlpha: CGFloat,
    isDark: Bool,
    context: CGContext
  ) {
    let trackRect = CGRect(x: center.x - radius, y: center.y - radius, width: radius * 2, height: radius * 2)
    let track = UIBezierPath(ovalIn: trackRect)
    track.lineWidth = 2.0
    color.withAlphaComponent(trackAlpha).setStroke()
    track.stroke()

    let headAngle = -CGFloat.pi / 2 + progress * 2 * .pi
    let sweep: CGFloat = .pi * 1.15
    let segments = 14
    for index in 0..<segments {
      let t0 = CGFloat(index) / CGFloat(segments)
      let t1 = CGFloat(index + 1) / CGFloat(segments)
      let a0 = headAngle - sweep * (1.0 - t0)
      let a1 = headAngle - sweep * (1.0 - t1)
      let seg = UIBezierPath(arcCenter: center, radius: radius, startAngle: a0, endAngle: a1, clockwise: true)
      seg.lineCapStyle = .round
      let intensity = pow(t1, 1.5)
      seg.lineWidth = 1.6 + intensity * 2.0
      color.withAlphaComponent(intensity * (isDark ? 0.96 : 0.90)).setStroke()
      seg.stroke()
    }

    // Subtle specular head highlight
    let headPoint = CGPoint(x: center.x + cos(headAngle) * radius, y: center.y + sin(headAngle) * radius)
    drawRadialGlow(center: headPoint, radius: 7.5, color: color, peakAlpha: isDark ? 0.65 : 0.45, context: context)
    let dotRect = CGRect(x: headPoint.x - 2.2, y: headPoint.y - 2.2, width: 4.4, height: 4.4)
    (isDark ? UIColor.white.withAlphaComponent(0.92) : color).setFill()
    UIBezierPath(ovalIn: dotRect).fill()
  }

  private static func drawHarmonicWaveLoop(
    center: CGPoint,
    baseRadius: CGFloat,
    amp1: CGFloat,
    freq1: CGFloat,
    amp2: CGFloat,
    freq2: CGFloat,
    phase: CGFloat,
    lineWidth: CGFloat,
    strokeColor: UIColor,
    fillColor: UIColor,
    context: CGContext
  ) {
    let steps = 72
    let path = UIBezierPath()
    for step in 0...steps {
      let theta = (CGFloat(step) / CGFloat(steps)) * 2 * .pi
      let r = baseRadius
        + amp1 * sin(freq1 * theta + phase)
        + amp2 * cos(freq2 * theta - phase)
      let pt = CGPoint(x: center.x + cos(theta) * r, y: center.y + sin(theta) * r)
      if step == 0 {
        path.move(to: pt)
      } else {
        path.addLine(to: pt)
      }
    }
    path.close()
    context.saveGState()
    fillColor.setFill()
    path.fill()
    strokeColor.setStroke()
    path.lineWidth = lineWidth
    path.lineJoinStyle = .round
    path.stroke()
    context.restoreGState()
  }

  private static func drawPortraitShadow(for rect: CGRect, isDark: Bool, context: CGContext) {
    let shadowCenter = CGPoint(x: rect.midX, y: rect.midY + 4)
    drawRadialGlow(
      center: shadowCenter,
      radius: rect.width * 0.58,
      color: UIColor.black,
      peakAlpha: isDark ? 0.42 : 0.16,
      context: context
    )
  }

  private static func drawSpecularRim(in rect: CGRect, isDark: Bool, context: CGContext) {
    context.saveGState()
    let insetRect = rect.insetBy(dx: 1.5, dy: 1.5)
    let rimPath = UIBezierPath(ovalIn: insetRect)
    context.addPath(rimPath.cgPath)
    context.setLineWidth(1.0)
    context.replacePathWithStrokedPath()
    context.clip()

    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let topAlpha: CGFloat = isDark ? 0.34 : 0.55
    let bottomAlpha: CGFloat = isDark ? 0.04 : 0.08
    if let grad = CGGradient(
      colorsSpace: colorSpace,
      colors: [
        UIColor.white.withAlphaComponent(topAlpha).cgColor,
        UIColor.white.withAlphaComponent(bottomAlpha).cgColor,
      ] as CFArray,
      locations: [0.0, 1.0]
    ) {
      context.drawLinearGradient(
        grad,
        start: CGPoint(x: insetRect.midX, y: insetRect.minY),
        end: CGPoint(x: insetRect.midX, y: insetRect.maxY),
        options: []
      )
    }
    context.restoreGState()
  }

  private static func drawRadialGlow(
    center: CGPoint,
    radius: CGFloat,
    color: UIColor,
    peakAlpha: CGFloat,
    context: CGContext
  ) {
    guard radius > 0, peakAlpha > 0.001 else { return }
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let colors = [
      color.withAlphaComponent(peakAlpha).cgColor,
      color.withAlphaComponent(peakAlpha * 0.42).cgColor,
      color.withAlphaComponent(0.0).cgColor,
    ] as CFArray
    let locations: [CGFloat] = [0.0, 0.52, 1.0]
    guard let grad = CGGradient(colorsSpace: colorSpace, colors: colors, locations: locations) else { return }
    context.saveGState()
    context.drawRadialGradient(
      grad,
      startCenter: center,
      startRadius: 0,
      endCenter: center,
      endRadius: radius,
      options: []
    )
    context.restoreGState()
  }

  private static func drawCircularAvatar(
    in rect: CGRect,
    source: UIImage?,
    emoji: String?,
    monogram: String,
    huePair: BotHuePair,
    borderWidth: CGFloat,
    isDark: Bool,
    context: CGContext
  ) {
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
      let colorSpace = CGColorSpaceCreateDeviceRGB()
      let top = isDark ? huePair.darkTop : huePair.lightTop
      let bottom = isDark ? huePair.darkBottom : huePair.lightBottom
      if let grad = CGGradient(
        colorsSpace: colorSpace,
        colors: [top.cgColor, bottom.cgColor] as CFArray,
        locations: [0.0, 1.0]
      ) {
        context.drawLinearGradient(
          grad,
          start: CGPoint(x: rect.minX, y: rect.minY),
          end: CGPoint(x: rect.maxX, y: rect.maxY),
          options: []
        )
      } else {
        top.setFill()
        context.fill(rect)
      }

      let glyph = emoji ?? monogram
      let font: UIFont
      if emoji != nil {
        font = UIFont.systemFont(ofSize: rect.width * 0.50)
      } else if let descriptor = UIFont.systemFont(ofSize: rect.width * 0.42, weight: .semibold)
        .fontDescriptor.withDesign(.rounded) {
        font = UIFont(descriptor: descriptor, size: rect.width * 0.42)
      } else {
        font = UIFont.systemFont(ofSize: rect.width * 0.42, weight: .semibold)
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
      : UIColor.black.withAlphaComponent(0.11)
    borderColor.setStroke()
    borderPath.stroke()
  }

  // MARK: - Helpers & Color Extraction

  private static func isAnimatedState(state: String, muted: Bool, reason: String) -> Bool {
    if state == "unavailable" { return reason == "connecting" }
    if state == "listening" { return !muted }
    return state == "processing" || state == "speaking"
  }

  private static func centeredRect(diameter: CGFloat, in canvas: CGSize) -> CGRect {
    CGRect(
      x: (canvas.width - diameter) / 2,
      y: (canvas.height - diameter) / 2,
      width: diameter,
      height: diameter
    )
  }

  private static func renderAnimatedFrames(
    count: Int,
    scale: CGFloat,
    draw: (CGFloat, CGContext) -> Void
  ) -> [UIImage] {
    (0..<count).map { index in
      let progress = CGFloat(index) / CGFloat(count)
      return renderImage(size: voiceCanvasSize, scale: scale) { cg in
        draw(progress, cg)
      }
    }
  }

  private static func renderImage(
    size: CGSize,
    scale: CGFloat,
    opaque: Bool = false,
    draw: (CGContext) -> Void
  ) -> UIImage {
    let format = UIGraphicsImageRendererFormat()
    format.scale = scale
    format.opaque = opaque
    return UIGraphicsImageRenderer(size: size, format: format).image { ctx in
      draw(ctx.cgContext)
    }
  }

  /// Renders an opaque studio backdrop in 16-bit precision and applies ordered 4×4 Bayer
  /// dithering when quantizing to 8-bit sRGB, eliminating dark-mode radial banding without grain.
  private static func renderDitheredBackdrop(
    size: CGSize,
    draw: (CGContext) -> Void
  ) -> UIImage {
    let width = Int(size.width)
    let height = Int(size.height)
    let colorSpace = CGColorSpaceCreateDeviceRGB()

    // Step 1: Render gradients at 16-bit per channel so smooth dark falloffs retain sub-LSB precision.
    let srcBytesPerRow = width * 8
    var src16 = [UInt16](repeating: 0, count: height * width * 4)
    #if _endian(big)
    let srcByteOrder = CGBitmapInfo.byteOrder16Big.rawValue
    #else
    let srcByteOrder = CGBitmapInfo.byteOrder16Little.rawValue
    #endif
    let srcBitmapInfo = CGImageAlphaInfo.noneSkipLast.rawValue | srcByteOrder
    let rendered = src16.withUnsafeMutableBytes { raw -> Bool in
      guard let base = raw.baseAddress,
            let ctx = CGContext(
              data: base,
              width: width,
              height: height,
              bitsPerComponent: 16,
              bytesPerRow: srcBytesPerRow,
              space: colorSpace,
              bitmapInfo: srcBitmapInfo
            ) else {
        return false
      }
      // Flip into UIKit top-left coordinates to match UIGraphicsImageRenderer.
      ctx.translateBy(x: 0, y: size.height)
      ctx.scaleBy(x: 1, y: -1)
      draw(ctx)
      return true
    }
    guard rendered else {
      return renderImage(size: size, scale: 1.0, opaque: true, draw: draw)
    }

    // Step 2: Quantize 16-bit [0...65535] -> 8-bit [0...255] with centered 4×4 Bayer dithering.
    // Threshold offset spans [-15/32, +15/32] LSB around 0.5 rounding (exact zero-mean).
    let bayer: [Int] = [
       0,  8,  2, 10,
      12,  4, 14,  6,
       3, 11,  1,  9,
      15,  7, 13,  5,
    ]
    let dstBytesPerRow = width * 4
    var dst8 = [UInt8](repeating: 255, count: height * dstBytesPerRow)
    for y in 0..<height {
      let rowPixelOffset = y * width
      let bayerRow = (y & 3) << 2
      for x in 0..<width {
        let idx = (rowPixelOffset + x) << 2
        // Scale 16-bit value by 255/65535 (exact divisor 257), plus Bayer threshold in [0...256].
        let dither = (bayer[bayerRow | (x & 3)] * 16) + 8
        dst8[idx] = UInt8(clamping: (Int(src16[idx]) + dither) / 257)
        dst8[idx + 1] = UInt8(clamping: (Int(src16[idx + 1]) + dither) / 257)
        dst8[idx + 2] = UInt8(clamping: (Int(src16[idx + 2]) + dither) / 257)
      }
    }

    let dstBitmapInfo = CGImageAlphaInfo.noneSkipLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue
    let cgImage: CGImage? = dst8.withUnsafeMutableBytes { raw in
      guard let base = raw.baseAddress,
            let ctx = CGContext(
              data: base,
              width: width,
              height: height,
              bitsPerComponent: 8,
              bytesPerRow: dstBytesPerRow,
              space: colorSpace,
              bitmapInfo: dstBitmapInfo
            ) else {
        return nil
      }
      return ctx.makeImage()
    }
    guard let cgImage else {
      return renderImage(size: size, scale: 1.0, opaque: true, draw: draw)
    }
    return UIImage(cgImage: cgImage, scale: 1.0, orientation: .up)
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

  private static func storeInCache(key: String, image: UIImage) {
    if imageCache.count >= maxCacheEntries {
      imageCache.removeAll(keepingCapacity: true)
    }
    imageCache[key] = image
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

  /// Extracts a perceptually balanced dominant hue from a buddy's portrait using circular hue
  /// averaging weighted by chroma and mid-range luminance so backdrops stay refined, never neon.
  private static func extractAccent(from image: UIImage?, fallbackHue: CGFloat) -> AccentHue {
    guard let cgImage = image?.cgImage else {
      return AccentHue(hue: fallbackHue, saturation: 0.42)
    }
    let side = 16
    var pixels = [UInt8](repeating: 0, count: side * side * 4)
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let bitmapInfo = CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue
    let drawn = pixels.withUnsafeMutableBytes { raw -> Bool in
      guard let base = raw.baseAddress,
            let ctx = CGContext(
              data: base,
              width: side,
              height: side,
              bitsPerComponent: 8,
              bytesPerRow: side * 4,
              space: colorSpace,
              bitmapInfo: bitmapInfo
            ) else {
        return false
      }
      ctx.interpolationQuality = .low
      ctx.draw(cgImage, in: CGRect(x: 0, y: 0, width: side, height: side))
      return true
    }
    guard drawn else {
      return AccentHue(hue: fallbackHue, saturation: 0.42)
    }

    var sumCos: CGFloat = 0
    var sumSin: CGFloat = 0
    var sumSat: CGFloat = 0
    var totalWeight: CGFloat = 0

    for idx in stride(from: 0, to: pixels.count, by: 4) {
      let a = CGFloat(pixels[idx + 3]) / 255.0
      if a < 0.4 { continue }
      let r = min(1.0, (CGFloat(pixels[idx]) / 255.0) / a)
      let g = min(1.0, (CGFloat(pixels[idx + 1]) / 255.0) / a)
      let b = min(1.0, (CGFloat(pixels[idx + 2]) / 255.0) / a)

      let maxC = max(r, g, b)
      let minC = min(r, g, b)
      let delta = maxC - minC
      let sat = maxC > 0 ? delta / maxC : 0
      // Skip near-white, near-black, and neutral pixels
      if maxC < 0.14 || (minC > 0.88 && sat < 0.15) || sat < 0.14 { continue }

      var hue: CGFloat
      if delta == 0 {
        hue = 0
      } else if maxC == r {
        hue = ((g - b) / delta).truncatingRemainder(dividingBy: 6) / 6
      } else if maxC == g {
        hue = (((b - r) / delta) + 2) / 6
      } else {
        hue = (((r - g) / delta) + 4) / 6
      }
      if hue < 0 { hue += 1 }

      let midLightnessWeight = 1.0 - abs(((maxC + minC) / 2.0) - 0.52)
      let weight = sat * sat * max(0.2, midLightnessWeight)
      let angle = hue * 2 * .pi
      sumCos += cos(angle) * weight
      sumSin += sin(angle) * weight
      sumSat += sat * weight
      totalWeight += weight
    }

    guard totalWeight > 0.2 else {
      return AccentHue(hue: fallbackHue, saturation: 0.34)
    }
    var avgHue = atan2(sumSin, sumCos) / (2 * .pi)
    if avgHue < 0 { avgHue += 1 }
    let avgSat = min(max(sumSat / totalWeight, 0.28), 0.65)
    return AccentHue(hue: avgHue, saturation: avgSat)
  }

  private static func fallbackHue(for row: [String: String]) -> BotHuePair {
    let seed = row["id"] ?? row["name"] ?? "cindy"
    var hash: UInt64 = 5381
    for byte in seed.utf8 {
      hash = ((hash << 5) &+ hash) &+ UInt64(byte)
    }
    return fallbackHues[Int(hash % UInt64(fallbackHues.count))]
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
