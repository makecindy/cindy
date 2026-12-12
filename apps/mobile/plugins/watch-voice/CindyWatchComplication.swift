#if os(watchOS)
import SwiftUI
import WidgetKit

struct CindyWatchComplicationEntry: TimelineEntry {
  let date: Date
  let snapshot: CindyWatchComplicationSnapshot
}

struct CindyWatchComplicationProvider: TimelineProvider {
  func placeholder(in context: Context) -> CindyWatchComplicationEntry {
    CindyWatchComplicationEntry(
      date: Date(),
      snapshot: CindyWatchComplicationSnapshot(
        companionName: "Cindy",
        pendingApprovalCount: 0,
        activeSessionTitle: "Talk to Cindy",
        activeSessionStatus: "idle",
        transportMode: "phone_companion",
        updatedAtMs: 0
      )
    )
  }

  func getSnapshot(in context: Context, completion: @escaping (CindyWatchComplicationEntry) -> Void) {
    completion(CindyWatchComplicationEntry(date: Date(), snapshot: CindyWatchComplicationStore.load()))
  }

  func getTimeline(in context: Context, completion: @escaping (Timeline<CindyWatchComplicationEntry>) -> Void) {
    let entry = CindyWatchComplicationEntry(date: Date(), snapshot: CindyWatchComplicationStore.load())
    let refreshDate = Calendar.current.date(byAdding: .minute, value: 15, to: Date()) ?? Date().addingTimeInterval(900)
    completion(Timeline(entries: [entry], policy: .after(refreshDate)))
  }
}

struct CindyWatchComplicationView: View {
  @Environment(\.widgetFamily) private var family
  let entry: CindyWatchComplicationEntry

  private var deepLinkUrl: URL {
    if entry.snapshot.pendingApprovalCount > 0 {
      return URL(string: "cindywatch://approvals")!
    }
    return URL(string: "cindywatch://talk")!
  }

  var body: some View {
    Group {
      switch family {
      case .accessoryCircular:
        ZStack {
          AccessoryWidgetBackground()
          VStack(spacing: 1) {
            Image(systemName: entry.snapshot.pendingApprovalCount > 0 ? "checkmark.shield.fill" : "waveform")
              .font(.system(size: 16, weight: .semibold))
            if entry.snapshot.pendingApprovalCount > 0 {
              Text("\(entry.snapshot.pendingApprovalCount)")
                .font(.caption2.bold())
            }
          }
        }
      case .accessoryCorner:
        Image(systemName: entry.snapshot.pendingApprovalCount > 0 ? "checkmark.shield.fill" : "waveform")
          .font(.system(size: 18, weight: .semibold))
          .widgetLabel {
            Text(
              entry.snapshot.pendingApprovalCount > 0
                ? "\(entry.snapshot.pendingApprovalCount) Approve"
                : entry.snapshot.companionName
            )
          }
      case .accessoryRectangular:
        VStack(alignment: .leading, spacing: 2) {
          HStack(spacing: 4) {
            Image(systemName: entry.snapshot.pendingApprovalCount > 0 ? "checkmark.shield.fill" : "waveform")
              .font(.caption2.bold())
            Text(entry.snapshot.pendingApprovalCount > 0 ? "Approval Needed" : entry.snapshot.companionName)
              .font(.headline)
              .lineLimit(1)
          }
          Text(rectangularSubtitle)
            .font(.caption2)
            .foregroundStyle(.secondary)
            .lineLimit(2)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
      case .accessoryInline:
        if entry.snapshot.pendingApprovalCount > 0 {
          Label("\(entry.snapshot.companionName) · \(entry.snapshot.pendingApprovalCount) Approval", systemImage: "checkmark.shield.fill")
        } else if entry.snapshot.activeSessionStatus == "running" {
          Label("\(entry.snapshot.companionName) · Running", systemImage: "waveform")
        } else {
          Label("Talk to \(entry.snapshot.companionName)", systemImage: "waveform")
        }
      default:
        Label(entry.snapshot.companionName, systemImage: "waveform")
      }
    }
    .widgetURL(deepLinkUrl)
    .containerBackground(.fill.tertiary, for: .widget)
  }

  private var rectangularSubtitle: String {
    if entry.snapshot.pendingApprovalCount > 0 {
      return "\(entry.snapshot.pendingApprovalCount) pending · Tap to review"
    }
    if let title = entry.snapshot.activeSessionTitle, !title.isEmpty {
      return title
    }
    return "Tap to start voice chat"
  }
}

struct CindyWatchComplication: Widget {
  let kind = "CindyWatchComplication"

  var body: some WidgetConfiguration {
    StaticConfiguration(kind: kind, provider: CindyWatchComplicationProvider()) { entry in
      CindyWatchComplicationView(entry: entry)
    }
    .configurationDisplayName("Cindy")
    .description("One-tap voice chat and pending approval alerts on your watch face.")
    .supportedFamilies([
      .accessoryCircular,
      .accessoryCorner,
      .accessoryRectangular,
      .accessoryInline,
    ])
  }
}

@main
struct CindyWatchWidgetsBundle: WidgetBundle {
  var body: some Widget {
    CindyWatchComplication()
  }
}
#endif
