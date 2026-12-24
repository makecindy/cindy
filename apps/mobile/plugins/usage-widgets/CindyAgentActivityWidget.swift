import ActivityKit
import SwiftUI
import WidgetKit

private enum AgentActivityPalette {
  static let running = Color("agent-island-running")
  static let attention = Color("agent-island-pending-count")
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
    attention: bannerInk(0x1D4ED8, dark: standard.attention),
    completed: bannerInk(0x177C3C, dark: standard.completed)
  )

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
  var attentionTint = AgentActivityTints.standard.attention

  var body: some View {
    identity
      .frame(width: size, height: size)
      .overlay(alignment: .bottomTrailing) {
        if state.status == "stale" && showBadge {
          Image(systemName: "clock.fill")
            .font(.system(size: max(10, size * 0.4)))
            .foregroundStyle(.primary)
            .background(.background, in: Circle())
        } else if showBadge || showsCompanion {
          Circle().fill(state.pose == "attention" ? attentionTint : state.tint)
            .frame(width: max(5, size * 0.3), height: max(5, size * 0.3))
            .overlay(Circle().stroke(.black, lineWidth: max(1, size * 0.06)))
        }
      }
      .accessibilityLabel(Text(state.detail))
  }

  @Environment(\.redactionReasons) private var redactionReasons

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

private struct AgentActivityCountSummary {
  let pending: Int
  let unread: Int
  let running: Int

  init(_ state: CindyAgentActivityAttributes.ContentState) {
    pending = min(state.noticeCount, max(0, state.attentionCount))
    unread = state.noticeCount - pending
    running = max(0, state.runningCount)
  }

  var isEmpty: Bool { pending == 0 && unread == 0 && running == 0 }

  var accessibilityLabel: Text {
    var labels: [Text] = []
    if pending > 0 { labels.append(Text("activity.pendingCount \(pending)")) }
    if unread > 0 { labels.append(Text("activity.unreadCount \(unread)")) }
    if running > 0 {
      labels.append(Text("activity.inProgress") + Text(verbatim: " ") + Text(running, format: .number))
    }
    return labels.dropFirst().reduce(labels.first ?? Text(verbatim: "")) {
      $0 + Text(verbatim: ", ") + $1
    }
  }
}

private struct AgentActivityCounts: View {
  let state: CindyAgentActivityAttributes.ContentState
  let size: CGFloat
  var showLabels = false
  var tints = AgentActivityTints.standard
  var compact = false

  var body: some View {
    let summary = AgentActivityCountSummary(state)
    let notices = [(summary.pending, tints.attention), (summary.unread, tints.completed)].filter { $0.0 > 0 }
    let running = summary.running > 0 ? [(summary.running, tints.running)] : []
    Group {
      if showLabels {
        HStack(alignment: .top, spacing: size * 0.25) {
          if !notices.isEmpty {
            labeledCounts(notices, label: "activity.toReview")
          }
          if !notices.isEmpty && !running.isEmpty {
            separator
          }
          if !running.isEmpty {
            labeledCounts(running, label: "activity.inProgress")
          }
        }
      } else if compact {
        let priorityNotice = Array(notices.prefix(1))
        ViewThatFits(in: .horizontal) {
          countRow(notices + running)
          countRow(notices + running, abbreviates: true)
          countRow(priorityNotice + running, abbreviates: true)
          countRow(priorityNotice.isEmpty ? running : priorityNotice, abbreviates: true)
        }
      } else {
        countRow(notices + running)
      }
    }
    .font(.system(size: size, weight: .semibold, design: .rounded)).monospacedDigit()
    .lineLimit(1)
    .fixedSize(horizontal: !compact, vertical: false)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(summary.accessibilityLabel)
    .accessibilityHidden(summary.isEmpty)
  }

  private var separator: some View {
    Text(verbatim: "·").foregroundStyle(.secondary)
  }

  private func labeledCounts(_ entries: [(Int, Color)], label: LocalizedStringKey) -> some View {
    VStack(spacing: 2) {
      countRow(entries)
      Text(label).font(.caption2).foregroundStyle(AgentActivityPalette.islandSecondary)
    }
  }

  private func countRow(_ entries: [(Int, Color)], abbreviates: Bool = false) -> some View {
    HStack(spacing: size == 13 ? 0.5 : size * 0.25) {
      ForEach(entries.indices, id: \.self) { index in
        if index > 0 { separator }
        let count = entries[index].0
        let number = Text(abbreviates ? min(count, 99) : count, format: .number)
        (abbreviates && count > 99 ? number + Text(verbatim: "+") : number)
          .foregroundStyle(entries[index].1)
      }
    }
    .fixedSize(horizontal: true, vertical: false)
  }
}

private struct AgentActivityAttentionBreakdown: View {
  let summary: AgentActivityCountSummary

  private var text: Text {
    let pending = Text("activity.pendingCount \(summary.pending)").foregroundColor(AgentActivityPalette.attention)
    let unread = Text("activity.unreadCount \(summary.unread)").foregroundColor(AgentActivityPalette.completed)
    if summary.pending == 0 { return unread }
    if summary.unread == 0 { return pending }
    return pending + Text(verbatim: " · ").foregroundColor(AgentActivityPalette.islandSecondary) + unread
  }

  var body: some View {
    text.font(.footnote).lineLimit(2).accessibilityHidden(true)
  }
}

private struct AgentActivityBanner: View {
  let context: ActivityViewContext<CindyAgentActivityAttributes>

  var body: some View {
    let state = context.state.displayState(isStale: context.isStale)
    HStack(spacing: 12) {
      AgentActivityMascot(state: state, size: 38, showBadge: true, attentionTint: AgentActivityTints.banner.attention)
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
        AgentActivityAttentionBreakdown(summary: AgentActivityCountSummary(state))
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
            .padding(.trailing, 4)
            .dynamicIsland(verticalPlacement: .belowIfTooWide)
        }
        DynamicIslandExpandedRegion(.bottom) {
          expandedTask(state)
        }
      } compactLeading: {
        AgentActivityMascot(state: state, size: 27)
      } compactTrailing: {
        if state.status == "stale" {
          Image(systemName: "clock").foregroundStyle(.secondary).accessibilityHidden(true)
        } else {
          AgentActivityCounts(state: state, size: 13, compact: true)
            .frame(maxWidth: 90, alignment: .trailing)
        }
      } minimal: {
        let summary = AgentActivityCountSummary(state)
        let detail = Text(state.detail)
        AgentActivityMascot(state: state, size: 27, showBadge: true)
          .accessibilityLabel(summary.isEmpty ? detail : detail + Text(verbatim: ", ") + summary.accessibilityLabel)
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
