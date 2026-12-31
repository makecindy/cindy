import SwiftUI
import UIKit

private struct VoiceKeyboardPalette {
  let dark: Bool

  var surface: Color { dark ? Color(red: 0.08, green: 0.08, blue: 0.09) : Color(red: 0.96, green: 0.96, blue: 0.97) }
  var raised: Color { dark ? Color(red: 0.14, green: 0.14, blue: 0.16) : .white }
  var subtlePill: Color { dark ? Color.white.opacity(0.08) : Color.black.opacity(0.06) }
  var text: Color { dark ? Color(red: 0.96, green: 0.96, blue: 0.97) : Color(red: 0.07, green: 0.07, blue: 0.08) }
  var secondary: Color { dark ? Color(red: 0.62, green: 0.62, blue: 0.65) : Color(red: 0.42, green: 0.42, blue: 0.44) }
  var tertiary: Color { dark ? Color(red: 0.42, green: 0.42, blue: 0.45) : Color(red: 0.60, green: 0.60, blue: 0.63) }
  var border: Color { dark ? Color.white.opacity(0.10) : Color.black.opacity(0.08) }
  var accent: Color { dark ? Color(red: 0.96, green: 0.96, blue: 0.97) : Color(red: 0.07, green: 0.07, blue: 0.08) }
  var onAccent: Color { dark ? Color(red: 0.07, green: 0.07, blue: 0.08) : .white }
  var danger: Color { Color(red: 0.86, green: 0.24, blue: 0.22) }
  var shadow: Color { Color.black.opacity(dark ? 0.34 : 0.08) }
}

private enum VoiceKeyboardMetrics {
  static let zoneSide: CGFloat = 56
  static let arcHeight: CGFloat = 76
  static let bubbleMaxHeight: CGFloat = 128
  static let holdTapThresholdSeconds: TimeInterval = 0.32
  static let holdDragThreshold: CGFloat = 14
}

struct VoiceKeyboardView: View {
  @ObservedObject var bridge: VoiceKeyboardBridge
  @Environment(\.colorScheme) private var colorScheme
  @State private var cancelFrame: CGRect = .null
  @State private var secondaryFrame: CGRect = .null
  @State private var pressStartDate: Date?
  @State private var dragStartedRecording = false
  @State private var repeatDeleteTimer: Timer?

  private var palette: VoiceKeyboardPalette {
    VoiceKeyboardPalette(dark: colorScheme == .dark)
  }

  var body: some View {
    ZStack(alignment: .bottom) {
      palette.surface
      if bridge.isExpanded {
        activeRecordingBody
          .transition(.opacity)
      } else {
        idleBody
          .transition(.opacity)
      }
    }
    .animation(.easeOut(duration: 0.14), value: bridge.isExpanded)
    .coordinateSpace(name: "voiceKeyboardRoot")
  }

  private var idleBody: some View {
    VStack(spacing: 0) {
      topToolbar
        .padding(.horizontal, 14)
        .padding(.top, 12)

      Spacer(minLength: 8)

      ZStack {
        statusLine
          .padding(.horizontal, 108)
        HStack(alignment: .center, spacing: 10) {
          if bridge.needsInputModeSwitchKey {
            utilityButton(symbol: "globe", accessibilityLabel: "Next keyboard") {
              bridge.onAdvanceInputMode?()
            }
          }
          Spacer(minLength: 4)
          HStack(spacing: 8) {
            backspaceButton
            utilityButton(symbol: "return", accessibilityLabel: VoiceKeyboardL10n.string("key.return")) {
              bridge.onInsertNewline?()
            }
          }
        }
      }
      .padding(.horizontal, 14)
      .padding(.bottom, 12)

      idleArcControl
    }
  }

