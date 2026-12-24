import ActivityKit
import SwiftUI
import WidgetKit

private enum AgentActivityPalette {
  static let running = Color("agent-island-running")
  static let attention = Color("agent-island-attention")
  static let completed = Color("agent-island-completed")
  static let islandText = Color.white
  static let islandSecondary = Color.white.opacity(0.62)
}

private struct AgentActivityTints {
  let running: Color
  let attention: Color
  let completed: Color

  static let standard = Self(running: AgentActivityPalette.running, attention: AgentActivityPalette.attention, completed: AgentActivityPalette.completed)
  static let banner = Self(
    running: bannerInk(0x92400E, dark: standard.running),
    attention: bannerInk(0x00685D, dark: standard.attention),
    completed: bannerInk(0x177C3C, dark: standard.completed)
  )
  static let island = Self(running: status(0xEA6B17), attention: status(0x19D2C1), completed: status(0x2AAE5B))

  private static func status(_ value: UInt32) -> Color {
    Color(red: Double((value >> 16) & 0xFF) / 255, green: Double((value >> 8) & 0xFF) / 255, blue: Double(value & 0xFF) / 255)
  }

  private static func bannerInk(_ value: UInt32, dark: Color) -> Color {
    let light = UIColor(red: CGFloat((value >> 16) & 0xFF) / 255, green: CGFloat((value >> 8) & 0xFF) / 255,
                        blue: CGFloat(value & 0xFF) / 255, alpha: 1)
    return Color(UIColor { $0.userInterfaceStyle == .dark ? UIColor(dark) : light })
  }
}

private extension CindyAgentActivityAttributes.ContentState {
  var pose: String {
    switch status {
    case "attention": return "attention"
    case "completed", "error": return "completed"
    case "stale": return "stale"
    default: return "running"
    }
  }
  var tint: Color { tint(in: .standard) }
  func tint(in tints: AgentActivityTints) -> Color {
    switch pose {
    case "attention": return tints.attention
    case "completed": return tints.completed
    case "stale": return .secondary
    default: return tints.running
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
      .flatMap { UIImage(data: $0) }
      .map { Image(uiImage: $0) }
  }
}

private struct AgentActivityMascot: View {
  let state: CindyAgentActivityAttributes.ContentState
  let size: CGFloat
  var showBadge = false
  var pendingDot = false
  var dotInset: CGFloat = 0
  var accessibilityText: Text?

  var body: some View {
    identity
      .frame(width: size, height: size)
      .overlay(alignment: .bottomTrailing) {
        if state.status == "stale" && showBadge {
          Image(systemName: "clock.fill")
            .font(.system(size: max(10, size * 0.4)))
            .foregroundStyle(.primary)
            .background(.background, in: Circle())
        } else if let badgeTint {
          Circle().fill(badgeTint)
            .frame(width: max(5, size * 0.3), height: max(5, size * 0.3))
            .overlay(Circle().stroke(.black, lineWidth: max(1, size * 0.06)))
            .offset(x: -dotInset, y: -dotInset)
        }
      }
      .accessibilityLabel(accessibilityText ?? Text(state.detail))
  }

  @Environment(\.redactionReasons) private var redactionReasons

  private var badgeTint: Color? {
    if pendingDot {
      let pending = state.status != "stale" && (state.attentionCount > 0 || state.status == "attention")
      return pending ? AgentActivityTints.island.attention : nil
    }
    return showBadge || showsCompanion ? state.tint : nil
  }

  private var showsCompanion: Bool {
    state.companion != nil && state.status != "running" && !redactionReasons.contains(.privacy)
  }

  @ViewBuilder private var identity: some View {
    if state.status == "stale" {
      Image("logo-cindy").resizable().scaledToFit()
    } else if let companion = state.companion, showsCompanion {
      CompanionAvatarView(companion: companion, size: size)
    } else {
      Image("agent-island-\(state.pose)")
        .resizable().interpolation(.high).scaledToFit()
    }
  }
}

private struct AgentActivityCounts: View {
  let state: CindyAgentActivityAttributes.ContentState
  let size: CGFloat
  var showLabels = false
  var tints = AgentActivityTints.standard

  var body: some View {
    HStack(alignment: .top, spacing: size * 0.25) {
      if state.noticeCount > 0 {
        VStack(spacing: 2) {
          Text(state.noticeCount, format: .number)
            .foregroundStyle(state.attentionCount > 0 ? tints.attention : tints.completed)
          if showLabels {
            Text("activity.toReview").font(.caption2).foregroundStyle(AgentActivityPalette.islandSecondary)
          }
        }
      }
      if state.noticeCount > 0 && state.runningCount > 0 {
        Text("·").foregroundStyle(.secondary)
      }
      if state.runningCount > 0 {
        VStack(spacing: 2) {
          Text(state.runningCount, format: .number).foregroundStyle(tints.running)
          if showLabels {
            Text("activity.inProgress").font(.caption2).foregroundStyle(AgentActivityPalette.islandSecondary)
          }
        }
      }
    }
    .font(.system(size: size, weight: .semibold, design: .rounded)).monospacedDigit()
  }
}

private struct AgentActivityCompactCounts: View {
  let state: CindyAgentActivityAttributes.ContentState
  var limitedWidth = false
  private let tints = AgentActivityTints.island

