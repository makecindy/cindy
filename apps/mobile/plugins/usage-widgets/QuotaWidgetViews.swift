import SwiftUI
import WidgetKit

#if os(iOS)
struct QuotaWindowMarks: View {
  let windows: WidgetQuotaWindows
  let width: CGFloat
  let height: CGFloat

  private var inset: CGFloat { 3 }

  private func markY(_ fraction: Double) -> CGFloat {
    let wellHeight = height - inset * 2
    return max(inset + 0.5, min(height - inset - 0.5, height - inset - wellHeight * CGFloat(fraction)))
  }

  private func mark(_ fraction: Double, leading: Bool, color: Color) -> some View {
    let tick = (width - inset * 2) * 0.45
    return Path { path in
      path.move(to: CGPoint(x: 0, y: 0))
      path.addLine(to: CGPoint(x: tick, y: 0))
    }
    .stroke(color, style: StrokeStyle(lineWidth: 1.5, lineCap: .round))
    .frame(width: tick, height: 2)
    .position(x: leading ? inset + tick / 2 : width - inset - tick / 2, y: markY(fraction))
  }

  var body: some View {
    ZStack {
      mark(windows.shortFill, leading: true, color: WidgetPalette.ink)
      mark(windows.weekFill, leading: false, color: WidgetPalette.ink2)
    }
    .frame(width: width, height: height)
    .clipShape(RoundedRectangle(cornerRadius: max(0, min(13, width / 2) - inset), style: .circular).inset(by: inset))
  }
}

struct QuotaWindowLegend: View {
  let windows: WidgetQuotaWindows
  let format: WidgetFormat
  let size: CGFloat

  var body: some View {
    VStack(spacing: 0) {
      Text("\(format.s("durationShort.hours", ["h": "5"])) \(windows.shortPercent)%")
      Text("\(format.s("durationShort.days", ["d": "7"])) \(windows.weekPercent)%")
    }
    .font(.system(size: size, weight: .medium))
    .monospacedDigit()
    .foregroundStyle(WidgetPalette.ink2)
    .lineLimit(1)
    .minimumScaleFactor(0.7)
  }
}
#endif

struct TubeView: View {
  let source: WidgetSource
  let width: CGFloat
  let height: CGFloat
  @Environment(\.widgetRenderingMode) private var renderingMode

  private var radius: CGFloat { min(13, width / 2) }