  private var topToolbar: some View {
    HStack(spacing: 8) {
      Button(action: { bridge.toggleTranslateLock() }) {
        HStack(spacing: 5) {
          Image(systemName: "translate")
            .font(.system(size: 13, weight: .semibold))
          Text(VoiceKeyboardL10n.string("idle.translateLockOn"))
            .font(.system(size: 13, weight: .semibold))
            .lineLimit(1)
        }
        .foregroundStyle(bridge.translateLock ? palette.onAccent : palette.text)
        .padding(.horizontal, 12)
        .frame(height: 34)
        .background(bridge.translateLock ? palette.accent : palette.subtlePill, in: Capsule())
      }
      .buttonStyle(.plain)

      Button(action: { bridge.cycleTargetLanguage() }) {
        Text(bridge.targetLanguage.shortLabel)
          .font(.system(size: 12, weight: .semibold))
          .monospacedDigit()
          .foregroundStyle(palette.secondary)
          .padding(.horizontal, 10)
          .frame(height: 34)
          .background(palette.subtlePill, in: Capsule())
      }
      .buttonStyle(.plain)

      Spacer(minLength: 4)

      if bridge.canUndo {
        Button(action: { bridge.undoLastInsertion() }) {
          HStack(spacing: 4) {
            Image(systemName: "arrow.uturn.backward")
              .font(.system(size: 12, weight: .semibold))
            Text(VoiceKeyboardL10n.string("idle.undo"))
              .font(.system(size: 12, weight: .semibold))
              .lineLimit(1)
          }
          .foregroundStyle(palette.text)
          .padding(.horizontal, 10)
          .frame(height: 34)
          .background(palette.subtlePill, in: Capsule())
        }
        .buttonStyle(.plain)
      }

      if bridge.hasTextToTranslate {
        Button(action: { bridge.translateExistingInput() }) {
          HStack(spacing: 4) {
            Image(systemName: "sparkles")
              .font(.system(size: 12, weight: .semibold))
            Text(VoiceKeyboardL10n.string("idle.translateInput"))
              .font(.system(size: 12, weight: .semibold))
              .lineLimit(1)
          }
          .foregroundStyle(palette.text)
          .padding(.horizontal, 10)
          .frame(height: 34)
          .background(palette.subtlePill, in: Capsule())
        }
        .buttonStyle(.plain)
      }
    }
  }

  private var statusLine: some View {
    Group {
      if let notice = bridge.transientNotice, !notice.isEmpty {
        Text(notice)
          .font(.system(size: 13, weight: .medium))
          .foregroundStyle(palette.danger)
          .lineLimit(2)
          .multilineTextAlignment(.center)
      } else if !bridge.hasFullAccess {
        Text(VoiceKeyboardL10n.string("idle.openAccess"))
          .font(.system(size: 13, weight: .medium))
          .foregroundStyle(palette.secondary)
          .lineLimit(1)
      } else if !bridge.isHostArmed {
        Button(action: { bridge.requestHostArm() }) {
          HStack(spacing: 6) {
            Circle()
              .fill(palette.secondary)
              .frame(width: 6, height: 6)
            Text(VoiceKeyboardL10n.string("idle.armChannel"))
              .font(.system(size: 13, weight: .semibold))
              .foregroundStyle(palette.text)
          }
          .padding(.horizontal, 14)
          .frame(height: 34)
          .background(palette.raised, in: Capsule())
          .overlay(Capsule().strokeBorder(palette.border, lineWidth: 0.5))
        }
        .buttonStyle(.plain)
      } else {
        HStack(spacing: 6) {
          Circle()
            .fill(palette.secondary)
            .frame(width: 6, height: 6)
          Text(VoiceKeyboardL10n.string("idle.ready"))
            .font(.system(size: 13, weight: .medium))
            .foregroundStyle(palette.secondary)
        }
      }
    }
    .frame(minHeight: 34)
  }

  private var idleArcControl: some View {
    VStack(spacing: 6) {
      Image(systemName: bridge.isHostArmed ? "mic.fill" : "waveform")
        .font(.system(size: 20, weight: .semibold))
        .foregroundStyle(palette.text)
      Text(bridge.isHostArmed
        ? VoiceKeyboardL10n.string("idle.holdOrTap")
        : VoiceKeyboardL10n.string("idle.armChannel"))
        .font(.system(size: 12, weight: .medium))
        .foregroundStyle(palette.secondary)
        .lineLimit(1)
    }
    .frame(maxWidth: .infinity)
    .frame(height: VoiceKeyboardMetrics.arcHeight)
    .background(alignment: .top) {
      arcShape(active: true)
    }
    .contentShape(Rectangle())
    .gesture(holdOrTapGesture)
  }

