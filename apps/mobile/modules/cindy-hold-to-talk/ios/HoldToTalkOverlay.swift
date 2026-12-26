import CoreImage
import SwiftUI
import UIKit

@available(iOS 18.0, *)
@MainActor
final class HoldToTalkPresenter {
  static let shared = HoldToTalkPresenter()
  private var window: UIWindow?
  private static let blurSigma: CGFloat = 18
  private static let context = CIContext(options: [.cacheIntermediates: false])

  var showing: Bool { window != nil }

  @discardableResult
  func show(_ controller: HoldToTalkController, over source: UIWindow?) -> Bool {
    dismiss(animated: false)
    let scene = source?.windowScene
      ?? UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first { $0.activationState == .foregroundActive }
    guard let scene else { return false }
    let reference = source ?? scene.windows.first { $0.isKeyWindow } ?? scene.windows.first
    let window = UIWindow(windowScene: scene)
    window.windowLevel = .normal + 5
    window.backgroundColor = .clear
    window.overrideUserInterfaceStyle = controller.palette.dark ? .dark : .light

    let root = UIViewController()
    root.view.backgroundColor = .clear
    let backdrop = reference.flatMap { UIAccessibility.isReduceTransparencyEnabled ? nil : Self.blurredBackdrop(of: $0) }
    let host = UIHostingController(rootView: HoldToTalkOverlay(controller: controller, backdrop: backdrop))
    host.view.backgroundColor = .clear
    root.addChild(host)
    host.view.frame = root.view.bounds
    host.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    root.view.addSubview(host.view)
    host.didMove(toParent: root)

    window.rootViewController = root
    window.accessibilityViewIsModal = true
    window.alpha = 0
    window.isHidden = false
    UIView.animate(withDuration: 0.22) { window.alpha = 1 }
    self.window = window
    if controller.tapMode { announceTapControls() }
    return true
  }

  func announceTapControls() {
    UIAccessibility.post(notification: .screenChanged, argument: window?.rootViewController?.children.first?.view)
  }

  static func blurredBackdrop(of window: UIWindow) -> UIImage? {
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    let shot = UIGraphicsImageRenderer(bounds: window.bounds, format: format).image { _ in
      _ = window.drawHierarchy(in: window.bounds, afterScreenUpdates: false)
    }
    guard let input = CIImage(image: shot) else { return nil }
    let blurred = input.clampedToExtent().applyingGaussianBlur(sigma: blurSigma).cropped(to: input.extent)
    guard let cgImage = context.createCGImage(blurred, from: input.extent) else { return nil }
    return UIImage(cgImage: cgImage)
  }

  func dismiss(animated: Bool = true, completion: (() -> Void)? = nil) {
    guard let window else { return }
    self.window = nil
    window.isUserInteractionEnabled = false
    guard animated, !UIAccessibility.isReduceMotionEnabled else {
      window.isHidden = true
      window.rootViewController = nil
      completion?()
      return
    }
    UIView.animate(withDuration: 0.18, animations: { window.alpha = 0 }, completion: { _ in
      window.isHidden = true
      window.rootViewController = nil
      completion?()
    })
  }
}

@available(iOS 18.0, *)
private struct HoldToTalkColors {
  let background: Color
  let raised: Color
  let text: Color
  let secondary: Color
  let tertiary: Color
  let border: Color
  let accent: Color
  let onAccent: Color
  let dark: Bool

  init(_ palette: HoldToTalkPalette) {
    background = Color(uiColor: palette.background)
    raised = Color(uiColor: palette.raised)
    text = Color(uiColor: palette.text)
    secondary = Color(uiColor: palette.secondary)
    tertiary = Color(uiColor: palette.tertiary)
    border = Color(uiColor: palette.border)
    accent = Color(uiColor: palette.accent)
    onAccent = Color(uiColor: palette.onAccent)
    dark = palette.dark
  }

  var shadow: Color { .black.opacity(dark ? 0.35 : 0.08) }
  var veil: Double { dark ? 0.6 : 0.5 }
}

enum HoldToTalkLayout {
  static let fade: CGFloat = 120
  static let zoneSide: CGFloat = 60
  static let zoneSideMax: CGFloat = 72
  static let arcHeight: CGFloat = 78
  static let rowMaxWidth: CGFloat = 520
  static let bubbleMaxWidth: CGFloat = 640
  static let bubbleMaxHeight: CGFloat = 240
  static let bubbleOverlap: CGFloat = 24
  static let minimizeDistance: CGFloat = 20