  var body: some View {
    let inset: CGFloat = 3
    let wellHeight = height - inset * 2
    let fraction = max(0, min(1, source.fill))
    let liquid = fraction > 0 ? max(3, fraction * wellHeight) : 0
    let cycleFraction = max(0, min(1, source.cycleFill ?? 0))
    let cycleHeight = cycleFraction > fraction + 0.01 ? max(liquid + 2, cycleFraction * wellHeight) : 0
    let accented = renderingMode == .accented
    let tint = accented ? nil : WidgetPalette.level(source.level)
    ZStack {
      RoundedRectangle(cornerRadius: radius, style: .circular)
        .fill(LinearGradient(colors: [WidgetPalette.wellTop, WidgetPalette.wellBottom], startPoint: .top, endPoint: .bottom)
          .shadow(.inner(color: WidgetPalette.wellShade, radius: 1.5, y: 1)))
      if source.reserve {
        HatchPattern()
          .stroke(WidgetPalette.ink4, lineWidth: 2)
          .clipShape(RoundedRectangle(cornerRadius: radius - inset, style: .circular))
          .padding(inset)
      }
      if !source.reserve && cycleHeight > 0 {
        let partialCap = cycleFraction < 0.985
        VStack(spacing: 0) {
          Spacer(minLength: 0)
          ZStack(alignment: .top) {
            Rectangle().fill(WidgetPalette.ink4.opacity(0.28))
            HatchPattern().stroke(WidgetPalette.ink3.opacity(0.45), lineWidth: 1)
            if partialCap {
              Path { path in
                path.move(to: CGPoint(x: 0, y: 0.5))
                path.addLine(to: CGPoint(x: width, y: 0.5))
              }
              .stroke(WidgetPalette.ink3.opacity(0.75), style: StrokeStyle(lineWidth: 1, dash: [3, 2.5]))
              .frame(height: 1)
            }
          }
          .frame(height: cycleHeight)
          .clipShape(UnevenRoundedRectangle(
            topLeadingRadius: partialCap ? 4 : 0,
            topTrailingRadius: partialCap ? 4 : 0,
            style: .circular
          ))
        }
        .clipShape(RoundedRectangle(cornerRadius: radius - inset, style: .circular))
        .padding(inset)
      }
      VStack(spacing: 0) {
        Spacer(minLength: 0)
        let surface = min(4, liquid / 2)
        UnevenRoundedRectangle(topLeadingRadius: surface, topTrailingRadius: surface, style: .circular)
          .fill(accented ? WidgetPalette.liquid : (tint ?? WidgetPalette.plenty))
          .frame(height: liquid)
          .widgetAccentable()
      }
      .clipShape(RoundedRectangle(cornerRadius: radius - inset, style: .circular))
      .padding(inset)
#if os(iOS)
      if let windows = source.quotaWindows {
        QuotaWindowMarks(windows: windows, width: width, height: height)
      }
#endif
      RoundedRectangle(cornerRadius: radius, style: .circular)
        .strokeBorder(source.emphasized ? WidgetPalette.ink2 : WidgetPalette.ink4, lineWidth: source.emphasized ? 1 : 0.5)
    }
    .background {
      let layers = min(2, max(0, (source.accountCount ?? 1) - 1))
      ForEach((0..<layers).reversed(), id: \.self) { index in
        let layer = CGFloat(index + 1)
        RoundedRectangle(cornerRadius: radius, style: .circular)
          .fill(WidgetPalette.wellBottom)
          .overlay(RoundedRectangle(cornerRadius: radius, style: .circular)
            .strokeBorder(WidgetPalette.ink4, lineWidth: 0.8))
          .scaleEffect(1 - 0.08 * layer)
          .offset(x: (width < 25 ? 3 : 4) * layer)
          .clipShape(Path { path in
            let rect = CGRect(x: 0, y: 0, width: width, height: height)
            path.addRect(rect.insetBy(dx: -12, dy: 0))
            path.addRoundedRect(in: rect, cornerSize: CGSize(width: radius, height: radius))
          }, style: FillStyle(eoFill: true))
      }
    }
    .background(alignment: .bottom) {
      if let tint, fraction > 0 {
        Ellipse()
          .fill(RadialGradient(colors: [tint.opacity(0.5), .clear], center: .center, startRadius: 0, endRadius: 18))
          .frame(width: 34, height: 14)
          .blur(radius: 4)
          .offset(y: 7)
          .opacity(0.45)
      }
    }
    .frame(width: width, height: height)
    .opacity(source.stale == true ? 0.45 : 1)
  }
}

struct HatchPattern: Shape {
  func path(in rect: CGRect) -> Path {
    var path = Path()
    var x = -rect.height
    while x < rect.width {
      path.move(to: CGPoint(x: x, y: rect.maxY))
      path.addLine(to: CGPoint(x: x + rect.height, y: rect.minY))
      x += 7
    }
    return path
  }
}

struct SourceValue: View {
  let source: WidgetSource
  let size: CGFloat
  let unitSize: CGFloat