  private var holdOrTapGesture: some Gesture {
    DragGesture(minimumDistance: 0, coordinateSpace: .named("voiceKeyboardRoot"))
      .onChanged { value in
        if pressStartDate == nil {
          pressStartDate = Date()
          if !bridge.hasFullAccess {
            return
          }
          if !bridge.isHostArmed {
            return
          }
          dragStartedRecording = true
          bridge.beginVoiceCapture(tapMode: false)
        }
        guard dragStartedRecording, bridge.isRecording, !bridge.tapMode else { return }
        let zone = VoiceKeyboardZone.at(value.location, cancel: cancelFrame, secondary: secondaryFrame)
        bridge.updateHoldZone(zone)
      }
      .onEnded { value in
        let elapsed = pressStartDate.map { Date().timeIntervalSince($0) } ?? 0
        let distance = hypot(value.translation.width, value.translation.height)
        let startedHere = dragStartedRecording
        pressStartDate = nil
        dragStartedRecording = false
        if !bridge.hasFullAccess {
          bridge.beginVoiceCapture(tapMode: false)
          return
        }
        if !startedHere {
          bridge.requestHostArm()
          return
        }
        if elapsed < VoiceKeyboardMetrics.holdTapThresholdSeconds && distance < VoiceKeyboardMetrics.holdDragThreshold {
          bridge.enterTapMode()
        } else {
          let zone = VoiceKeyboardZone.at(value.location, cancel: cancelFrame, secondary: secondaryFrame)
          bridge.finishVoiceCapture(zone: zone)
        }
      }
  }

  private var activeRecordingBody: some View {
    VStack(spacing: 0) {
      if !bridge.displaySettled.isEmpty || !bridge.displayPending.isEmpty || bridge.isProcessing {
        transcriptBubble
          .padding(.horizontal, 14)
          .padding(.top, 12)
          .padding(.bottom, 10)
      }

      Spacer(minLength: 6)

      HStack(alignment: .top, spacing: 8) {
        zoneCircleButton(
          title: VoiceKeyboardL10n.string("zone.cancel"),
          symbol: "xmark",
          active: bridge.activeZone == .cancel,
          interactive: bridge.tapMode && !bridge.isProcessing
        ) {
          bridge.cancelVoiceCapture()
        }
        .background(frameReader { cancelFrame = $0 })

        VStack(spacing: 4) {
          Text(activeHint)
            .font(.system(size: 14, weight: .medium))
            .monospacedDigit()
            .foregroundStyle(bridge.activeZone == .primary ? palette.secondary : palette.text)
            .multilineTextAlignment(.center)
            .lineLimit(2)
          if bridge.isProcessing {
            ProgressView()
              .controlSize(.small)
              .tint(palette.secondary)
          }
        }
        .frame(maxWidth: .infinity, minHeight: VoiceKeyboardMetrics.zoneSide)

        zoneCircleButton(
          title: bridge.secondaryDeliveryMode == .translate
            ? VoiceKeyboardL10n.string("zone.translate")
            : VoiceKeyboardL10n.string("zone.original"),
          symbol: bridge.secondaryDeliveryMode == .translate ? "translate" : "text.quote",
          active: bridge.activeZone == .secondary,
          interactive: bridge.tapMode && !bridge.isProcessing
        ) {
          bridge.finishVoiceCapture(zone: .secondary)
        }
        .background(frameReader { secondaryFrame = $0 })
      }
      .padding(.horizontal, 24)
      .padding(.bottom, 10)

      activeArc
    }
  }

  private var activeHint: String {
    if bridge.isProcessing {
      return bridge.hostState.phase == .translating
        ? VoiceKeyboardL10n.string("status.translating")
        : VoiceKeyboardL10n.string("status.refining")
    }
    if bridge.tapMode {
      return bridge.primaryDeliveryMode == .translate
        ? VoiceKeyboardL10n.string("hint.tapTranslate")
        : VoiceKeyboardL10n.string("hint.tapInsert")
    }
    switch bridge.activeZone {
    case .cancel:
      return VoiceKeyboardL10n.string("hint.releaseCancel")
    case .secondary:
      return bridge.secondaryDeliveryMode == .translate
        ? VoiceKeyboardL10n.string("hint.releaseTranslate")
        : VoiceKeyboardL10n.string("hint.releaseOriginal")
    case .primary:
      let remaining = max(0, 60 - Int(bridge.elapsedSeconds.rounded(.down)))
      if remaining <= 10 && remaining > 0 {
        return VoiceKeyboardL10n.format("hint.secondsLeft", remaining)
      }
      return bridge.primaryDeliveryMode == .translate
        ? VoiceKeyboardL10n.string("hint.releaseTranslate")
        : VoiceKeyboardL10n.string("hint.releaseInsert")
    }
  }

