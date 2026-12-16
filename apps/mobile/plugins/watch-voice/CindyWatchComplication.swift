#if os(watchOS)
import SwiftUI
import WidgetKit

struct CindyWatchComplicationEntry: TimelineEntry {
  let date: Date
  let snapshot: CindyWatchComplicationSnapshot

  var relevance: TimelineEntryRelevance? {
    if snapshot.needsYouCount > 0 { return TimelineEntryRelevance(score: 100) }
    return TimelineEntryRelevance(score: snapshot.runningCount > 0 ? 50 : 0)
  }
}

struct CindyWatchComplicationProvider: TimelineProvider {
  func placeholder(in context: Context) -> CindyWatchComplicationEntry {
    CindyWatchComplicationEntry(date: Date(), snapshot: .preview)
  }

  func getSnapshot(in context: Context, completion: @escaping (CindyWatchComplicationEntry) -> Void) {
    completion(CindyWatchComplicationEntry(
      date: Date(),
      snapshot: context.isPreview ? .preview : CindyWatchComplicationStore.load()
    ))
  }

  func getTimeline(in context: Context, completion: @escaping (Timeline<CindyWatchComplicationEntry>) -> Void) {
    let snapshot = CindyWatchComplicationStore.load()
    var entries = [CindyWatchComplicationEntry(date: Date(), snapshot: snapshot)]
    let expiry = Date(timeIntervalSince1970: Double(snapshot.updatedAtMs) / 1_000).addingTimeInterval(3_600)
    if snapshot.runningCount > 0, expiry > Date() {
      entries.append(CindyWatchComplicationEntry(date: expiry, snapshot: snapshot.stale))
    } else if snapshot.runningCount > 0 {
      entries = [CindyWatchComplicationEntry(date: Date(), snapshot: snapshot.stale)]
    }
    completion(Timeline(entries: entries, policy: .never))
  }
}

struct CindyWatchComplicationView: View {
  @Environment(\.widgetFamily) private var family
  let entry: CindyWatchComplicationEntry

  private var needsYou: Int { entry.snapshot.needsYouCount }
  private var running: Int { entry.snapshot.runningCount }
  private var symbol: String {
    needsYou > 0 ? "checkmark.shield.fill" : running > 0 ? "circle.dotted" : "mic.fill"
  }
  private var tint: Color { needsYou > 0 ? .orange : running > 0 ? .blue : .accentColor }
  private var status: Text {
    if needsYou > 0 { return Text("watch.widget.needsYou \(needsYou)") }
    if running > 0 { return Text("watch.widget.running \(running)") }
    return Text("watch.dispatch.title")
  }

  var body: some View {
    content
      .widgetURL(URL(string: needsYou > 0 ? "cindywatch://approvals" : "cindywatch://dispatch"))
      .containerBackground(.clear, for: .widget)
      .accessibilityElement(children: .ignore)
      .accessibilityLabel(Text("Cindy"))
      .accessibilityValue(status)
  }

  @ViewBuilder private var content: some View {
    switch family {
    case .accessoryCorner:
      Image(systemName: symbol).font(.title2.weight(.semibold)).foregroundStyle(tint)
        .widgetAccentable()
        .widgetLabel { status }
    case .accessoryRectangular:
      HStack(spacing: 8) {
        Image(systemName: symbol).font(.title2.weight(.semibold)).foregroundStyle(tint).widgetAccentable()
        VStack(alignment: .leading, spacing: 1) {
          Text("Cindy").font(.headline).widgetAccentable()
          status.font(.body)
          if needsYou > 0 && running > 0 {
            Text("watch.widget.running \(running)").font(.footnote).foregroundStyle(.secondary)
          }
        }
        Spacer(minLength: 0)
      }
    case .accessoryInline:
      Label { status } icon: { Image(systemName: symbol) }
    default:
      ZStack {
        AccessoryWidgetBackground()
        if needsYou + running > 0 {
          VStack(spacing: 0) {
            Image(systemName: symbol).font(.caption.weight(.semibold)).foregroundStyle(tint)
            Text(needsYou > 0 ? needsYou : running, format: .number)
              .font(.title2.weight(.semibold).monospacedDigit()).minimumScaleFactor(0.6)
          }
        } else {
          Image(systemName: symbol).font(.title2.weight(.semibold)).foregroundStyle(tint)
        }
      }
      .widgetAccentable()
    }
  }
}

struct CindyWatchComplication: Widget {
  let kind = "CindyWatchComplication"

  var body: some WidgetConfiguration {
    StaticConfiguration(kind: kind, provider: CindyWatchComplicationProvider()) { entry in
      CindyWatchComplicationView(entry: entry)
    }
    .configurationDisplayName("Cindy")
    .description("watch.widget.description")
    .supportedFamilies([.accessoryCircular, .accessoryCorner, .accessoryRectangular, .accessoryInline])
  }
}

@main
struct CindyWatchWidgetsBundle: WidgetBundle {
  var body: some Widget {
    CindyWatchComplication()
  }
}
#endif