  var body: some View {
    Group {
      if limitedWidth && state.noticeCount > 0 && state.runningCount > 0
          && (state.noticeCount > 9 || state.runningCount > 9) {
        VStack(spacing: 0) {
          notice
          running
        }
        .font(.system(size: 12, weight: .semibold, design: .rounded))
      } else {
        HStack(spacing: 13 * 0.25) {
          if state.noticeCount > 0 { notice }
          if state.noticeCount > 0 && state.runningCount > 0 { Text("·").foregroundStyle(.secondary) }
          if state.runningCount > 0 { running }
        }
      }
    }
    .font(.system(size: 13, weight: .semibold, design: .rounded)).monospacedDigit()
    .fixedSize()
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(agentActivityCountLabel(state))
  }

  private var notice: some View {
    number(state.noticeCount).foregroundStyle(state.attentionCount > 0 ? tints.attention : tints.completed)
  }

  private var running: some View { number(state.runningCount).foregroundStyle(tints.running) }

  private func number(_ value: Int) -> Text {
    limitedWidth && value > 99 ? Text(verbatim: "99+") : Text(value, format: .number)
  }
}

#if compiler(>=6.4)
@available(iOS 27.0, *)
private struct AgentActivityLimitedWidth<Content: View>: View {
  @Environment(\.isDynamicIslandLimitedInWidth) private var limitedWidth
  @ViewBuilder let content: (Bool) -> Content

  var body: some View { content(limitedWidth) }
}
#endif

private func agentActivityCountLabel(_ state: CindyAgentActivityAttributes.ContentState) -> Text {
  let pending = min(state.noticeCount, max(0, state.attentionCount))
  var parts: [Text] = []
  if pending > 0 { parts.append(Text("activity.pendingCount \(pending)")) }
  if state.noticeCount > pending { parts.append(Text("activity.unreadCount \(state.noticeCount - pending)")) }
  if state.runningCount > 0 { parts.append(Text("activity.inProgress") + Text(verbatim: " \(state.runningCount)")) }
  return parts.dropFirst().reduce(parts.first ?? Text(verbatim: "")) { $0 + Text(verbatim: ", ") + $1 }
}

private struct AgentActivityAttentionBreakdown: View {
  let state: CindyAgentActivityAttributes.ContentState

  private var pending: Int { min(state.noticeCount, max(0, state.attentionCount)) }
  private var unread: Int { state.noticeCount - pending }

  private var summary: Text {
    let pendingText = Text("activity.pendingCount \(pending)").foregroundColor(AgentActivityPalette.attention)
    let unreadText = Text("activity.unreadCount \(unread)").foregroundColor(AgentActivityPalette.completed)
    if pending == 0 { return unreadText }
    if unread == 0 { return pendingText }
    return pendingText + Text(" · ").foregroundColor(AgentActivityPalette.islandSecondary) + unreadText
  }

  var body: some View {
    summary.font(.footnote).lineLimit(2)
  }
}

private struct AgentActivityBanner: View {
  let context: ActivityViewContext<CindyAgentActivityAttributes>

  var body: some View {
    let state = context.state.displayState(isStale: context.isStale)
    HStack(spacing: 12) {
      AgentActivityMascot(state: state, size: 38, showBadge: true)
      VStack(alignment: .leading, spacing: 4) {
        Text(state.title).font(.headline).lineLimit(1).privacySensitive()
        Text(state.detail)
          .font(.subheadline).foregroundStyle(state.tint(in: .banner)).lineLimit(2)
      }
      Spacer(minLength: 0)
      AgentActivityCounts(state: state, size: 18, tints: .banner)
    }
    .padding(16)
    .activityBackgroundTint(WidgetPalette.background)
    .activitySystemActionForegroundColor(WidgetPalette.ink)
    .foregroundStyle(WidgetPalette.ink)
  }
}

@available(iOS 18.0, *)
struct AgentActivityGlance: View {
  @Environment(\.redactionReasons) private var redactionReasons
  let state: CindyAgentActivityAttributes.ContentState
  let isStale: Bool