  var body: some View {
    if let value = source.value {
      Group {
        if source.reserve, let unit = source.unit {
          VStack(spacing: 1) {
            Text(value).font(WidgetNumFont.font(size)).frame(height: size + 2)
            Text(unit).font(.system(size: unitSize)).foregroundStyle(WidgetPalette.ink3)
              .frame(height: unitSize + 2)
          }
        } else {
          HStack(alignment: .firstTextBaseline, spacing: 1) {
            Text(value).font(WidgetNumFont.font(source.kind == "balance" ? size - 2 : size))
            if let unit = source.unit {
              Text(unit).font(WidgetNumFont.font(unitSize)).foregroundStyle(WidgetPalette.ink3)
            }
          }
        }
      }
      .lineLimit(1)
      .minimumScaleFactor(0.7)
      .foregroundStyle(WidgetPalette.ink)
      .opacity(source.stale == true ? 0.5 : 1)
    } else {
      Text(source.label ?? "—")
        .font(.system(size: 10.5, weight: .semibold))
        .foregroundStyle(WidgetPalette.ink2)
        .lineLimit(1)
        .minimumScaleFactor(0.8)
    }
  }
}

struct SourceWhen: View {
  let text: String
  let level: String
  let size: CGFloat
  @Environment(\.widgetRenderingMode) private var renderingMode

  var body: some View {
    let accented = renderingMode == .accented
    HStack(spacing: 3) {
      if accented && level != "normal" {
        Circle().frame(width: 4, height: 4)
      }
      Text(text)
        .font(.system(size: size, weight: .medium))
        .monospacedDigit()
        .lineLimit(1)
        .truncationMode(.tail)
    }
    .foregroundStyle((accented ? nil : WidgetPalette.when(level)) ?? WidgetPalette.ink2)
  }
}

struct SourceColumn: View {
  let source: WidgetSource
  let format: WidgetFormat
  let tubeWidth: CGFloat
  let tubeHeight: CGFloat
  let valueSize: CGFloat
  let unitSize: CGFloat
  var nameSize: CGFloat = 10.5
  var whenSize: CGFloat = 10
  var stacked = false
  var coarseWhen = false
  var creditHeader = false
  var expandable = false
  var hidden: HiddenNote? = nil

  @ViewBuilder private var chevron: some View {
    if expandable {
      Image(systemName: "chevron.right").font(.system(size: max(7, nameSize - 3), weight: .semibold))
        .foregroundStyle(WidgetPalette.ink3)
    }
  }

  @ViewBuilder private var count: some View {
    if let label = source.countLabel {
      Text(label).font(.system(size: 10, weight: .medium)).monospacedDigit()
        .foregroundStyle(WidgetPalette.ink2).lineLimit(1).minimumScaleFactor(0.75).layoutPriority(1)
    }
  }

  @ViewBuilder private var hiddenLine: some View {
    if let hidden {
      ViewThatFits(in: .horizontal) {
        HiddenMark(note: hidden, format: format, style: .short)
        HiddenMark(note: hidden, format: format, style: .icon)
      }
      .font(.system(size: 9.5, weight: .medium))
      .padding(.top, 2)
      .accessibilityElement(children: .ignore)
      .accessibilityLabel(hidden.text(format))
    }
  }

  var body: some View {
#if os(iOS)
    let windows = source.quotaWindows
    let showsLegend = windows != nil && tubeWidth >= 28 && tubeHeight >= 48
    let legendSpace: CGFloat = showsLegend ? 24 : 0
#else
    let legendSpace: CGFloat = 0
#endif
    VStack(spacing: 0) {
      SourceValue(source: source, size: valueSize, unitSize: unitSize)
        .frame(height: valueSize + 2 + (creditHeader ? unitSize + 3 : 0), alignment: creditHeader ? .top : .bottom)
      TubeView(source: source, width: tubeWidth, height: tubeHeight - (creditHeader ? unitSize + 3 : 0) - legendSpace)
        .padding(.top, stacked ? 6 : 4)
#if os(iOS)
      if showsLegend, let windows {
        QuotaWindowLegend(windows: windows, format: format, size: 9)
          .padding(.top, 2)
      }
#endif
      Group {
        if stacked {
          VStack(spacing: 4) {
            HStack(spacing: 2) {
              LogoMark(source: source, size: nameSize + 1.5).foregroundStyle(WidgetPalette.ink)
              count
            }
            HStack(spacing: 2) {
              Text(source.name).lineLimit(1).minimumScaleFactor(0.75).truncationMode(.tail)
              chevron
            }
            .frame(height: nameSize + 2)
          }
        } else {
          HStack(spacing: 3) {
            LogoMark(source: source, size: 10).foregroundStyle(WidgetPalette.ink)
            Text(source.name).lineLimit(1).minimumScaleFactor(0.8).truncationMode(.tail)
            count
            chevron
          }
        }
      }
      .font(.system(size: nameSize))
      .foregroundStyle(WidgetPalette.ink2)
      .padding(.top, stacked ? 8 : 6)
      SourceWhen(text: format.when(source, coarse: coarseWhen), level: format.resetLevel(source), size: whenSize)
        .padding(.top, stacked ? 3 : 1)
      hiddenLine
    }
    .frame(maxWidth: .infinity)
  }
}

