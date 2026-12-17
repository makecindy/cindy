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
    if let reference, !UIAccessibility.isReduceTransparencyEnabled, let backdrop = Self.blurredBackdrop(of: reference) {
      let image = UIImageView(image: backdrop)
      image.contentMode = .scaleToFill
      image.frame = root.view.bounds
      image.autoresizingMask = [.flexibleWidth, .flexibleHeight]
      root.view.addSubview(image)
    }
    let host = UIHostingController(rootView: HoldToTalkOverlay(controller: controller))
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
    if controller.tapMode { UIAccessibility.post(notification: .screenChanged, argument: host.view) }
    return true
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

  func dismiss(animated: Bool = true) {
    guard let window else { return }
    self.window = nil
    guard animated, !UIAccessibility.isReduceMotionEnabled else {
      window.isHidden = true
      window.rootViewController = nil
      return
    }
    UIView.animate(withDuration: 0.18, animations: { window.alpha = 0 }, completion: { _ in
      window.isHidden = true
      window.rootViewController = nil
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
}

@available(iOS 18.0, *)
struct HoldToTalkOverlay: View {
  let controller: HoldToTalkController
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
  @State private var shown = false

  var body: some View {
    let zone = controller.zone
    let colors = HoldToTalkColors(controller.palette)
    let strings = controller.strings
    let interactiveTap = controller.tapMode && !controller.closing
    ZStack(alignment: .bottom) {
      (reduceTransparency ? colors.background : colors.background.opacity(colors.dark ? 0.8 : 0.72))
        .ignoresSafeArea()
        .accessibilityHidden(true)
      VStack(spacing: 0) {
        Spacer(minLength: 80)
        HoldToTalkBubble(settled: controller.displaySettled,
                         pending: controller.displayPending,
                         level: controller.displayLevel,
                         preparing: controller.displayPreparing,
                         cancelling: zone == .cancel,
                         closing: controller.closing,
                         colors: colors, strings: strings)
          .padding(.horizontal, 24)
        Text(controller.hint)
          .font(.subheadline.weight(.medium))
          .monospacedDigit()
          .foregroundStyle(colors.secondary)
          .contentTransition(.opacity)
          .padding(.top, 16)
          .accessibilityIdentifier("holdToTalk.hint")
        HStack {
          HoldToTalkZoneButton(title: strings.cancel, symbol: "xmark", active: zone == .cancel, tapMode: interactiveTap, colors: colors) {
            controller.choose(.cancel)
          }
          .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { controller.cancelFrame = $0 }
          .accessibilityIdentifier("holdToTalk.cancel")
          Spacer()
          HoldToTalkZoneButton(title: strings.edit, symbol: "pencil", active: zone == .edit, tapMode: interactiveTap, colors: colors) {
            controller.choose(.edit)
          }
          .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { controller.editFrame = $0 }
          .accessibilityIdentifier("holdToTalk.edit")
        }
        .padding(.horizontal, 40)
        .padding(.top, 34)
        .padding(.bottom, 24)
        HoldToTalkSendArc(active: zone == .send, level: controller.displayLevel, tapMode: controller.tapMode,
                          interactive: interactiveTap, held: controller.held, colors: colors, strings: strings) {
          controller.choose(.send)
        }
      }
      .offset(y: shown || reduceMotion ? 0 : 24)
    }
    .animation(.snappy(duration: 0.2), value: zone)
    .animation(.smooth(duration: 0.2), value: controller.closing)
    .sensoryFeedback(.selection, trigger: zone)
    .sensoryFeedback(.impact(flexibility: .soft), trigger: controller.closing)
    .onAppear { withAnimation(.smooth(duration: 0.22)) { shown = true } }
    .accessibilityElement(children: .contain)
    .accessibilityAddTraits(.isModal)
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
  let level: Float
  let preparing: Bool
  let cancelling: Bool
  let closing: Bool
  let colors: HoldToTalkColors
  let strings: HoldToTalkStrings
  @ScaledMetric(relativeTo: .body) private var textSize: CGFloat = 18

  private var empty: Bool { settled.isEmpty && pending.isEmpty }

  var body: some View {
    let shape = RoundedRectangle(cornerRadius: 24, style: .continuous)
    Group {
      if preparing, empty {
        HStack(spacing: 10) {
          ProgressView().tint(colors.secondary)
          Text(strings.preparing).foregroundStyle(colors.secondary)
        }
        .font(.callout)
        .padding(.horizontal, 20).padding(.vertical, 16)
      } else if empty {
        HoldToTalkLevelBars(level: level, color: colors.text)
          .padding(.horizontal, 26).padding(.vertical, 18)
      } else {
        ScrollView {
          Text("\(Text(settled).foregroundStyle(colors.text))\(Text(pending).foregroundStyle(colors.tertiary))")
            .font(.system(size: textSize))
            .lineSpacing(8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 20).padding(.vertical, 16)
        }
        .defaultScrollAnchor(.bottom)
        .scrollBounceBehavior(.basedOnSize)
        .frame(maxHeight: 260)
        .fixedSize(horizontal: false, vertical: true)
        .overlay(alignment: .bottomTrailing) {
          if closing, !cancelling {
            ProgressView().controlSize(.small).tint(colors.secondary).padding(10)
              .accessibilityHidden(true)
          }
        }
      }
    }
    .modifier(HoldToTalkSurface(shape: shape, colors: colors))
    .opacity(cancelling ? 0.4 : 1)
    .scaleEffect(cancelling ? 0.97 : 1)
    .frame(maxWidth: empty ? nil : .infinity, alignment: .center)
    .animation(.smooth(duration: 0.18), value: empty)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(empty ? (preparing ? strings.preparing : strings.listening) : settled + pending)
    .accessibilityIdentifier("holdToTalk.text")
  }
}

@available(iOS 18.0, *)
private struct HoldToTalkLevelBars: View {
  let level: Float
  let color: Color
  private let weights: [CGFloat] = [0.45, 0.75, 1, 0.75, 0.45]

  var body: some View {
    HStack(spacing: 4) {
      ForEach(weights.indices, id: \.self) { index in
        Capsule()
          .fill(color)
          .frame(width: 4, height: 6 + 18 * weights[index] * CGFloat(max(0.08, min(level, 1))))
      }
    }
    .frame(height: 26)
    .animation(.smooth(duration: 0.12), value: level)
  }
}

@available(iOS 18.0, *)
private struct HoldToTalkZoneButton: View {
  let title: String
  let symbol: String
  let active: Bool
  let tapMode: Bool
  let colors: HoldToTalkColors
  let action: () -> Void
  @ScaledMetric(relativeTo: .body) private var side: CGFloat = 72

  var body: some View {
    let size = min(side, 88)
    let label = VStack(spacing: 10) {
      Image(systemName: symbol)
        .font(.system(size: size * 0.36, weight: .semibold))
        .foregroundStyle(active ? colors.onAccent : colors.text)
        .frame(width: size, height: size)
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
    GeometryReader { proxy in
      let width = proxy.size.width
      Ellipse()
        .fill(colors.raised)
        .overlay(Ellipse().strokeBorder(colors.border, lineWidth: 0.5))
        .shadow(color: colors.shadow, radius: 24, y: -2)
        .frame(width: width * 1.8, height: proxy.size.height * 2.2)
        .position(x: width / 2, y: proxy.size.height * 1.1)
        .opacity(active ? 1 : 0.6)
        .overlay(alignment: .top) {
          Group {
            if tapMode {
              VStack(spacing: 10) {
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
          .padding(.top, tapMode && !held ? 34 : 50)
        }
    }
    .frame(height: 140)
    .ignoresSafeArea(edges: .bottom)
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
