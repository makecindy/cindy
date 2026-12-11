import ActivityKit
import AppKit
import SwiftUI
import WidgetKit

@main
struct CindyAgentActivityBundle: WidgetBundle {
  var body: some Widget {
    CindyAgentActivityWidget()
  }
}

private enum Palette {
  static let running = Color(red: 1.0, green: 0.4, blue: 0.0)
  static let attention = Color(red: 0.0, green: 0.851, blue: 0.773)
  static let completed = Color(red: 0.133, green: 0.773, blue: 0.369)
  static let islandText = Color.white
  static let islandSecondary = Color.white.opacity(0.62)
  static let separator = Color.white.opacity(0.42)
}

private extension CindyAgentActivityAttributes.ContentState {
  var destinationURL: URL? { taskUrl.flatMap { URL(string: $0) } }
  var needsUser: Bool { status == "attention" && attentionCount > 0 }
  var isCompleted: Bool { status == "completed" }
  var tint: Color {
    if needsUser { return Palette.attention }
    if isCompleted { return Palette.completed }
    return Palette.running
  }
}

private struct MascotView: View {
  let skin: String
  let status: String
  let size: CGFloat
  var dot: Color? = nil

  var body: some View {
    Image(NSImage(named: "\(skin)-\(status)") != nil ? "\(skin)-\(status)" : "cindy-\(status)")
      .resizable()
      .interpolation(.high)
      .scaledToFit()
      .frame(width: size, height: size)
      .overlay(alignment: .bottomTrailing) {
        if let dot {
          Circle()
            .fill(dot)
            .frame(width: max(5, size * 0.3), height: max(5, size * 0.3))
            .overlay(Circle().stroke(Color.black, lineWidth: max(1, size * 0.06)))
            .offset(x: size * 0.06, y: size * 0.06)
        }
      }
  }
}

private func companionHueColor(_ hue: String) -> Color {
  let rgb: (Double, Double, Double)
  switch hue {
  case "red": rgb = (0x4a, 0x2e, 0x2a)
  case "orange": rgb = (0x4a, 0x35, 0x27)
  case "amber": rgb = (0x47, 0x3a, 0x22)
  case "green": rgb = (0x26, 0x40, 0x2a)
  case "teal": rgb = (0x21, 0x40, 0x3e)
  case "blue": rgb = (0x26, 0x34, 0x49)
  case "pink": rgb = (0x45, 0x2b, 0x39)
  case "graphite": rgb = (0x3c, 0x3c, 0x3a)
  default: rgb = (0x32, 0x2b, 0x48)
  }
  return Color(red: rgb.0 / 255, green: rgb.1 / 255, blue: rgb.2 / 255)
}

private struct CompanionAvatarView: View {
  let companion: CindyAgentActivityAttributes.Companion
  let size: CGFloat

  var body: some View {
    ZStack {
      Circle().fill(companionHueColor(companion.hue))
      if let artwork {
        artwork.resizable().interpolation(.high).aspectRatio(contentMode: .fill)
      } else if companion.glyphIsInitial {
        Text(companion.glyph)
          .font(.system(size: size * 0.5, weight: .medium))
          .foregroundStyle(Color.white.opacity(0.92))
      } else {
        Text(companion.glyph).font(.system(size: size * 0.58))
      }
    }
    .frame(width: size, height: size)
    .clipShape(Circle())
  }

  private var artwork: Image? {
    companion.imageJpeg
      .flatMap { Data(base64Encoded: $0) }
      .flatMap { NSImage(data: $0) }
      .map { Image(nsImage: $0) }
  }
}

private struct Identity: View {
  let state: CindyAgentActivityAttributes.ContentState
  let size: CGFloat
  var dot: Color? = nil

  var body: some View {
    if let companion = state.companion, state.status != "running" {
      CompanionAvatarView(companion: companion, size: size)
        .overlay(alignment: .bottomTrailing) {
          if let dot {
            Circle()
              .fill(dot)
              .frame(width: max(5, size * 0.3), height: max(5, size * 0.3))
              .overlay(Circle().stroke(Color.black, lineWidth: max(1, size * 0.06)))
              .offset(x: size * 0.06, y: size * 0.06)
          }
        }
    } else {
      MascotView(skin: state.mascot, status: state.status, size: size, dot: dot)
    }
  }
}

private struct CountRuns: View {
  let state: CindyAgentActivityAttributes.ContentState
  let size: CGFloat
  var separator: Color = Palette.separator

  var body: some View {
    HStack(spacing: size * 0.25) {
      if state.badgeAttentionCount > 0 {
        Text("\(state.badgeAttentionCount)")
          .foregroundStyle(state.attentionCount > 0 ? Palette.attention : Palette.completed)
      }
      if state.badgeAttentionCount > 0 && state.runningCount > 0 {
        Text("·").foregroundStyle(separator)
      }
      if state.runningCount > 0 {
        Text("\(state.runningCount)").foregroundStyle(Palette.running)
      }
      if state.badgeAttentionCount == 0 && state.runningCount == 0 {
        Image(systemName: "checkmark").foregroundStyle(Palette.completed)
      }
    }
    .font(.system(size: size, weight: .semibold, design: .rounded))
    .monospacedDigit()
  }
}

private struct ExpandedCounts: View {
  let state: CindyAgentActivityAttributes.ContentState
  let size: CGFloat
  var secondary: Color = Palette.islandSecondary

