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

struct CindyWatchMark: Shape {
  private static let canvas: CGFloat = 24
  private static let outline = """
    M 18.163,3.549 C 18.561,3.879 18.876,4.238 19.198,4.64 C 19.268,4.71 19.339,4.78 19.411,4.852 C 19.492,4.934 \
    19.574,5.015 19.658,5.099 C 19.707,5.148 19.756,5.196 19.807,5.246 C 20.975,6.474 21.548,8.384 21.521,10.044 \
    C 21.495,10.615 21.368,11.261 20.977,11.697 C 20.936,11.732 20.894,11.768 20.852,11.805 C 20.852,11.562 \
    20.852,11.32 20.852,11.07 C 20.633,11.931 20.637,12.526 20.946,13.369 C 21.317,14.501 21.213,15.792 \
    20.72,16.867 C 20.364,17.549 20.364,17.549 20.025,17.775 C 20.039,17.703 20.054,17.631 20.068,17.557 C \
    20.077,17.511 20.077,17.511 20.123,17.275 C 20.141,17.183 20.159,17.09 20.178,16.994 C 20.188,16.919 \
    20.198,16.843 20.209,16.764 C 20.178,16.734 20.148,16.704 20.117,16.673 C 20.107,16.753 20.098,16.833 \
    20.088,16.915 C 19.896,17.855 19.189,18.653 18.463,19.244 C 17.965,19.568 17.495,19.757 16.902,19.796 C \
    17.054,19.644 17.205,19.492 17.361,19.336 C 17.086,19.336 17.086,19.336 16.81,19.428 C 16.621,19.435 \
    16.431,19.436 16.242,19.434 C 16.142,19.433 16.042,19.432 15.939,19.431 C 15.863,19.43 15.787,19.429 \
    15.708,19.428 C 15.799,19.368 15.89,19.307 15.983,19.244 C 15.898,19.247 15.813,19.249 15.725,19.251 C \
    15.611,19.253 15.498,19.254 15.381,19.256 C 15.269,19.258 15.157,19.26 15.042,19.262 C 14.677,19.243 \
    14.4,19.174 14.055,19.061 C 14.149,18.786 14.248,18.513 14.347,18.24 C 14.374,18.162 14.401,18.084 \
    14.429,18.003 C 14.638,17.438 14.638,17.438 14.908,17.298 C 15.231,17.321 15.513,17.399 15.823,17.494 C \
    16.353,17.646 16.809,17.746 17.361,17.683 C 17.713,17.485 17.801,17.281 17.918,16.902 C 18.096,16.333 \
    18.096,16.333 18.372,16.122 C 18.432,16.122 18.493,16.122 18.555,16.122 C 18.55,16.051 18.544,15.981 \
    18.538,15.909 C 18.555,15.662 18.555,15.662 18.693,15.533 C 18.87,15.345 18.853,15.256 18.848,15.002 C \
    18.875,14.596 19.004,14.442 19.302,14.17 C 19.37,14.114 19.439,14.059 19.509,14.002 C 19.658,13.825 \
    19.658,13.825 19.651,13.601 C 19.559,13.348 19.446,13.159 19.29,12.941 C 18.966,12.484 18.91,12.168 \
    18.897,11.606 C 18.895,11.541 18.894,11.477 18.892,11.41 C 18.886,11.203 18.882,10.996 18.877,10.788 C \
    18.858,9.96 18.837,9.138 18.739,8.314 C 18.678,8.314 18.618,8.314 18.555,8.314 C 18.538,8.426 18.521,8.538 \
    18.504,8.653 C 18.133,10.262 16.849,11.349 15.68,12.413 C 14.855,13.168 14.222,13.835 14.115,14.994 C \
    14.099,15.675 14.158,16.228 14.422,16.856 C 14.109,16.759 13.87,16.672 13.595,16.489 C 13.563,16.603 \
    13.531,16.716 13.498,16.833 C 13.279,17.493 12.925,18.134 12.467,18.657 C 12.309,18.877 12.309,18.877 \
    12.315,19.07 C 12.413,19.269 12.522,19.396 12.677,19.554 C 12.985,19.893 13.235,20.25 13.481,20.634 C \
    13.515,20.688 13.55,20.741 13.585,20.797 C 14.146,21.686 14.146,21.686 14.146,22 C 13.75,21.874 \
    13.374,21.722 12.993,21.558 C 11.378,20.9 9.722,20.714 7.992,20.622 C 8.028,20.575 8.064,20.528 8.101,20.479 \
    C 8.37,20.121 8.637,19.761 8.894,19.394 C 8.947,19.317 9.001,19.241 9.056,19.162 C 9.187,18.969 9.187,18.969 \
    9.278,18.785 C 9.245,18.78 9.245,18.78 9.077,18.756 C 8.797,18.688 8.6,18.576 8.36,18.418 C 8.36,18.478 \
    8.36,18.539 8.36,18.602 C 7.479,18.463 6.695,17.922 6.155,17.224 C 5.981,16.926 5.832,16.623 5.696,16.305 C \
    5.74,16.453 5.784,16.6 5.828,16.747 C 5.853,16.829 5.877,16.911 5.903,16.996 C 5.954,17.164 6.008,17.332 \
    6.064,17.499 C 5.299,17.281 4.772,16.857 4.318,16.213 C 3.714,15.033 3.82,13.901 4.043,12.631 C 3.577,13.432 \
    3.387,14.102 3.308,15.019 C 2.824,14.591 2.572,13.903 2.481,13.274 C 2.397,11.547 3.913,10.126 4.944,8.882 C \
    5.479,8.227 5.879,7.592 6.224,6.822 C 6.567,6.064 6.997,5.455 7.533,4.824 C 7.593,4.75 7.652,4.675 \
    7.713,4.599 C 10.235,1.556 15.063,1.158 18.163,3.549 Z M 11.024,12.539 L 13.412,14.009 L 13.412,14.56 L \
    11.024,16.03 L 11.024,15.203 L 12.585,14.284 L 11.024,13.366 L 11.024,12.539 Z
    """