  private var transcriptBubble: some View {
    let shape = RoundedRectangle(cornerRadius: 18, style: .continuous)
    let cancelling = bridge.activeZone == .cancel
    let content = Group {
      if bridge.displaySettled.isEmpty && bridge.displayPending.isEmpty {
        Text(bridge.isProcessing
          ? (bridge.hostState.phase == .translating
            ? VoiceKeyboardL10n.string("status.translating")
            : VoiceKeyboardL10n.string("status.refining"))
          : VoiceKeyboardL10n.string("status.listening"))
          .foregroundStyle(palette.tertiary)
      } else {
        Text("\(Text(bridge.displaySettled).foregroundStyle(palette.text))\(Text(bridge.displayPending).foregroundStyle(palette.tertiary))")
      }
    }
    .font(.system(size: 16))
    .lineSpacing(6)
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(.horizontal, 16)
    .padding(.vertical, 12)

    return ViewThatFits(in: .vertical) {
      content
      ScrollView(.vertical, showsIndicators: false) {
        content
      }
      .defaultScrollAnchor(.bottom)
      .frame(height: VoiceKeyboardMetrics.bubbleMaxHeight)
    }
    .frame(maxWidth: .infinity, minHeight: 54, maxHeight: VoiceKeyboardMetrics.bubbleMaxHeight, alignment: .topLeading)
    .background(palette.raised, in: shape)
    .overlay(shape.strokeBorder(palette.border, lineWidth: 0.5))
    .shadow(color: palette.shadow, radius: 12, y: 4)
    .opacity(cancelling ? 0.4 : 1)
    .scaleEffect(cancelling ? 0.97 : 1)
    .animation(.easeOut(duration: 0.12), value: cancelling)
  }

  private var activeArc: some View {
    Group {
      if bridge.tapMode && !bridge.isProcessing {
        VStack(spacing: 6) {
          VoiceKeyboardWaveform(level: bridge.displayLevel, color: palette.text)
          HStack(spacing: 5) {
            Image(systemName: bridge.primaryDeliveryMode == .translate ? "translate" : "arrow.up")
              .font(.system(size: 15, weight: .semibold))
            Text(bridge.primaryDeliveryMode == .translate
              ? VoiceKeyboardL10n.string("zone.translate")
              : VoiceKeyboardL10n.string("zone.insert"))
              .font(.system(size: 14, weight: .semibold))
          }
          .foregroundStyle(palette.text)
        }
      } else {
        VoiceKeyboardWaveform(
          level: bridge.displayLevel,
          color: bridge.activeZone == .primary ? palette.text : palette.tertiary
        )
      }
    }
    .frame(maxWidth: .infinity)
    .frame(height: VoiceKeyboardMetrics.arcHeight)
    .background(alignment: .top) {
      arcShape(active: bridge.activeZone == .primary)
    }
    .contentShape(Rectangle())
    .onTapGesture {
      if bridge.tapMode && !bridge.isProcessing {
        bridge.finishVoiceCapture(zone: .primary)
      }
    }
  }

  private func arcShape(active: Bool) -> some View {
    GeometryReader { proxy in
      let width = proxy.size.width
      let height = proxy.size.height
      Ellipse()
        .fill(palette.raised)
        .overlay(Ellipse().strokeBorder(palette.border, lineWidth: 0.5))
        .shadow(color: palette.shadow, radius: 18, y: -2)
        .frame(width: width * 1.8, height: height * 2.2)
        .position(x: width / 2, y: height * 1.1)
        .opacity(active ? 1 : 0.6)
    }
  }