struct HiddenMark: View {
  enum Style { case full, short, icon }

  let note: HiddenNote
  let format: WidgetFormat
  let style: Style
  var lead = false

  var body: some View {
    HStack(spacing: 2) {
      if lead { Text("·") }
      if style == .icon {
        Image(systemName: "eye.slash")
        if let hidden = note.hidden { Text("\(hidden)") }
      } else {
        Text(note.text(format, short: style == .short))
      }
    }
    .monospacedDigit()
    .foregroundStyle(WidgetPalette.ink3)
    .lineLimit(1)
  }
}

struct StaleLine: View {
  let text: String
  var body: some View {
    Text(text)
      .font(.system(size: 11, weight: .medium))
      .foregroundStyle(WidgetPalette.warn)
      .lineLimit(1)
      .frame(maxWidth: .infinity, alignment: .leading)
  }
}

struct EmptyStateView: View {
  let title: String
  let body_: String

  var body: some View {
    VStack(alignment: .leading, spacing: 3) {
      Image("logo-cindy").renderingMode(.template).resizable().scaledToFit()
        .frame(width: 16, height: 16).foregroundStyle(WidgetPalette.ink3)
      Spacer(minLength: 0)
      Text(title).font(.system(size: 15, weight: .semibold)).tracking(-0.3).foregroundStyle(WidgetPalette.ink)
      Text(body_).font(.system(size: 12)).foregroundStyle(WidgetPalette.ink3).lineLimit(3)
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
  }
}

struct QuotaWidgetView: View {
  let state: WidgetState
  let now: Date
  var pinnedCount = 0
  var scope = ""
  var path: [String] = []
  var parent: WidgetSource? = nil
  var page = 0
  var allSubscriptions = false
  @Environment(\.widgetFamily) private var family

  private func paged(_ sources: [WidgetSource], capacity: Int) -> WidgetPage {
    WidgetPage(sources, capacity: capacity, page: parent == nil && !allSubscriptions ? 0 : page)
  }

  private func noted(_ column: SourceColumn, _ note: HiddenNote?) -> SourceColumn {
    var column = column
    column.hidden = note
    return column
  }

  private func noteRoom(_ list: [WidgetSource], format: WidgetFormat) -> CGFloat {
    list.contains { format.snapshot?.hiddenNote($0) != nil } ? 13 : 0
  }

  @ViewBuilder
  private func column(_ source: WidgetSource, format: WidgetFormat, _ build: (Bool) -> SourceColumn) -> some View {
    let note = format.snapshot?.hiddenNote(source)
    if source.expandable {
      Button(intent: ToggleQuotaGroupIntent(scope: scope, path: path + [source.id])) {
        noted(build(true), note).contentShape(Rectangle())
      }
      .buttonStyle(.plain)
    } else {
      noted(build(false), note)
    }
  }