  private static let glyph: Path = {
    var path = Path()
    var command: Substring = ""
    var values: [CGFloat] = []
    func point(_ index: Int) -> CGPoint { CGPoint(x: values[index], y: values[index + 1]) }
    for token in outline.split(whereSeparator: { $0 == " " || $0 == "," || $0.isNewline }) {
      guard let value = Double(token) else {
        command = token
        if command == "Z" { path.closeSubpath() }
        continue
      }
      values.append(value)
      switch (command, values.count) {
      case ("M", 2): path.move(to: point(0))
      case ("L", 2): path.addLine(to: point(0))
      case ("C", 6): path.addCurve(to: point(4), control1: point(0), control2: point(2))
      default: continue
      }
      values.removeAll(keepingCapacity: true)
    }
    return path
  }()

  func path(in rect: CGRect) -> Path {
    let scale = min(rect.width, rect.height) / Self.canvas
    let inset = CGAffineTransform(
      translationX: rect.midX - Self.canvas * scale / 2,
      y: rect.midY - Self.canvas * scale / 2
    )
    return Self.glyph.applying(inset.scaledBy(x: scale, y: scale))
  }
}

struct CindyWatchComplicationView: View {
  @Environment(\.widgetFamily) private var family
  @Environment(\.widgetRenderingMode) private var renderingMode
  let entry: CindyWatchComplicationEntry

  private let brand = Color(red: 223 / 255, green: 12 / 255, blue: 39 / 255)
  private var needsYou: Int { entry.snapshot.needsYouCount }
  private var running: Int { entry.snapshot.runningCount }
  private var isIdle: Bool { needsYou + running == 0 }
  private var symbol: String { needsYou > 0 ? "checkmark.shield.fill" : "circle.dotted" }
  private var tint: Color { needsYou > 0 ? .orange : .blue }
  private var status: Text {
    if needsYou > 0 { return Text("watch.widget.needsYou \(needsYou)") }
    if running > 0 { return Text("watch.widget.running \(running)") }
    return Text("watch.dispatch.title")
  }

  var body: some View {
    content
      .widgetURL(URL(string: needsYou > 0 ? "cindywatch://approvals" : "cindywatch://dispatch"))
      .containerBackground(.fill.tertiary, for: .widget)
      .accessibilityElement(children: .ignore)
      .accessibilityLabel(Text("Cindy"))
      .accessibilityValue(status)
  }

  @ViewBuilder private var content: some View {
    switch family {
    case .accessoryCorner:
      mark(size: 26)
        .widgetAccentable()
        .widgetLabel { status }
    case .accessoryRectangular:
      HStack(spacing: 8) {
        mark(size: 30).widgetAccentable()
        VStack(alignment: .leading, spacing: 0) {
          Text("Cindy").font(.headline).widgetAccentable()
          status.font(.body).minimumScaleFactor(0.8)
          if needsYou > 0 && running > 0 {
            Text("watch.widget.running \(running)").font(.footnote).foregroundStyle(.secondary)
          }
        }
        .lineLimit(1)
        Spacer(minLength: 0)
      }
    case .accessoryInline:
      Label { status } icon: { Image(systemName: isIdle ? "mic.fill" : symbol) }
    default:
      circular
    }
  }

  @ViewBuilder private var circular: some View {
    ZStack {
      if isIdle && renderingMode == .fullColor {
        Circle().fill(brand)
        CindyWatchMark().fill(.white, style: FillStyle(eoFill: true)).padding(8)
      } else {
        AccessoryWidgetBackground()
        if isIdle {
          CindyWatchMark().fill(style: FillStyle(eoFill: true)).padding(8).widgetAccentable()
        } else {
          VStack(spacing: 0) {
            Image(systemName: symbol).font(.caption.weight(.semibold)).foregroundStyle(tint).widgetAccentable()
            Text(needsYou > 0 ? needsYou : running, format: .number)
              .font(.title2.weight(.semibold).monospacedDigit()).minimumScaleFactor(0.6)
          }
          .padding(4)
        }
      }
    }
  }

  @ViewBuilder private func mark(size: CGFloat) -> some View {
    if isIdle {
      CindyWatchMark()
        .fill(renderingMode == .fullColor ? brand : .primary, style: FillStyle(eoFill: true))
        .frame(width: size, height: size)
    } else {
      Image(systemName: symbol).font(.title2.weight(.semibold)).foregroundStyle(tint).frame(minWidth: size)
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