  var body: some View {
    HStack(spacing: 6) {
      if redactionReasons.contains(.privacy) {
        Label("Cindy", systemImage: "lock.fill")
      } else if isStale {
        Image(systemName: "clock.badge.exclamation").foregroundStyle(.secondary)
        Text(state.staleDetail).font(.footnote).lineLimit(2)
      } else {
        AgentActivityMascot(state: state, size: 26, showBadge: true)
          .accessibilityHidden(true)
        VStack(alignment: .leading, spacing: 2) {
          Text(state.title).font(.subheadline.weight(.semibold)).lineLimit(1).minimumScaleFactor(0.85).privacySensitive()
          Text(state.detail).font(.footnote).foregroundStyle(state.tint).lineLimit(1)
        }
        Spacer(minLength: 0)
        AgentActivityCounts(state: state, size: 15)
          .minimumScaleFactor(0.8)
          .lineLimit(1)
          .layoutPriority(1)
          .privacySensitive()
      }
    }
    .foregroundStyle(.primary)
    .accessibilityElement(children: .combine)
  }
}

@available(iOS 18.0, *)
private struct AgentActivityFamilyContent: View {
  @Environment(\.activityFamily) private var family
  let context: ActivityViewContext<CindyAgentActivityAttributes>

  var body: some View {
    switch family {
    case .small: AgentActivityGlance(state: context.state, isStale: context.isStale)
    default: AgentActivityBanner(context: context)
    }
  }
}

@MainActor
private enum AgentActivityPresentation {
  private static var homeURL: URL? {
    guard let scheme = Bundle.main.object(forInfoDictionaryKey: "CindyURLScheme") as? String else { return nil }
    return URL(string: "\(scheme):///")
  }

  private static func taskURL(_ context: ActivityViewContext<CindyAgentActivityAttributes>) -> URL? {
    URL(string: context.state.url) ?? homeURL
  }

  private static func expandedTask(_ state: CindyAgentActivityAttributes.ContentState) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      Text(state.title).font(.headline).foregroundStyle(AgentActivityPalette.islandText)
        .lineLimit(1).privacySensitive()
      Text(state.detail)
        .font(.subheadline).foregroundStyle(state.tint).lineLimit(2)
      if state.noticeCount > 0 {
        AgentActivityAttentionBreakdown(state: state)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(.horizontal, 12)
    .padding(.bottom, 8)
    .contentShape(Rectangle())
  }

  static var configuration: some WidgetConfiguration {
    ActivityConfiguration(for: CindyAgentActivityAttributes.self) { context in
      Group {
        if #available(iOS 18.0, *) {
          AgentActivityFamilyContent(context: context)
        } else {
          AgentActivityBanner(context: context)
        }
      }
      .widgetURL(taskURL(context))
    } dynamicIsland: { context in
      let state = context.state.displayState(isStale: context.isStale)
      return DynamicIsland {
        DynamicIslandExpandedRegion(.leading) {
          AgentActivityMascot(state: state, size: 36, showBadge: true)
            .padding(.leading, 4)
        }
        DynamicIslandExpandedRegion(.trailing) {
          AgentActivityCounts(state: state, size: 20, showLabels: true)
            .multilineTextAlignment(.center)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: 160)
            .padding(.trailing, 4)
        }
        DynamicIslandExpandedRegion(.bottom) {
          expandedTask(state)
        }
      } compactLeading: {
        #if compiler(>=6.4)
        if #available(iOS 27.0, *) {
          AgentActivityLimitedWidth { limited in
            AgentActivityMascot(state: state, size: 27, pendingDot: true).padding(.trailing, limited ? 3 : 0)
          }
        } else {
          AgentActivityMascot(state: state, size: 27, pendingDot: true)
        }
        #else
        AgentActivityMascot(state: state, size: 27, pendingDot: true)
        #endif
      } compactTrailing: {
        if state.status == "stale" {
          Image(systemName: "clock").foregroundStyle(.secondary).accessibilityHidden(true)
        } else {
          #if compiler(>=6.4)
          if #available(iOS 27.0, *) {
            AgentActivityLimitedWidth { limited in AgentActivityCompactCounts(state: state, limitedWidth: limited) }
          } else {
            AgentActivityCompactCounts(state: state)
          }
          #else
          AgentActivityCompactCounts(state: state)
          #endif
        }
      } minimal: {
        AgentActivityMascot(state: state, size: 27, showBadge: true, pendingDot: true, dotInset: 3,
                            accessibilityText: state.count > 0 ? Text(state.detail) + Text(verbatim: ", ") + agentActivityCountLabel(state) : nil)
      }
      .keylineTint(state.tint)
    }
  }
}

struct CindyAgentActivityWidget: Widget {
  var body: some WidgetConfiguration {
    AgentActivityPresentation.configuration
  }
}

@available(iOS 18.0, *)
struct CindyAgentActivityGlanceWidget: Widget {
  var body: some WidgetConfiguration {
    AgentActivityPresentation.configuration.supplementalActivityFamilies([.small])
  }
}