  var body: some View {
    if let labels = state.countLabels,
       state.badgeAttentionCount > 0 || state.runningCount > 0 {
      HStack(alignment: .top, spacing: 8) {
        if state.badgeAttentionCount > 0 {
          item(state.badgeAttentionCount, label: labels.attention,
            tint: state.attentionCount > 0 ? Palette.attention : Palette.completed)
        }
        if state.badgeAttentionCount > 0 && state.runningCount > 0 {
          Text("·").font(.system(size: size)).foregroundStyle(secondary)
        }
        if state.runningCount > 0 {
          item(state.runningCount, label: labels.inProgress, tint: Palette.running)
        }
      }
    } else {
      CountRuns(state: state, size: size, separator: secondary)
    }
  }

  private func item(_ value: Int, label: String, tint: Color) -> some View {
    VStack(spacing: 2) {
      Text("\(value)").font(.system(size: size, weight: .semibold, design: .rounded))
        .monospacedDigit().foregroundStyle(tint)
      Text(label).font(.system(size: 10)).foregroundStyle(secondary)
        .multilineTextAlignment(.center)
    }
  }
}

private struct AttentionBreakdown: View {
  let state: CindyAgentActivityAttributes.ContentState
  var secondary: Color = Palette.islandSecondary

  var body: some View {
    if let labels = state.countLabels, state.badgeAttentionCount > 0 {
      let pending = min(state.badgeAttentionCount, max(0, state.attentionCount))
      let unread = state.badgeAttentionCount - pending
      let parts = [
        pending > 0 ? "\(labels.pending) \(pending)" : nil,
        unread > 0 ? "\(labels.unread) \(unread)" : nil,
      ].compactMap { $0 }
      Text(parts.joined(separator: " · "))
        .font(.system(size: 11)).foregroundStyle(secondary)
        .lineLimit(1)
        .truncationMode(.tail)
    }
  }
}

private struct CompactStatus: View {
  let state: CindyAgentActivityAttributes.ContentState

  var body: some View {
    HStack(spacing: 5) {
      Circle().fill(state.tint).frame(width: 6, height: 6)
      CountRuns(state: state, size: 13)
    }
  }
}

private struct StatusLine: View {
  let state: CindyAgentActivityAttributes.ContentState
  let secondary: Color

  var body: some View {
    HStack(spacing: 5) {
      Text(state.detail).foregroundStyle(state.tint)
      if state.countLabels == nil && !state.summary.isEmpty {
        Text("·").foregroundStyle(secondary)
        Text(state.summary).foregroundStyle(secondary)
      }
    }
    .font(.system(size: 12, weight: .medium))
    .lineLimit(1)
  }
}

private struct ExpandedStatusLine: View {
  let state: CindyAgentActivityAttributes.ContentState
  let secondary: Color

  var body: some View {
    if state.countLabels != nil && state.badgeAttentionCount > 0 {
      HStack(spacing: 5) {
        if state.status != "attention" {
          Text(state.detail).foregroundStyle(state.tint)
          Text("·").foregroundStyle(secondary)
        }
        AttentionBreakdown(state: state, secondary: secondary)
      }
      .font(.system(size: 11))
      .lineLimit(1)
    } else {
      StatusLine(state: state, secondary: secondary)
    }
  }
}

private struct ActivityBanner: View {
  let state: CindyAgentActivityAttributes.ContentState
  let appName: String

  var body: some View {
    HStack(spacing: 12) {
      Identity(state: state, size: 38, dot: state.tint)
      VStack(alignment: .leading, spacing: 3) {
        Text(state.title.isEmpty ? appName : state.title)
          .font(.system(size: 14, weight: .semibold))
          .foregroundStyle(.primary)
          .lineLimit(1)
        ExpandedStatusLine(state: state, secondary: .secondary)
      }
      Spacer(minLength: 8)
      ExpandedCounts(state: state, size: 18, secondary: .secondary)
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 12)
  }
}

struct CindyAgentActivityWidget: Widget {
  var body: some WidgetConfiguration {
    ActivityConfiguration(for: CindyAgentActivityAttributes.self) { context in
      ActivityBanner(state: context.state, appName: context.attributes.appName)
        .widgetURL(context.state.destinationURL)
    } dynamicIsland: { context in
      DynamicIsland {
        DynamicIslandExpandedRegion(.leading) {
          let state = context.state
          HStack(spacing: 7) {
            Identity(state: state, size: 36, dot: state.tint)
            VStack(alignment: .leading, spacing: 2) {
              Text(state.detail)
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(state.tint)
              AttentionBreakdown(state: state)
              if state.countLabels == nil && !state.summary.isEmpty {
                Text(state.summary)
                  .font(.system(size: 11))
                  .foregroundStyle(Palette.islandSecondary)
              }
            }
            .lineLimit(1)
          }
          .padding(.leading, 4)
          .dynamicIsland(verticalPlacement: .belowIfTooWide)
        }
        DynamicIslandExpandedRegion(.trailing, priority: 1) {
          ExpandedCounts(state: context.state, size: 20)
            .lineLimit(1)
            .fixedSize(horizontal: true, vertical: false)
            .padding(.trailing, 4)
            .dynamicIsland(verticalPlacement: .belowIfTooWide)
        }
        DynamicIslandExpandedRegion(.bottom) {
          Text(context.state.title.isEmpty ? context.attributes.appName : context.state.title)
            .font(.system(size: 15, weight: .semibold))
            .foregroundStyle(Palette.islandText)
            .lineLimit(1)
            .multilineTextAlignment(.center)
            .frame(maxWidth: .infinity)
            .padding(.horizontal, 12)
        }
      } compactLeading: {
        Identity(state: context.state, size: 20)
      } compactTrailing: {
        CompactStatus(state: context.state)
      } minimal: {
        Identity(state: context.state, size: 20, dot: context.state.tint)
      }
      .widgetURL(context.state.destinationURL)
      .keylineTint(context.state.tint)
    }
  }
}