  @ViewBuilder
  private func pagerButton(_ pages: WidgetPage, _ format: WidgetFormat) -> some View {
    if let next = pages.next, let label = pages.label {
      Button(intent: ToggleQuotaGroupIntent(scope: scope, path: path, page: next)) {
        HStack(spacing: 3) {
          Text(label).font(.system(size: 11, weight: .medium)).monospacedDigit()
            .foregroundStyle(WidgetPalette.ink2).lineLimit(1)
          Image(systemName: "chevron.right").font(.system(size: 9.5, weight: .semibold))
            .foregroundStyle(WidgetPalette.ink3)
        }
        .padding(.horizontal, 8)
        .frame(height: 20)
        .background(Capsule().fill(WidgetPalette.tile))
        .overlay(Capsule().strokeBorder(WidgetPalette.line, lineWidth: 0.5))
        .contentShape(Capsule())
      }
      .buttonStyle(.plain)
      .fixedSize()
      .accessibilityLabel(pages.action(format))
      .accessibilityValue(pages.progress(format))
    }
  }

  @ViewBuilder
  private func topPager(_ pages: WidgetPage, _ format: WidgetFormat) -> some View {
    if allSubscriptions, pages.next != nil {
      HStack(spacing: 4) {
        Spacer(minLength: 0)
        pagerButton(pages, format)
      }
      .frame(height: 20)
    }
  }

  @ViewBuilder
  private func header(_ parent: WidgetSource, pages: WidgetPage, format: WidgetFormat, trailing: String?, warn: Bool,
                      below: String? = nil, adaptive: Bool = false) -> some View {
    VStack(spacing: 2) {
      if let note = format.snapshot?.hiddenNote(parent) {
        ViewThatFits(in: .horizontal) {
          headerRow(parent, pages: pages, format: format, trailing: trailing, warn: warn, note: note, mark: .full)
          headerRow(parent, pages: pages, format: format, trailing: trailing, warn: warn, note: note)
          headerRow(parent, pages: pages, format: format, trailing: trailing, warn: warn, value: false, note: note)
          headerRow(parent, pages: pages, format: format, trailing: trailing, warn: warn, value: false, logo: false, note: note)
          headerRow(parent, pages: pages, format: format, trailing: trailing, warn: warn, value: false, note: note, mark: .icon)
          headerRow(parent, pages: pages, format: format, trailing: trailing, warn: warn, value: false, logo: false, note: note, mark: .icon)
        }
      } else if adaptive {
        ViewThatFits(in: .horizontal) {
          headerRow(parent, pages: pages, format: format, trailing: trailing, warn: warn)
          headerRow(parent, pages: pages, format: format, trailing: trailing, warn: warn, value: false)
          headerRow(parent, pages: pages, format: format, trailing: trailing, warn: warn, value: false, logo: false)
        }
      } else {
        headerRow(parent, pages: pages, format: format, trailing: trailing, warn: warn)
      }
      if let below {
        StaleLine(text: below).padding(.leading, 2)
      }
    }
  }

  @ViewBuilder
  private func headerRow(_ parent: WidgetSource, pages: WidgetPage, format: WidgetFormat, trailing: String?, warn: Bool,
                         value: Bool = true, logo: Bool = true, note: HiddenNote? = nil, mark: HiddenMark.Style = .short) -> some View {
    HStack(spacing: 6) {
      Button(intent: ToggleQuotaGroupIntent(scope: scope, path: Array(path.dropLast()))) {
        HStack(spacing: 4) {
          Image(systemName: "chevron.left").font(.system(size: 9.5, weight: .semibold))
            .foregroundStyle(WidgetPalette.ink3)
          if logo { LogoMark(source: parent, size: 11).foregroundStyle(WidgetPalette.ink) }
          Text(parent.name).font(.system(size: 12, weight: .semibold)).foregroundStyle(WidgetPalette.ink)
            .lineLimit(1).minimumScaleFactor(0.8)
          if value, let amount = parent.value {
            Text(amount + (parent.unit ?? "")).font(.system(size: 11, weight: .medium)).monospacedDigit()
              .foregroundStyle(WidgetPalette.ink3).lineLimit(1)
          }
          if let note {
            HiddenMark(note: note, format: format, style: mark, lead: value && parent.value != nil)
              .font(.system(size: 11, weight: .medium)).fixedSize().layoutPriority(1)
          }
        }
        .padding(.horizontal, 8)
        .frame(height: 20)
        .background(Capsule().fill(WidgetPalette.tile))
        .overlay(Capsule().strokeBorder(WidgetPalette.line, lineWidth: 0.5))
        .contentShape(Capsule())
      }
      .buttonStyle(.plain)
      .layoutPriority(trailing == nil ? 1 : 0)
      .accessibilityLabel(format.s("pageBack"))
      .accessibilityValue(parent.name + (parent.value.map { " \($0)\(parent.unit ?? "")" } ?? "")
                          + (note.map { ", " + $0.text(format) } ?? ""))
      pagerButton(pages, format)
      Spacer(minLength: 4)
      if let trailing {
        Text(trailing).font(.system(size: 10.5, weight: warn ? .medium : .regular))
          .foregroundStyle(warn ? WidgetPalette.warn : WidgetPalette.ink3).lineLimit(1)
      }
    }
    .frame(height: 20)
  }