  static func swipeMinimizes(from start: CGPoint, by translation: CGSize, panelTop: CGFloat?, bubble: CGRect) -> Bool {
    if bubble.height >= bubbleMaxHeight, bubble.contains(start) { return false }
    guard let panelTop, start.y >= panelTop else { return true }
    return translation.height > abs(translation.width)
  }
}

@available(iOS 18.0, *)
struct HoldToTalkOverlay: View {
  let controller: HoldToTalkController
  var backdrop: UIImage?
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
  @ScaledMetric(relativeTo: .body) private var zoneSide: CGFloat = HoldToTalkLayout.zoneSide
  @State private var shown = false
  @State private var panelTop: CGFloat?
  @State private var bubbleFrame = CGRect.zero

  private var canMinimize: Bool { controller.minimizeSupported && !controller.closing }

  private func solidTop(empty: Bool) -> CGFloat? {
    guard let panelTop, controller.minimizeSupported, !empty, bubbleFrame.height > 0 else { return panelTop }
    return min(panelTop, bubbleFrame.minY + HoldToTalkLayout.bubbleOverlap)
  }

  private var minimizeSwipe: some Gesture {
    DragGesture(minimumDistance: HoldToTalkLayout.minimizeDistance, coordinateSpace: .global)
      .onChanged { drag in
        guard canMinimize, HoldToTalkLayout.swipeMinimizes(from: drag.startLocation, by: drag.translation,
                                                           panelTop: panelTop, bubble: bubbleFrame) else { return }
        controller.minimize()
      }
  }

