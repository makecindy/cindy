import SwiftUI

enum CindyAgentActivityAttributes {}
struct ActivityViewContext<Attributes> {
  let state = State()
  let isStale = false
}
struct State {
  let title = "████"
  let detail = ""
  func displayState(isStale: Bool) -> Self { self }
  func tint(in: Tints) -> Color { .secondary }
}
enum Tints { case banner }
enum WidgetPalette {
  static let background = Color.gray
  static let ink = Color.orange
}

func AgentActivityMascot(state: State, size: CGFloat, showBadge: Bool) -> EmptyView { EmptyView() }
func AgentActivityCounts(state: State, size: CGFloat, tints: Tints) -> EmptyView { EmptyView() }

var failures = [String]()
extension View {
  func activityBackgroundTint(_ color: Color?) -> Self {
    if color != nil { failures.append("custom background tint") }
    return self
  }
  func activitySystemActionForegroundColor(_ color: Color?) -> Self {
    if color != nil { failures.append("custom action color") }
    return self
  }
}

@MainActor
func titleColor(_ view: some View, _ scheme: ColorScheme) -> NSColor {
  let renderer = ImageRenderer(content: view.environment(\.colorScheme, scheme))
  let image = NSBitmapImageRep(cgImage: renderer.cgImage!)
  var ink = NSColor.clear
  for y in 0..<image.pixelsHigh {
    for x in 0..<image.pixelsWide {
      if let color = image.colorAt(x: x, y: y), color.alphaComponent > ink.alphaComponent { ink = color }
    }
  }
  precondition(ink.alphaComponent > 0, "Missing title")
  return ink
}

MainActor.assumeIsolated {
  for scheme in [ColorScheme.light, .dark] {
    let banner = AgentActivityBanner(context: .init())
    let reference = Text(State().title).font(.headline).foregroundStyle(.primary)
    if titleColor(banner, scheme) != titleColor(reference, scheme) {
      failures.append("title differs from primary in \(scheme)")
    }
  }
}
if !failures.isEmpty {
  print(failures)
  exit(1)
}