  var body: some View {
    let format = WidgetFormat(snapshot: state.snapshot, now: now)
    Group {
      switch state {
      case .updateDesktop:
        EmptyStateView(title: WidgetText.text("updateTitle"), body_: WidgetText.text("updateBody"))
          .padding(16)
      case .empty:
        EmptyStateView(title: WidgetText.text("emptyTitle"), body_: WidgetText.text("emptyBody"))
          .padding(16)
      case .snapshot(_, _, let snapshot):
        if snapshot.sources.isEmpty {
          EmptyStateView(title: WidgetText.text("noSources", locale: format.locale), body_: WidgetText.text("emptyBody", locale: format.locale))
            .padding(16)
        } else if snapshot.sources.count == 1, let source = snapshot.sources.first, let detail = source.detail {
          SingleSourceView(source: source, detail: detail, format: format)
        } else {
          content(snapshot.sources, format: format)
        }
      }
    }
  }

  @ViewBuilder
  private func content(_ sources: [WidgetSource], format: WidgetFormat) -> some View {
    switch family {
    case .systemSmall:
      let rest = Array(sources.dropFirst(pinnedCount))
      let subscriptions = rest.filter { $0.kind == "subscription" }
      let pages = paged(sources.prefix(pinnedCount) + (subscriptions.isEmpty ? rest : subscriptions), capacity: QuotaColumns.small)
      let list = pages.rows
      let stale = format.staleLabel(minimumHours: 6)
      let pager = allSubscriptions && pages.next != nil
      let credit = list.contains { $0.reserve && $0.value != nil && $0.unit != nil }
      VStack(spacing: 0) {
        if pager {
          topPager(pages, format).padding(.bottom, 4)
        }
        if let parent {
          header(parent, pages: pages, format: format, trailing: nil, warn: false, below: stale,
                 adaptive: pages.next != nil || stale != nil).padding(.bottom, 4)
        } else if let stale {
          StaleLine(text: stale).padding(.bottom, 4)
        }
        Spacer(minLength: 0)
        HStack(alignment: .top, spacing: 0) {
          ForEach(list) { source in
            column(source, format: format) { expandable in
              SourceColumn(source: source, format: format, tubeWidth: 22,
                           tubeHeight: (stale == nil && parent == nil && !pager ? 62 : stale != nil && (parent != nil || pager) ? 28 : 44) - noteRoom(list, format: format),
                           valueSize: 16, unitSize: 9.5, nameSize: 10, whenSize: 10, stacked: true, coarseWhen: true,
                           creditHeader: credit, expandable: expandable)
            }
          }
        }
      }
      .padding(EdgeInsets(top: 13, leading: 8, bottom: 12, trailing: 8))
    case .systemLarge:
      let pages = paged(sources, capacity: QuotaColumns.large)
      let list = pages.rows
      let pager = allSubscriptions && pages.next != nil
      let credit = list.contains { $0.reserve && $0.value != nil && $0.unit != nil }
      VStack(spacing: 0) {
        let stale = format.staleLabel(minimumHours: 6) != nil
        if pager {
          topPager(pages, format).padding(.bottom, 2)
        }
        if let parent {
          header(parent, pages: pages, format: format, trailing: format.updatedLabel(), warn: stale)
        } else {
          Text(format.updatedLabel())
            .font(.system(size: 11, weight: stale ? .medium : .regular))
            .foregroundStyle(stale ? WidgetPalette.warn : WidgetPalette.ink3)
            .frame(maxWidth: .infinity, alignment: .trailing)
        }
        HStack(alignment: .top, spacing: list.count > 6 ? 2 : 4) {
          ForEach(list) { source in
            column(source, format: format) { expandable in
              SourceColumn(source: source, format: format, tubeWidth: 38, tubeHeight: (parent == nil && !pager ? 140 : 130) - noteRoom(list, format: format),
                           valueSize: 20, unitSize: 12, nameSize: 10.5, whenSize: 10.5, stacked: true,
                           creditHeader: credit, expandable: expandable)
            }
          }
        }
        .padding(.top, 10)
        Spacer(minLength: 8)
        MonthCard(snapshot: format.snapshot, format: format)
      }
      .padding(EdgeInsets(top: 16, leading: 14, bottom: 14, trailing: 14))
    default:
      let pages = paged(sources, capacity: QuotaColumns.medium)
      let list = pages.rows
      let stacked = list.count > 4 && list.contains { $0.countLabel != nil || $0.expandable }
      let stale = format.staleLabel(minimumHours: 6)
      let pager = allSubscriptions && pages.next != nil
      let credit = list.contains { $0.reserve && $0.value != nil && $0.unit != nil }
      VStack(spacing: 0) {
        if pager {
          topPager(pages, format).padding(.horizontal, 2).padding(.bottom, 4)
        }
        if let parent {
          header(parent, pages: pages, format: format, trailing: stale, warn: true).padding(.horizontal, 2).padding(.bottom, 4)
        } else if let stale {
          StaleLine(text: stale).padding(.horizontal, 4).padding(.bottom, 4)
        }
        Spacer(minLength: 0)
        HStack(alignment: .top, spacing: 0) {
          ForEach(list) { source in
            column(source, format: format) { expandable in
              SourceColumn(source: source, format: format, tubeWidth: 28,
                           tubeHeight: (stale == nil && parent == nil && !pager ? 72 : 54) - (stacked ? 20 : 0) - noteRoom(list, format: format),
                           valueSize: 18, unitSize: 11, stacked: stacked, creditHeader: credit, expandable: expandable)
            }
          }
        }
      }
      .padding(EdgeInsets(top: 14, leading: 12, bottom: 12, trailing: 12))
    }
  }
}

struct MonthCard: View {
  let snapshot: WidgetSnapshot?
  let format: WidgetFormat

  var body: some View {
    let daily = snapshot?.usage.daily ?? []
    let total = daily.reduce(0) { $0 + $1.total }
    HStack(spacing: 12) {
      VStack(alignment: .leading, spacing: 0) {
        Text(format.s(snapshot?.usage.scope == "local" ? "monthScopeLocal" : "monthScopeAll"))
          .font(.system(size: 10.5))
          .foregroundStyle(WidgetPalette.ink3)
          .lineLimit(1)
        Text(format.money(total)).font(WidgetNumFont.font(22)).foregroundStyle(WidgetPalette.ink)
      }
      .fixedSize()
      StackedAreaChart(daily: daily, breakdown: UsageBreakdown(snapshot: snapshot, locale: format.locale, metric: .money))
        .frame(height: 28)
    }
    .padding(EdgeInsets(top: 9, leading: 12, bottom: 9, trailing: 12))
    .background(RoundedRectangle(cornerRadius: 14, style: .circular).fill(WidgetPalette.tile))
    .overlay(RoundedRectangle(cornerRadius: 14, style: .circular).strokeBorder(WidgetPalette.line, lineWidth: 0.5))
  }
}