  var body: some View {
    let zone = controller.zone
    let colors = HoldToTalkColors(controller.palette)
    let strings = controller.strings
    let interactiveTap = controller.tapMode && !controller.closing
    let side = min(zoneSide, HoldToTalkLayout.zoneSideMax)
    let empty = controller.displaySettled.isEmpty && controller.displayPending.isEmpty
    ZStack(alignment: .bottom) {
      HoldToTalkBackdrop(colors: colors, image: reduceTransparency ? nil : backdrop,
                         solid: reduceTransparency, solidTop: solidTop(empty: empty))
        .ignoresSafeArea()
        .accessibilityHidden(true)
      VStack(spacing: 0) {
        VStack(spacing: 0) {
          Color.clear
            .frame(maxWidth: .infinity, minHeight: 80, maxHeight: .infinity)
            .accessibilityHidden(true)
          if canMinimize {
            Button {
              controller.minimize()
            } label: {
              Image(systemName: "chevron.compact.down")
                .font(.system(size: 26, weight: .medium))
                .foregroundStyle(colors.tertiary.opacity(0.6))
                .frame(maxWidth: .infinity, minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(strings.minimize)
            .accessibilityIdentifier("holdToTalk.minimize")
            .transition(.opacity)
          }
          if !empty {
            HoldToTalkBubble(settled: controller.displaySettled,
                             pending: controller.displayPending,
                             cancelling: zone == .cancel,
                             closing: controller.closing,
                             colors: colors)
              .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { bubbleFrame = $0 }
              .frame(maxWidth: HoldToTalkLayout.bubbleMaxWidth)
              .padding(.horizontal, 16)
              .padding(.bottom, 6)
              .transition(.opacity)
          }
        }
        .contentShape(Rectangle())
        .onTapGesture { if canMinimize { controller.minimize() } }
        VStack(spacing: 0) {
          HStack(alignment: .top, spacing: 8) {
            HoldToTalkZoneButton(title: strings.cancel, symbol: "xmark", side: side, active: zone == .cancel,
                                 tapMode: interactiveTap, colors: colors) {
              controller.choose(.cancel)
            }
            .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { controller.cancelFrame = $0 }
            .accessibilityIdentifier("holdToTalk.cancel")
            Text(controller.hint)
              .font(.subheadline.weight(.medium))
              .monospacedDigit()
              .foregroundStyle(zone == .send ? colors.secondary : colors.text)
              .multilineTextAlignment(.center)
              .lineLimit(2)
              .minimumScaleFactor(0.85)
              .contentTransition(.opacity)
              .frame(maxWidth: .infinity, minHeight: side)
              .accessibilityLabel(empty
                ? Text("\(controller.displayPreparing ? strings.preparing : strings.listening) \(controller.hint)")
                : Text(controller.hint))
              .accessibilityIdentifier("holdToTalk.hint")
            HoldToTalkZoneButton(title: strings.edit, symbol: "pencil", side: side, active: zone == .edit,
                                 tapMode: interactiveTap, colors: colors) {
              controller.choose(.edit)
            }
            .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { controller.editFrame = $0 }
            .accessibilityIdentifier("holdToTalk.edit")
          }
          .frame(maxWidth: HoldToTalkLayout.rowMaxWidth)
          .padding(.horizontal, 28)
          .padding(.top, 12)
          .padding(.bottom, 10)
          HoldToTalkSendArc(active: zone == .send, level: controller.displayLevel, tapMode: controller.tapMode,
                            interactive: interactiveTap, held: controller.held, colors: colors, strings: strings) {
            controller.choose(.send)
          }
        }
        .onGeometryChange(for: CGFloat.self) { $0.frame(in: .global).minY } action: { panelTop = $0 }
      }
      .simultaneousGesture(minimizeSwipe, including: canMinimize ? .all : .subviews)
      .offset(y: shown || reduceMotion ? 0 : 24)
    }
    .animation(.snappy(duration: 0.2), value: zone)
    .animation(.smooth(duration: 0.2), value: controller.closing)
    .animation(.smooth(duration: 0.2), value: controller.tapMode)
    .animation(.smooth(duration: 0.18), value: empty)
    .sensoryFeedback(.selection, trigger: zone)
    .sensoryFeedback(.impact(flexibility: .soft), trigger: controller.closing)
    .onAppear { withAnimation(.smooth(duration: 0.22)) { shown = true } }
    .accessibilityElement(children: .contain)
    .accessibilityAddTraits(.isModal)
  }
}

@available(iOS 18.0, *)
private struct HoldToTalkBackdrop: View {
  let colors: HoldToTalkColors
  let image: UIImage?
  let solid: Bool
  let solidTop: CGFloat?

  var body: some View {
    if solid {
      colors.background
    } else {
      GeometryReader { proxy in
        let height = max(proxy.size.height, 1)
        let origin = proxy.frame(in: .global).minY
        let solidY = min(max(solidTop.map { $0 - origin } ?? height * 0.75, 0), height)
        let fadeY = max(solidY - HoldToTalkLayout.fade, 0)
        let span = solidY - fadeY
        let at = { (y: CGFloat) in min(max(y / height, 0), 1) }
        let veil = colors.veil
        ZStack {
          if let image {
            Image(uiImage: image)
              .resizable()
              .mask(LinearGradient(stops: [
                .init(color: .clear, location: at(fadeY)),
                .init(color: .black, location: at(solidY)),
              ], startPoint: .top, endPoint: .bottom))
          }
          LinearGradient(stops: [
            .init(color: colors.background.opacity(veil), location: 0),
            .init(color: colors.background.opacity(veil), location: at(fadeY)),
            .init(color: colors.background.opacity(veil + (1 - veil) * 0.35), location: at(fadeY + span * 0.4)),
            .init(color: colors.background.opacity(veil + (1 - veil) * 0.8), location: at(fadeY + span * 0.75)),
            .init(color: colors.background, location: at(solidY)),
            .init(color: colors.background, location: 1),
          ], startPoint: .top, endPoint: .bottom)
        }
      }
    }
  }
}

@available(iOS 18.0, *)
private struct HoldToTalkSurface<S: InsettableShape>: ViewModifier {
  let shape: S
  let colors: HoldToTalkColors
  var lit = false

  func body(content: Content) -> some View {
    content
      .background(lit ? colors.accent : colors.raised, in: shape)
      .overlay(shape.strokeBorder(colors.border, lineWidth: lit ? 0 : 0.5))
      .shadow(color: colors.shadow, radius: 18, y: 6)
  }
}

@available(iOS 18.0, *)
private struct HoldToTalkBubble: View {
  let settled: String
  let pending: String
  let cancelling: Bool
  let closing: Bool
  let colors: HoldToTalkColors
  @ScaledMetric(relativeTo: .body) private var textSize: CGFloat = 18

  var body: some View {
    let shape = RoundedRectangle(cornerRadius: 24, style: .continuous)
    ScrollView {
      Text("\(Text(settled).foregroundStyle(colors.text))\(Text(pending).foregroundStyle(colors.tertiary))")
        .font(.system(size: textSize))
        .lineSpacing(8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 20).padding(.vertical, 16)
    }
    .defaultScrollAnchor(.bottom)
    .scrollBounceBehavior(.basedOnSize)
    .frame(maxHeight: HoldToTalkLayout.bubbleMaxHeight)
    .fixedSize(horizontal: false, vertical: true)
    .overlay(alignment: .bottomTrailing) {
      if closing, !cancelling {
        ProgressView().controlSize(.small).tint(colors.secondary).padding(10)
          .accessibilityHidden(true)
      }
    }
    .opacity(cancelling ? 0.4 : 1)
    .modifier(HoldToTalkSurface(shape: shape, colors: colors))
    .scaleEffect(cancelling ? 0.97 : 1)
    .frame(maxWidth: .infinity, alignment: .center)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(settled + pending)
    .accessibilityIdentifier("holdToTalk.text")
  }
}

@available(iOS 18.0, *)
private struct HoldToTalkZoneButton: View {
  let title: String
  let symbol: String
  let side: CGFloat
  let active: Bool
  let tapMode: Bool
  let colors: HoldToTalkColors
  let action: () -> Void

  var body: some View {
    let label = VStack(spacing: 6) {
      Image(systemName: symbol)
        .font(.system(size: side * 0.36, weight: .semibold))
        .foregroundStyle(active ? colors.onAccent : colors.text)
        .frame(width: side, height: side)
        .modifier(HoldToTalkSurface(shape: Circle(), colors: colors, lit: active))
        .scaleEffect(active ? 1.12 : 1)
      Text(title)
        .font(.footnote.weight(.medium))
        .foregroundStyle(active ? colors.text : colors.secondary)
    }
    if tapMode {
      Button(action: action) { label }.buttonStyle(.plain).accessibilityLabel(title)
    } else {
      label.accessibilityHidden(true)
    }
  }
}

@available(iOS 18.0, *)
private struct HoldToTalkSendArc: View {
  let active: Bool
  let level: Float
  let tapMode: Bool
  let interactive: Bool
  let held: Bool
  let colors: HoldToTalkColors
  let strings: HoldToTalkStrings
  let action: () -> Void

  var body: some View {
    Group {
      if tapMode {
        VStack(spacing: 8) {
          if !held {
            HoldToTalkWaveform(level: level, color: colors.text)
          }
          HStack(spacing: 6) {
            Image(systemName: "arrow.up")
              .font(.system(size: 18, weight: .semibold))
            Text(strings.send)
              .font(.subheadline.weight(.semibold))
          }
          .foregroundStyle(colors.text)
        }
      } else {
        HoldToTalkWaveform(level: level, color: active ? colors.text : colors.tertiary)
      }
    }
    .frame(maxWidth: .infinity)
    .frame(height: HoldToTalkLayout.arcHeight)
    .background(alignment: .top) {
      GeometryReader { proxy in
        let width = proxy.size.width
        let height = proxy.size.height
        Ellipse()
          .fill(colors.raised)
          .overlay(Ellipse().strokeBorder(colors.border, lineWidth: 0.5))
          .shadow(color: colors.shadow, radius: 24, y: -2)
          .frame(width: width * 1.8, height: height * 2.2)
          .position(x: width / 2, y: height * 1.1)
          .opacity(active ? 1 : 0.6)
      }
      .ignoresSafeArea(edges: .bottom)
    }
    .contentShape(Rectangle())
    .onTapGesture { if interactive { action() } }
    .accessibilityElement()
    .accessibilityLabel(tapMode ? strings.send : strings.releaseToSend)
    .accessibilityAddTraits(interactive ? .isButton : [])
    .accessibilityAction { if interactive { action() } }
    .accessibilityIdentifier("holdToTalk.send")
  }
}

@available(iOS 18.0, *)
private struct HoldToTalkWaveform: View {
  let level: Float
  let color: Color
  static let count = 25
  @State private var samples = Array(repeating: Float(0.06), count: HoldToTalkWaveform.count)
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    HStack(spacing: 3) {
      ForEach(samples.indices, id: \.self) { index in
        let value = reduceMotion ? level : samples[index]
        Capsule()
          .fill(color.opacity(0.35 + 0.65 * Double(index) / Double(Self.count - 1)))
          .frame(width: 3, height: 4 + 26 * CGFloat(max(0.06, min(value, 1))))
      }
    }
    .frame(height: 30)
    .animation(.smooth(duration: 0.1), value: samples)
    .onChange(of: level) { _, next in
      guard !reduceMotion else { return }
      samples.removeFirst()
      samples.append(next)
    }
    .accessibilityHidden(true)
  }
}