  private func zoneCircleButton(
    title: String,
    symbol: String,
    active: Bool,
    interactive: Bool,
    action: @escaping () -> Void
  ) -> some View {
    let side = VoiceKeyboardMetrics.zoneSide
    let content = VStack(spacing: 5) {
      Image(systemName: symbol)
        .font(.system(size: 20, weight: .semibold))
        .foregroundStyle(active ? palette.onAccent : palette.text)
        .frame(width: side, height: side)
        .background(active ? palette.accent : palette.raised, in: Circle())
        .overlay(Circle().strokeBorder(palette.border, lineWidth: active ? 0 : 0.5))
        .shadow(color: palette.shadow, radius: 12, y: 4)
        .scaleEffect(active ? 1.1 : 1)
      Text(title)
        .font(.system(size: 12, weight: .medium))
        .foregroundStyle(active ? palette.text : palette.secondary)
        .lineLimit(1)
    }
    .animation(.easeOut(duration: 0.12), value: active)

    return Group {
      if interactive {
        Button(action: action) { content }.buttonStyle(.plain)
      } else {
        content
      }
    }
  }

  private func utilityButton(symbol: String, accessibilityLabel: String, action: @escaping () -> Void) -> some View {
    Button(action: {
      UIImpactFeedbackGenerator(style: .light).impactOccurred()
      action()
    }) {
      Image(systemName: symbol)
        .font(.system(size: 16, weight: .medium))
        .foregroundStyle(palette.secondary)
        .frame(width: 44, height: 44)
        .background(palette.subtlePill, in: Circle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel(accessibilityLabel)
  }

  private var backspaceButton: some View {
    Image(systemName: "delete.left")
      .font(.system(size: 16, weight: .medium))
      .foregroundStyle(palette.secondary)
      .frame(width: 44, height: 44)
      .background(palette.subtlePill, in: Circle())
      .contentShape(Circle())
      .gesture(
        DragGesture(minimumDistance: 0)
          .onChanged { _ in
            guard repeatDeleteTimer == nil else { return }
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            bridge.onDeleteBackward?()
            repeatDeleteTimer = Timer.scheduledTimer(withTimeInterval: 0.12, repeats: true) { _ in
              Task { @MainActor in
                bridge.onDeleteBackward?()
              }
            }
          }
          .onEnded { _ in
            repeatDeleteTimer?.invalidate()
            repeatDeleteTimer = nil
          }
      )
      .accessibilityLabel("Delete")
  }

  private func frameReader(_ onChange: @escaping (CGRect) -> Void) -> some View {
    GeometryReader { proxy in
      Color.clear
        .onAppear { onChange(proxy.frame(in: .named("voiceKeyboardRoot"))) }
        .onChange(of: proxy.frame(in: .named("voiceKeyboardRoot"))) { _, rect in
          onChange(rect)
        }
    }
  }
}

private struct VoiceKeyboardWaveform: View {
  let level: Float
  let color: Color
  static let count = 25
  @State private var samples: [Float]
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  init(level: Float, color: Color) {
    self.level = level
    self.color = color
    let clamped = max(0.08, min(level, 1))
    let seeded = (0..<Self.count).map { index -> Float in
      guard level > 0.08 else { return 0.08 }
      let phase = Double(index) / Double(Self.count - 1)
      let envelope = sin(phase * .pi)
      let ripple = 0.65 + 0.35 * sin(phase * .pi * 5.0)
      return max(0.08, min(1, Float(envelope * ripple) * clamped))
    }
    _samples = State(initialValue: seeded)
  }

  var body: some View {
    HStack(spacing: 3) {
      ForEach(samples.indices, id: \.self) { index in
        let value = reduceMotion ? level : samples[index]
        Capsule()
          .fill(color.opacity(0.35 + 0.65 * Double(index) / Double(Self.count - 1)))
          .frame(width: 3, height: 4 + 24 * CGFloat(max(0.08, min(value, 1))))
      }
    }
    .frame(height: 28)
    .animation(.easeOut(duration: 0.1), value: samples)
    .onChange(of: level) { _, next in
      guard !reduceMotion else { return }
      samples.removeFirst()
      samples.append(next)
    }
    .accessibilityHidden(true)
  }
}
