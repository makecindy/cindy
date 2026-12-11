import AppKit
import Charts
import Combine
import CoreText
import SwiftUI

private func cindyEffectiveReduceMotion(system: Bool, preference: String?) -> Bool {
  switch preference {
  case "always": return false
  case "reduce": return true
  default: return system
  }
}

private struct CindyMotionPreferenceKey: EnvironmentKey {
  static let defaultValue: String? = nil
}

extension EnvironmentValues {
  var cindyMotionPreference: String? {
    get { self[CindyMotionPreferenceKey.self] }
    set { self[CindyMotionPreferenceKey.self] = newValue }
  }
}

struct MBSettings: Codable, Equatable {
  var enabled: Bool
  var order: [String]
  var hidden: [String]
  var shown: [String]
  var statusText: String
  var lowAlert: Bool
  var privacy: Bool
  var scope: String
  var currency: String?
  var routingScope: String?
}

struct MBCell: Decodable, Identifiable, Equatable {
  let id: String
  let kind: String
  let logoSvg: String
  let name: String
  let value: String?
  let valueUnit: String?
  let valueLabel: String?
  let level: String
  let fill: Double?
  let cycleFill: Double?
  let reserve: Bool
  let active: Bool?
  let when: String
  let whenLevel: String
  let expiringPercent: Double?
  let accountCount: Int?
  let low: Bool?
  let groupId: String?
  let accessibilityLabel: String

  var drained: Bool { low == true && fill == 0 }
}

struct MBVerdict: Decodable, Equatable {
  let text: String
  let level: String
  let detail: String?
  let count: String?
}

struct MBGroupSummary: Decodable, Equatable {
  let text: String
  let when: String
  let level: String
}

struct MBGroup: Decodable, Identifiable, Equatable {
  let id: String
  let logoSvg: String
  let name: String
  let fill: Double?
  let cycleFill: Double?
  let level: String?
  let summary: MBGroupSummary?
  let accessibilityLabel: String
}

struct MBAllModels: Decodable, Equatable {
  let label: String
}

struct MBQuotaAlert: Decodable, Equatable {
  let level: String
  let badge: String
  let detail: String
}

struct MBRing: Decodable, Equatable {
  let fraction: Double
  let color: String
}

struct MBFact: Decodable, Equatable, Hashable {
  let label: String
  let value: String
  let sub: String
  let detail: String?
}

struct MBAction: Decodable, Equatable {
  let kind: String
  let providerId: String?
}

struct MBLegend: Decodable, Equatable, Hashable {
  let label: String
  let color: String
}

protocol MBDetailContent {
  var rings: [MBRing] { get }
  var bigValue: String { get }
  var bigUnit: String? { get }
  var bigColor: String? { get }
  var bigCompact: Bool { get }
  var bigCaption: String { get }
  var legend: [MBLegend] { get }
  var sayPrimary: String { get }
  var saySecondary: String? { get }
  var expiringPercent: Double? { get }
  var facts: [MBFact] { get }
}

struct MBDetailGroup: Decodable, Equatable, Identifiable, MBDetailContent {
  let id: String
  let label: String
  let value: String
  let level: String
  let rings: [MBRing]
  let bigValue: String
  let bigUnit: String?
  let bigColor: String?
  let bigCompact: Bool
  let bigCaption: String
  let legend: [MBLegend]
  let sayPrimary: String
  let saySecondary: String?
  let expiringPercent: Double?
  let facts: [MBFact]
}

struct MBDetail: Decodable, Equatable, MBDetailContent {
  let id: String
  let logoSvg: String
  let title: String
  let plan: String
  let rings: [MBRing]
  let bigValue: String
  let bigUnit: String?
  let bigColor: String?
  let bigCompact: Bool
  let bigCaption: String
  let legend: [MBLegend]
  let sayPrimary: String
  let saySecondary: String?
  let expiringPercent: Double?
  let facts: [MBFact]
  let groups: [MBDetailGroup]?
  let defaultGroupId: String?
  let footnote: String?
  let actionLabel: String
  let action: MBAction
}

struct MBTask: Decodable, Identifiable, Equatable {
  var id: String { sessionId }
  let sessionId: String
  let title: String
  let harness: String
  let logoSvg: String
  let value: Double
  let tokens: Double
  let running: Bool
  let startedAtMs: Double?
  let idleStatus: String
  let meta: String
}

struct MBModelUsage: Decodable, Equatable {
  let name: String
  let harness: String
  let money: Double
  let tokens: Double
  let engineName: String?

  init(name: String, harness: String, money: Double, tokens: Double, engineName: String? = nil) {
    self.name = name
    self.harness = harness
    self.money = money
    self.tokens = tokens
    self.engineName = engineName
  }
}

struct MBUsageSlice: Decodable, Equatable {
  let id: String
  let name: String
  let color: String
}

struct MBUsageBreakdown: Decodable, Equatable {
  let slices: [MBUsageSlice]
  let tokens: [[Double]]

  func value(day: Int, slice: Int) -> Double {
    tokens.indices.contains(day) && tokens[day].indices.contains(slice) ? tokens[day][slice] : 0
  }

  func total(slice: Int) -> Double {
    tokens.indices.reduce(0) { $0 + value(day: $1, slice: slice) }
  }
}

struct MBActivity: Decodable, Identifiable, Equatable {
  var id: String { sessionId }
  let sessionId: String
  let title: String
  let logoSvg: String
  let companion: Bool
  let attention: Bool
  let phase: String
  let preview: String
  let status: String
  let startedAtMs: Double?
  let lastActivityAtMs: Double
}

struct MBDevice: Decodable, Identifiable, Equatable {
  let id: String
  let name: String
  let kind: String
  let system: String
  let online: Bool
  let busy: Bool
  let isSelf: Bool
  let controlling: Bool
  let lastSeenAtMs: Double?
  let icon: String?

  var symbol: String {
    switch kind {
    case "laptop": return "laptopcomputer"
    case "phone": return "iphone"
    case "tablet": return "ipad"
    default: return "desktopcomputer"
    }
  }
}

struct MBDaily: Decodable, Equatable {
  let money: [Double]
  let paid: Double
  let tokens: [Double]
  let acpEstimate: Double?
  let acpMissingPrice: Bool?

  init(money: [Double], paid: Double, tokens: [Double], acpEstimate: Double? = nil, acpMissingPrice: Bool? = nil) {
    self.money = money
    self.paid = paid
    self.tokens = tokens
    self.acpEstimate = acpEstimate
    self.acpMissingPrice = acpMissingPrice
  }

  func usage(at index: Int, money showMoney: Bool) -> Double {
    if showMoney && index == 4 { return acpEstimate ?? 0 }
    let values = showMoney ? money : tokens
    return values.indices.contains(index) ? values[index] : 0
  }

  func tokenAt(_ index: Int) -> Double { index < tokens.count ? tokens[index] : 0 }
  var totalTokens: Double { tokens.reduce(0, +) }
  var acpTokens: Double { tokenAt(4) }
}

func roundedSharePercents(_ values: [Double]) -> [Int] {
  let clamped = values.map { max(0, $0.isFinite ? $0 : 0) }
  let total = clamped.reduce(0, +)
  guard total > 0 else { return Array(repeating: 0, count: clamped.count) }
  let exact = clamped.map { $0 / total * 100 }
  var floors = exact.map { Int($0.rounded(.down)) }
  var remainder = max(0, 100 - floors.reduce(0, +))
  let ranked = exact.enumerated().sorted { lhs, rhs in
    let dl = lhs.element - Double(floors[lhs.offset])
    let dr = rhs.element - Double(floors[rhs.offset])
    if dl != dr { return dl > dr }
    if lhs.element != rhs.element { return lhs.element > rhs.element }
    return lhs.offset < rhs.offset
  }
  for item in ranked where remainder > 0 {
    floors[item.offset] += 1
    remainder -= 1
  }
  return floors
}

struct MBScopeData: Decodable, Equatable {
  let monthLine: String?
  let monthSummary: [String]?
  let daily: [MBDaily]
  let models: [String: [MBModelUsage]]
  let breakdowns: [String: [String: MBUsageBreakdown]]?
  let note: String
  let devicesNote: String?
}

struct MBPlanCapacity: Decodable, Identifiable, Equatable {
  let id: String
  let sourceId: String
  let name: String
  let subtitle: String
  let logoSvg: String
  let color: String
  let ready: Bool
  let fullValue: Double
  let remainingValue: Double
  let valueLabel: String
  let meta: String
  let remainingFraction: Double
}

struct MBUsage: Decodable, Equatable {
  let days: [String]
  let scopes: [String: MBScopeData]
  let plans: [MBPlanCapacity]?
}

struct MBManageRow: Decodable, Identifiable, Equatable {
  let id: String
  let logoSvg: String
  let title: String
  let subtitle: String
  let value: String
  let hidden: Bool
}

struct MBExpiringItem: Decodable, Equatable, Identifiable {
  let id: String
  let cell: MBCell
  let title: String
  let subtitle: String?
  let detailId: String
  let detailGroupId: String?
  let resetsAtMs: Double
}

struct MBRouteNode: Decodable, Equatable, Identifiable {
  let id: String
  let cell: MBCell
  let title: String
  let subtitle: String
  let headlinePrimary: String
  let headlineSecondary: String?
  let headlineAlert: Bool
  let headlineExpiringPercent: Double?
  let headlineExpiringBadge: String?
  let expiringItems: [MBExpiringItem]?
  let quotaAlert: MBQuotaAlert?
  let childIds: [String]
  let detailId: String?
  let detailGroupId: String?
}

struct MBRoutingScope: Decodable, Equatable, Identifiable {
  let id: String
  let label: String
  let headlinePrimary: String
  let headlineSecondary: String?
  let headlineAlert: Bool
  let headlineExpiringPercent: Double?
  let headlineExpiringBadge: String?
  let expiringItems: [MBExpiringItem]?
  let quotaAlert: MBQuotaAlert?
  let nodeIds: [String]
}

struct MBRouting: Decodable, Equatable {
  let defaultScope: String
  let scopes: [MBRoutingScope]
  let nodes: [String: MBRouteNode]
  let allModels: MBAllModels?
}

struct MBPanelDesign: Decodable, Equatable {
  let metrics: [String: Double]
  let colors: [String: [String]]
}

enum PanelDesign {
  static var current: MBPanelDesign?
  static func metric(_ name: String, _ fallback: CGFloat) -> CGFloat {
    current?.metrics[name].map { CGFloat($0) } ?? fallback
  }
}

struct MBView: Decodable, Equatable {
  let presentation: MBPanelDesign?
  let motionPreference: String?
  let locale: String
  let taskMoneySymbol: String?
  let moneySymbol: String
  let strings: [String: String]
  let statusTextByMode: [String: String?]
  let attentionCount: Int?
  let activities: [MBActivity]?
  let remotelyControlled: Bool?
  let devices: [MBDevice]?
  let deviceIcons: [String: String]?
  let updatedAtMs: Double?
  let headlinePrimary: String
  let headlineSecondary: String?
  let headlineAlert: Bool?
  let providersLabel: String?
  let expiringLabel: String?
  let headlineExpiringPercent: Double?
  let headlineExpiringBadge: String?
  let headlineExpiringDetail: String?
  let expiringItems: [MBExpiringItem]?
  let quotaAlert: MBQuotaAlert?
  let sources: [MBCell]
  let quotaVerdict: MBVerdict?
  let sourceGroups: [MBGroup]?
  let routing: MBRouting?
  let details: [String: MBDetail]
  let taskSummary: String
  let tasks: [MBTask]
  let usage: MBUsage
  let manage: [MBManageRow]
  let settings: MBSettings
  let gate: String?

  var statusTitle: String {
    guard gate == nil else { return "" }
    let usage = (statusTextByMode[settings.statusText] ?? nil) ?? ""
    guard let count = attentionCount, count > 0 else { return usage }
    return usage.isEmpty ? String(count) : "\(count) · \(usage)"
  }
}

struct MBIncoming: Decodable {
  let type: String
  let view: MBView?
}

enum Bridge {
  private static let lock = NSLock()

  static func emit(_ payload: [String: Any]) {
    lock.lock()
    defer { lock.unlock() }
    guard let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]) else {
      FileHandle.standardError.write(Data("menubar: could not encode event\n".utf8))
      return
    }
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data([0x0a]))
  }

  static func emitSettings(_ patch: [String: Any]) {
    emit(["type": "settings", "patch": patch])
  }
}

enum Palette {
  private static func hex(_ value: UInt32, _ alpha: CGFloat = 1) -> NSColor {
    NSColor(
      srgbRed: CGFloat((value >> 16) & 0xFF) / 255,
      green: CGFloat((value >> 8) & 0xFF) / 255,
      blue: CGFloat(value & 0xFF) / 255,
      alpha: alpha
    )
  }

  private static func shared(_ name: String, _ fallback: Color) -> Color {
    guard let pair = PanelDesign.current?.colors[name], pair.count == 2 else { return fallback }
    func parse(_ text: String) -> NSColor? {
      let raw = String(text.dropFirst())
      guard (raw.count == 6 || raw.count == 8), let value = UInt32(raw, radix: 16) else { return nil }
      let rgb = raw.count == 8 ? value >> 8 : value
      let alpha = raw.count == 8 ? CGFloat(value & 255) / 255 : 1
      return NSColor(srgbRed: CGFloat((rgb >> 16) & 255) / 255,
        green: CGFloat((rgb >> 8) & 255) / 255, blue: CGFloat(rgb & 255) / 255, alpha: alpha)
    }
    guard let light = parse(pair[0]), let dark = parse(pair[1]) else { return fallback }
    return dynamic(light, dark)
  }

  private static func dynamic(_ light: NSColor, _ dark: NSColor) -> Color {
    Color(nsColor: NSColor(name: nil) { appearance in
      appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? dark : light
    })
  }

  private static let warmBlack: UInt32 = 0x26221C
  private static let warmWhite: UInt32 = 0xF2EFE9
  private static func neutral(_ light: CGFloat, _ dark: CGFloat) -> Color {
    dynamic(hex(warmBlack, light), hex(warmWhite, dark))
  }
  static var ink: Color { shared("ink", neutral(0.92, 0.94)) }
  static var ink2: Color { shared("ink2", neutral(0.60, 0.62)) }
  static var ink3: Color { shared("ink3", neutral(0.42, 0.42)) }
  static var ink4: Color { shared("ink4", neutral(0.14, 0.13)) }
  static var ink5: Color { shared("ink5", neutral(0.05, 0.05)) }
  static var line: Color { shared("line", neutral(0.08, 0.07)) }
  static var tile: Color { shared("tile", dynamic(NSColor(white: 1, alpha: 0.45), hex(warmWhite, 0.05))) }
  static var segmentThumb: Color { shared("segmentThumb", dynamic(NSColor(white: 1, alpha: 0.90), hex(warmWhite, 0.16))) }
  static var edge: Color { shared("edge", dynamic(NSColor(white: 1, alpha: 0.8), hex(warmWhite, 0.09))) }
  static var cta: Color { shared("cta", dynamic(hex(0x1F1E1C), hex(warmWhite))) }
  static var liquid: Color { shared("liquid", neutral(0.46, 0.72)) }
  static var fill: Color { shared("fill", neutral(0.42, 0.80)) }
  static var fill2: Color { shared("fill2", neutral(0.24, 0.36)) }
  static var fill3: Color { shared("fill3", neutral(0.14, 0.21)) }
  static var onInk: Color { shared("onInk", dynamic(hex(0xFFFFFF), hex(0x0E0E0D))) }
  static var panelTint: Color { shared("panelTint", dynamic(hex(0xF8F7F3, 0.5), hex(0x1A1918, 0.54))) }
  static var glassScrim: Color { shared("glassScrim", dynamic(hex(0xF8F7F3, 0.3), hex(0x1A1918, 0.5))) }
  static var panelGlow: Color { shared("panelGlow", dynamic(hex(0xEA6B17, 0.09), hex(0xEA6B17, 0.12))) }
  static var panelGlow2: Color { shared("panelGlow2", dynamic(NSColor(white: 1, alpha: 0.55), hex(0xFFF4E4, 0.04))) }
  static var wellTop: Color { shared("wellTop", dynamic(NSColor(white: 1, alpha: 0.7), hex(warmWhite, 0.07))) }
  static var wellBottom: Color { shared("wellBottom", dynamic(NSColor(white: 1, alpha: 0.5), hex(warmWhite, 0.025))) }
  static var wellShade: Color { shared("wellShade", dynamic(NSColor(white: 0, alpha: 0.06), NSColor(white: 0, alpha: 0.34))) }
  static var sheen: Color { shared("sheen", dynamic(NSColor(white: 1, alpha: 0.45), hex(warmWhite, 0.11))) }
  static var brand: Color { shared("brand", Color(nsColor: hex(0xF70121))) }
  static var warn: Color { shared("warn", Color(nsColor: hex(0xF3A115))) }
  static var spare: Color { shared("spare", dynamic(hex(0x14B8A6), hex(0x2DD4BF))) }
  private static let remoteControlValue: UInt32 = 0xFF9F0A
  static let remoteControlHex = String(format: "#%06X", remoteControlValue)
  static let remoteControl = Color(nsColor: hex(remoteControlValue))
  static var error: Color { shared("error", Color(nsColor: hex(0xEF4444))) }
  static let focus = Color(nsColor: hex(0x417CDD))
  static var claude: Color { shared("claude", Color(nsColor: hex(0xD97757))) }
  static var claude2: Color { shared("claude2", Color(nsColor: hex(0xE8A184))) }
  static var claude3: Color { shared("claude3", Color(nsColor: hex(0xF2C9B6))) }
  static var codex: Color { shared("codex", Color(nsColor: hex(0x7A9DFF))) }
  static var codex2: Color { shared("codex2", dynamic(hex(0x7A9DFF, 0.45), hex(0x7A9DFF, 0.40))) }
  static var acp: Color { shared("acp", dynamic(hex(0x7C3AED), hex(0xA78BFA))) }
  static var pi: Color { shared("pi", dynamic(hex(0x14B8A6), hex(0x2DD4BF))) }
  static var model1: Color { shared("model1", dynamic(hex(0x14B8A6), hex(0x2DD4BF))) }
  static var model2: Color { shared("model2", dynamic(hex(0xF43F5E), hex(0xFB7185))) }
  static var model3: Color { shared("model3", dynamic(hex(0x8B5CF6), hex(0xA78BFA))) }
  static var model4: Color { shared("model4", dynamic(hex(0x6366F1), hex(0x818CF8))) }
  static var model5: Color { shared("model5", dynamic(hex(0xF59E0B), hex(0xFBBF24))) }

  static func named(_ name: String?) -> Color {
    switch name {
    case "ink2": return ink2
    case "ink3": return ink3
    case "fill": return fill
    case "fill2": return fill2
    case "fill3": return fill3
    case "warn": return warn
    case "spare": return spare
    case "error": return error
    case "claude": return claude
    case "claude2": return claude2
    case "claude3": return claude3
    case "codex": return codex
    case "codex2": return codex2
    case "pi": return pi
    case "acp": return acp
    case "model1": return model1
    case "model2": return model2
    case "model3": return model3
    case "model4": return model4
    case "model5": return model5
    default: return ink
    }
  }

  static func level(_ level: String) -> Color? {
    switch level {
    case "warn": return warn
    case "error": return error
    default: return nil
    }
  }

  static func when(_ level: String) -> Color? {
    level == "warn" || level == "error" ? spare : nil
  }

  static func harness(_ harness: String) -> Color {
    switch harness {
    case "claude-code": return claude
    case "pi": return pi
    case "acp": return acp
    case "auxiliary": return ink3
    default: return codex
    }
  }
}

enum Motion {
  static let fill = Animation.timingCurve(0.22, 1, 0.36, 1, duration: 0.5)
  static let liquid = Animation.timingCurve(0.22, 1, 0.36, 1, duration: 0.9)
  static let page = Animation.timingCurve(0.22, 1, 0.36, 1, duration: 0.5)
  static let quick = Animation.easeOut(duration: 0.2)
  static let route = Animation.spring(response: 0.5, dampingFraction: 0.84)
  static let routeExit = Animation.linear(duration: 0.12)
  static let routeEnter = Animation.easeOut(duration: 0.16)
  static let routePour = Animation.spring(response: 0.55, dampingFraction: 0.82)
  static let routeMerge = Animation.spring(response: 0.3, dampingFraction: 0.92)
  static let routeMergeDuration: Double = 0.2
}

enum PanelGlass {
  private(set) static var on = false
  static var suppressed = false
  static var radius: CGFloat { PanelDesign.metric("glassRadius", 26) }
  static var bleed: CGFloat { on ? 36 : 0 }

  static var wanted: Bool {
    #if compiler(>=6.2)
    if #available(macOS 26.0, *) {
      return !suppressed && !NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency
    }
    #endif
    return false
  }

  static func settle() { on = wanted }

  static func sheet(frame: NSRect, content: NSView) -> NSView? {
    #if compiler(>=6.2)
    if #available(macOS 26.0, *) {
      let container = NSView(frame: frame)
      let glass = NSGlassEffectView(frame: container.bounds.insetBy(dx: bleed, dy: bleed))
      glass.autoresizingMask = [.width, .height]
      glass.cornerRadius = radius
      glass.style = .regular
      content.frame = glass.bounds
      glass.contentView = content
      container.addSubview(glass)
      return container
    }
    #endif
    return nil
  }
}

extension View {
  @ViewBuilder
  func glassBacking<S: Shape, Fallback: View>(
    in shape: S, interactive: Bool = false, enabled: Bool = true,
    @ViewBuilder fallback: () -> Fallback
  ) -> some View {
    #if compiler(>=6.2)
    if #available(macOS 26.0, *), PanelGlass.on, enabled {
      glassEffect(Glass.regular.interactive(interactive), in: shape)
    } else {
      background { fallback() }
    }
    #else
    background { fallback() }
    #endif
  }

  func pillBacking(_ color: Color, strong: Bool = false, interactive: Bool = false) -> some View {
    background {
      Capsule()
        .fill(color.opacity(strong ? 0.21 : 0.13))
        .overlay {
          if !PanelGlass.on { Capsule().strokeBorder(color.opacity(strong ? 0.42 : 0.24), lineWidth: 0.5) }
        }
    }
    .glassBacking(in: Capsule(), interactive: interactive) { EmptyView() }
  }
}

enum Fmt {
  @MainActor static var symbol = "$"

  @MainActor static var taskSymbol = "$"

  @MainActor static func money(_ value: Double, symbol override: String? = nil) -> String {
    let symbol = override ?? Self.symbol
    if value >= 10_000 { return symbol + String(format: "%.1fk", value / 1000) }
    if value >= 100 { return symbol + grouped(value.rounded()) }
    return symbol + String(format: "%.2f", value)
  }

  static func tokens(_ value: Double) -> String {
    let safe = max(0, value.isFinite ? value : 0)
    if safe >= 999_500_000 { return String(format: "%.1fB", safe / 1_000_000_000) }
    if safe >= 99_950_000 { return "\(Int((safe / 1_000_000).rounded()))M" }
    if safe >= 999_500 { return String(format: "%.1fM", safe / 1_000_000) }
    if safe >= 99_950 { return "\(Int((safe / 1_000).rounded()))K" }
    if safe >= 999.5 { return String(format: "%.1fK", safe / 1_000) }
    return "\(Int(safe.rounded()))"
  }

  static func grouped(_ value: Double) -> String {
    let formatter = NumberFormatter()
    formatter.numberStyle = .decimal
    formatter.locale = Locale(identifier: "en_US")
    formatter.maximumFractionDigits = 0
    return formatter.string(from: NSNumber(value: value)) ?? String(Int(value))
  }

  static func clock(_ seconds: Double) -> String {
    let total = max(0, Int(seconds))
    return "\(total / 60):" + String(format: "%02d", total % 60)
  }

  static func template(_ template: String, _ values: [String: String]) -> String {
    var output = template
    for (key, value) in values {
      output = output.replacingOccurrences(of: "{{\(key)}}", with: value)
    }
    return output
  }

  private static var dayCache: [String: Date] = [:]

  static func day(_ iso: String) -> Date {
    if let cached = dayCache[iso] { return cached }
    var components = DateComponents()
    let parts = iso.split(separator: "-").compactMap { Int($0) }
    if parts.count == 3 {
      components.year = parts[0]
      components.month = parts[1]
      components.day = parts[2]
      components.hour = 12
    }
    let date = Calendar.current.date(from: components) ?? Date()
    dayCache[iso] = date
    return date
  }

  static func monthDay(_ date: Date, locale: String) -> String {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: locale)
    formatter.setLocalizedDateFormatFromTemplate("MMMd")
    return formatter.string(from: date)
  }

  static func weekday(_ date: Date, locale: String) -> String {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: locale)
    formatter.setLocalizedDateFormatFromTemplate("EEE")
    return formatter.string(from: date)
  }

  static func clockTime(_ date: Date, locale: String) -> String {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: locale)
    formatter.setLocalizedDateFormatFromTemplate("EEE HH:mm")
    return formatter.string(from: date)
  }
}

enum Logos {
  private static var cache: [String: NSImage] = [:]

  static let cindySentinel = "cindy:mark"

  static func image(_ svg: String) -> NSImage? {
    if let cached = cache[svg] { return cached }
    let source = svg == cindySentinel
      ? "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"24\" height=\"24\" viewBox=\"0 0 24 24\"><path fill=\"#000\" fill-rule=\"evenodd\" d=\"\(cindyMarkPath)\"/></svg>"
      : svg
    guard let data = source.data(using: .utf8), let image = NSImage(data: data) else { return nil }
    image.isTemplate = true
    cache[svg] = image
    return image
  }

  static func statusIcon(dark: Bool, controlled: Bool = false) -> NSImage? {
    if controlled { return dark ? darkControlledStatusIcon : lightControlledStatusIcon }
    return dark ? darkStatusIcon : lightStatusIcon
  }

  private static let lightStatusIcon = makeStatusIcon(dark: false)
  private static let darkStatusIcon = makeStatusIcon(dark: true)
  private static let lightControlledStatusIcon = makeStatusIcon(dark: false, controlled: true)
  private static let darkControlledStatusIcon = makeStatusIcon(dark: true, controlled: true)

  private static func makeStatusIcon(dark: Bool, controlled: Bool = false) -> NSImage? {
    let silhouette = dark ? "#ffffff" : "#000000"
    let strand = dark ? "#686868" : "#bdbdbd"
    let earring = "M 10.22879,11.96118 L 13.40721,13.91787 L 13.40721,14.65125 L 10.22879,16.60782 L 10.22879,15.50708 L 12.30648,14.28390 L 10.22879,13.06192 L 10.22879,11.96118 Z"
    let hairStrands = """
    <path fill="\(strand)" fill-opacity="0.58" d="
    M 17.700,4.600 L 17.423,4.473 L 17.142,4.366 L 16.861,4.275 L 16.578,4.200 L 16.295,4.139 L 16.012,4.094
    L 15.729,4.063 L 15.446,4.047 L 15.164,4.044 L 14.883,4.056 L 14.604,4.081 L 14.327,4.119 L 14.051,4.171
    L 13.779,4.235 L 13.509,4.311 L 13.243,4.399 L 12.980,4.498 L 12.721,4.609 L 12.466,4.730 L 12.216,4.862
    L 11.970,5.003 L 11.730,5.154 L 11.494,5.314 L 11.264,5.482 L 11.040,5.658 L 10.822,5.843 L 10.610,6.034
    L 10.404,6.233 L 10.205,6.438 L 10.012,6.649 L 9.826,6.865 L 9.647,7.087 L 9.476,7.313 L 9.312,7.544 L
    9.156,7.779 L 9.007,8.017 L 8.866,8.259 L 8.734,8.503 L 8.611,8.750 L 8.500,9.000 L 8.500,9.000 L
    8.651,8.772 L 8.805,8.546 L 8.965,8.321 L 9.129,8.100 L 9.300,7.882 L 9.475,7.668 L 9.656,7.458 L
    9.842,7.252 L 10.033,7.051 L 10.229,6.855 L 10.429,6.663 L 10.634,6.477 L 10.842,6.297 L 11.055,6.122 L
    11.272,5.954 L 11.493,5.792 L 11.717,5.636 L 11.944,5.488 L 12.175,5.347 L 12.409,5.213 L 12.647,5.088 L
    12.887,4.970 L 13.130,4.860 L 13.377,4.760 L 13.626,4.668 L 13.878,4.585 L 14.132,4.512 L 14.390,4.449 L
    14.650,4.396 L 14.914,4.353 L 15.180,4.322 L 15.448,4.302 L 15.720,4.294 L 15.994,4.298 L 16.271,4.315 L
    16.551,4.345 L 16.834,4.389 L 17.120,4.446 L 17.408,4.517 L 17.700,4.600 Z
    "/>
    <path fill="\(strand)" fill-opacity="0.48" d="
    M 7.600,10.600 L 7.481,10.754 L 7.369,10.910 L 7.262,11.064 L 7.160,11.219 L 7.063,11.372 L 6.971,11.525
    L 6.883,11.677 L 6.800,11.829 L 6.722,11.980 L 6.649,12.130 L 6.581,12.280 L 6.519,12.429 L 6.461,12.577
    L 6.409,12.724 L 6.362,12.871 L 6.321,13.018 L 6.285,13.163 L 6.255,13.308 L 6.230,13.452 L 6.212,13.595
    L 6.199,13.737 L 6.192,13.877 L 6.192,14.017 L 6.197,14.155 L 6.209,14.292 L 6.226,14.428 L 6.250,14.561
    L 6.280,14.693 L 6.316,14.823 L 6.357,14.951 L 6.405,15.077 L 6.459,15.200 L 6.519,15.322 L 6.584,15.441
    L 6.655,15.557 L 6.732,15.671 L 6.815,15.783 L 6.903,15.892 L 6.998,15.998 L 7.100,16.100 L 7.100,16.100
    L 7.028,15.976 L 6.959,15.854 L 6.895,15.732 L 6.837,15.611 L 6.784,15.489 L 6.736,15.368 L 6.693,15.247
    L 6.655,15.126 L 6.621,15.005 L 6.593,14.883 L 6.568,14.762 L 6.549,14.640 L 6.533,14.517 L 6.522,14.393
    L 6.515,14.269 L 6.512,14.144 L 6.512,14.018 L 6.517,13.890 L 6.526,13.761 L 6.538,13.630 L 6.555,13.498
    L 6.575,13.364 L 6.599,13.229 L 6.627,13.091 L 6.658,12.952 L 6.694,12.810 L 6.734,12.667 L 6.777,12.521
    L 6.824,12.373 L 6.876,12.223 L 6.931,12.071 L 6.990,11.917 L 7.053,11.760 L 7.120,11.601 L 7.191,11.441
    L 7.266,11.277 L 7.345,11.112 L 7.427,10.944 L 7.513,10.774 L 7.600,10.600 Z
    "/>
    <path fill="\(strand)" fill-opacity="0.36" d="
    M 9.500,12.300 L 9.421,12.437 L 9.350,12.576 L 9.284,12.718 L 9.224,12.860 L 9.168,13.003 L 9.118,13.147
    L 9.072,13.292 L 9.032,13.438 L 8.996,13.584 L 8.965,13.730 L 8.939,13.876 L 8.919,14.022 L 8.902,14.168
    L 8.891,14.313 L 8.885,14.458 L 8.883,14.602 L 8.886,14.745 L 8.894,14.887 L 8.906,15.028 L 8.923,15.168
    L 8.945,15.305 L 8.971,15.441 L 9.001,15.576 L 9.036,15.708 L 9.075,15.837 L 9.118,15.965 L 9.165,16.089
    L 9.216,16.211 L 9.271,16.331 L 9.329,16.447 L 9.392,16.559 L 9.457,16.669 L 9.527,16.775 L 9.599,16.877
    L 9.675,16.975 L 9.754,17.069 L 9.836,17.159 L 9.920,17.245 L 10.008,17.326 L 10.100,17.400 L
    10.100,17.400 L 10.030,17.306 L 9.960,17.210 L 9.894,17.113 L 9.829,17.013 L 9.768,16.911 L 9.709,16.806
    L 9.653,16.700 L 9.600,16.591 L 9.550,16.479 L 9.502,16.366 L 9.457,16.251 L 9.414,16.133 L 9.375,16.014
    L 9.338,15.893 L 9.304,15.770 L 9.273,15.646 L 9.244,15.520 L 9.219,15.392 L 9.196,15.263 L 9.177,15.132
    L 9.160,15.000 L 9.146,14.867 L 9.135,14.732 L 9.128,14.596 L 9.124,14.459 L 9.123,14.321 L 9.125,14.182
    L 9.131,14.041 L 9.140,13.900 L 9.153,13.758 L 9.170,13.615 L 9.191,13.471 L 9.215,13.327 L 9.244,13.182
    L 9.276,13.036 L 9.313,12.890 L 9.354,12.743 L 9.399,12.596 L 9.448,12.449 L 9.500,12.300 Z
    "/>
    <path fill="\(strand)" fill-opacity="0.52" d="
    M 18.000,7.700 L 17.877,7.640 L 17.751,7.591 L 17.621,7.550 L 17.489,7.517 L 17.355,7.493 L 17.220,7.476
    L 17.082,7.467 L 16.944,7.465 L 16.805,7.471 L 16.665,7.484 L 16.524,7.504 L 16.384,7.530 L 16.244,7.564
    L 16.105,7.603 L 15.966,7.649 L 15.828,7.701 L 15.691,7.758 L 15.555,7.821 L 15.421,7.889 L 15.289,7.962
    L 15.158,8.040 L 15.029,8.122 L 14.903,8.209 L 14.779,8.299 L 14.657,8.394 L 14.537,8.491 L 14.420,8.593
    L 14.306,8.697 L 14.195,8.804 L 14.087,8.913 L 13.982,9.025 L 13.880,9.139 L 13.782,9.255 L 13.687,9.372
    L 13.595,9.491 L 13.507,9.611 L 13.423,9.731 L 13.344,9.853 L 13.268,9.975 L 13.200,10.100 L
    13.200,10.100 L 13.300,10.000 L 13.400,9.898 L 13.501,9.795 L 13.604,9.694 L 13.710,9.593 L 13.817,9.492
    L 13.926,9.393 L 14.037,9.295 L 14.149,9.198 L 14.263,9.102 L 14.378,9.009 L 14.495,8.917 L 14.613,8.827
    L 14.731,8.739 L 14.851,8.653 L 14.972,8.570 L 15.093,8.489 L 15.215,8.411 L 15.338,8.335 L 15.461,8.263
    L 15.585,8.194 L 15.709,8.128 L 15.833,8.065 L 15.958,8.006 L 16.083,7.951 L 16.208,7.900 L 16.333,7.853
    L 16.459,7.810 L 16.584,7.772 L 16.710,7.738 L 16.837,7.709 L 16.963,7.685 L 17.090,7.666 L 17.218,7.653
    L 17.346,7.646 L 17.475,7.644 L 17.604,7.649 L 17.735,7.660 L 17.866,7.678 L 18.000,7.700 Z
    "/>
    """
    let svg = """
    <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 18 18">
      <defs><mask id="control-dot-cutout"><rect width="18" height="18" fill="white"/>
        \(controlled ? "<circle cx=\"4.5\" cy=\"4.5\" r=\"3.25\" fill=\"black\"/>" : "")
      </mask></defs>
      <g mask="url(#control-dot-cutout)">
      <g transform="translate(-0.765 -0.445) scale(0.8157)">
        <path fill="\(silhouette)" fill-rule="evenodd" d="\(cindySilhouettePath) \(earring)"/>
        \(hairStrands)
      </g>
      </g>
      \(controlled ? "<circle cx=\"4.5\" cy=\"4.5\" r=\"2.5\" fill=\"\(Palette.remoteControlHex)\"/>" : "")
    </svg>
    """
    guard let data = svg.data(using: .utf8), let image = NSImage(data: data) else { return nil }
    image.isTemplate = false
    image.size = NSSize(width: 18, height: 18)
    image.accessibilityDescription = "Cindy"
    return image
  }
}

struct LogoView: View {
  let svg: String
  var size: CGFloat = 13
  var color: Color = Palette.ink

  var body: some View {
    if let image = Logos.image(svg) {
      Image(nsImage: image)
        .renderingMode(.template)
        .resizable()
        .interpolation(.high)
        .aspectRatio(contentMode: .fit)
        .frame(width: size, height: size)
        .foregroundStyle(color)
    } else {
      Color.clear.frame(width: size, height: size)
    }
  }
}

enum Page: Equatable {
  case main
  case detail(String)
  case usage
  case manage
  case devices
}

enum UsageList: String {
  case tasks
  case plans
}

enum UsageLens: String {
  case models
  case engines
}

@MainActor
final class MenubarStore: ObservableObject {
  @Published var view: MBView?
  @Published var page: Page = .main
  @Published var fillToken = 0
  @Published var refreshing = false
  @Published var usageRange = 30
  @Published var usageList: UsageList = .tasks
  @Published var usageLens: UsageLens = .models
  @Published var tasksExpanded = false
  @Published var runningExpanded = false
  @Published var draftOrder: [String]?
  @Published var mainContentHeight: CGFloat = 0
  @Published var narrowWidth: CGFloat = StatusController.narrowWidth
  @Published var detailContentHeight: CGFloat = 0
  @Published var usageContentHeight: CGFloat = 0
  @Published var manageContentHeight: CGFloat = 0
  @Published var devicesContentHeight: CGFloat = 0
  @Published var offlineDevicesShown = false
  @Published var shakeId: String?
  @Published var short = false
  @Published var panelVisible = false
  @Published var routeScope: String?
  @Published var routePath: [String] = []
  @Published var routeMotion: RouteMotion = .open
  @Published var routeCollapsing = false
  @Published var showingExpiring = false
  @Published var detailGroupId: String? = nil
  @Published var detailOpenToken: Int = 0
  var routeScopeHeld = false
  @Published var openPools: Set<String> = []

  var strings: [String: String] { view?.strings ?? [:] }

  func s(_ key: String) -> String { strings[key] ?? key }

  func s(_ key: String, _ values: [String: String]) -> String {
    var resolved = key
    if let n = values["n"], let count = Int(n) {
      let variant = "\(key)_\(count == 1 ? "one" : "other")"
      if strings[variant] != nil { resolved = variant }
    }
    return Fmt.template(s(resolved), values)
  }

  func counted(_ key: String, _ n: Int, legacy: String) -> String {
    strings[key] != nil || strings["\(key)_other"] != nil ? s(key, ["n": String(n)]) : "\(s(legacy)) \(n)"
  }

  var locale: String { view?.locale ?? "en" }

  var shouldReduceMotion: Bool {
    cindyEffectiveReduceMotion(
      system: NSWorkspace.shared.accessibilityDisplayShouldReduceMotion,
      preference: view?.motionPreference
    )
  }

  func resetMainPage() {
    tasksExpanded = false
    runningExpanded = false
    offlineDevicesShown = false
    openPools = []
  }

  func togglePool(_ id: String) {
    let change = {
      if self.openPools.contains(id) { self.openPools.remove(id) } else { self.openPools.insert(id) }
    }
    if shouldReduceMotion { change() } else { withAnimation(Motion.page, change) }
  }

  func activityTime(_ activity: MBActivity, now: Date) -> String {
    if activity.phase == "running", let started = activity.startedAtMs {
      return Fmt.clock(max(0, now.timeIntervalSince1970 - started / 1000))
    }
    return ago(activity.lastActivityAtMs, now: now)
  }

  func ago(_ ms: Double, now: Date) -> String {
    let minutes = max(0, Int((now.timeIntervalSince1970 - ms / 1000) / 60))
    if minutes < 1 { return s("activityNow") }
    if minutes < 60 { return s("activityMinutes", ["n": String(minutes)]) }
    if minutes < 1440 { return s("activityHours", ["n": String(minutes / 60)]) }
    return s("activityDays", ["n": String(minutes / 1440)])
  }

  func apply(_ next: MBView) {
    Fmt.symbol = next.moneySymbol
    Fmt.taskSymbol = next.taskMoneySymbol ?? next.moneySymbol
    PanelDesign.current = next.presentation
    let previousRouting = view?.routing
    view = next
    if refreshing { refreshing = false }
    if let draft = draftOrder, draft == next.settings.order || draftMatches(next) {
      draftOrder = nil
    }
    if case .detail(let id) = page, next.details[id] == nil { page = .main }
    if next.gate != nil, page == .usage { page = .main }
    if page == .devices, next.gate != nil || (next.devices ?? []).isEmpty { page = .main }
    reconcileRoute(next.routing, previous: previousRouting)
    let activeExpiring: [MBExpiringItem] = next.routing.flatMap { routing in
      allModelsShown(routing) ? next.expiringItems ?? [] : routeLayer(routing)?.expiringItems
    } ?? next.expiringItems ?? []
    if showingExpiring && activeExpiring.isEmpty { showingExpiring = false }
    let width = Self.narrowWidth(tubes: next.gate == nil ? Self.widestLayer(next) : 0)
    if width != narrowWidth { narrowWidth = width }
  }

  private static func widestLayer(_ view: MBView) -> Int {
    guard let routing = view.routing else { return view.sources.filter { $0.fill != nil }.count }
    let measured: ([String]) -> Int = { ids in ids.filter { routing.nodes[$0]?.cell.fill != nil }.count }
    let tubes = max(routing.scopes.map { measured($0.nodeIds) }.max() ?? 0, routing.nodes.values.map { measured($0.childIds) }.max() ?? 0)
    return routing.allModels != nil ? max(tubes, 5) : tubes
  }

  private func reconcileRoute(_ routing: MBRouting?, previous: MBRouting?) {
    guard let routing else {
      if routeScope != nil { routeScope = nil }
      if !routePath.isEmpty { routePath = [] }
      return
    }
    if let scope = routeScope, !routing.scopes.contains(where: { $0.id == scope }),
       !(scope == Self.allModelsScope && routing.allModels != nil) { routeScope = nil }
    if panelVisible, routeScope == nil, let previous, !allModelsShown(previous), allModelsShown(routing) {
      let onScreen = routeLayer(previous)?.scope.id
      routeScope = routing.scopes.first(where: { $0.id == onScreen })?.id ?? routing.scopes.first?.id
      routeScopeHeld = true
    }
    let resolved = allModelsShown(routing) ? [] : routeLayer(routing)?.crumbs.map(\.id) ?? []
    if resolved != routePath { routePath = resolved }
  }

  func routeLayer(_ routing: MBRouting) -> RouteLayer? {
    guard let scope = routing.scopes.first(where: { $0.id == (routeScope ?? routing.defaultScope) }) ?? routing.scopes.first else { return nil }
    var crumbs: [MBRouteNode] = []
    var ids = scope.nodeIds
    for id in routePath {
      guard ids.contains(id), let node = routing.nodes[id], !node.childIds.isEmpty else { break }
      crumbs.append(node)
      ids = node.childIds
    }
    return RouteLayer(scope: scope, crumbs: crumbs, nodes: ids.compactMap { routing.nodes[$0] })
  }

  private func animateRoute(_ motion: RouteMotion, _ change: () -> Void) {
    routeMotion = motion
    if shouldReduceMotion { change() } else { withAnimation(Motion.route, change) }
  }

  static let allModelsScope = "all"

  func allModelsShown(_ routing: MBRouting) -> Bool {
    routing.allModels != nil && (routeScope ?? routing.defaultScope) == Self.allModelsScope
  }

  func scopeTabs(_ routing: MBRouting) -> [ScopeTab] {
    routing.scopes.map { ScopeTab(id: $0.id, label: $0.label) }
      + (routing.allModels.map { [ScopeTab(id: Self.allModelsScope, label: $0.label)] } ?? [])
  }

  func selectRouteScope(_ id: String) {
    guard let routing = view?.routing,
          let current = allModelsShown(routing) ? Self.allModelsScope : routeLayer(routing)?.scope.id,
          current != id || showingExpiring,
          id != Self.allModelsScope || routing.allModels != nil else { return }
    let order = scopeTabs(routing).map(\.id)
    let forward = (order.firstIndex(of: id) ?? 0) >= (order.firstIndex(of: current) ?? 0)
    routeScopeHeld = false
    animateRoute(.scope(forward: forward)) {
      showingExpiring = false
      routeScope = id
      routePath = []
    }
    if current != id { Bridge.emitSettings(["routingScope": id]) }
  }

  func openExpiring() {
    guard !showingExpiring else { return }
    let change = { self.showingExpiring = true }
    if shouldReduceMotion { change() } else { withAnimation(Motion.route, change) }
  }

  func closeExpiring() {
    guard showingExpiring else { return }
    let change = { self.showingExpiring = false }
    if shouldReduceMotion { change() } else { withAnimation(Motion.route, change) }
  }

  func openDetail(_ id: String, groupId: String? = nil) {
    detailGroupId = groupId
    detailOpenToken += 1
    go(.detail(id))
  }

  static let routeInset: CGFloat = 16
  static func routeSpacing(columns: Int) -> CGFloat { columns > 6 ? 4 : 8 }

  func routeColumnCenters(_ columns: Int) -> [CGFloat] {
    guard columns > 0 else { return [] }
    let spacing = Self.routeSpacing(columns: columns)
    let column = (narrowWidth - Self.routeInset * 2 - spacing * CGFloat(columns - 1)) / CGFloat(columns)
    return (0..<columns).map { Self.routeInset + column / 2 + CGFloat($0) * (column + spacing) }
  }

  func routeOrigin(of layer: RouteLayer) -> CGFloat? {
    guard let parent = layer.parent, let routing = view?.routing else { return nil }
    let above = layer.crumbs.count > 1 ? layer.crumbs[layer.crumbs.count - 2].childIds : layer.scope.nodeIds
    let tubes = above.filter { routing.nodes[$0]?.cell.fill != nil }
    guard let index = tubes.firstIndex(of: parent.id) else { return nil }
    return routeColumnCenters(tubes.count)[index]
  }

  func openRoute(_ node: MBRouteNode) {
    guard !routeCollapsing else { return }
    if !node.childIds.isEmpty {
      animateRoute(.drill) {
        showingExpiring = false
        routePath.append(node.id)
      }
    } else if let detail = node.detailId, view?.details[detail] != nil {
      openDetail(detail, groupId: node.detailGroupId)
    }
  }

  func popRoute(to depth: Int? = nil) {
    if showingExpiring {
      let target = depth ?? routePath.count
      if target >= routePath.count {
        closeExpiring()
        return
      }
      showingExpiring = false
      finishPop(to: max(0, target))
      return
    }
    guard !routePath.isEmpty, !routeCollapsing else { return }
    let target = max(0, min(depth ?? routePath.count - 1, routePath.count - 1))
    let layer = view?.routing.flatMap { routeLayer($0) }
    let gathers = target == routePath.count - 1
      && layer.map { routeOrigin(of: $0) != nil && $0.nodes.contains { $0.cell.fill != nil } } == true
      && !shouldReduceMotion
    guard gathers else { finishPop(to: target); return }
    withAnimation(Motion.routeMerge) { routeCollapsing = true }
    DispatchQueue.main.asyncAfter(deadline: .now() + Motion.routeMergeDuration) { [weak self] in
      guard let self, self.routeCollapsing else { return }
      self.finishPop(to: min(target, max(0, self.routePath.count - 1)))
    }
  }

  private func finishPop(to target: Int) {
    guard target < routePath.count else { routeCollapsing = false; return }
    animateRoute(.pop(hero: routePath[target])) {
      routePath = Array(routePath.prefix(target))
      routeCollapsing = false
    }
  }

  static func narrowWidth(tubes: Int) -> CGFloat {
    switch tubes {
    case ...2: return PanelDesign.metric("widthTwo", 320)
    case 3: return PanelDesign.metric("widthThree", 332)
    case 4: return PanelDesign.metric("widthFour", 350)
    default: return StatusController.narrowWidth
    }
  }

  private func draftMatches(_ next: MBView) -> Bool {
    guard let draft = draftOrder else { return false }
    return next.manage.map(\.id) == draft
  }

  func go(_ next: Page) {
    if next != .main { routeMotion = .open }
    if shouldReduceMotion { page = next } else { withAnimation(Motion.page) { page = next } }
  }

  func refresh() {
    guard !refreshing else { return }
    refreshing = true
    Bridge.emit(["type": "refresh"])
    DispatchQueue.main.asyncAfter(deadline: .now() + 4) { [weak self] in
      self?.refreshing = false
    }
  }

  var manageRows: [MBManageRow] {
    guard let view else { return [] }
    guard let draft = draftOrder else { return view.manage }
    let byId = Dictionary(uniqueKeysWithValues: view.manage.map { ($0.id, $0) })
    return draft.compactMap { byId[$0] }
  }

  func move(_ id: String, into target: String) {
    var order = manageRows.map(\.id)
    guard let from = order.firstIndex(of: id), let to = order.firstIndex(of: target), from != to else { return }
    order.remove(at: from)
    order.insert(id, at: to)
    if shouldReduceMotion { draftOrder = order } else { withAnimation(.spring(response: 0.3, dampingFraction: 0.86)) { draftOrder = order } }
  }

  func moveBy(_ id: String, offset: Int) {
    var order = manageRows.map(\.id)
    guard let from = order.firstIndex(of: id) else { return }
    let to = from + offset
    guard to >= 0, to < order.count else { return }
    order.swapAt(from, to)
    if shouldReduceMotion { draftOrder = order } else { withAnimation(.spring(response: 0.3, dampingFraction: 0.86)) { draftOrder = order } }
    commitOrder()
  }

  func commitOrder() {
    guard let draft = draftOrder else { return }
    Bridge.emitSettings(["order": draft])
  }

  func toggleHidden(_ row: MBManageRow) {
    guard let view else { return }
    var hidden = Set(view.settings.hidden)
    var shown = Set(view.settings.shown)
    if row.hidden {
      hidden.remove(row.id)
      shown.insert(row.id)
    } else {
      let visibleCount = view.manage.filter { !$0.hidden }.count
      if visibleCount <= 1 {
        shakeId = row.id
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { [weak self] in self?.shakeId = nil }
        return
      }
      hidden.insert(row.id)
      shown.remove(row.id)
    }
    Bridge.emitSettings(["hidden": Array(hidden).sorted(), "shown": Array(shown).sorted()])
  }
}

@MainActor
enum StatusButtonPresentation {
  static func update(_ button: NSButton, view: MBView?) {
    updateIcon(button, controlled: view?.remotelyControlled == true)
    let text = view?.statusTitle ?? ""
    let title = text.isEmpty ? "" : "\u{2009}" + text
    if button.attributedTitle.string != title {
      button.attributedTitle = NSAttributedString(
        string: title,
        attributes: text.isEmpty ? [:] : [
          .font: NSFont.monospacedDigitSystemFont(ofSize: 13, weight: .regular),
          .baselineOffset: 0,
        ]
      )
    }
    let position: NSControl.ImagePosition = text.isEmpty ? .imageOnly : .imageLeading
    if button.imagePosition != position { button.imagePosition = position }
    let label = text.isEmpty ? "Cindy" : "Cindy, \(text)"
    if button.accessibilityLabel() != label { button.setAccessibilityLabel(label) }
    let tooltip = view?.headlinePrimary
    if button.toolTip != tooltip { button.toolTip = tooltip }
  }

  static func updateIcon(_ button: NSButton, controlled: Bool) {
    let dark = button.effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
    let image = Logos.statusIcon(dark: dark, controlled: controlled)
    if button.image !== image { button.image = image }
  }
}

final class MenubarPanel: NSPanel {
  override var canBecomeKey: Bool { true }
  override var canBecomeMain: Bool { false }
}

final class PanelBackgroundView: NSVisualEffectView {
  static var radius: CGFloat { PanelGlass.on ? PanelGlass.radius : PanelDesign.metric("panelRadius", 20) }

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    material = .popover
    blendingMode = .behindWindow
    state = .active
    maskImage = PanelBackgroundView.mask(radius: PanelBackgroundView.radius)
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) is unavailable") }

  static func mask(radius: CGFloat) -> NSImage {
    let edge = radius * 2 + 1
    let image = NSImage(size: NSSize(width: edge, height: edge), flipped: false) { rect in
      NSColor.black.setFill()
      NSBezierPath(roundedRect: rect, xRadius: radius, yRadius: radius).fill()
      return true
    }
    image.capInsets = NSEdgeInsets(top: radius, left: radius, bottom: radius, right: radius)
    image.resizingMode = .stretch
    return image
  }
}

@MainActor
final class StatusController: NSObject, NSWindowDelegate {
  static var narrowWidth: CGFloat { PanelDesign.metric("widthMany", 368) }
  private static let screenGap: CGFloat = 6
  private static let sideMargin: CGFloat = 12
  private static var shortScreenHeight: CGFloat { PanelDesign.metric("shortScreenHeight", 1000) }
  private static var heightShare: CGFloat { PanelDesign.metric("heightShare", 0.86) }
  var forceShort = false
  var pinned = false
  var previewLeft = false

  let store: MenubarStore
  private let statusItem: NSStatusItem
  private var statusAppearanceObservation: NSKeyValueObservation?
  private var panel: MenubarPanel?
  private var hosting: NSHostingView<PanelRoot>?
  private var transparencyObserver: NSObjectProtocol?
  private var outsideMonitor: Any?
  private var keyMonitor: Any?
  private var cancellables = Set<AnyCancellable>()
  private(set) var isOpen = false
  private var closing = false
  private var openRetries = 0
  private var openAnimating = false
  private var closedByStatusPressAt: TimeInterval?

  init(store: MenubarStore) {
    self.store = store
    statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    super.init()
    statusItem.autosaveName = "cindy.menubar.primary"
    if let button = statusItem.button {
      statusAppearanceObservation = button.observe(\.effectiveAppearance, options: [.initial, .new]) { [weak self] _, _ in
        MainActor.assumeIsolated {
          self?.updateStatusIcon()
        }
      }
      button.imagePosition = .imageLeading
      button.target = self
      button.action = #selector(toggle)
      button.sendAction(on: [.leftMouseUp, .rightMouseUp])
      button.setAccessibilityLabel("Cindy")
    }
    transparencyObserver = NSWorkspace.shared.notificationCenter.addObserver(
      forName: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification, object: nil, queue: .main
    ) { [weak self] _ in
      MainActor.assumeIsolated { self?.rebuildPanelIfLookChanged() }
    }
    store.$view
      .receive(on: RunLoop.main)
      .sink { [weak self] _ in self?.updateStatusTitle() }
      .store(in: &cancellables)
    store.$page
      .removeDuplicates()
      .receive(on: RunLoop.main)
      .sink { [weak self] page in self?.layoutPanel(for: page, animated: true) }
      .store(in: &cancellables)
    store.$mainContentHeight
      .removeDuplicates()
      .receive(on: RunLoop.main)
      .sink { [weak self] _ in
        guard let self, self.isOpen else { return }
        self.layoutPanel(for: self.store.page, animated: false)
      }
      .store(in: &cancellables)
    store.$narrowWidth
      .removeDuplicates()
      .dropFirst()
      .receive(on: RunLoop.main)
      .sink { [weak self] _ in
        guard let self, self.isOpen else { return }
        self.layoutPanel(for: self.store.page, animated: true)
      }
      .store(in: &cancellables)
    store.$manageContentHeight
      .removeDuplicates()
      .receive(on: RunLoop.main)
      .sink { [weak self] _ in
        guard let self, self.isOpen, self.store.page == .manage else { return }
        self.layoutPanel(for: .manage, animated: true)
      }
      .store(in: &cancellables)
    store.$devicesContentHeight
      .removeDuplicates()
      .receive(on: RunLoop.main)
      .sink { [weak self] _ in
        guard let self, self.isOpen, self.store.page == .devices else { return }
        self.layoutPanel(for: .devices, animated: true)
      }
      .store(in: &cancellables)
    store.$detailContentHeight
      .removeDuplicates()
      .receive(on: RunLoop.main)
      .sink { [weak self] _ in
        guard let self, self.isOpen, case .detail = self.store.page else { return }
        self.layoutPanel(for: self.store.page, animated: true)
      }
      .store(in: &cancellables)
    store.$usageContentHeight
      .removeDuplicates()
      .receive(on: RunLoop.main)
      .sink { [weak self] _ in
        guard let self, self.isOpen, self.store.page == .usage else { return }
        self.layoutPanel(for: .usage, animated: true)
      }
      .store(in: &cancellables)
  }

  private func updateStatusTitle() {
    guard let button = statusItem.button else { return }
    StatusButtonPresentation.update(button, view: store.view)
  }

  private func updateStatusIcon() {
    guard let button = statusItem.button else { return }
    StatusButtonPresentation.updateIcon(button, controlled: store.view?.remotelyControlled == true)
  }

  @objc func toggle() {
    if let at = closedByStatusPressAt {
      closedByStatusPressAt = nil
      if ProcessInfo.processInfo.systemUptime - at < 0.6 { return }
    }
    isOpen ? close() : open()
  }

  func open() {
    guard !isOpen else { return }
    if statusAnchor() == nil && openRetries < 20 {
      openRetries += 1
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { [weak self] in self?.open() }
      return
    }
    openRetries = 0
    isOpen = true
    closing = false
    store.panelVisible = true
    let panel = ensurePanel()
    let screen = statusAnchor()?.screen ?? NSScreen.main ?? NSScreen.screens.first
    let short = forceShort || (screen.map { $0.visibleFrame.height < Self.shortScreenHeight } ?? false)
    if store.short != short { store.short = short }
    store.page = .main
    store.resetMainPage()
    if store.routeScopeHeld {
      store.routeScope = nil
      store.routeScopeHeld = false
    }
    store.routePath = []
    store.routeCollapsing = false
    store.showingExpiring = false
    store.detailGroupId = nil
    store.routeMotion = .open
    store.fillToken += 1
    layoutPanel(for: .main, animated: false)
    let target = panel.frame
    if store.shouldReduceMotion {
      panel.setFrame(target, display: true)
      panel.alphaValue = 1
      panel.makeKeyAndOrderFront(nil)
      openAnimating = false
    } else {
      panel.setFrame(target.offsetBy(dx: 0, dy: 6), display: false)
      panel.alphaValue = 0
      panel.makeKeyAndOrderFront(nil)
      openAnimating = true
      NSAnimationContext.runAnimationGroup({ context in
        context.duration = 0.22
        context.timingFunction = CAMediaTimingFunction(controlPoints: 0.22, 1, 0.36, 1)
        panel.animator().alphaValue = 1
        panel.animator().setFrame(target, display: true)
      }, completionHandler: { [weak self] in
        Task { @MainActor in
          guard let self else { return }
          self.openAnimating = false
          if self.isOpen { self.layoutPanel(for: self.store.page, animated: false) }
        }
      })
    }
    statusItem.button?.highlight(true)
    installMonitors()
    Bridge.emit(["type": "panel", "open": true])
  }

  func close() {
    guard isOpen, let panel else { return }
    isOpen = false
    closing = true
    removeMonitors()
    statusItem.button?.highlight(false)
    if store.shouldReduceMotion {
      panel.alphaValue = 0
      panel.orderOut(nil)
      closing = false
      store.panelVisible = false
      store.page = .main
      store.draftOrder = nil
    } else {
      NSAnimationContext.runAnimationGroup({ context in
        context.duration = 0.16
        context.timingFunction = CAMediaTimingFunction(name: .easeIn)
        panel.animator().alphaValue = 0
      }, completionHandler: { [weak self] in
        Task { @MainActor in
          guard let self, self.closing else { return }
          panel.orderOut(nil)
          self.closing = false
          self.store.panelVisible = false
          self.store.page = .main
          self.store.draftOrder = nil
        }
      })
    }
    Bridge.emit(["type": "panel", "open": false])
  }

  private func ensurePanel() -> MenubarPanel {
    if let panel { return panel }
    let panel = MenubarPanel(
      contentRect: NSRect(x: 0, y: 0, width: Self.narrowWidth, height: 600),
      styleMask: [.borderless, .nonactivatingPanel, .fullSizeContentView],
      backing: .buffered,
      defer: false
    )
    panel.isFloatingPanel = true
    panel.level = .popUpMenu
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient, .ignoresCycle]
    panel.isOpaque = false
    panel.backgroundColor = .clear
    panel.hasShadow = true
    panel.hidesOnDeactivate = false
    panel.isMovable = false
    panel.animationBehavior = .none
    panel.delegate = self

    PanelGlass.settle()
    let hosting = NSHostingView(rootView: PanelRoot(store: store, controller: self))
    hosting.translatesAutoresizingMaskIntoConstraints = true
    hosting.autoresizingMask = [.width, .height]
    hosting.sizingOptions = []
    if PanelGlass.on, let sheet = PanelGlass.sheet(frame: panel.contentLayoutRect, content: hosting) {
      sheet.autoresizingMask = [.width, .height]
      panel.contentView = sheet
      panel.hasShadow = false
    } else {
      let background = PanelBackgroundView(frame: panel.contentLayoutRect)
      background.autoresizingMask = [.width, .height]
      hosting.frame = background.bounds
      background.addSubview(hosting)
      panel.contentView = background
    }
    self.hosting = hosting
    self.panel = panel
    return panel
  }

  private func rebuildPanelIfLookChanged() {
    guard let panel, PanelGlass.wanted != PanelGlass.on else { return }
    if isOpen {
      removeMonitors()
      statusItem.button?.highlight(false)
      Bridge.emit(["type": "panel", "open": false])
    }
    if isOpen || closing {
      store.panelVisible = false
      store.page = .main
      store.draftOrder = nil
    }
    isOpen = false
    closing = false
    openAnimating = false
    panel.orderOut(nil)
    panel.delegate = nil
    hosting = nil
    self.panel = nil
  }

  private func statusAnchor() -> (rect: NSRect, screen: NSScreen)? {
    guard let button = statusItem.button, let buttonWindow = button.window else { return nil }
    let rect = buttonWindow.convertToScreen(button.convert(button.bounds, to: nil))
    guard rect.width > 0, rect.height > 0 else { return nil }
    let center = NSPoint(x: rect.midX, y: rect.midY)
    guard let screen = NSScreen.screens.first(where: { $0.frame.contains(center) }) else { return nil }
    return (rect, screen)
  }

  private func targetFrame(for page: Page) -> NSRect? {
    let buttonRect: NSRect
    let screen: NSScreen
    if let anchor = statusAnchor() {
      buttonRect = anchor.rect
      screen = anchor.screen
    } else {
      guard let main = NSScreen.main ?? NSScreen.screens.first else { return nil }
      screen = main
      let frame = main.frame
      buttonRect = NSRect(x: frame.maxX - store.narrowWidth / 2 - Self.sideMargin, y: main.visibleFrame.maxY, width: 0, height: 0)
    }
    let visible = screen.visibleFrame
    let top = min(buttonRect.minY, visible.maxY) - Self.screenGap
    let maxHeight = max(320, min(top - visible.minY - Self.sideMargin, (visible.height * Self.heightShare).rounded(.down)))
    let width = min(store.narrowWidth, visible.width - Self.sideMargin * 2)
    let right = min(visible.maxX - Self.sideMargin, buttonRect.midX + store.narrowWidth / 2)
    let x = previewLeft ? visible.minX + 64 : max(visible.minX + Self.sideMargin, right - width)
    var natural = store.mainContentHeight > 0 ? store.mainContentHeight : 640
    if case .detail = page { natural = max(natural, store.detailContentHeight) }
    if page == .usage, store.usageContentHeight > 0 { natural = store.usageContentHeight }
    if page == .manage, store.manageContentHeight > 0 { natural = store.manageContentHeight }
    if page == .devices, store.devicesContentHeight > 0 { natural = store.devicesContentHeight }
    let height = min(maxHeight, natural)
    return NSRect(x: x, y: top - height, width: width, height: height).insetBy(dx: -PanelGlass.bleed, dy: -PanelGlass.bleed)
  }

  func layoutPanel(for page: Page, animated: Bool) {
    guard let panel, isOpen, let target = targetFrame(for: page) else { return }
    if panel.frame.equalTo(target) { return }
    if openAnimating {
      NSAnimationContext.runAnimationGroup { context in
        context.duration = 0.18
        context.timingFunction = CAMediaTimingFunction(controlPoints: 0.22, 1, 0.36, 1)
        panel.animator().setFrame(target, display: true)
      }
      return
    }
    let widthChanged = abs(panel.frame.width - target.width) > 0.5
    let heightChanged = abs(panel.frame.height - target.height) > 0.5
    if animated && (widthChanged || heightChanged) && !store.shouldReduceMotion {
      NSAnimationContext.runAnimationGroup { context in
        context.duration = widthChanged ? 0.55 : 0.25
        context.timingFunction = CAMediaTimingFunction(controlPoints: 0.22, 1, 0.36, 1)
        context.allowsImplicitAnimation = true
        panel.animator().setFrame(target, display: true)
      }
    } else {
      panel.setFrame(target, display: true)
    }
  }

  private func installMonitors() {
    removeMonitors()
    outsideMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] _ in
      Task { @MainActor in
        guard let self, !self.pinned else { return }
        if self.statusAnchor()?.rect.contains(NSEvent.mouseLocation) == true {
          guard self.isOpen else { return }
          self.close()
          self.closedByStatusPressAt = ProcessInfo.processInfo.systemUptime
          return
        }
        self.close()
      }
    }
    keyMonitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown]) { [weak self] event in
      guard let self, self.isOpen else { return event }
      return self.handleKey(event) ? nil : event
    }
  }

  private func removeMonitors() {
    if let outsideMonitor { NSEvent.removeMonitor(outsideMonitor) }
    if let keyMonitor { NSEvent.removeMonitor(keyMonitor) }
    outsideMonitor = nil
    keyMonitor = nil
  }

  private func handleKey(_ event: NSEvent) -> Bool {
    let command = event.modifierFlags.contains(.command)
    let key = event.charactersIgnoringModifiers?.lowercased() ?? ""
    if event.keyCode == 53 {
      if store.page != .main { store.go(.main) }
      else if store.showingExpiring { store.closeExpiring() }
      else if !store.routePath.isEmpty { store.popRoute() }
      else { close() }
      return true
    }
    guard command else { return false }
    switch key {
    case "[":
      if store.page != .main { store.go(.main) }
      else if store.showingExpiring { store.closeExpiring() }
      else if !store.routePath.isEmpty { store.popRoute() }
      else { return false }
    case "r":
      store.refresh()
    case "o":
      openApp()
    case ",":
      store.go(.manage)
    case "w":
      close()
    default:
      return false
    }
    return true
  }

  func openApp() {
    Bridge.emit(["type": "open-app"])
    close()
  }

  func emitAndClose(_ payload: [String: Any]) {
    Bridge.emit(payload)
    close()
  }

  func windowDidResignKey(_ notification: Notification) {
    if let event = NSApp.currentEvent,
       event.type == .leftMouseDown || event.type == .rightMouseDown,
       let buttonWindow = statusItem.button?.window,
       event.window === buttonWindow {
      return
    }
    if isOpen && !pinned { close() }
  }

  func openForPreview(page: Page, route: [String] = [], pinned: Bool = false, ready: @escaping () -> Void) {
    self.pinned = pinned
    open()
    if let scope = route.first, !scope.isEmpty {
      store.routeScope = scope
      store.routePath = Array(route.dropFirst())
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { [weak self] in
      guard let self else { return }
      self.store.page = page
      self.layoutPanel(for: page, animated: false)
      ready()
    }
  }
}

struct PanelRoot: View {
  @ObservedObject var store: MenubarStore
  let controller: StatusController

  var body: some View {
    ZStack(alignment: .topTrailing) {
      if !store.panelVisible {
      } else if let view = store.view {
        pages(view)
      } else {
        ProgressView().controlSize(.small).frame(maxWidth: .infinity, maxHeight: .infinity)
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topTrailing)
    .background { PanelBackdrop() }
    .overlay {
      if !PanelGlass.on {
        RoundedRectangle(cornerRadius: PanelBackgroundView.radius, style: .circular)
          .strokeBorder(Palette.edge, lineWidth: 0.5)
          .allowsHitTesting(false)
      }
    }
    .clipShape(RoundedRectangle(cornerRadius: PanelBackgroundView.radius, style: PanelGlass.on ? .continuous : .circular))
    .foregroundStyle(Palette.ink)
    .environment(\.locale, Locale(identifier: store.locale))
    .environment(\.cindyMotionPreference, store.view?.motionPreference)
  }

  @ViewBuilder
  private func pages(_ view: MBView) -> some View {
    ZStack(alignment: .topTrailing) {
      if store.page == .main, view.gate != nil {
        GatePage(store: store, controller: controller)
          .frame(width: store.narrowWidth)
          .transition(.asymmetric(
            insertion: .offset(x: -store.narrowWidth * 0.3).combined(with: .opacity),
            removal: .offset(x: -store.narrowWidth * 0.3).combined(with: .opacity)
          ))
      } else if store.page == .main {
        MainPage(store: store, view: view, controller: controller)
          .frame(width: store.narrowWidth)
          .transition(.asymmetric(
            insertion: .offset(x: -store.narrowWidth * 0.3).combined(with: .opacity),
            removal: .offset(x: -store.narrowWidth * 0.3).combined(with: .opacity)
          ))
      }
      if case .detail(let id) = store.page, let detail = view.details[id] {
        DetailPage(store: store, detail: detail, initialGroupId: store.detailGroupId, openToken: store.detailOpenToken, controller: controller)
          .frame(width: store.narrowWidth)
          .transition(.move(edge: .trailing).combined(with: .opacity))
      }
      if store.page == .manage {
        ManagePage(store: store, view: view, controller: controller)
          .frame(width: store.narrowWidth)
          .transition(.move(edge: .trailing).combined(with: .opacity))
      }
      if store.page == .devices {
        DevicesPage(store: store, view: view, controller: controller)
          .frame(width: store.narrowWidth)
          .transition(.move(edge: .trailing).combined(with: .opacity))
      }
      if store.page == .usage {
        UsagePage(store: store, view: view, controller: controller)
          .frame(width: store.narrowWidth)
          .transition(.move(edge: .trailing).combined(with: .opacity))
      }
    }
  }
}

struct PanelBackdrop: View {
  var body: some View {
    ZStack {
      if PanelGlass.on { Palette.glassScrim } else { Palette.panelTint }
      RadialGradient(colors: [Palette.panelGlow, .clear], center: .topLeading, startRadius: 0, endRadius: 240)
      if !PanelGlass.on {
        RadialGradient(colors: [Palette.panelGlow2, .clear], center: UnitPoint(x: 1, y: 0.18), startRadius: 0, endRadius: 220)
      }
    }
    .allowsHitTesting(false)
  }
}

struct IconButton: View {
  let systemName: String
  let label: String
  var help: String? = nil
  var rotation: Double = 0
  let action: () -> Void
  @State private var hovering = false

  var body: some View {
    Button(action: action) {
      Image(systemName: systemName)
        .font(.system(size: 12, weight: .medium))
        .rotationEffect(.degrees(rotation))
        .frame(width: 28, height: 28)
        .foregroundStyle(hovering ? Palette.ink : Palette.ink2)
        .glassBacking(in: Circle(), interactive: true) { Circle().fill(hovering ? Palette.ink5 : .clear) }
        .contentShape(Circle())
    }
    .buttonStyle(.plain)
    .onHover { hovering in withAnimation(Motion.quick) { self.hovering = hovering } }
    .help(help ?? label)
    .accessibilityLabel(label)
  }
}

struct InkPillButton: View {
  let title: String
  var shortcut: String? = nil
  var height: CGFloat = 30
  var fullWidth = false
  var disabled = false
  var brandMark = false
  var replayToken = 0
  let action: () -> Void
  @State private var hovering = false

  var body: some View {
    Button(action: action) { Text(title) }
      .buttonStyle(InkPillStyle(title: title, shortcut: shortcut, height: height, fullWidth: fullWidth,
                                brandMark: brandMark, hovering: hovering, replayToken: replayToken))
      .disabled(disabled)
      .opacity(disabled ? 0.4 : 1)
      .onHover { hovering in withAnimation(Motion.quick) { self.hovering = hovering } }
  }
}

private struct InkPillStyle: ButtonStyle {
  @Environment(\.accessibilityReduceMotion) private var systemReduceMotion
  @Environment(\.cindyMotionPreference) private var motionPreference
  private var reduceMotion: Bool { cindyEffectiveReduceMotion(system: systemReduceMotion, preference: motionPreference) }
  let title: String
  let shortcut: String?
  let height: CGFloat
  let fullWidth: Bool
  let brandMark: Bool
  let hovering: Bool
  let replayToken: Int

  func makeBody(configuration: Configuration) -> some View {
    HStack(spacing: 8) {
      if brandMark {
        BrandPromptMark(replayToken: replayToken)
          .offset(x: reduceMotion ? 0 : configuration.isPressed ? 4 : hovering ? 2 : 0)
          .scaleEffect(x: !reduceMotion && configuration.isPressed ? 0.8 : 1, anchor: .trailing)
          .animation(configuration.isPressed ? .easeOut(duration: 0.12) : .spring(response: 0.35, dampingFraction: 0.6), value: configuration.isPressed)
          .animation(.spring(response: 0.35, dampingFraction: 0.6), value: hovering)
          .padding(.trailing, -2)
      }
      Text(title).font(.system(size: 12, weight: .semibold)).lineLimit(1)
      if let shortcut {
        Text(shortcut).font(.system(size: 12, weight: .medium)).opacity(0.55)
      }
    }
    .padding(.leading, brandMark ? 12 : 14)
    .padding(.trailing, 14)
    .frame(height: height)
    .frame(maxWidth: fullWidth ? .infinity : nil)
    .foregroundStyle(Palette.onInk)
    .background(Capsule().fill(Palette.cta))
    .overlay {
      if PanelGlass.on {
        Capsule().strokeBorder(
          LinearGradient(colors: [.white.opacity(0.42), .white.opacity(0.04)], startPoint: .top, endPoint: .bottom), lineWidth: 0.75)
      }
    }
    .contentShape(Capsule())
    .scaleEffect(configuration.isPressed ? 0.97 : 1)
    .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
  }
}

struct BrandPrompt: Shape {
  func path(in rect: CGRect) -> Path {
    let points: [(CGFloat, CGFloat)] = [
      (0, 0), (1, 0.4354), (1, 0.5636), (0, 1), (0, 0.6551), (0.352, 0.4995), (0, 0.3442),
    ]
    var path = Path()
    for (index, point) in points.enumerated() {
      let p = CGPoint(x: rect.minX + point.0 * rect.width, y: rect.minY + point.1 * rect.height)
      if index == 0 { path.move(to: p) } else { path.addLine(to: p) }
    }
    path.closeSubpath()
    return path
  }
}

struct BrandPromptMark: View {
  let replayToken: Int
  @Environment(\.accessibilityReduceMotion) private var systemReduceMotion
  @Environment(\.cindyMotionPreference) private var motionPreference
  private var reduceMotion: Bool { cindyEffectiveReduceMotion(system: systemReduceMotion, preference: motionPreference) }
  @State private var shown = true

  var body: some View {
    BrandPrompt()
      .fill(Palette.brand)
      .frame(width: 7, height: 11)
      .opacity(shown ? 1 : 0)
      .offset(x: shown ? 0 : -5)
      .accessibilityHidden(true)
      .onAppear { replay() }
      .onChange(of: replayToken) { replay() }
  }

  private func replay() {
    guard !reduceMotion else { shown = true; return }
    var transaction = Transaction()
    transaction.disablesAnimations = true
    withTransaction(transaction) { shown = false }
    DispatchQueue.main.async {
      withAnimation(.timingCurve(0.22, 1, 0.36, 1, duration: 0.7).delay(0.45)) { shown = true }
    }
  }
}

struct PressScaleStyle: ButtonStyle {
  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .scaleEffect(configuration.isPressed ? 0.97 : 1)
      .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
  }
}

struct Tile<Content: View>: View {
  var radius: CGFloat = PanelDesign.metric("tileRadius", 14)
  @ViewBuilder let content: Content

  var body: some View {
    content
      .background(RoundedRectangle(cornerRadius: radius, style: .circular).fill(Palette.tile))
      .overlay(RoundedRectangle(cornerRadius: radius, style: .circular).strokeBorder(Palette.line, lineWidth: 0.5))
  }
}

struct Hairline: View {
  var body: some View {
    Rectangle().fill(Palette.line).frame(height: 0.5)
  }
}

struct EdgeLine: View {
  let visible: Bool
  var body: some View {
    Rectangle().fill(Palette.line).frame(height: 0.5).opacity(visible ? 1 : 0)
      .animation(Motion.quick, value: visible)
  }
}

private struct ScrollOffsetKey: PreferenceKey {
  static var defaultValue: CGFloat = 0
  static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) { value = nextValue() }
}

private struct ContentHeightKey: PreferenceKey {
  static var defaultValue: CGFloat = 0
  static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) { value = max(value, nextValue()) }
}

struct TrackedScroll<Content: View>: View {
  @Binding var offset: CGFloat
  @Binding var contentHeight: CGFloat
  @ViewBuilder let content: Content
  private let space = UUID().uuidString

  var body: some View {
    GeometryReader { outer in
      ScrollView(.vertical, showsIndicators: false) {
        content
          .background(GeometryReader { inner in
            Color.clear
              .preference(key: ScrollOffsetKey.self, value: -inner.frame(in: .named(space)).minY)
              .preference(key: ContentHeightKey.self, value: inner.size.height)
          })
      }
      .coordinateSpace(name: space)
      .onPreferenceChange(ScrollOffsetKey.self) { offset = $0 }
      .onPreferenceChange(ContentHeightKey.self) { contentHeight = $0 }
      .frame(height: outer.size.height)
    }
  }
}

struct TubeView: View {
  let fill: Double?
  var cycleFill: Double? = nil
  let level: String
  let reserve: Bool
  var tint: Color? = nil
  var active = false
  var hovered = false
  let index: Int
  let fillToken: Int
  var height: CGFloat = 104
  var stackCount: Int = 1
  var entry: TubeEntry = .rise
  var fillAnimation: Animation = Motion.liquid
  @Environment(\.accessibilityReduceMotion) private var systemReduceMotion
  @Environment(\.cindyMotionPreference) private var motionPreference
  private var reduceMotion: Bool { cindyEffectiveReduceMotion(system: systemReduceMotion, preference: motionPreference) }
  @State private var shown = true
  @State private var openedAt: Date?
  @State private var rippleFrom: CGFloat = 0
  @State private var rippleGoal: CGFloat = 0
  @State private var rippleChangedAt: Date = .distantPast
  @State private var rippleEasing = false
  @State private var slosh = SloshProfile.random()
  @State private var nudgedAt: Date?
  @State private var nudgeDirection: CGFloat = 1

  private static let inset: CGFloat = 3
  private static let outerRadius: CGFloat = 13
  private static let settleLanding: Double = 0.26
  private static let rippleAmplitude: CGFloat = 1.5

  private static let arrival: Double = 0.5
  private static let sloshTilt: CGFloat = 5.0
  private static let riseShiver: CGFloat = 0.3
  private static let riseRock: CGFloat = 1.1
  private static let riseRockPeriod: Double = 0.34
  private static let sloshDuration: Double = 4.6
  private static let nudgeTilt: CGFloat = 1.7
  private static let nudgePeriod: Double = 0.72
  private static let nudgeDecay: Double = 0.5
  private static let nudgeDuration: Double = 2.2

  private var stackLayers: Int {
    guard fill != nil else { return 0 }
    if stackCount >= 3 { return 2 }
    if stackCount == 2 { return 1 }
    return 0
  }

  var body: some View {
    let wellHeight = height - Self.inset * 2
    let fraction = max(0, min(1, fill ?? 0))
    let cycleFraction = max(0, min(1, cycleFill ?? 0))
    let liquid = fraction > 0 ? max(3, fraction * wellHeight) : 0
    let cycleHeight = cycleFraction > fraction + 0.01 ? min(wellHeight, max(liquid + 3, cycleFraction * wellHeight)) : 0
    let warn = tint == nil ? Palette.level(level) : nil
    ZStack {
      if fill == nil {
        RoundedRectangle(cornerRadius: Self.outerRadius, style: .circular)
          .strokeBorder(Palette.ink4, style: StrokeStyle(lineWidth: 1.5, dash: [4, 3]))
      } else {
        if !PanelGlass.on {
          RoundedRectangle(cornerRadius: Self.outerRadius, style: .circular)
            .fill(LinearGradient(colors: [Palette.wellTop, Palette.wellBottom], startPoint: .top, endPoint: .bottom)
              .shadow(.inner(color: Palette.wellShade, radius: 2.5, y: 1)))
        }
        if reserve {
          HatchPattern()
            .stroke(Palette.ink4, lineWidth: 2)
            .clipShape(RoundedRectangle(cornerRadius: Self.outerRadius - Self.inset, style: .circular))
            .padding(Self.inset)
        }
        if !reserve && cycleHeight > 0 {
          let partialCap = cycleFraction < 0.985
          VStack(spacing: 0) {
            Spacer(minLength: 0)
            ZStack(alignment: .top) {
              Rectangle().fill(Palette.fill3.opacity(0.42))
              HatchPattern(step: 6)
                .stroke(Palette.ink4.opacity(0.85), lineWidth: 0.9)
              if partialCap {
                RecoveryWaterline()
                  .stroke(Palette.ink3.opacity(0.75), style: StrokeStyle(lineWidth: 1, dash: [3, 2.5]))
                  .frame(height: 1)
              }
            }
            .frame(height: cycleHeight)
            .clipShape(UnevenRoundedRectangle(
              topLeadingRadius: partialCap ? min(4, cycleHeight / 2) : 0,
              bottomLeadingRadius: 0,
              bottomTrailingRadius: 0,
              topTrailingRadius: partialCap ? min(4, cycleHeight / 2) : 0,
              style: .continuous
            ))
          }
          .clipShape(RoundedRectangle(cornerRadius: Self.outerRadius - Self.inset, style: .circular))
          .padding(Self.inset)
          .animation(fillAnimation, value: cycleHeight)
        }
        VStack(spacing: 0) {
          Spacer(minLength: 0)
          surface(color: tint ?? warn ?? Palette.liquid)
            .frame(height: liquid)
            .scaleEffect(x: 1, y: shown ? 1 : 0.001, anchor: .bottom)
        }
        .clipShape(RoundedRectangle(cornerRadius: Self.outerRadius - Self.inset, style: .circular))
        .padding(Self.inset)
        .animation(fillAnimation, value: liquid)
        if !PanelGlass.on { GlassSheen(radius: Self.outerRadius) }
        RoundedRectangle(cornerRadius: Self.outerRadius, style: .circular)
          .strokeBorder(Palette.ink4, lineWidth: 0.5)
      }
    }
    .glassBacking(in: RoundedRectangle(cornerRadius: Self.outerRadius, style: .circular), enabled: fill != nil) { EmptyView() }
    .background {
      if stackLayers > 0 {
        TubeStackEchoes(layers: stackLayers, radius: Self.outerRadius, hovered: hovered && !reduceMotion)
      }
    }
    .background(alignment: .bottom) {
      if warn != nil && fill != nil {
        Ellipse()
          .fill(RadialGradient(colors: [(warn ?? Palette.warn).opacity(0.5), .clear], center: .center, startRadius: 0, endRadius: 18))
          .frame(width: 34, height: 14)
          .blur(radius: 4)
          .offset(y: 7)
          .opacity(0.45)
          .allowsHitTesting(false)
      }
    }
    .frame(maxWidth: 40)
    .frame(height: height)
    .onChange(of: fillToken) { replay() }
    .onChange(of: active) { updateRipple() }
    .onChange(of: hovered) { _, isHovered in if isHovered { nudge() } }
    .onAppear {
      replay()
      updateRipple()
    }
  }

  private func rippleLevel(at now: Date) -> CGFloat {
    let duration = rippleGoal > rippleFrom ? 0.8 : 1.4
    let p = max(0, min(1, now.timeIntervalSince(rippleChangedAt) / duration))
    let eased = CGFloat(p * p * (3 - 2 * p))
    return rippleFrom + (rippleGoal - rippleFrom) * eased
  }

  private func surfaceState(at now: Date, fraction: Double) -> (ripple: CGFloat, tilt: CGFloat, second: CGFloat) {
    var state = baseSurfaceState(at: now, fraction: fraction)
    if let nudgedAt {
      let u = now.timeIntervalSince(nudgedAt)
      if u >= 0, u < Self.nudgeDuration {
        let m = CGFloat(0.35 + 0.65 * fraction)
        state.tilt += nudgeDirection * Self.nudgeTilt * m
          * CGFloat(exp(-u / Self.nudgeDecay) * sin(2 * .pi * u / Self.nudgePeriod))
        state.second -= nudgeDirection * Self.nudgeTilt * 0.3 * m
          * CGFloat(exp(-u / (Self.nudgeDecay * 0.7)) * sin(2 * .pi * u / (Self.nudgePeriod * 0.48)))
      }
    }
    return state
  }

  private func baseSurfaceState(at now: Date, fraction: Double) -> (ripple: CGFloat, tilt: CGFloat, second: CGFloat) {
    let standing = rippleLevel(at: now)
    guard let openedAt else { return (standing, 0, 0) }
    let t = now.timeIntervalSince(openedAt) - Double(index) * 0.06
    let arrival = Self.arrival + slosh.arrivalShift
    let momentum = CGFloat(max(0.04, pow(fraction, 1.5)))
    if t < arrival {
      let p = max(0, t) / arrival
      let rock = Self.riseRock * CGFloat(0.5 + 0.5 * fraction) * CGFloat(sin(.pi * p))
        * CGFloat(sin(2 * .pi * max(0, t) / Self.riseRockPeriod)) * slosh.direction
      return (max(standing, Self.riseShiver), rock, 0)
    }
    let s = t - arrival
    let tilt = slosh.direction * slosh.strength * Self.sloshTilt * momentum
      * CGFloat(exp(-s / slosh.decay) * sin(2 * .pi * s / slosh.period))
    let second = -slosh.direction * slosh.secondRatio * Self.sloshTilt * momentum
      * CGFloat(exp(-s / (slosh.decay * 0.7)) * sin(2 * .pi * s / (slosh.period * slosh.secondPeriodRatio)))
    let shiver = Self.riseShiver * CGFloat(exp(-s / 0.6))
    return (max(standing, shiver), tilt, second)
  }

  @ViewBuilder
  private func surface(color: Color) -> some View {
    TimelineView(.animation(minimumInterval: 1 / 30, paused: !(active || openedAt != nil || rippleEasing || nudgedAt != nil) || reduceMotion)) { context in
      let state = surfaceState(at: context.date, fraction: max(0, min(1, fill ?? 0)))
      LiquidSurface(
        phase: context.date.timeIntervalSinceReferenceDate * 2 * .pi / 3.6 + Double(index) * 1.3,
        amplitude: state.ripple,
        tilt: state.tilt,
        second: state.second
      )
      .fill(color)
    }
  }

  private var rippleTarget: CGFloat { active && !reduceMotion ? Self.rippleAmplitude : 0 }

  private func updateRipple() {
    guard openedAt == nil, rippleTarget != rippleGoal else { return }
    let now = Date()
    let target = rippleTarget
    rippleFrom = rippleLevel(at: now)
    rippleGoal = target
    rippleChangedAt = now
    rippleEasing = true
    let duration = target > rippleFrom ? 0.8 : 1.4
    DispatchQueue.main.asyncAfter(deadline: .now() + duration + 0.1) {
      if rippleChangedAt == now { rippleEasing = false }
    }
  }

  private func nudge() {
    guard !reduceMotion, fill != nil else { return }
    let now = Date()
    if let nudgedAt, now.timeIntervalSince(nudgedAt) < 0.35 { return }
    nudgeDirection = Bool.random() ? 1 : -1
    nudgedAt = now
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.nudgeDuration + 0.05) {
      if nudgedAt == now { nudgedAt = nil }
    }
  }

  private func replay() {
    guard !reduceMotion else {
      shown = true
      openedAt = nil
      rippleFrom = 0
      rippleGoal = 0
      return
    }
    let delay = Double(index) * 0.06
    if entry == .settle {
      let landing = Self.settleLanding + Double(index) * 0.03
      let started = Date().addingTimeInterval(landing - Self.arrival - delay)
      var transaction = Transaction()
      transaction.disablesAnimations = true
      withTransaction(transaction) {
        shown = true
        openedAt = started
        slosh = SloshProfile.random()
        rippleFrom = 0
        rippleGoal = 0
      }
      DispatchQueue.main.asyncAfter(deadline: .now() + landing + 0.1 + Self.sloshDuration) {
        guard openedAt == started else { return }
        openedAt = nil
        updateRipple()
      }
      return
    }
    let started = Date()
    var transaction = Transaction()
    transaction.disablesAnimations = true
    withTransaction(transaction) {
      shown = false
      openedAt = started
      slosh = SloshProfile.random()
      rippleFrom = 0
      rippleGoal = 0
    }
    DispatchQueue.main.async {
      withAnimation(Motion.liquid.delay(delay)) { shown = true }
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + delay + Self.arrival + 0.1 + Self.sloshDuration) {
      guard openedAt == started else { return }
      openedAt = nil
      updateRipple()
    }
  }
}

enum TubeEntry {
  case rise
  case settle
}

struct GlassSheen: View {
  let radius: CGFloat

  var body: some View {
    let shape = RoundedRectangle(cornerRadius: radius, style: .circular)
    ZStack {
      shape
        .fill(
          LinearGradient(
            stops: [
              .init(color: Palette.sheen.opacity(0.06), location: 0),
              .init(color: Palette.sheen.opacity(0.30), location: 0.20),
              .init(color: Palette.sheen.opacity(0.10), location: 0.44),
              .init(color: .clear, location: 0.74),
            ],
            startPoint: .leading,
            endPoint: .trailing
          )
        )
        .mask(
          LinearGradient(
            stops: [
              .init(color: .white, location: 0),
              .init(color: .white.opacity(0.45), location: 0.34),
              .init(color: .clear, location: 0.68),
            ],
            startPoint: .top,
            endPoint: .bottom
          )
        )
      shape
        .strokeBorder(
          LinearGradient(
            stops: [
              .init(color: Palette.sheen.opacity(0.72), location: 0),
              .init(color: Palette.sheen.opacity(0.16), location: 0.28),
              .init(color: .clear, location: 0.56),
            ],
            startPoint: .topLeading,
            endPoint: .bottomTrailing
          ),
          lineWidth: 0.5
        )
    }
    .clipShape(shape)
    .allowsHitTesting(false)
  }
}

private struct OutsideRoundedRect: Shape {
  let hole: CGRect
  let radius: CGFloat

  func path(in rect: CGRect) -> Path {
    var path = Path()
    path.addRect(rect.insetBy(dx: -24, dy: -24))
    path.addPath(RoundedRectangle(cornerRadius: radius, style: .circular).path(in: hole))
    return path
  }
}

private struct TubeStackEchoes: View {
  let layers: Int
  let radius: CGFloat
  let hovered: Bool

  var body: some View {
    GeometryReader { proxy in
      let w = proxy.size.width
      let h = proxy.size.height
      let frontRect = CGRect(x: 0, y: 0, width: w, height: h)
      let x1: CGFloat = hovered ? 6.5 : 5.0
      let x2: CGFloat = hovered ? 11.5 : 9.0
      let r1 = echoRect(w: w, h: h, scale: 0.92, offsetX: x1)
      let r2 = echoRect(w: w, h: h, scale: 0.84, offsetX: x2)
      ZStack {
        if layers >= 2 {
          echoView(rect: r2, radius: radius * 0.84, fillOpacity: 0.65, strokeOpacity: 0.65)
            .clipShape(OutsideRoundedRect(hole: r1, radius: radius * 0.92), style: FillStyle(eoFill: true))
        }
        if layers >= 1 {
          echoView(rect: r1, radius: radius * 0.92, fillOpacity: 0.9, strokeOpacity: 0.95)
        }
      }
      .clipShape(OutsideRoundedRect(hole: frontRect, radius: radius), style: FillStyle(eoFill: true))
    }
    .animation(.timingCurve(0.22, 1, 0.36, 1, duration: 0.25), value: hovered)
    .allowsHitTesting(false)
  }

  private func echoRect(w: CGFloat, h: CGFloat, scale: CGFloat, offsetX: CGFloat) -> CGRect {
    let ew = w * scale
    let eh = h * scale
    return CGRect(x: (w - ew) / 2 + offsetX, y: (h - eh) / 2, width: ew, height: eh)
  }

  private func echoView(rect: CGRect, radius: CGFloat, fillOpacity: Double, strokeOpacity: Double) -> some View {
    RoundedRectangle(cornerRadius: radius, style: .circular)
      .fill(LinearGradient(colors: [Palette.wellTop, Palette.wellBottom], startPoint: .top, endPoint: .bottom))
      .opacity(fillOpacity)
      .overlay(
        RoundedRectangle(cornerRadius: radius, style: .circular)
          .strokeBorder(Palette.ink4.opacity(strokeOpacity), lineWidth: 0.75)
      )
      .frame(width: rect.width, height: rect.height)
      .position(x: rect.midX, y: rect.midY)
  }
}

struct SloshProfile {
  var direction: CGFloat
  var strength: CGFloat
  var period: Double
  var decay: Double
  var secondRatio: CGFloat
  var secondPeriodRatio: Double
  var arrivalShift: Double

  static func random() -> SloshProfile {
    SloshProfile(
      direction: Bool.random() ? 1 : -1,
      strength: CGFloat.random(in: 0.8...1.15),
      period: Double.random(in: 0.82...1.12),
      decay: Double.random(in: 1.0...1.5),
      secondRatio: CGFloat.random(in: 0.18...0.4),
      secondPeriodRatio: Double.random(in: 0.4...0.55),
      arrivalShift: Double.random(in: -0.06...0.08)
    )
  }
}

struct LiquidSurface: Shape {
  var phase: Double
  var amplitude: CGFloat
  var tilt: CGFloat = 0
  var second: CGFloat = 0

  var animatableData: CGFloat {
    get { amplitude }
    set { amplitude = newValue }
  }

  func path(in rect: CGRect) -> Path {
    var path = Path()
    guard rect.width > 0, rect.height > 0 else { return path }
    let amp = min(amplitude, rect.height / 4)
    let wavelength = Double(rect.width) * 1.35
    func y(_ x: CGFloat) -> CGFloat {
      let k = 2 * Double.pi / wavelength
      let wave = 0.65 * sin(k * Double(x) + phase) + 0.35 * sin(1.7 * k * Double(x) - 1.3 * phase)
      let u = Double(x / rect.width)
      let lean = Double(tilt) * (1 - 2 * u)
      let mode2 = Double(second) * cos(2 * Double.pi * u)
      return rect.minY + amp * CGFloat(1 + wave) - CGFloat(lean + mode2)
    }
    let corner = min(4, rect.height / 2, rect.width / 4)
    path.move(to: CGPoint(x: rect.minX, y: rect.maxY))
    path.addLine(to: CGPoint(x: rect.minX, y: y(0) + corner))
    path.addQuadCurve(to: CGPoint(x: rect.minX + corner, y: y(corner)), control: CGPoint(x: rect.minX, y: y(0)))
    let steps = 16
    for step in 1..<steps {
      let x = corner + (rect.width - 2 * corner) * CGFloat(step) / CGFloat(steps)
      path.addLine(to: CGPoint(x: rect.minX + x, y: y(x)))
    }
    path.addLine(to: CGPoint(x: rect.maxX - corner, y: y(rect.width - corner)))
    path.addQuadCurve(to: CGPoint(x: rect.maxX, y: y(rect.width) + corner), control: CGPoint(x: rect.maxX, y: y(rect.width)))
    path.addLine(to: CGPoint(x: rect.maxX, y: rect.maxY))
    path.closeSubpath()
    return path
  }
}

struct HatchPattern: Shape {
  var step: CGFloat = 7

  func path(in rect: CGRect) -> Path {
    var path = Path()
    var x = -rect.height
    while x < rect.width {
      path.move(to: CGPoint(x: x, y: rect.maxY))
      path.addLine(to: CGPoint(x: x + rect.height, y: rect.minY))
      x += step
    }
    return path
  }
}

struct RecoveryWaterline: Shape {
  func path(in rect: CGRect) -> Path {
    var path = Path()
    path.move(to: CGPoint(x: rect.minX, y: rect.midY))
    path.addLine(to: CGPoint(x: rect.maxX, y: rect.midY))
    return path
  }
}


struct DeviceChip: View {
  @ObservedObject var store: MenubarStore
  let devices: [MBDevice]
  @State private var hovering = false

  private var others: Int { devices.filter { $0.online && !$0.isSelf }.count }
  private var controllers: [String] { devices.filter(\.controlling).map(\.name) }

  private var summary: String {
    var lines: [String] = []
    if !controllers.isEmpty {
      lines.append(store.s("devicesControlledHelp", ["names": controllers.joined(separator: " · ")]))
    }
    lines.append(others > 0 ? store.s("devicesOtherOnline", ["n": String(others)]) : store.s("devicesNoneOnline"))
    return lines.joined(separator: "\n")
  }

  var body: some View {
    Button { store.go(.devices) } label: {
      HStack(spacing: 4) {
        Image(systemName: "macbook.and.iphone")
          .font(.system(size: 12, weight: .medium))
        if others > 0 {
          Text(String(others))
            .font(.system(size: 12, weight: .semibold))
            .monospacedDigit()
        }
      }
      .padding(.horizontal, others > 0 ? 9 : 0)
      .frame(minWidth: 28, minHeight: 28)
      .foregroundStyle(hovering ? Palette.ink : Palette.ink2)
      .glassBacking(in: Capsule(), interactive: true) { Capsule().fill(hovering ? Palette.ink5 : .clear) }
      .overlay(alignment: .topLeading) {
        if !controllers.isEmpty {
          Circle().fill(Palette.remoteControl)
            .frame(width: 6, height: 6)
            .offset(x: 2, y: 2)
            .accessibilityHidden(true)
        }
      }
      .contentShape(Capsule())
    }
    .buttonStyle(.plain)
    .onHover { value in withAnimation(Motion.quick) { hovering = value } }
    .help(summary)
    .accessibilityLabel(store.s("devicesTitle"))
    .accessibilityValue(summary)
  }
}

struct MainPage: View {
  @ObservedObject var store: MenubarStore
  let view: MBView
  let controller: StatusController
  @State private var offset: CGFloat = 0
  @State private var contentHeight: CGFloat = 0
  @State private var topHeight: CGFloat = 0
  @State private var footHeight: CGFloat = 0
  @State private var viewportHeight: CGFloat = 0

  var body: some View {
    VStack(spacing: 0) {
      topBar
        .background(GeometryReader { g in Color.clear.onAppear { topHeight = g.size.height }.onChange(of: g.size.height) { _, h in topHeight = h } })
      EdgeLine(visible: offset > 2)
      TrackedScroll(offset: $offset, contentHeight: $contentHeight) {
        content
      }
      .background(GeometryReader { g in Color.clear.onAppear { viewportHeight = g.size.height }.onChange(of: g.size.height) { _, h in viewportHeight = h } })
      EdgeLine(visible: offset + viewportHeight < contentHeight - 2)
      foot
        .background(GeometryReader { g in Color.clear.onAppear { footHeight = g.size.height }.onChange(of: g.size.height) { _, h in footHeight = h } })
    }
    .onChange(of: contentHeight) { report() }
    .onChange(of: topHeight) { report() }
    .onChange(of: footHeight) { report() }
  }

  private func report() {
    guard contentHeight > 0 else { return }
    let natural = (topHeight + contentHeight + footHeight + 1).rounded(.up)
    if abs(store.mainContentHeight - natural) > 0.5 { store.mainContentHeight = natural }
  }

  private var topBar: some View {
    VStack(spacing: 0) {
      HStack(spacing: 0) {
        Wordmark().frame(height: 13)
        TimelineView(.periodic(from: .now, by: 15)) { context in
          Text(updatedText(now: context.date))
            .font(.system(size: 11))
            .foregroundStyle(Palette.ink3)
            .lineLimit(1)
            .padding(.leading, 8)
        }
        Spacer(minLength: 0)
        if let devices = view.devices, !devices.isEmpty {
          DeviceChip(store: store, devices: devices)
        }
      }
      .frame(minHeight: 28)
      .padding(EdgeInsets(top: 10, leading: 18, bottom: 0, trailing: 10))
    }
  }

  private static let staleAfter: TimeInterval = 600

  private func updatedText(now: Date) -> String {
    guard let updated = view.updatedAtMs else { return "" }
    let seconds = max(0, now.timeIntervalSince1970 - updated / 1000)
    if seconds < Self.staleAfter { return "" }
    if seconds < 3600 { return store.s("updatedMinutes", ["n": String(Int(seconds / 60))]) }
    if seconds < 86400 { return store.s("updatedHours", ["n": String(Int(seconds / 3600))]) }
    return store.s("updatedDays", ["n": String(Int(seconds / 86400))])
  }

  private var content: some View {
    VStack(alignment: .leading, spacing: 0) {
      if let routing = view.routing, let layer = store.routeLayer(routing) {
        RouteSection(store: store, routing: routing, layer: layer, controller: controller)
      } else {
        let headerTitle = view.providersLabel ?? ""
        let flatExpiring = view.expiringItems ?? []
        let showFlatExpiring = store.showingExpiring && !flatExpiring.isEmpty
        let hasFlatHeader = !headerTitle.isEmpty || view.quotaAlert != nil
          || (view.headlineExpiringPercent != nil && !(view.headlineExpiringBadge ?? "").isEmpty)
        if hasFlatHeader {
          FlatHeaderBar(
            store: store,
            title: headerTitle,
            alert: view.quotaAlert,
            expiringLabel: view.expiringLabel ?? "",
            expiringPercent: view.headlineExpiringPercent,
            expiringBadge: view.headlineExpiringBadge,
            expiringTooltip: view.headlineExpiringDetail ?? view.headlineSecondary,
            expiringItems: flatExpiring
          )
          .padding(EdgeInsets(top: store.short ? 2 : 4, leading: 18, bottom: 0, trailing: 14))
        }

        if showFlatExpiring {
          ExpiringLayerView(store: store, items: flatExpiring)
            .transition(.opacity)
        } else {
          let measured = view.sources.filter { $0.fill != nil }
          let unmeasured = view.sources.filter { $0.fill == nil }
          if !measured.isEmpty {
            Color.clear
              .frame(height: store.short ? 6 : 10)
              .accessibilityHidden(true)
            Cells(store: store, cells: measured)
              .padding(.horizontal, 16)
          }
          if !unmeasured.isEmpty {
            UnmeasuredSources(store: store, cells: unmeasured)
              .padding(.horizontal, 10)
              .padding(.top, measured.isEmpty ? (store.short ? 6 : 10) : 4)
          }
          if measured.isEmpty && unmeasured.isEmpty {
            VStack(alignment: .leading, spacing: 3) {
              Text(view.headlinePrimary)
                .font(.system(size: 12.5, weight: .medium))
                .foregroundStyle(Palette.ink2)
              if let secondary = view.headlineSecondary, !secondary.isEmpty {
                Text(secondary)
                  .font(.system(size: 11.5))
                  .foregroundStyle(Palette.ink3)
              }
            }
            .fixedSize(horizontal: false, vertical: true)
            .padding(EdgeInsets(top: 10, leading: 18, bottom: 4, trailing: 18))
          }
        }
      }

      zoneRule
      TaskZone(store: store, view: view, controller: controller)
        .padding(EdgeInsets(top: store.short ? 2 : 6, leading: 14, bottom: 0, trailing: 14))
      zoneRule
      SpendRow(store: store, view: view)
        .padding(EdgeInsets(top: 0, leading: 14, bottom: 4, trailing: 14))
    }
    .frame(width: store.narrowWidth, alignment: .leading)
  }

  private var zoneRule: some View {
    Rectangle()
      .fill(Palette.ink5)
      .frame(height: 1)
      .padding(EdgeInsets(top: store.short ? 6 : 10, leading: 18, bottom: 4, trailing: 18))
  }

  private var foot: some View {
    HStack(spacing: 6) {
      InkPillButton(title: store.s("openApp"), shortcut: "⌘O", brandMark: true, replayToken: store.fillToken) { controller.openApp() }
      Spacer(minLength: 0)
      IconButton(systemName: "gearshape", label: store.s("settings"), help: store.s("settings") + " ⌘,") {
        store.go(.manage)
      }
    }
    .padding(EdgeInsets(top: 8, leading: 12, bottom: 12, trailing: 10))
  }
}

struct GatePage: View {
  @ObservedObject var store: MenubarStore
  let controller: StatusController

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      Wordmark().frame(height: 13)
        .padding(EdgeInsets(top: 18, leading: 18, bottom: 0, trailing: 18))

      Image(systemName: "person.crop.circle")
        .font(.system(size: 26, weight: .regular))
        .foregroundStyle(Palette.ink3)
        .accessibilityHidden(true)
        .padding(EdgeInsets(top: 22, leading: 20, bottom: 10, trailing: 20))

      Text(store.s("gateTitle"))
        .font(.system(size: 19, weight: .semibold))
        .tracking(-0.3)
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityAddTraits(.isHeader)
        .padding(.horizontal, 20)

      Text(store.s("gateBody"))
        .font(.system(size: 12.5))
        .lineSpacing(2)
        .foregroundStyle(Palette.ink3)
        .fixedSize(horizontal: false, vertical: true)
        .padding(EdgeInsets(top: 6, leading: 20, bottom: 0, trailing: 20))

      HStack(spacing: 6) {
        InkPillButton(title: store.s("openApp"), shortcut: "⌘O", brandMark: true, replayToken: store.fillToken) { controller.openApp() }
        Spacer(minLength: 0)
        IconButton(systemName: "gearshape", label: store.s("settings"), help: store.s("settings") + " ⌘,") {
          store.go(.manage)
        }
      }
      .padding(EdgeInsets(top: 20, leading: 12, bottom: 12, trailing: 10))
    }
    .frame(maxWidth: .infinity, alignment: .topLeading)
    .fixedSize(horizontal: false, vertical: true)
    .background(GeometryReader { g in
      Color.clear
        .onAppear { report(g.size.height) }
        .onChange(of: g.size.height) { _, h in report(h) }
    })
    .frame(maxHeight: .infinity, alignment: .top)
  }

  private func report(_ height: CGFloat) {
    let natural = (height + 1).rounded(.up)
    if natural > 0, abs(store.mainContentHeight - natural) > 0.5 { store.mainContentHeight = natural }
  }
}

struct Wordmark: View {
  @Environment(\.colorScheme) private var colorScheme

  var body: some View {
    if let image = WordmarkAsset.image(dark: colorScheme == .dark) {
      Image(nsImage: image)
        .resizable()
        .interpolation(.high)
        .aspectRatio(contentMode: .fit)
        .accessibilityLabel("Cindy")
    } else {
      Text("Cindy").font(.system(size: 13, weight: .bold)).foregroundStyle(Palette.ink)
    }
  }
}

enum HelperAssets {
  static let dir: String = ProcessInfo.processInfo.environment["CINDY_MENUBAR_ASSET_DIR"]
    ?? (CommandLine.arguments.first.map { ($0 as NSString).deletingLastPathComponent } ?? "")

  static func path(_ name: String) -> String { (dir as NSString).appendingPathComponent(name) }
}

enum NumFont {
  private static let faces = ["BarlowCondensed-Light", "BarlowCondensed-Medium", "BarlowCondensed-SemiBold"]
  private(set) static var available = false

  static func register() {
    for face in faces {
      let url = URL(fileURLWithPath: HelperAssets.path(face + ".ttf")) as CFURL
      CTFontManagerRegisterFontsForURL(url, .process, nil)
    }
    available = faces.allSatisfy { NSFont(name: $0, size: 12) != nil }
  }

  static func font(_ size: CGFloat, _ weight: Font.Weight = .semibold) -> Font {
    guard available else { return .system(size: (size * 0.8).rounded(), weight: weight) }
    let face: String
    switch weight {
    case .ultraLight, .thin, .light: face = faces[0]
    case .regular, .medium: face = faces[1]
    default: face = faces[2]
    }
    return .custom(face, fixedSize: size)
  }

  static func adaptive(_ string: String, size: CGFloat, weight: Font.Weight = .semibold, textSize: CGFloat, textWeight: Font.Weight = .medium) -> Text {
    if isPureNumber(string) { return Text(string).font(font(size, weight)) }
    return Text(string).font(.system(size: textSize, weight: textWeight)).monospacedDigit()
  }

  static func isPureNumber(_ string: String) -> Bool {
    var previousDigit = false
    var digits = 0
    for character in string {
      let isDigit = character.isNumber && character.isASCII
      let allowed = isDigit || "$¥€.,:%+-−".contains(character) || (previousDigit && "kKMB".contains(character))
      if !allowed { return false }
      if isDigit { digits += 1 }
      previousDigit = isDigit
    }
    return digits > 0
  }
}

enum WordmarkAsset {
  private static let dir = HelperAssets.dir
  private static let light = NSImage(contentsOfFile: (dir as NSString).appendingPathComponent("wordmark-light.png"))
  private static let dark = NSImage(contentsOfFile: (dir as NSString).appendingPathComponent("wordmark-dark.png"))

  static func image(dark isDark: Bool) -> NSImage? {
    isDark ? (dark ?? light) : (light ?? dark)
  }
}

struct QuotaLeftPieView: View {
  let percent: Double
  var size: CGFloat = 8.5

  var body: some View {
    let visiblePercent = percent > 0 ? max(8, min(100, percent)) : 0
    let fraction = visiblePercent / 100
    ZStack {
      Circle().fill(Palette.ink4)
      if fraction >= 0.999 {
        Circle().fill(Palette.spare)
      } else if fraction > 0 {
        QuotaPieWedge(fraction: fraction).fill(Palette.spare)
      }
    }
    .frame(width: size, height: size)
    .accessibilityHidden(true)
  }
}

private struct QuotaPieWedge: Shape {
  let fraction: Double

  func path(in rect: CGRect) -> Path {
    var path = Path()
    let center = CGPoint(x: rect.midX, y: rect.midY)
    let radius = min(rect.width, rect.height) / 2
    path.move(to: center)
    path.addArc(
      center: center,
      radius: radius,
      startAngle: .degrees(-90),
      endAngle: .degrees(-90 + 360 * fraction),
      clockwise: false
    )
    path.closeSubpath()
    return path
  }
}

struct Caption<Trailing: View>: View {
  let title: String
  let detail: String
  @ViewBuilder let trailing: Trailing

  var body: some View {
    HStack(alignment: .firstTextBaseline, spacing: 8) {
      Text(title).font(.system(size: 12.5, weight: .semibold)).tracking(-0.1).lineLimit(1).fixedSize()
      Text(detail).font(.system(size: 11.5)).foregroundStyle(Palette.ink3).monospacedDigit().lineLimit(1)
      Spacer(minLength: 4)
      trailing
    }
  }
}

struct Cells: View {
  @ObservedObject var store: MenubarStore
  let cells: [MBCell]

  var body: some View {
    HStack(alignment: .top, spacing: cells.count > 6 ? 4 : 8) {
      ForEach(Array(cells.enumerated()), id: \.element.id) { index, cell in
        CellView(
          cell: cell,
          index: index,
          fillToken: store.fillToken,
          tubeHeight: store.short ? PanelDesign.metric("tubeShort", 82) : PanelDesign.metric("tubeTall", 104)
        ) {
          store.openDetail(cell.id)
        }
      }
    }
  }
}

struct UnmeasuredSources: View {
  @ObservedObject var store: MenubarStore
  let cells: [MBCell]

  var body: some View {
    VStack(spacing: 2) {
      ForEach(cells) { cell in
        UnmeasuredRow(cell: cell) { store.openDetail(cell.id) }
      }
    }
  }
}

struct UnmeasuredRow: View {
  let cell: MBCell
  var opens = true
  let action: () -> Void
  @State private var hovering = false

  private var status: String {
    [cell.valueLabel, cell.when]
      .compactMap { $0 }
      .filter { !$0.isEmpty && $0 != "—" }
      .joined(separator: " · ")
  }

  var body: some View {
    Button(action: action) {
      HStack(spacing: 10) {
        LogoView(svg: cell.logoSvg, size: 12)
          .frame(width: 24, height: 24)
          .background(RoundedRectangle(cornerRadius: 7, style: .circular).fill(Palette.ink5))
        Text(cell.name)
          .font(.system(size: 12.5, weight: .semibold))
          .tracking(-0.1)
          .lineLimit(1)
        Spacer(minLength: 8)
        Text(status)
          .font(.system(size: 11.5))
          .foregroundStyle(Palette.ink3)
          .lineLimit(1)
        Image(systemName: "chevron.right")
          .font(.system(size: 10, weight: .semibold))
          .foregroundStyle(Palette.ink4)
          .opacity(opens ? 1 : 0)
      }
      .padding(EdgeInsets(top: 4, leading: 10, bottom: 4, trailing: 10))
      .background(RoundedRectangle(cornerRadius: 10, style: .circular).fill(hovering && opens ? Palette.ink5 : .clear))
      .contentShape(RoundedRectangle(cornerRadius: 10, style: .circular))
    }
    .buttonStyle(.plain)
    .disabled(!opens)
    .onHover { hovering in withAnimation(.easeOut(duration: 0.15)) { self.hovering = hovering } }
    .accessibilityLabel(cell.accessibilityLabel)
  }
}

struct CellView: View {
  let cell: MBCell
  let index: Int
  let fillToken: Int
  var tubeHeight: CGFloat = 96
  var displayName: String? = nil
  var tooltipOverride: String? = nil
  var liquidTint: Color? = nil
  var route: RouteCellContext? = nil
  let action: () -> Void
  @Environment(\.accessibilityReduceMotion) private var systemReduceMotion
  @Environment(\.cindyMotionPreference) private var motionPreference
  private var reduceMotion: Bool { cindyEffectiveReduceMotion(system: systemReduceMotion, preference: motionPreference) }
  @State private var hovering = false
  @State private var labelsIn = true
  @State private var vesselIn = true
  @State private var parted = true
  @State private var emerged = true

  var body: some View {
    Button(action: action) {
      VStack(spacing: 7) {
        valueLabel.frame(height: 22, alignment: .bottom)
          .opacity(labelsShown ? 1 : 0)
          .offset(y: labelsShown ? 0 : 5)
        if let route {
          let home = parted && !route.collapsing ? nil : route.origin
          TubeView(
            fill: cell.kind == "payg" ? nil : (home?.fill ?? cell.fill),
            cycleFill: cell.kind == "payg" ? nil : (home != nil ? nil : cell.cycleFill),
            level: home?.level ?? cell.level,
            reserve: cell.reserve,
            active: cell.active == true,
            hovered: hovering,
            index: index,
            fillToken: fillToken,
            height: tubeHeight,
            stackCount: home != nil ? 1 : (cell.accountCount ?? 1),
            entry: route.entry,
            fillAnimation: route.collapsing ? Motion.routeMerge : route.origin != nil ? Motion.routePour : Motion.liquid
          )
          .opacity(!vesselIn || !emerged || (route.collapsing && !route.anchor) ? 0 : 1)
          .scaleEffect(vesselIn ? 1 : 0.86, anchor: .bottom)
          .offset(x: home?.dx ?? 0)
        } else {
          TubeView(
            fill: cell.kind == "payg" ? nil : cell.fill,
            cycleFill: cell.kind == "payg" ? nil : cell.cycleFill,
            level: cell.level,
            reserve: cell.reserve,
            tint: liquidTint,
            active: cell.active == true,
            hovered: hovering,
            index: index,
            fillToken: fillToken,
            height: tubeHeight
          )
        }
        Group {
          VStack(spacing: 4) {
            HStack(spacing: 3) {
              LogoView(svg: cell.logoSvg, size: 12)
              if let count = cell.accountCount, count > 1 {
                Text("×\(count)")
                  .font(.system(size: 10, weight: .medium))
                  .monospacedDigit()
                  .foregroundStyle(Palette.ink3)
                  .lineLimit(1)
                  .fixedSize()
              }
            }
            HStack(spacing: 2) {
              Text(displayName ?? cell.name)
                .font(.system(size: 10.5))
                .foregroundStyle(Palette.ink2)
                .lineLimit(1)
                .truncationMode(.tail)
              if route?.node.childIds.isEmpty == false {
                Image(systemName: "chevron.right")
                  .font(.system(size: 7.5, weight: .semibold))
                  .foregroundStyle(hovering ? Palette.ink2 : Palette.ink3)
                  .offset(x: hovering ? 1.5 : 0)
                  .accessibilityHidden(true)
              }
            }
          }
          HStack(spacing: 3) {
            if let expiringPercent = cell.expiringPercent {
              QuotaLeftPieView(percent: expiringPercent, size: 8.5)
            }
            NumFont.adaptive(cell.when, size: 12, weight: .medium, textSize: 10)
              .foregroundStyle(Palette.when(cell.whenLevel) ?? Palette.ink2)
              .lineLimit(1)
              .minimumScaleFactor(0.75)
          }
          .frame(height: 15)
          .padding(.top, -4)
        }
        .opacity(labelsShown ? 1 : 0)
        .offset(y: labelsShown ? 0 : -5)
      }
      .padding(.top, 4)
      .padding(.bottom, 2)
      .frame(maxWidth: .infinity)
      .contentShape(Rectangle())
      .offset(y: hovering ? -3 : 0)
    }
    .buttonStyle(CellPressStyle())
    .onHover { hovering in
      withAnimation(.timingCurve(0.22, 1, 0.36, 1, duration: 0.25)) { self.hovering = hovering }
    }
    .accessibilityLabel(cell.accessibilityLabel)
    .accessibilityHint(route?.hint ?? tooltipOverride ?? "")
    .help(route?.hint ?? tooltipOverride ?? "")
    .onAppear { arrive() }
  }

  private var labelsShown: Bool { labelsIn && route?.collapsing != true }

  private func arrive() {
    guard let route, !reduceMotion, route.motion != .open else { return }
    let pours = route.motion == .drill && route.origin != nil
    let inPlace = pours || route.carried
    var transaction = Transaction()
    transaction.disablesAnimations = true
    withTransaction(transaction) {
      labelsIn = false
      vesselIn = inPlace
      emerged = !pours || route.anchor
      parted = !pours
    }
    let stagger = Double(index) * 0.035
    DispatchQueue.main.async {
      withAnimation(.timingCurve(0.22, 1, 0.36, 1, duration: 0.42).delay((inPlace ? 0.16 : 0.06) + stagger)) { labelsIn = true }
      if pours {
        withAnimation(Motion.route) { parted = true }
        withAnimation(Motion.routeEnter.delay(0.03)) { emerged = true }
      } else if !inPlace {
        withAnimation(.spring(response: 0.42, dampingFraction: 0.78).delay(0.03 + stagger)) { vesselIn = true }
      }
    }
  }

  @ViewBuilder
  private var valueLabel: some View {
    if cell.reserve, let value = cell.value {
      VStack(spacing: 0) {
        NumFont.adaptive(value, size: 15, weight: .semibold, textSize: 12)
          .foregroundStyle(Palette.ink)
        if let unit = cell.valueUnit {
          Text(unit).font(.system(size: 8)).foregroundStyle(Palette.ink3)
        }
      }
      .lineLimit(1)
      .minimumScaleFactor(0.75)
    } else if let value = cell.value {
      HStack(alignment: .firstTextBaseline, spacing: 1) {
        CountUpText(text: value, font: NumFont.font(cell.kind == "balance" ? 16 : 18), replayToken: fillToken, delay: Double(index) * 0.06,
                    countsOnAppear: route?.returning != true,
                    from: route?.motion == .drill ? route?.origin?.value ?? 0 : 0)
          .lineLimit(1)
          .minimumScaleFactor(0.75)
        if let unit = cell.valueUnit {
          Text(unit).font(NumFont.font(11)).foregroundStyle(Palette.ink3)
        }
      }
      .monospacedDigit()
      .foregroundStyle(Palette.ink)
      .animation(Motion.quick, value: value)
    } else if let label = cell.valueLabel {
      Text(label)
        .font(.system(size: 10.5, weight: .semibold))
        .foregroundStyle(Palette.ink2)
        .lineLimit(1)
        .minimumScaleFactor(0.85)
        .padding(.top, 3)
    }
  }
}

struct CellPressStyle: ButtonStyle {
  @Environment(\.accessibilityReduceMotion) private var systemReduceMotion
  @Environment(\.cindyMotionPreference) private var motionPreference
  private var reduceMotion: Bool { cindyEffectiveReduceMotion(system: systemReduceMotion, preference: motionPreference) }

  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .scaleEffect(!reduceMotion && configuration.isPressed ? 0.95 : 1)
      .animation(configuration.isPressed ? .easeOut(duration: 0.1) : .spring(response: 0.35, dampingFraction: 0.55), value: configuration.isPressed)
  }
}

struct CountUpText: View {
  let text: String
  let font: Font
  let replayToken: Int
  var delay: Double = 0
  var countsOnAppear = true
  var from: Double = 0
  @Environment(\.accessibilityReduceMotion) private var systemReduceMotion
  @Environment(\.cindyMotionPreference) private var motionPreference
  private var reduceMotion: Bool { cindyEffectiveReduceMotion(system: systemReduceMotion, preference: motionPreference) }
  @State private var progress: Double = 1
  @State private var start: Double = 0

  var body: some View {
    if let parts = CountUpParts(text) {
      Text(text)
        .opacity(0)
        .modifier(CountUpModifier(progress: progress, parts: parts, start: start))
        .font(font.monospacedDigit())
        .onAppear { if countsOnAppear { replay(from: from) } }
        .onChange(of: replayToken) { replay() }
    } else {
      Text(text).font(font.monospacedDigit())
    }
  }

  private func replay(from start: Double = 0) {
    guard !reduceMotion else { progress = 1; return }
    var transaction = Transaction()
    transaction.disablesAnimations = true
    withTransaction(transaction) {
      self.start = start
      progress = 0
    }
    DispatchQueue.main.async {
      withAnimation(Motion.liquid.delay(delay)) { progress = 1 }
    }
  }
}

private struct CountUpModifier: ViewModifier, Animatable {
  var progress: Double
  let parts: CountUpParts
  var start: Double = 0

  var animatableData: Double {
    get { progress }
    set { progress = newValue }
  }

  func body(content: Content) -> some View {
    content.overlay(alignment: .trailing) {
      Text(parts.render(progress, from: start)).accessibilityHidden(true)
    }
  }
}

struct CountUpParts: Equatable {
  let prefix: String
  let value: Double
  let decimals: Int
  let grouped: Bool
  let suffix: String

  private static let pattern = try? NSRegularExpression(pattern: "^([^0-9]*)([0-9][0-9,]*(?:\\.[0-9]+)?)([^0-9]*)$")

  init?(_ text: String) {
    let range = NSRange(text.startIndex..., in: text)
    guard let match = Self.pattern?.firstMatch(in: text, range: range),
          let prefixRange = Range(match.range(at: 1), in: text),
          let numberRange = Range(match.range(at: 2), in: text),
          let suffixRange = Range(match.range(at: 3), in: text)
    else { return nil }
    let number = String(text[numberRange])
    guard let value = Double(number.replacingOccurrences(of: ",", with: "")) else { return nil }
    prefix = String(text[prefixRange])
    suffix = String(text[suffixRange])
    self.value = value
    decimals = number.split(separator: ".").dropFirst().first?.count ?? 0
    grouped = number.contains(",")
  }

  func render(_ progress: Double, from start: Double = 0) -> String {
    let current = start + (value - start) * max(0, min(1, progress))
    let body: String
    if grouped {
      let formatter = NumberFormatter()
      formatter.numberStyle = .decimal
      formatter.locale = Locale(identifier: "en_US")
      formatter.minimumFractionDigits = decimals
      formatter.maximumFractionDigits = decimals
      body = formatter.string(from: NSNumber(value: current)) ?? String(format: "%.\(decimals)f", current)
    } else {
      body = String(format: "%.\(decimals)f", current)
    }
    return prefix + body + suffix
  }
}

struct VerdictLine: View {
  let text: String
  var level = "normal"
  var quiet = false
  var side: String?
  var detail: String?
  var spoken: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 1) {
      HStack(alignment: .firstTextBaseline, spacing: 7) {
        if let color = Palette.level(level) {
          Circle()
            .fill(color)
            .frame(width: 7, height: 7)
            .alignmentGuide(.firstTextBaseline) { $0[.bottom] + 2 }
        }
        Text(text)
          .font(.system(size: 15, weight: quiet ? .medium : .semibold))
          .tracking(-0.2)
          .foregroundStyle(quiet ? Palette.ink2 : Palette.ink)
          .fixedSize(horizontal: false, vertical: true)
        Spacer(minLength: 8)
        if let side {
          Text(side)
            .font(.system(size: 11))
            .foregroundStyle(Palette.ink3)
            .monospacedDigit()
            .lineLimit(1)
            .fixedSize()
        }
      }
      if let detail {
        Text(detail)
          .font(.system(size: 11.5))
          .foregroundStyle(Palette.ink2)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
    .padding(EdgeInsets(top: 2, leading: 4, bottom: 5, trailing: 4))
    .accessibilityElement(children: .combine)
    .accessibilityValue(spoken ?? "")
    .accessibilityAddTraits(.isHeader)
  }
}

private struct RowChrome: ViewModifier {
  let hovering: Bool
  func body(content: Content) -> some View {
    content
      .padding(.horizontal, 4)
      .background(RoundedRectangle(cornerRadius: 7, style: .circular).fill(hovering ? Palette.ink5 : .clear))
      .contentShape(RoundedRectangle(cornerRadius: 7, style: .circular))
  }
}

enum RouteMotion: Equatable {
  case open
  case scope(forward: Bool)
  case drill
  case pop(hero: String)
}

struct RouteLayer: Equatable {
  let scope: MBRoutingScope
  let crumbs: [MBRouteNode]
  let nodes: [MBRouteNode]

  var parent: MBRouteNode? { crumbs.last }
  var key: String { ([scope.id] + crumbs.map(\.id)).joined(separator: "\u{1F}") }
  var headlinePrimary: String { parent?.headlinePrimary ?? scope.headlinePrimary }
  var headlineSecondary: String? { parent.map(\.headlineSecondary) ?? scope.headlineSecondary }
  var headlineAlert: Bool { parent?.headlineAlert ?? scope.headlineAlert }
  var headlineExpiringPercent: Double? { parent.map(\.headlineExpiringPercent) ?? scope.headlineExpiringPercent }
  var headlineExpiringBadge: String? { parent.map(\.headlineExpiringBadge) ?? scope.headlineExpiringBadge }
  var expiringItems: [MBExpiringItem] { parent.map { $0.expiringItems ?? [] } ?? scope.expiringItems ?? [] }
  var quotaAlert: MBQuotaAlert? { parent.map(\.quotaAlert) ?? scope.quotaAlert }
}

struct RouteOrigin: Equatable {
  let dx: CGFloat
  let fill: Double?
  let level: String
  let value: Double?
}

struct RouteCellContext {
  let node: MBRouteNode
  let motion: RouteMotion
  let hint: String
  var origin: RouteOrigin? = nil
  var anchor = false
  var collapsing = false

  var carried: Bool {
    if case .pop(let hero) = motion { return hero == node.id }
    return false
  }

  var returning: Bool {
    if case .pop = motion { return true }
    return false
  }

  var entry: TubeEntry {
    switch motion {
    case .open, .scope: return .rise
    case .drill: return origin != nil ? .settle : .rise
    case .pop: return .settle
    }
  }
}

struct ExpiringPill: View {
  let percent: Double
  let badge: String
  let tooltip: String
  var action: (() -> Void)? = nil
  @State private var hovering = false

  var body: some View {
    if let action {
      Button(action: action) {
        pillBody(interactive: true)
      }
      .buttonStyle(PressScaleStyle())
      .onHover { value in withAnimation(Motion.quick) { hovering = value } }
      .help(tooltip)
      .accessibilityElement(children: .combine)
      .accessibilityLabel(tooltip)
      .transition(.opacity.combined(with: .scale(scale: 0.94)))
    } else {
      pillBody(interactive: false)
        .help(tooltip)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(tooltip)
        .transition(.opacity.combined(with: .scale(scale: 0.94)))
    }
  }

  private func pillBody(interactive: Bool) -> some View {
    HStack(spacing: 4.5) {
      QuotaLeftPieView(percent: percent, size: 9)
      Text(badge)
        .font(.system(size: 11, weight: .semibold))
        .foregroundStyle(Palette.spare)
        .lineLimit(1)
      if interactive {
        Image(systemName: "chevron.right")
          .font(.system(size: 7.5, weight: .bold))
          .foregroundStyle(Palette.spare.opacity(hovering ? 1 : 0.72))
          .offset(x: hovering ? 1.5 : 0)
          .accessibilityHidden(true)
      }
    }
    .padding(.leading, 6)
    .padding(.trailing, interactive ? 6.5 : 8)
    .frame(height: 22)
    .pillBacking(Palette.spare, strong: hovering && interactive, interactive: interactive)
    .contentShape(Capsule())
    .fixedSize()
  }
}

struct QuotaAlertPill: View {
  let alert: MBQuotaAlert

  var body: some View {
    let color = Palette.level(alert.level) ?? Palette.warn
    HStack(spacing: 5) {
      Circle()
        .fill(color)
        .frame(width: 6, height: 6)
        .accessibilityHidden(true)
      Text(alert.badge)
        .font(.system(size: 11, weight: .semibold))
        .foregroundStyle(color)
        .lineLimit(1)
    }
    .padding(.horizontal, 8)
    .frame(height: 22)
    .pillBacking(color)
    .fixedSize()
    .help(alert.detail)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(alert.badge)
    .accessibilityValue(alert.detail)
    .transition(.opacity.combined(with: .scale(scale: 0.94)))
  }
}

struct ExpiringNotice {
  let percent: Double
  let badge: String
  let tooltip: String
  let action: (() -> Void)?
}

struct HeaderNotices: View {
  let alert: MBQuotaAlert?
  let expiring: ExpiringNotice?

  var isEmpty: Bool { alert == nil && expiring == nil }

  var body: some View {
    ViewThatFits(in: .horizontal) {
      HStack(spacing: 6) { pills }
      VStack(alignment: .leading, spacing: 4) { pills }
    }
  }

  @ViewBuilder
  private var pills: some View {
    if let alert { QuotaAlertPill(alert: alert) }
    if let expiring {
      ExpiringPill(percent: expiring.percent, badge: expiring.badge, tooltip: expiring.tooltip, action: expiring.action)
    }
  }
}

struct HeaderRow<Leading: View>: View {
  let notices: HeaderNotices
  @ViewBuilder let leading: () -> Leading

  var body: some View {
    if notices.isEmpty {
      leading()
        .frame(maxWidth: .infinity, minHeight: 28, alignment: .leading)
    } else {
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 8) {
          leading().fixedSize(horizontal: true, vertical: false)
          Spacer(minLength: 4)
          notices
        }
        .frame(minHeight: 28)

        VStack(alignment: .leading, spacing: 4) {
          leading().frame(maxWidth: .infinity, minHeight: 28, alignment: .leading)
          notices
        }
      }
    }
  }
}

struct ExpiringBreadcrumb: View {
  let backLabel: String
  let crumbs: [String]
  let expiringLabel: String
  let expiringPercent: Double
  let count: Int
  let onBack: () -> Void
  let onSelectCrumb: (Int) -> Void

  var body: some View {
    HStack(spacing: 2) {
      IconButton(systemName: "chevron.left", label: backLabel, action: onBack)
        .padding(.leading, -6)
      ForEach(Array(crumbs.enumerated()), id: \.offset) { index, title in
        if index > 0 {
          Image(systemName: "chevron.right")
            .font(.system(size: 8, weight: .semibold))
            .foregroundStyle(Palette.ink4)
            .accessibilityHidden(true)
        }
        RouteCrumbButton(title: title) { onSelectCrumb(index) }
      }
      if !crumbs.isEmpty {
        Image(systemName: "chevron.right")
          .font(.system(size: 8, weight: .semibold))
          .foregroundStyle(Palette.ink4)
          .accessibilityHidden(true)
      }
      HStack(spacing: 5) {
        QuotaLeftPieView(percent: expiringPercent, size: 9)
        Text(expiringLabel.isEmpty ? "Use freely" : expiringLabel)
          .font(.system(size: 12.5, weight: .semibold))
          .foregroundStyle(Palette.ink)
          .lineLimit(1)
        if count > 1 {
          Text("\(count)")
            .font(NumFont.font(13, .semibold))
            .foregroundStyle(Palette.spare)
            .lineLimit(1)
            .fixedSize()
        }
      }
      .layoutPriority(1)
      .padding(.horizontal, 3)
      .accessibilityElement(children: .combine)
      .accessibilityAddTraits(.isHeader)
    }
    .frame(maxWidth: .infinity, minHeight: 28, alignment: .leading)
  }
}

struct ExpiringLayerView: View {
  @ObservedObject var store: MenubarStore
  let items: [MBExpiringItem]

  var body: some View {
    VStack(spacing: 0) {
      Color.clear
        .frame(height: store.short ? 6 : 10)
        .accessibilityHidden(true)
      if items.count <= 4 {
        HStack(alignment: .top, spacing: 8) {
          ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
            let caption = items.count <= 3 || item.title.count <= 14 ? item.title : item.cell.name
            let tooltip = [item.title, item.subtitle].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
            CellView(
              cell: item.cell,
              index: index,
              fillToken: store.fillToken,
              tubeHeight: store.short ? PanelDesign.metric("tubeShort", 82) : PanelDesign.metric("tubeTall", 104),
              displayName: caption,
              tooltipOverride: tooltip,
              liquidTint: Palette.spare
            ) {
              store.openDetail(item.detailId, groupId: item.detailGroupId)
            }
          }
        }
        .padding(.horizontal, MenubarStore.routeInset)
      } else {
        VStack(spacing: 2) {
          ForEach(items) { item in
            ExpiringItemRow(item: item) {
              store.openDetail(item.detailId, groupId: item.detailGroupId)
            }
          }
        }
        .padding(.horizontal, 10)
      }
    }
  }
}

struct ExpiringItemRow: View {
  let item: MBExpiringItem
  let action: () -> Void
  @State private var hovering = false

  var body: some View {
    Button(action: action) {
      HStack(spacing: 10) {
        LogoView(svg: item.cell.logoSvg, size: 12)
          .frame(width: 24, height: 24)
          .background(RoundedRectangle(cornerRadius: 7, style: .circular).fill(Palette.ink5))
        VStack(alignment: .leading, spacing: 1) {
          Text(item.title)
            .font(.system(size: 12.5, weight: .semibold))
            .tracking(-0.1)
            .foregroundStyle(Palette.ink)
            .lineLimit(1)
          if let subtitle = item.subtitle, !subtitle.isEmpty {
            Text(subtitle)
              .font(.system(size: 10.5))
              .foregroundStyle(Palette.ink3)
              .lineLimit(1)
          }
        }
        Spacer(minLength: 8)
        HStack(spacing: 6) {
          if let value = item.cell.value {
            Text(value + (item.cell.valueUnit ?? ""))
              .font(NumFont.font(14, .semibold))
              .foregroundStyle(Palette.ink)
              .monospacedDigit()
              .lineLimit(1)
              .fixedSize()
          }
          HStack(spacing: 3) {
            if let pct = item.cell.expiringPercent {
              QuotaLeftPieView(percent: pct, size: 8.5)
            }
            Text(item.cell.when)
              .font(.system(size: 11, weight: .medium))
              .monospacedDigit()
              .foregroundStyle(Palette.spare)
              .lineLimit(1)
          }
          .frame(minWidth: 58, alignment: .trailing)
          .fixedSize()
        }
        Image(systemName: "chevron.right")
          .font(.system(size: 10, weight: .semibold))
          .foregroundStyle(hovering ? Palette.ink2 : Palette.ink4)
          .accessibilityHidden(true)
      }
      .padding(EdgeInsets(top: 5, leading: 10, bottom: 5, trailing: 10))
      .background(RoundedRectangle(cornerRadius: 10, style: .circular).fill(hovering ? Palette.ink5 : .clear))
      .contentShape(RoundedRectangle(cornerRadius: 10, style: .circular))
    }
    .buttonStyle(PressScaleStyle())
    .onHover { hovering in withAnimation(.easeOut(duration: 0.15)) { self.hovering = hovering } }
    .accessibilityLabel("\(item.title), \(item.cell.value ?? "")\(item.cell.valueUnit ?? ""), \(item.cell.when)")
  }
}

struct FlatHeaderBar: View {
  @ObservedObject var store: MenubarStore
  let title: String
  let alert: MBQuotaAlert?
  let expiringLabel: String
  let expiringPercent: Double?
  let expiringBadge: String?
  let expiringTooltip: String?
  let expiringItems: [MBExpiringItem]

  var body: some View {
    if store.showingExpiring, !expiringItems.isEmpty {
      ExpiringBreadcrumb(
        backLabel: store.s("back"),
        crumbs: title.isEmpty ? [] : [title],
        expiringLabel: expiringLabel,
        expiringPercent: expiringPercent ?? expiringItems.first?.cell.expiringPercent ?? 0,
        count: expiringItems.count,
        onBack: { store.closeExpiring() },
        onSelectCrumb: { _ in store.closeExpiring() }
      )
      .transition(.asymmetric(
        insertion: .offset(x: 14).combined(with: .opacity),
        removal: .offset(x: 14).combined(with: .opacity).animation(Motion.routeExit)))
    } else {
      HeaderRow(notices: notices) { leading }
    }
  }

  private var notices: HeaderNotices {
    var expiring: ExpiringNotice?
    if let percent = expiringPercent, let badge = expiringBadge, !badge.isEmpty {
      expiring = ExpiringNotice(
        percent: percent, badge: badge, tooltip: expiringTooltip ?? badge,
        action: expiringItems.isEmpty ? nil : { store.openExpiring() })
    }
    return HeaderNotices(alert: alert, expiring: expiring)
  }

  private var leading: some View {
    Text(title)
      .font(.system(size: 12.5, weight: .semibold))
      .foregroundStyle(Palette.ink2)
      .lineLimit(1)
      .accessibilityAddTraits(.isHeader)
  }
}

struct RouteBar: View {
  @ObservedObject var store: MenubarStore
  let routing: MBRouting
  let layer: RouteLayer

  var body: some View {
    if store.allModelsShown(routing) {
      allModelsBar
    } else if store.showingExpiring, !layer.expiringItems.isEmpty {
      let crumbTitles: [String] = [layer.scope.label] + layer.crumbs.enumerated().map { index, node in
        let before = index == 0 ? layer.scope.label : layer.crumbs[index - 1].title
        return node.title == before && !node.subtitle.isEmpty ? node.subtitle : node.title
      }
      ExpiringBreadcrumb(
        backLabel: store.s("back"),
        crumbs: crumbTitles,
        expiringLabel: store.view?.expiringLabel ?? "",
        expiringPercent: layer.headlineExpiringPercent ?? layer.expiringItems.first?.cell.expiringPercent ?? 0,
        count: layer.expiringItems.count,
        onBack: { store.closeExpiring() },
        onSelectCrumb: { index in
          if index == crumbTitles.count - 1 {
            store.closeExpiring()
          } else {
            store.popRoute(to: index)
          }
        }
      )
      .transition(.asymmetric(
        insertion: .offset(x: 14).combined(with: .opacity),
        removal: .offset(x: 14).combined(with: .opacity).animation(Motion.routeExit)))
    } else {
      HeaderRow(notices: notices) { leading }
    }
  }

  private var notices: HeaderNotices {
    var expiring: ExpiringNotice?
    if let percent = layer.headlineExpiringPercent, let badge = layer.headlineExpiringBadge, !badge.isEmpty {
      expiring = ExpiringNotice(
        percent: percent, badge: badge, tooltip: layer.headlineSecondary ?? badge,
        action: layer.expiringItems.isEmpty ? nil : { store.openExpiring() })
    }
    return HeaderNotices(alert: layer.quotaAlert, expiring: expiring)
  }

  private var leading: some View {
    ZStack(alignment: .leading) {
      if layer.crumbs.isEmpty {
        top
          .transition(.asymmetric(
            insertion: .offset(x: -14).combined(with: .opacity),
            removal: .offset(x: -14).combined(with: .opacity).animation(Motion.routeExit)))
      } else {
        RouteBreadcrumb(store: store, layer: layer)
          .transition(.asymmetric(
            insertion: .offset(x: 14).combined(with: .opacity),
            removal: .offset(x: 14).combined(with: .opacity).animation(Motion.routeExit)))
      }
    }
  }

  @ViewBuilder
  private var allModelsBar: some View {
    let view = store.view
    let items = view?.expiringItems ?? []
    let label = routing.allModels?.label ?? ""
    if store.showingExpiring, !items.isEmpty {
      ExpiringBreadcrumb(
        backLabel: store.s("back"),
        crumbs: [label],
        expiringLabel: view?.expiringLabel ?? "",
        expiringPercent: view?.headlineExpiringPercent ?? items.first?.cell.expiringPercent ?? 0,
        count: items.count,
        onBack: { store.closeExpiring() },
        onSelectCrumb: { _ in store.closeExpiring() }
      )
      .transition(.asymmetric(
        insertion: .offset(x: 14).combined(with: .opacity),
        removal: .offset(x: 14).combined(with: .opacity).animation(Motion.routeExit)))
    } else {
      HeaderRow(notices: allModelsNotices) {
        RouteScopeSwitch(store: store, tabs: store.scopeTabs(routing), selectedId: MenubarStore.allModelsScope)
      }
    }
  }

  private var allModelsNotices: HeaderNotices {
    var expiring: ExpiringNotice?
    if let view = store.view, let percent = view.headlineExpiringPercent, let badge = view.headlineExpiringBadge, !badge.isEmpty {
      let items = view.expiringItems ?? []
      expiring = ExpiringNotice(
        percent: percent, badge: badge, tooltip: view.headlineExpiringDetail ?? badge,
        action: items.isEmpty ? nil : { store.openExpiring() })
    }
    return HeaderNotices(alert: nil, expiring: expiring)
  }

  @ViewBuilder
  private var top: some View {
    let tabs = store.scopeTabs(routing)
    if tabs.count > 1 {
      RouteScopeSwitch(store: store, tabs: tabs, selectedId: layer.scope.id)
    } else {
      Text(layer.scope.label)
        .font(.system(size: 12.5, weight: .semibold))
        .foregroundStyle(Palette.ink2)
        .lineLimit(1)
    }
  }
}

struct ScopeTab: Identifiable, Equatable {
  let id: String
  let label: String
}

struct RouteScopeSwitch: View {
  @ObservedObject var store: MenubarStore
  let tabs: [ScopeTab]
  let selectedId: String
  @Namespace private var underlineSpace

  var body: some View {
    ViewThatFits(in: .horizontal) {
      row(spacing: 14, size: 12.5, variant: 0)
      row(spacing: 10, size: 11.5, variant: 1)
      ScrollView(.horizontal, showsIndicators: false) { row(spacing: 10, size: 11.5, variant: 2) }
    }
    .accessibilityElement(children: .contain)
    .accessibilityLabel(store.s("routingScope"))
  }

  private func row(spacing: CGFloat, size: CGFloat, variant: Int) -> some View {
    HStack(spacing: spacing) {
      ForEach(tabs) { scope in
        let active = scope.id == selectedId
        Button {
          store.selectRouteScope(scope.id)
        } label: {
          Text(scope.label)
            .font(.system(size: size, weight: .semibold))
            .foregroundStyle(active ? Palette.ink : Palette.ink3)
            .lineLimit(1)
            .fixedSize()
            .frame(height: 26)
            .overlay(alignment: .bottom) {
              if active {
                Capsule()
                  .fill(Palette.ink)
                  .frame(height: 1.5)
                  .matchedGeometryEffect(id: "route-scope-underline-\(variant)", in: underlineSpace)
              }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(active ? .isSelected : [])
      }
    }
  }
}

struct RouteBreadcrumb: View {
  @ObservedObject var store: MenubarStore
  let layer: RouteLayer

  var body: some View {
    HStack(spacing: 2) {
      IconButton(systemName: "chevron.left", label: store.s("back")) { store.popRoute() }
        .padding(.leading, -6)
      crumb(layer.scope.label, value: nil, depth: 0, last: false)
      ForEach(Array(layer.crumbs.enumerated()), id: \.element.id) { index, node in
        let isLast = index == layer.crumbs.count - 1
        let pct: String? = isLast ? node.cell.value.map { $0 + (node.cell.valueUnit ?? "") } : nil
        Image(systemName: "chevron.right")
          .font(.system(size: 8, weight: .semibold))
          .foregroundStyle(Palette.ink4)
          .accessibilityHidden(true)
        crumb(label(at: index), value: pct, depth: index + 1, last: isLast)
          .transition(.asymmetric(
            insertion: .offset(x: 10).combined(with: .opacity),
            removal: .opacity.animation(Motion.routeExit)))
      }
    }
  }

  private func label(at index: Int) -> String {
    let node = layer.crumbs[index]
    let before = index == 0 ? layer.scope.label : layer.crumbs[index - 1].title
    return node.title == before && !node.subtitle.isEmpty ? node.subtitle : node.title
  }

  @ViewBuilder
  private func crumb(_ title: String, value: String?, depth: Int, last: Bool) -> some View {
    if last {
      HStack(alignment: .firstTextBaseline, spacing: 4) {
        Text(title)
          .font(.system(size: 12.5, weight: .semibold))
          .foregroundStyle(Palette.ink)
          .lineLimit(1)
          .fixedSize(horizontal: false, vertical: true)
          .layoutPriority(1)
        if let value {
          Text(value)
            .font(NumFont.font(14, .semibold))
            .foregroundStyle(Palette.ink2)
            .lineLimit(1)
            .fixedSize()
            .layoutPriority(2)
        }
      }
      .padding(.horizontal, 3)
      .layoutPriority(1)
      .accessibilityElement(children: .combine)
      .accessibilityAddTraits(.isHeader)
    } else {
      RouteCrumbButton(title: title) { store.popRoute(to: depth) }
    }
  }
}

struct RouteCrumbButton: View {
  let title: String
  let action: () -> Void
  @State private var hovering = false

  var body: some View {
    Button(action: action) {
      Text(title)
        .font(.system(size: 12, weight: .medium))
        .foregroundStyle(hovering ? Palette.ink : Palette.ink3)
        .lineLimit(1)
        .padding(.horizontal, 4)
        .frame(height: 22)
        .background(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(hovering ? Palette.ink5 : .clear))
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .onHover { value in withAnimation(Motion.quick) { hovering = value } }
  }
}

struct BranchRail: Shape {
  var progress: CGFloat
  let columns: Int
  let spacing: CGFloat

  var animatableData: CGFloat {
    get { progress }
    set { progress = newValue }
  }

  func path(in rect: CGRect) -> Path {
    var path = Path()
    guard columns > 0, rect.width > 0, progress > 0 else { return path }
    let column = (rect.width - spacing * CGFloat(columns - 1)) / CGFloat(columns)
    let centers = (0..<columns).map { rect.minX + column / 2 + CGFloat($0) * (column + spacing) }
    let middle = rect.midX
    let railY = rect.minY + rect.height * 0.45
    let corner: CGFloat = 3
    let stem = min(1, progress / 0.25)
    path.move(to: CGPoint(x: middle, y: rect.minY))
    path.addLine(to: CGPoint(x: middle, y: rect.minY + (railY - rect.minY) * stem))
    guard progress > 0.25, let first = centers.first, let last = centers.last else { return path }
    let spread = (progress - 0.25) / 0.75
    let reach = max(middle - first, last - middle) * spread
    let left = max(first, middle - reach)
    let right = min(last, middle + reach)
    if right > left {
      path.move(to: CGPoint(x: left, y: railY))
      path.addLine(to: CGPoint(x: right, y: railY))
    }
    for center in centers where abs(center - middle) <= reach + 0.5 {
      let passed = reach <= 0 ? 1 : min(1, (reach - abs(center - middle)) / max(1, reach) * 3 + (columns == 1 ? 1 : 0))
      let drop = (rect.maxY - railY) * max(0, min(1, passed + (spread >= 1 ? 1 : 0)))
      guard drop > 0 else { continue }
      if abs(center - middle) < 0.5 || columns == 1 {
        path.move(to: CGPoint(x: center, y: railY))
        path.addLine(to: CGPoint(x: center, y: railY + drop))
      } else {
        let outer = center == first || center == last
        let sign: CGFloat = center < middle ? 1 : -1
        if outer {
          path.move(to: CGPoint(x: center + sign * corner, y: railY))
          path.addQuadCurve(to: CGPoint(x: center, y: railY + min(corner, drop)), control: CGPoint(x: center, y: railY))
          path.addLine(to: CGPoint(x: center, y: railY + drop))
        } else {
          path.move(to: CGPoint(x: center, y: railY))
          path.addLine(to: CGPoint(x: center, y: railY + drop))
        }
      }
    }
    return path
  }
}

struct RouteLayerView: View {
  @ObservedObject var store: MenubarStore
  let layer: RouteLayer
  let motion: RouteMotion
  let collapsing: Bool
  @Environment(\.accessibilityReduceMotion) private var systemReduceMotion
  @Environment(\.cindyMotionPreference) private var motionPreference
  private var reduceMotion: Bool { cindyEffectiveReduceMotion(system: systemReduceMotion, preference: motionPreference) }
  @State private var rail: CGFloat = 1

  static let railHeight: CGFloat = 12
  private static let inset = MenubarStore.routeInset

  var body: some View {
    let measured = layer.nodes.filter { $0.cell.fill != nil }
    let unmeasured = layer.nodes.filter { $0.cell.fill == nil }
    let spacing = MenubarStore.routeSpacing(columns: measured.count)
    let centers = store.routeColumnCenters(measured.count)
    let parent = layer.parent
    let originX = store.routeOrigin(of: layer)
    let anchor = originX.flatMap { x in centers.indices.min { abs(centers[$0] - x) < abs(centers[$1] - x) } }
    VStack(spacing: 0) {
      Group {
        if parent != nil, !measured.isEmpty {
          BranchRail(progress: collapsing ? 0 : rail, columns: measured.count, spacing: spacing)
            .stroke(Palette.ink4, style: StrokeStyle(lineWidth: 1, lineCap: .round, lineJoin: .round))
            .frame(height: Self.railHeight)
        } else {
          Color.clear
            .frame(height: store.short ? 6 : 10)
        }
      }
      .padding(.horizontal, Self.inset)
      .accessibilityHidden(true)
      if !measured.isEmpty {
        HStack(alignment: .top, spacing: spacing) {
          ForEach(Array(measured.enumerated()), id: \.element.id) { index, node in
            CellView(
              cell: node.cell,
              index: index,
              fillToken: store.fillToken,
              tubeHeight: store.short ? PanelDesign.metric("tubeShort", 82) : PanelDesign.metric("tubeTall", 104),
              route: RouteCellContext(
                node: node, motion: motion,
                hint: node.childIds.isEmpty ? "" : store.s("routingOpenLayer", ["name": node.title]),
                origin: originX.map {
                  RouteOrigin(
                    dx: $0 - centers[index], fill: parent?.cell.fill, level: parent?.cell.level ?? node.cell.level,
                    value: parent?.cell.value.flatMap(Double.init))
                },
                anchor: index == anchor,
                collapsing: collapsing)
            ) {
              store.openRoute(node)
            }
            .zIndex(index == anchor ? 1 : 0)
          }
        }
        .padding(.horizontal, Self.inset)
      }
      if !unmeasured.isEmpty {
        VStack(spacing: 2) {
          ForEach(unmeasured) { node in
            UnmeasuredRow(cell: node.cell, opens: !node.childIds.isEmpty || node.detailId != nil) { store.openRoute(node) }
          }
        }
        .padding(.horizontal, 10)
        .padding(.top, measured.isEmpty ? 0 : 4)
        .opacity(collapsing ? 0 : 1)
      }
    }
    .onAppear { drawRail() }
  }

  private func drawRail() {
    guard layer.parent != nil, !reduceMotion, motion != .open else { rail = 1; return }
    var transaction = Transaction()
    transaction.disablesAnimations = true
    withTransaction(transaction) { rail = 0 }
    DispatchQueue.main.async {
      withAnimation(.timingCurve(0.22, 1, 0.36, 1, duration: 0.6).delay(0.05)) { rail = 1 }
    }
  }
}

struct RouteSection: View {
  @ObservedObject var store: MenubarStore
  let routing: MBRouting
  let layer: RouteLayer
  let controller: StatusController

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      RouteBar(store: store, routing: routing, layer: layer)
        .padding(EdgeInsets(top: store.short ? 2 : 4, leading: 18, bottom: 0, trailing: 14))

      ZStack(alignment: .top) {
        if store.allModelsShown(routing) {
          let items = store.view?.expiringItems ?? []
          if store.showingExpiring, !items.isEmpty {
            ExpiringLayerView(store: store, items: items)
              .id("\(MenubarStore.allModelsScope)\u{1F}expiring")
              .transition(.asymmetric(
                insertion: .offset(x: 16).combined(with: .opacity),
                removal: .opacity.animation(Motion.routeExit)))
          } else if let view = store.view {
            AllModelsList(store: store, view: view)
              .id(MenubarStore.allModelsScope)
              .transition(.asymmetric(
                insertion: insertion,
                removal: .opacity.animation(Motion.routeExit)))
          }
        } else if store.showingExpiring, !layer.expiringItems.isEmpty {
          ExpiringLayerView(store: store, items: layer.expiringItems)
            .id("\(layer.key)\u{1F}expiring")
            .transition(.asymmetric(
              insertion: .offset(x: 16).combined(with: .opacity),
              removal: .opacity.animation(Motion.routeExit)))
        } else {
          RouteLayerView(store: store, layer: layer, motion: store.routeMotion, collapsing: store.routeCollapsing)
            .id(layer.key)
            .transition(.asymmetric(insertion: insertion, removal: .opacity.animation(Motion.routeExit)))
        }
      }
      .frame(maxWidth: .infinity, alignment: .top)
    }
  }

  private var insertion: AnyTransition {
    if case .scope(let forward) = store.routeMotion {
      return .offset(x: forward ? 28 : -28).combined(with: .opacity)
    }
    return .identity
  }
}

struct AllModelsList: View {
  @ObservedObject var store: MenubarStore
  let view: MBView

  var body: some View {
    let measured = view.sources.filter { $0.fill != nil }
    let unmeasured = view.sources.filter { $0.fill == nil }
    VStack(alignment: .leading, spacing: 0) {
      if let verdict = view.quotaVerdict {
        VerdictLine(text: verdict.text, level: verdict.level, quiet: verdict.level == "normal", side: verdict.count, detail: verdict.detail)
          .padding(.top, store.short ? 4 : 8)
      }
      QuotaList(store: store, cells: measured, groups: view.sourceGroups ?? [])
      ForEach(unmeasured) { cell in
        ReasonRow(cell: cell, short: store.short) { store.openDetail(cell.id) }
      }
    }
    .padding(.horizontal, 14)
  }
}

enum QuotaMetrics {
  static let gap: CGFloat = 8
  static let logo: CGFloat = 16
  static let bar: CGFloat = 88
  static let value: CGFloat = 44
  static let when: CGFloat = 60
  static let barThickness: CGFloat = 8
  static func rowHeight(short: Bool) -> CGFloat { short ? 24 : 26 }
}

enum QuotaRow: Identifiable, Equatable {
  case account(MBCell, child: Bool)
  case pool(MBGroup, members: [MBCell], open: Bool)
  case summary(MBGroup)

  var id: String {
    switch self {
    case .account(let cell, _): return cell.id
    case .pool(let group, _, _): return group.id
    case .summary(let group): return group.id + ":summary"
    }
  }

  static func build(cells: [MBCell], groups: [MBGroup], open: Set<String>) -> [QuotaRow] {
    let byId = Dictionary(groups.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    var placed = Set<String>()
    var rows: [QuotaRow] = []
    for cell in cells {
      guard let groupId = cell.groupId, let group = byId[groupId] else {
        rows.append(.account(cell, child: false))
        continue
      }
      guard placed.insert(groupId).inserted else { continue }
      let members = cells.filter { $0.groupId == groupId }
      let isOpen = open.contains(groupId)
      rows.append(.pool(group, members: members, open: isOpen))
      if isOpen {
        rows += members.map { .account($0, child: true) }
      } else if group.summary != nil {
        rows.append(.summary(group))
      } else {
        rows += members.filter { $0.low == true }.map { .account($0, child: true) }
      }
    }
    return rows
  }
}

struct QuotaList: View {
  @ObservedObject var store: MenubarStore
  let cells: [MBCell]
  let groups: [MBGroup]

  var body: some View {
    let rows = QuotaRow.build(cells: cells, groups: groups, open: store.openPools)
    VStack(alignment: .leading, spacing: 0) {
      ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
        switch row {
        case .account(let cell, let child):
          AccountRow(cell: cell, child: child, index: index, fillToken: store.fillToken, short: store.short) {
            store.openDetail(cell.id)
          }
        case .pool(let group, let members, let open):
          PoolRow(group: group, members: members, open: open, hint: store.s(open ? "collapseTasks" : "expand"), index: index, fillToken: store.fillToken, short: store.short) {
            store.togglePool(group.id)
          }
        case .summary(let group):
          PoolSummaryRow(group: group, short: store.short) { store.togglePool(group.id) }
        }
      }
    }
  }
}

struct QuotaBar: View {
  let fill: Double?
  let level: String
  var cycleFill: Double? = nil
  var reserve = false
  var drained = false
  let index: Int
  let fillToken: Int
  @Environment(\.accessibilityReduceMotion) private var systemReduceMotion
  @Environment(\.cindyMotionPreference) private var motionPreference
  private var reduceMotion: Bool { cindyEffectiveReduceMotion(system: systemReduceMotion, preference: motionPreference) }
  @State private var shown = true

  private static let inset: CGFloat = 1.5

  var body: some View {
    let fraction = CGFloat(max(0, min(1, fill ?? 0)))
    let cycleFraction = CGFloat(max(0, min(1, cycleFill ?? 0)))
    ZStack(alignment: .leading) {
      if !PanelGlass.on {
        Capsule()
          .fill(LinearGradient(colors: [Palette.wellTop, Palette.wellBottom], startPoint: .top, endPoint: .bottom)
            .shadow(.inner(color: Palette.wellShade, radius: 1.5, y: 0.5)))
      }
      if reserve {
        HatchPattern(step: 4)
          .stroke(Palette.ink4, lineWidth: 1.2)
          .clipShape(Capsule())
          .padding(Self.inset)
      }
      GeometryReader { geo in
        let height = max(0, geo.size.height - Self.inset * 2)
        let well = max(0, geo.size.width - Self.inset * 2)
        let width = fraction > 0 ? min(well, max(height, fraction * well)) : 0
        let cycleWidth = min(well, max(width + 3, cycleFraction * well))
        ZStack(alignment: .leading) {
          if fill != nil, !reserve, cycleFraction > fraction + 0.01, cycleWidth > width {
            ZStack(alignment: .trailing) {
              Rectangle().fill(Palette.fill3.opacity(0.42))
              HatchPattern(step: 6)
                .stroke(Palette.ink4.opacity(0.85), lineWidth: 0.9)
              if cycleFraction < 0.985 {
                RecoveryWaterline()
                  .stroke(Palette.ink3.opacity(0.75), style: StrokeStyle(lineWidth: 1, dash: [3, 2.5]))
                  .frame(width: height, height: 1)
                  .rotationEffect(.degrees(90))
                  .frame(width: 1, height: height)
              }
            }
            .frame(width: cycleWidth, height: height)
            .clipShape(Capsule())
          }
          Capsule()
            .fill(Palette.level(level) ?? Palette.liquid)
            .frame(width: width, height: height)
            .scaleEffect(x: shown ? 1 : 0.001, y: 1, anchor: .leading)
        }
          .offset(x: Self.inset, y: Self.inset)
          .animation(Motion.liquid, value: width)
          .animation(Motion.liquid, value: cycleWidth)
      }
      Capsule()
        .strokeBorder(drained ? Palette.error : Palette.ink4, lineWidth: drained ? 1 : 0.5)
    }
    .frame(height: QuotaMetrics.barThickness)
    .glassBacking(in: Capsule(), enabled: fill != nil) { EmptyView() }
    .onChange(of: fillToken) { replay() }
    .onAppear { replay() }
    .accessibilityHidden(true)
  }

  private func replay() {
    guard !reduceMotion else { shown = true; return }
    var transaction = Transaction()
    transaction.disablesAnimations = true
    withTransaction(transaction) { shown = false }
    DispatchQueue.main.async {
      withAnimation(Motion.liquid.delay(Double(index) * 0.06)) { shown = true }
    }
  }
}

struct AccountRow: View {
  let cell: MBCell
  var child = false
  let index: Int
  let fillToken: Int
  var short = false
  let action: () -> Void
  @State private var hovering = false

  private var quiet: Bool { child && cell.low != true }

  var body: some View {
    Button(action: action) {
      HStack(spacing: QuotaMetrics.gap) {
        Group {
          if child { Color.clear } else { LogoView(svg: cell.logoSvg, size: 13) }
        }
        .frame(width: QuotaMetrics.logo, height: QuotaMetrics.logo)
        Text(cell.name)
          .font(.system(size: 11.5, weight: quiet ? .regular : .medium))
          .foregroundStyle(quiet ? Palette.ink2 : Palette.ink)
          .lineLimit(1)
          .truncationMode(.tail)
          .frame(maxWidth: .infinity, alignment: .leading)
        QuotaBar(fill: cell.fill, level: cell.level, cycleFill: cell.cycleFill, reserve: cell.reserve, drained: cell.drained, index: index, fillToken: fillToken)
          .frame(width: QuotaMetrics.bar)
        valueLabel.frame(width: QuotaMetrics.value, alignment: .trailing)
        NumFont.adaptive(cell.when, size: 12, weight: .medium, textSize: 10.5, textWeight: .regular)
          .foregroundStyle(Palette.when(cell.whenLevel) ?? Palette.ink3)
          .lineLimit(1)
          .minimumScaleFactor(0.75)
          .frame(width: QuotaMetrics.when, alignment: .trailing)
      }
      .frame(height: QuotaMetrics.rowHeight(short: short))
      .modifier(RowChrome(hovering: hovering))
    }
    .buttonStyle(.plain)
    .onHover { hovering in withAnimation(.easeOut(duration: 0.15)) { self.hovering = hovering } }
    .help(cell.name)
    .accessibilityLabel(cell.accessibilityLabel)
    .accessibilityValue(cell.when)
  }

  @ViewBuilder
  private var valueLabel: some View {
    if cell.reserve, let value = cell.value {
      VStack(alignment: .trailing, spacing: -2) {
        NumFont.adaptive(value, size: 13, weight: .semibold, textSize: 10.5)
          .foregroundStyle(Palette.ink)
        if let unit = cell.valueUnit {
          Text(unit).font(.system(size: 8)).foregroundStyle(Palette.ink3)
        }
      }
      .lineLimit(1)
      .minimumScaleFactor(0.75)
    } else if let value = cell.value {
      HStack(alignment: .firstTextBaseline, spacing: 1) {
        CountUpText(text: value, font: NumFont.font(16), replayToken: fillToken, delay: Double(index) * 0.04)
          .lineLimit(1)
          .minimumScaleFactor(0.7)
        if let unit = cell.valueUnit {
          Text(unit).font(NumFont.font(10.5)).foregroundStyle(Palette.ink3)
        }
      }
      .monospacedDigit()
      .foregroundStyle(Palette.ink)
      .animation(Motion.quick, value: value)
    } else if let label = cell.valueLabel {
      Text(label)
        .font(.system(size: 11))
        .foregroundStyle(Palette.ink3)
        .lineLimit(1)
        .minimumScaleFactor(0.75)
    }
  }
}

struct PoolRow: View {
  let group: MBGroup
  let members: [MBCell]
  let open: Bool
  let hint: String
  let index: Int
  let fillToken: Int
  var short = false
  let action: () -> Void
  @State private var hovering = false

  static let maxBars = 10

  var body: some View {
    Button(action: action) {
      HStack(spacing: QuotaMetrics.gap) {
        LogoView(svg: group.logoSvg, size: 13)
          .frame(width: QuotaMetrics.logo, height: QuotaMetrics.logo)
        HStack(alignment: .firstTextBaseline, spacing: 5) {
          Text(group.name)
            .font(.system(size: 11.5, weight: .medium))
            .foregroundStyle(Palette.ink)
          Text(String(members.count))
            .font(.system(size: 11.5))
            .foregroundStyle(Palette.ink3)
            .monospacedDigit()
        }
        .lineLimit(1)
        .frame(maxWidth: .infinity, alignment: .leading)
        HStack(spacing: 3) {
          if !open, members.count > Self.maxBars {
            QuotaBar(
              fill: group.fill ?? members.compactMap(\.fill).reduce(0, +) / Double(members.count),
              level: group.level ?? "normal",
              cycleFill: group.cycleFill,
              drained: members.allSatisfy(\.drained),
              index: index,
              fillToken: fillToken)
          } else if !open {
            ForEach(Array(members.enumerated()), id: \.element.id) { offset, cell in
              QuotaBar(fill: cell.fill, level: cell.level, cycleFill: cell.cycleFill, reserve: cell.reserve, drained: cell.drained, index: index + offset, fillToken: fillToken)
            }
          }
        }
        .frame(width: QuotaMetrics.bar + QuotaMetrics.gap + QuotaMetrics.value)
        Image(systemName: open ? "chevron.down" : "chevron.right")
          .font(.system(size: 9, weight: .semibold))
          .foregroundStyle(Palette.ink3)
          .frame(width: QuotaMetrics.when, alignment: .trailing)
      }
      .frame(height: QuotaMetrics.rowHeight(short: short))
      .modifier(RowChrome(hovering: hovering))
    }
    .buttonStyle(.plain)
    .onHover { hovering in withAnimation(.easeOut(duration: 0.15)) { self.hovering = hovering } }
    .accessibilityLabel(group.accessibilityLabel)
    .accessibilityValue(members.filter { $0.low == true }.map(\.accessibilityLabel).joined(separator: ", "))
    .accessibilityHint(hint)
  }
}

struct PoolSummaryRow: View {
  let group: MBGroup
  var short = false
  let action: () -> Void
  @State private var hovering = false

  var body: some View {
    Button(action: action) {
      HStack(spacing: QuotaMetrics.gap) {
        Circle()
          .fill(Palette.level(group.summary?.level ?? "normal") ?? Palette.ink3)
          .frame(width: 6, height: 6)
          .frame(width: QuotaMetrics.logo, height: QuotaMetrics.logo)
        Text(group.summary?.text ?? "")
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(Palette.ink)
          .lineLimit(1)
          .frame(maxWidth: .infinity, alignment: .leading)
        NumFont.adaptive(group.summary?.when ?? "", size: 12, weight: .medium, textSize: 10.5, textWeight: .regular)
          .foregroundStyle(Palette.ink2)
          .lineLimit(1)
          .fixedSize()
      }
      .frame(height: QuotaMetrics.rowHeight(short: short))
      .modifier(RowChrome(hovering: hovering))
    }
    .buttonStyle(.plain)
    .onHover { hovering in withAnimation(.easeOut(duration: 0.15)) { self.hovering = hovering } }
  }
}

struct ReasonRow: View {
  let cell: MBCell
  var short = false
  let action: () -> Void
  @State private var hovering = false

  private var status: String {
    [cell.valueLabel, cell.when]
      .compactMap { $0 }
      .filter { !$0.isEmpty && $0 != "—" }
      .joined(separator: " · ")
  }

  var body: some View {
    Button(action: action) {
      HStack(spacing: QuotaMetrics.gap) {
        LogoView(svg: cell.logoSvg, size: 13)
          .frame(width: QuotaMetrics.logo, height: QuotaMetrics.logo)
        Text(cell.name)
          .font(.system(size: 11.5, weight: .medium))
          .lineLimit(1)
        Spacer(minLength: 8)
        Text(status)
          .font(.system(size: 11))
          .foregroundStyle(Palette.ink3)
          .lineLimit(1)
        Image(systemName: "chevron.right")
          .font(.system(size: 9, weight: .semibold))
          .foregroundStyle(Palette.ink4)
      }
      .frame(height: QuotaMetrics.rowHeight(short: short))
      .modifier(RowChrome(hovering: hovering))
    }
    .buttonStyle(.plain)
    .onHover { hovering in withAnimation(.easeOut(duration: 0.15)) { self.hovering = hovering } }
    .accessibilityLabel(cell.accessibilityLabel)
  }
}

struct TaskZone: View {
  @ObservedObject var store: MenubarStore
  let view: MBView
  let controller: StatusController

  static func groups(_ activities: [MBActivity]) -> (waiting: [MBActivity], unread: [MBActivity], running: [MBActivity]) {
    (
      activities.filter { $0.phase == "needs-interaction" },
      activities.filter { $0.attention && $0.phase != "needs-interaction" },
      activities.filter { $0.phase == "running" && !$0.attention }
    )
  }

  var body: some View {
    let (waiting, unread, running) = Self.groups(view.activities ?? [])
    let limit = Int(store.short ? PanelDesign.metric("rowsShort", 2) : PanelDesign.metric("rowsTall", 3))
    let shownUnread = store.tasksExpanded ? unread : Array(unread.prefix(limit))
    VStack(alignment: .leading, spacing: 0) {
      if !waiting.isEmpty {
        VerdictLine(
          text: store.counted("needsInput", waiting.count, legacy: "activityWaiting"),
          side: unread.isEmpty ? nil : store.counted("unreadCount", unread.count, legacy: "tabUnread")
        )
      } else if !unread.isEmpty {
        VerdictLine(text: store.counted("unreadCount", unread.count, legacy: "tabUnread"))
      } else {
        VerdictLine(text: store.s("noUnread"), quiet: true)
      }
      ForEach(waiting) { row in
        TaskLine(store: store, activity: row, glyph: .waiting) { open(row) }
      }
      ForEach(shownUnread) { row in
        TaskLine(store: store, activity: row, glyph: row.phase == "error" ? .failed : row.phase == "running" ? .running : .done) { open(row) }
      }
      if unread.count > limit {
        MoreRow(label: store.s(store.tasksExpanded ? "collapseTasks" : "allTasks"), value: String(unread.count)) {
          store.tasksExpanded.toggle()
        }
        .padding(.leading, 4 + 16 + 8)
        .padding(.trailing, 4)
      }
      if running.count == 1, let only = running.first {
        TaskLine(store: store, activity: only, glyph: .running) { open(only) }
      } else if let first = running.first {
        RunningFold(
          title: first.title,
          more: store.strings["moreRunning"] != nil ? store.s("moreRunning", ["n": String(running.count - 1)]) : "+\(running.count - 1)",
          count: store.counted("runningCount", running.count, legacy: "activityRunning"),
          open: store.runningExpanded,
          hint: store.s(store.runningExpanded ? "collapseTasks" : "expand")
        ) { store.runningExpanded.toggle() }
        if store.runningExpanded {
          ForEach(running) { row in
            TaskLine(store: store, activity: row, glyph: .none) { open(row) }
          }
        }
      }
    }
  }

  private func open(_ activity: MBActivity) {
    controller.emitAndClose(["type": "open-session", "sessionId": activity.sessionId])
  }
}

struct RunningGlyph: View {
  @Environment(\.accessibilityReduceMotion) private var systemReduceMotion
  @Environment(\.cindyMotionPreference) private var motionPreference
  private var reduceMotion: Bool { cindyEffectiveReduceMotion(system: systemReduceMotion, preference: motionPreference) }
  private static let period: TimeInterval = 1.1

  var body: some View {
    TimelineView(.animation(minimumInterval: 1 / 30, paused: reduceMotion)) { context in
      let turn = reduceMotion ? 0 : context.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: Self.period) / Self.period
      ZStack {
        Circle().strokeBorder(Palette.ink4, lineWidth: 1.5)
        Circle()
          .inset(by: 0.75)
          .trim(from: 0, to: 0.28)
          .stroke(Palette.ink2, style: StrokeStyle(lineWidth: 1.5, lineCap: .round))
          .rotationEffect(.degrees(turn * 360))
      }
    }
    .frame(width: 9, height: 9)
  }
}

struct TaskLine: View {
  enum Glyph { case waiting, done, failed, running, none }

  @ObservedObject var store: MenubarStore
  let activity: MBActivity
  let glyph: Glyph
  let action: () -> Void
  @State private var hovering = false

  var body: some View {
    Button(action: action) {
      HStack(alignment: .top, spacing: 8) {
        mark.frame(width: 16, height: 16)
        VStack(alignment: .leading, spacing: 1) {
          HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(activity.title)
              .font(.system(size: 12, weight: glyph == .waiting ? .semibold : glyph == .none ? .regular : .medium))
              .foregroundStyle(glyph == .none ? Palette.ink2 : Palette.ink)
              .lineLimit(1)
              .frame(maxWidth: .infinity, alignment: .leading)
            TimelineView(.periodic(from: .now, by: activity.phase == "running" ? 1 : 60)) { context in
              Text(store.activityTime(activity, now: context.date))
                .font(.system(size: 11))
                .foregroundStyle(Palette.ink3)
                .monospacedDigit()
            }
            .fixedSize()
          }
          .frame(minHeight: 16)
          if glyph == .waiting || glyph == .failed {
            Text(activity.preview == activity.status ? activity.status : activity.status + " · " + activity.preview)
              .font(.system(size: 11.5))
              .foregroundStyle(Palette.ink2)
              .lineLimit(1)
              .frame(maxWidth: .infinity, alignment: .leading)
          }
        }
      }
      .padding(.vertical, store.short ? 4 : 5)
      .modifier(RowChrome(hovering: hovering))
    }
    .buttonStyle(.plain)
    .onHover { hovering = $0 }
    .accessibilityValue(glyph == .waiting || glyph == .failed ? "" : activity.status)
  }

  @ViewBuilder
  private var mark: some View {
    switch glyph {
    case .waiting: Circle().fill(Palette.ink).frame(width: 8, height: 8)
    case .done: Image(systemName: "checkmark").font(.system(size: 9, weight: .semibold)).foregroundStyle(Palette.ink2)
    case .failed: Image(systemName: "exclamationmark").font(.system(size: 10, weight: .bold)).foregroundStyle(Palette.warn)
    case .running: RunningGlyph()
    case .none: Color.clear
    }
  }
}

struct RunningFold: View {
  let title: String
  let more: String
  let count: String
  let open: Bool
  let hint: String
  let action: () -> Void
  @State private var hovering = false

  var body: some View {
    Button(action: action) {
      HStack(spacing: 8) {
        RunningGlyph().frame(width: 16, height: 16)
        HStack(alignment: .firstTextBaseline, spacing: 5) {
          if open {
            Text(count).font(.system(size: 12, weight: .medium)).foregroundStyle(Palette.ink)
          } else {
            Text(title).font(.system(size: 12, weight: .medium)).foregroundStyle(Palette.ink)
            Text(more).font(.system(size: 12)).foregroundStyle(Palette.ink3).monospacedDigit().fixedSize().layoutPriority(1)
          }
        }
        .lineLimit(1)
        .frame(maxWidth: .infinity, alignment: .leading)
        Image(systemName: open ? "chevron.down" : "chevron.right")
          .font(.system(size: 9, weight: .semibold))
          .foregroundStyle(Palette.ink3)
      }
      .frame(minHeight: 26)
      .modifier(RowChrome(hovering: hovering))
    }
    .buttonStyle(.plain)
    .onHover { hovering = $0 }
    .accessibilityLabel(open ? count : "\(title), \(count)")
    .accessibilityHint(hint)
  }
}

struct BreathingDot: View {
  let animate: Bool
  var color: Color = Palette.ink2
  var size: CGFloat = 5
  @State private var dim = false

  var body: some View {
    Circle()
      .fill(color)
      .frame(width: size, height: size)
      .opacity(dim ? 0.2 : 1)
      .onAppear {
        guard animate else { return }
        withAnimation(.easeInOut(duration: 0.8).repeatForever(autoreverses: true)) { dim = true }
      }
  }
}

struct MoreRow: View {
  let label: String
  let value: String
  let action: () -> Void
  @State private var hovering = false

  var body: some View {
    Button(action: action) {
      HStack {
        Text(label)
        Spacer()
        Text(value + " ›").monospacedDigit()
      }
      .font(.system(size: 11.5))
      .foregroundStyle(hovering ? Palette.ink : Palette.ink3)
      .padding(.vertical, 4)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .onHover { hovering in withAnimation(Motion.quick) { self.hovering = hovering } }
  }
}

struct SpendRow: View {
  @ObservedObject var store: MenubarStore
  let view: MBView
  @State private var hovering = false

  var body: some View {
    let scope = view.settings.scope
    let data = view.usage.scopes[scope] ?? view.usage.scopes["all"]
    let values = (data?.daily ?? []).suffix(30).map { $0.totalTokens }
    let line = data?.monthLine ?? (data?.monthSummary ?? []).joined(separator: " · ")
    Button {
      store.usageList = .tasks
      store.go(.usage)
    } label: {
      HStack(spacing: 8) {
        Sparkline(values: values)
          .stroke(Palette.ink3, style: StrokeStyle(lineWidth: 1, lineCap: .round, lineJoin: .round))
          .frame(width: 44, height: 14)
        let amounts = Text(line)
          .foregroundStyle(Palette.ink2)
          .monospacedDigit()
        ViewThatFits(in: .horizontal) {
          HStack(spacing: 0) {
            Text(store.s("range30")).fixedSize()
            Spacer(minLength: 8)
            amounts.fixedSize()
          }
          amounts.minimumScaleFactor(0.8).frame(maxWidth: .infinity, alignment: .trailing)
        }
        Image(systemName: "chevron.right")
          .font(.system(size: 9, weight: .semibold))
      }
      .font(.system(size: 11))
      .foregroundStyle(Palette.ink3)
      .lineLimit(1)
      .frame(height: 28)
      .modifier(RowChrome(hovering: hovering))
    }
    .buttonStyle(.plain)
    .onHover { hovering in withAnimation(Motion.quick) { self.hovering = hovering } }
    .help(store.s(scope == "local" ? "monthScopeLocal" : "monthScopeAll"))
    .accessibilityLabel(store.s("expandUsage"))
    .accessibilityValue(line)
  }
}

struct Sparkline: Shape {
  let values: [Double]

  func path(in rect: CGRect) -> Path {
    var path = Path()
    guard values.count > 1 else { return path }
    let peak = max(values.max() ?? 0, 0)
    for (index, value) in values.enumerated() {
      let x = rect.minX + rect.width * CGFloat(index) / CGFloat(values.count - 1)
      let share = peak > 0 ? CGFloat(max(0, value) / peak) : 0
      let point = CGPoint(x: x, y: rect.maxY - 0.5 - share * (rect.height - 1))
      if index == 0 { path.move(to: point) } else { path.addLine(to: point) }
    }
    return path
  }
}

struct UsagePoint: Identifiable {
  let id: String
  let date: Date
  let slice: String
  let value: Double
}

let harnessOrder: [(index: Int, key: String)] = [(1, "codex"), (0, "claude-code"), (2, "pi")]
let usageMoneyOrder = harnessOrder + [(index: 4, key: "acp")]
let usageTokenOrder = usageMoneyOrder + [(index: 3, key: "auxiliary")]

func harnessTokenTotals(_ daily: [MBDaily]) -> [(key: String, value: Double)] {
  usageTokenOrder.compactMap { harness in
    let value = daily.reduce(0) { $0 + $1.tokenAt(harness.index) }
    if (harness.index == 3 || harness.index == 4) && value <= 0 { return nil }
    return (key: harness.key, value: value)
  }
}

func harnessBreakdown(_ daily: [MBDaily], name: (String) -> String) -> MBUsageBreakdown {
  let order = harnessTokenTotals(daily).compactMap { total in usageTokenOrder.first { $0.key == total.key } }
  return MBUsageBreakdown(
    slices: order.map { harness in
      MBUsageSlice(id: harness.key, name: name(harness.key),
        color: harness.key == "claude-code" ? "claude" : harness.key == "auxiliary" ? "ink3" : harness.key)
    },
    tokens: daily.map { day in order.map { day.tokenAt($0.index) } }
  )
}

struct UsageChart: View {
  let days: [String]
  let breakdown: MBUsageBreakdown
  @Binding var selection: Int?
  var axisLabels: [(Int, String)] = []

  var body: some View {
    let count = min(days.count, breakdown.tokens.count)
    let dates = days.suffix(count).map(Fmt.day)
    let offset = breakdown.tokens.count - count
    let slices = Array(breakdown.slices.enumerated())
    let points = slices.flatMap { index, slice in
      (0..<count).map { i in
        UsagePoint(id: "\(slice.id)-\(i)", date: dates[i], slice: slice.id,
          value: breakdown.value(day: offset + i, slice: index))
      }
    }
    let totals = (0..<count).map { i in
      slices.reduce(0) { $0 + breakdown.value(day: offset + i, slice: $1.offset) }
    }
    let maxTotal = max(totals.max() ?? 0, 0.0001) * 1.08
    Chart {
      ForEach(points) { point in
        AreaMark(
          x: .value("Day", point.date),
          y: .value("Value", point.value),
          stacking: .standard
        )
        .foregroundStyle(by: .value("Slice", point.slice))
        .interpolationMethod(.monotone)
      }
      ForEach(0..<count, id: \.self) { i in
        LineMark(x: .value("Day", dates[i]), y: .value("Total", totals[i]), series: .value("Series", "total"))
          .foregroundStyle(Palette.ink.opacity(0.55))
          .lineStyle(StrokeStyle(lineWidth: 1.2))
          .interpolationMethod(.monotone)
      }
      if let selection, selection < count {
        RuleMark(x: .value("Day", dates[selection]))
          .foregroundStyle(Palette.ink3)
          .lineStyle(StrokeStyle(lineWidth: 1))
        PointMark(x: .value("Day", dates[selection]), y: .value("Total", totals[selection]))
          .symbol {
            Circle()
              .fill(Palette.ink)
              .frame(width: 8, height: 8)
              .overlay(Circle().stroke(Color(nsColor: .windowBackgroundColor), lineWidth: 2))
          }
      }
    }
    .chartForegroundStyleScale(
      domain: breakdown.slices.map(\.id),
      range: breakdown.slices.map { gradient(Palette.named($0.color)) }
    )
    .chartLegend(.hidden)
    .chartYAxis(.hidden)
    .chartYScale(domain: 0...maxTotal)
    .chartXAxis {
      if axisLabels.isEmpty {
        AxisMarks { _ in }
      } else {
        AxisMarks(values: axisLabels.map { dates[$0.0] }) { value in
          AxisValueLabel(anchor: .top) {
            if let date = value.as(Date.self), let label = axisLabels.first(where: { dates[$0.0] == date })?.1 {
              Text(label).font(.system(size: 10)).foregroundStyle(Palette.ink3)
            }
          }
        }
      }
    }
    .chartPlotStyle { plot in plot.clipped(antialiased: true) }
    .chartOverlay { proxy in
      GeometryReader { geometry in
        Rectangle()
          .fill(Color.clear)
          .contentShape(Rectangle())
          .onContinuousHover { phase in
            switch phase {
            case .active(let location):
              guard let plotFrame = proxy.plotFrame else { return }
              let origin = geometry[plotFrame].origin
              let x = location.x - origin.x
              guard let date: Date = proxy.value(atX: x) else { return }
              let index = nearestIndex(dates: dates, to: date)
              if selection != index { selection = index }
            case .ended:
              selection = nil
            }
          }
      }
    }
  }

  private func gradient(_ color: Color) -> LinearGradient {
    LinearGradient(colors: [color.opacity(0.95), color.opacity(0.55)], startPoint: .top, endPoint: .bottom)
  }

  private func nearestIndex(dates: [Date], to date: Date) -> Int {
    var best = 0
    var bestDistance = Double.greatestFiniteMagnitude
    for (i, candidate) in dates.enumerated() {
      let distance = abs(candidate.timeIntervalSince(date))
      if distance < bestDistance {
        best = i
        bestDistance = distance
      }
    }
    return best
  }
}

struct RingArc: Shape {
  var progress: Double
  let lineWidth: CGFloat

  var animatableData: Double {
    get { progress }
    set { progress = newValue }
  }

  func path(in rect: CGRect) -> Path {
    let radius = min(rect.width, rect.height) / 2 - lineWidth / 2
    let center = CGPoint(x: rect.midX, y: rect.midY)
    guard progress > 0.0005, radius > 0 else { return Path() }
    var arc = Path()
    if progress >= 0.9995 {
      arc.addArc(center: center, radius: radius, startAngle: .degrees(-90), endAngle: .degrees(270), clockwise: false)
      return arc.strokedPath(StrokeStyle(lineWidth: lineWidth, lineCap: .butt))
    }
    let cap = Double(lineWidth / 2 / radius)
    let start = -Double.pi / 2 + cap
    let end = max(start + 0.0001, -Double.pi / 2 + 2 * Double.pi * progress - cap)
    arc.addArc(center: center, radius: radius, startAngle: .radians(start), endAngle: .radians(end), clockwise: false)
    return arc.strokedPath(StrokeStyle(lineWidth: lineWidth, lineCap: .round))
  }
}

struct RingsView: View {
  let rings: [MBRing]
  let fillToken: Int
  var size: CGFloat = 196
  @Environment(\.accessibilityReduceMotion) private var systemReduceMotion
  @Environment(\.cindyMotionPreference) private var motionPreference
  private var reduceMotion: Bool { cindyEffectiveReduceMotion(system: systemReduceMotion, preference: motionPreference) }
  @State private var shown = true

  var body: some View {
    let lineWidth: CGFloat = (size * (rings.count > 1 ? 0.06 : 0.068)).rounded()
    let gap: CGFloat = 3
    ZStack {
      ForEach(Array(rings.enumerated()), id: \.offset) { index, ring in
        let inset = 3 + CGFloat(index) * (lineWidth + gap)
        ZStack {
          Circle()
            .strokeBorder(Palette.ink5, lineWidth: lineWidth)
          RingArc(progress: shown ? max(0, min(1, ring.fraction)) : 0, lineWidth: lineWidth)
            .fill(Palette.named(ring.color))
            .animation(Motion.fill.delay(Double(index) * 0.06), value: shown)
            .animation(Motion.fill, value: ring.fraction)
        }
        .padding(inset)
      }
    }
    .frame(width: size, height: size)
    .onAppear { replay() }
    .onChange(of: fillToken) { replay() }
  }

  private func replay() {
    guard !reduceMotion else { shown = true; return }
    var transaction = Transaction()
    transaction.disablesAnimations = true
    withTransaction(transaction) { shown = false }
    DispatchQueue.main.async { shown = true }
  }
}

struct DetailGroupPicker: View {
  let groups: [MBDetailGroup]
  let selectedId: String
  let onSelect: (String) -> Void
  @Namespace private var pillSpace
  @Environment(\.accessibilityReduceMotion) private var systemReduceMotion
  @Environment(\.cindyMotionPreference) private var motionPreference
  private var reduceMotion: Bool { cindyEffectiveReduceMotion(system: systemReduceMotion, preference: motionPreference) }

  var body: some View {
    HStack(spacing: 2) {
      ForEach(groups) { group in
        let active = group.id == selectedId
        Button {
          guard !active else { return }
          if reduceMotion {
            onSelect(group.id)
          } else {
            withAnimation(.spring(response: 0.28, dampingFraction: 0.86)) {
              onSelect(group.id)
            }
          }
        } label: {
          HStack(spacing: 4) {
            Text(group.label)
              .font(.system(size: 11.5, weight: .semibold))
              .foregroundStyle(active ? Palette.ink : Palette.ink2)
              .lineLimit(1)
            Text(group.value)
              .font(.system(size: 11.5, weight: .semibold))
              .monospacedDigit()
              .foregroundStyle(Palette.level(group.level) ?? (active ? Palette.ink2 : Palette.ink3))
              .lineLimit(1)
              .fixedSize()
          }
          .frame(maxWidth: .infinity)
          .padding(.vertical, 6)
          .padding(.horizontal, 6)
          .background {
            if active {
              RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(Palette.segmentThumb)
                .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(Palette.line, lineWidth: 0.5))
                .shadow(color: Color.black.opacity(0.08), radius: 2, y: 1)
                .matchedGeometryEffect(id: "detail-group-thumb", in: pillSpace)
            }
          }
          .contentShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(active ? .isSelected : [])
      }
    }
    .padding(3)
    .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Palette.ink5))
  }
}

struct DetailPage: View {
  @ObservedObject var store: MenubarStore
  let detail: MBDetail
  var initialGroupId: String? = nil
  var openToken: Int = 0
  let controller: StatusController
  @State private var offset: CGFloat = 0
  @State private var contentHeight: CGFloat = 0
  @State private var headerHeight: CGFloat = 0
  @State private var footerHeight: CGFloat = 0
  @State private var selectedGroupId: String?
  @State private var groupFillToken: Int = 0

  private var poolGroups: [MBDetailGroup] {
    guard let groups = detail.groups, groups.count >= 2 else { return [] }
    return groups
  }

  private var activeGroup: MBDetailGroup? {
    let groups = poolGroups
    guard !groups.isEmpty else { return nil }
    if let selected = selectedGroupId, let match = groups.first(where: { $0.id == selected }) {
      return match
    }
    if let initial = initialGroupId, let match = groups.first(where: { $0.id == initial }) {
      return match
    }
    if let fallback = detail.defaultGroupId, let match = groups.first(where: { $0.id == fallback }) {
      return match
    }
    return groups.first
  }

  var body: some View {
    let group = activeGroup
    let content: any MBDetailContent = group ?? detail
    let grouped = group != nil
    let fillToken = store.fillToken + groupFillToken

    VStack(spacing: 0) {
    HStack(spacing: 6) {
      IconButton(systemName: "chevron.left", label: store.s("back")) { store.go(.main) }
      LogoView(svg: detail.logoSvg, size: 13)
      Text(detail.title).font(.system(size: 13, weight: .semibold)).lineLimit(1)
      Text(detail.plan).font(.system(size: 10.5, weight: .medium)).foregroundStyle(Palette.ink3).lineLimit(1)
      Spacer(minLength: 0)
    }
    .padding(EdgeInsets(top: 12, leading: 10, bottom: 10, trailing: 14))
        .background(GeometryReader { g in
          Color.clear
            .onAppear { headerHeight = g.size.height }
            .onChange(of: g.size.height) { _, h in headerHeight = h }
        })
      EdgeLine(visible: offset > 2)
      TrackedScroll(offset: $offset, contentHeight: $contentHeight) {
        VStack(alignment: .leading, spacing: 0) {

        if let active = group {
          DetailGroupPicker(groups: poolGroups, selectedId: active.id) { nextId in
            selectedGroupId = nextId
            groupFillToken += 1
          }
          .padding(EdgeInsets(top: 2, leading: 14, bottom: 10, trailing: 14))
        }

        let baseRing: CGFloat = store.short ? PanelDesign.metric("ringShort", 160) : PanelDesign.metric("ringTall", 188)
        let ring: CGFloat = grouped ? (store.short ? min(baseRing, 152) : min(baseRing, 176)) : baseRing
        let ringLineWidth: CGFloat = (ring * (content.rings.count > 1 ? 0.06 : 0.068)).rounded()
        let innerDiameter = max(56, ring - 2 * (3 + CGFloat(content.rings.count) * (ringLineWidth + 3)) - 8)
        ZStack {
          RingsView(rings: content.rings, fillToken: fillToken, size: ring)
          VStack(spacing: 3) {
            HStack(alignment: .firstTextBaseline, spacing: 2) {
              CountUpText(text: content.bigValue, font: NumFont.font((content.bigCompact ? 48 : 68) * ring / 188, .medium), replayToken: fillToken)
                .lineLimit(1)
                .minimumScaleFactor(0.6)
              if let unit = content.bigUnit {
                Text(unit).font(NumFont.font(24 * ring / 188, .medium)).foregroundStyle(Palette.ink3)
              }
            }
            .monospacedDigit()
            .foregroundStyle(content.bigColor.map(Palette.named) ?? Palette.ink)
            Text(content.bigCaption).font(.system(size: 11)).foregroundStyle(Palette.ink3).lineLimit(1).minimumScaleFactor(0.85)
          }
          .frame(maxWidth: innerDiameter)
        }
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .combine)

        if !content.legend.isEmpty {
          legendView(content.legend)
            .padding(.horizontal, 16)
            .padding(.top, 10)
        }

        HStack(alignment: .firstTextBaseline, spacing: 7) {
          if let spare = content.expiringPercent {
            QuotaLeftPieView(percent: spare, size: 12)
              .alignmentGuide(.firstTextBaseline) { $0[.bottom] - 1 }
          }
          sayText(primary: content.sayPrimary, secondary: content.saySecondary, spare: content.expiringPercent != nil)
            .font(.system(size: 15.5, weight: .semibold))
            .tracking(-0.3)
            .lineSpacing(2)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(EdgeInsets(top: 14, leading: 20, bottom: 0, trailing: 20))

        LazyVGrid(columns: [GridItem(.flexible(), spacing: 8), GridItem(.flexible(), spacing: 8)], spacing: 8) {
          ForEach(Array(content.facts.enumerated()), id: \.offset) { _, fact in
            FactCard(fact: fact)
          }
        }
        .padding(EdgeInsets(top: 14, leading: 14, bottom: detail.footnote == nil ? 14 : 10, trailing: 14))

        if let footnote = detail.footnote, !footnote.isEmpty {
          Text(footnote)
            .font(.system(size: 11))
            .foregroundStyle(Palette.ink3)
            .lineLimit(1)
            .minimumScaleFactor(0.85)
            .frame(maxWidth: .infinity)
            .padding(EdgeInsets(top: 0, leading: 16, bottom: 12, trailing: 16))
        }

        }
        .frame(width: store.narrowWidth, alignment: .leading)
      }
      .frame(maxHeight: contentHeight > 0 ? contentHeight : nil)
    InkPillButton(title: detail.actionLabel, height: 32, fullWidth: true, disabled: detail.action.kind == "none") {
      controller.emitAndClose(["type": "detail-action", "sourceId": detail.id])
    }
    .padding(EdgeInsets(top: 0, leading: 14, bottom: 14, trailing: 14))
        .background(GeometryReader { g in
          Color.clear
            .onAppear { footerHeight = g.size.height }
            .onChange(of: g.size.height) { _, h in footerHeight = h }
        })
    }
    .frame(maxHeight: .infinity, alignment: .top)
    .onChange(of: detail.id) { selectedGroupId = initialGroupId ?? detail.defaultGroupId }
    .onChange(of: initialGroupId) { _, next in selectedGroupId = next ?? detail.defaultGroupId }
    .onChange(of: openToken) { selectedGroupId = initialGroupId ?? detail.defaultGroupId }
    .onDisappear { selectedGroupId = nil }
    .onChange(of: contentHeight) { report() }
    .onChange(of: headerHeight) { report() }
    .onChange(of: footerHeight) { report() }
  }

  private func report() {
    guard contentHeight > 0 else { return }
    let natural = (headerHeight + contentHeight + footerHeight + 1).rounded(.up)
    if abs(store.detailContentHeight - natural) > 0.5 { store.detailContentHeight = natural }
  }

  @ViewBuilder
  private func legendView(_ items: [MBLegend]) -> some View {
    if items.count <= 3 {
      HStack(spacing: 12) {
        ForEach(items, id: \.self) { item in legendItem(item) }
      }
      .frame(maxWidth: .infinity)
    } else {
      LazyVGrid(columns: [GridItem(.adaptive(minimum: 110), spacing: 10)], spacing: 6) {
        ForEach(items, id: \.self) { item in legendItem(item) }
      }
      .frame(maxWidth: .infinity)
    }
  }

  private func legendItem(_ item: MBLegend) -> some View {
    HStack(spacing: 5) {
      Circle().fill(Palette.named(item.color)).frame(width: 7, height: 7)
      Text(item.label).lineLimit(1)
    }
    .font(.system(size: 11))
    .foregroundStyle(Palette.ink2)
    .monospacedDigit()
  }

  private func sayText(primary: String, secondary: String?, spare: Bool = false) -> Text {
    var text = spare ? Text(primary).foregroundColor(Palette.spare) : Text(primary)
    if let secondary {
      let joined = store.locale.hasPrefix("zh") || store.locale.hasPrefix("ja")
      text = text + Text((joined ? "" : " ") + secondary).foregroundColor(Palette.ink3)
    }
    return text
  }
}

struct FactCard: View {
  let fact: MBFact
  @State private var expanded = false
  @Environment(\.accessibilityReduceMotion) private var systemReduceMotion
  @Environment(\.cindyMotionPreference) private var motionPreference
  private var reduceMotion: Bool { cindyEffectiveReduceMotion(system: systemReduceMotion, preference: motionPreference) }

  private var hasDetail: Bool {
    guard let detail = fact.detail else { return false }
    return !detail.isEmpty
  }

  var body: some View {
    if hasDetail {
      Button {
        if reduceMotion {
          expanded.toggle()
        } else {
          withAnimation(Motion.quick) { expanded.toggle() }
        }
      } label: {
        cardContent
      }
      .buttonStyle(.plain)
      .accessibilityHint(fact.detail ?? "")
    } else {
      cardContent
    }
  }

  private var cardContent: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 4) {
        Text(fact.label).font(.system(size: 10.5)).foregroundStyle(Palette.ink3).lineLimit(1)
        if hasDetail {
          Spacer(minLength: 2)
          Image(systemName: expanded ? "info.circle.fill" : "info.circle")
            .font(.system(size: 9.5))
            .foregroundStyle(expanded ? Palette.ink2 : Palette.ink3)
        }
      }
      Text(fact.value)
        .font(.system(size: fact.value.count > 14 ? 12 : 15, weight: .semibold))
        .tracking(fact.value.count > 14 ? 0 : -0.3)
        .monospacedDigit()
        .lineLimit(1)
        .minimumScaleFactor(0.8)
        .padding(.top, fact.value.count > 14 ? 4 : 2)
      Text(fact.sub).font(.system(size: 10.5)).foregroundStyle(Palette.ink3).lineLimit(1).minimumScaleFactor(0.85).padding(.top, 1)
      if expanded, let detail = fact.detail, !detail.isEmpty {
        Rectangle()
          .fill(Palette.line)
          .frame(height: 0.5)
          .padding(.vertical, 6)
        Text(detail)
          .font(.system(size: 10.5))
          .foregroundStyle(Palette.ink2)
          .lineSpacing(2)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(EdgeInsets(top: 9, leading: 11, bottom: 9, trailing: 11))
    .background(RoundedRectangle(cornerRadius: 12, style: .circular).fill(Palette.tile))
    .overlay(RoundedRectangle(cornerRadius: 12, style: .circular).strokeBorder(Palette.line, lineWidth: 0.5))
    .contentShape(RoundedRectangle(cornerRadius: 12, style: .circular))
  }
}

struct UsagePage: View {
  @ObservedObject var store: MenubarStore
  let view: MBView
  let controller: StatusController
  @State private var selection: Int?
  @State private var offset: CGFloat = 0
  @State private var contentHeight: CGFloat = 0
  @State private var headerHeight: CGFloat = 0

  private var scope: String { view.settings.scope }
  private var scopeData: MBScopeData? { view.usage.scopes[scope] ?? view.usage.scopes["all"] }

  var body: some View {
    let data = scopeData
    let range = store.usageRange
    let days = Array(view.usage.days.suffix(range))
    let daily = Array((data?.daily ?? []).suffix(range))
    let breakdown = breakdown(data: data, daily: daily, range: range)
    let totalTokens = daily.reduce(0) { $0 + $1.totalTokens }
    VStack(spacing: 0) {
      header
        .background(GeometryReader { g in
          Color.clear
            .onAppear { headerHeight = g.size.height }
            .onChange(of: g.size.height) { _, h in headerHeight = h }
        })
      EdgeLine(visible: offset > 2)
      TrackedScroll(offset: $offset, contentHeight: $contentHeight) {
        VStack(alignment: .leading, spacing: 0) {
          summary(days: days, daily: daily, breakdown: breakdown, totalTokens: totalTokens)
            .padding(.horizontal, 18)
          if data?.breakdowns != nil {
            HStack(spacing: 14) {
              textTab(store.s("lensModels"), active: store.usageLens == .models) { store.usageLens = .models }
              textTab(store.s("lensEngines"), active: store.usageLens == .engines) { store.usageLens = .engines }
              Spacer(minLength: 0)
            }
            .padding(EdgeInsets(top: 8, leading: 18, bottom: 0, trailing: 18))
          }
          UsageChart(days: days, breakdown: breakdown, selection: $selection)
            .frame(height: store.short ? 84 : 100)
            .padding(EdgeInsets(top: data?.breakdowns != nil ? 6 : 12, leading: 18, bottom: 0, trailing: 18))
          dateRange(days: days)
            .padding(EdgeInsets(top: 4, leading: 18, bottom: 0, trailing: 18))
          split(breakdown)
            .padding(EdgeInsets(top: 14, leading: 18, bottom: 0, trailing: 18))
          let plans = view.usage.plans ?? []
          let effectiveList: UsageList = plans.isEmpty ? .tasks : store.usageList
          HStack(spacing: 14) {
            if plans.isEmpty {
              Text(store.s("listTasks"))
                .foregroundStyle(Palette.ink)
                .font(.system(size: 12, weight: .medium))
                .lineLimit(1)
                .frame(minHeight: 28)
                .accessibilityAddTraits(.isHeader)
            } else {
              textTab(store.s("listTasks"), active: effectiveList == .tasks) { store.usageList = .tasks }
              textTab(store.s("listPlans"), active: effectiveList == .plans) { store.usageList = .plans }
            }
            Spacer(minLength: 0)
          }
          .padding(EdgeInsets(top: 14, leading: 18, bottom: 4, trailing: 18))
          Group {
            if effectiveList == .tasks {
              taskList
            } else {
              planList(plans)
            }
          }
          .padding(.horizontal, 10)
          let footnoteText = effectiveList == .plans ? store.s("plansNote") : (data?.note ?? "")
          if !footnoteText.isEmpty {
            Text(footnoteText)
              .font(.system(size: 10.5))
              .foregroundStyle(Palette.ink3)
              .lineSpacing(2)
              .fixedSize(horizontal: false, vertical: true)
              .padding(EdgeInsets(top: 12, leading: 18, bottom: 16, trailing: 18))
          }
        }
        .frame(width: store.narrowWidth, alignment: .leading)
      }
    }
    .onChange(of: contentHeight) { report() }
    .onChange(of: headerHeight) { report() }
    .onChange(of: store.usageRange) { selection = nil }
  }

  private func breakdown(data: MBScopeData?, daily: [MBDaily], range: Int) -> MBUsageBreakdown {
    if let tabs = data?.breakdowns, let current = tabs[store.usageLens.rawValue]?[String(range)] {
      return current
    }
    return harnessBreakdown(daily, name: harnessName)
  }

  private func report() {
    guard contentHeight > 0 else { return }
    let natural = (headerHeight + contentHeight + 1).rounded(.up)
    if abs(store.usageContentHeight - natural) > 0.5 { store.usageContentHeight = natural }
  }

  private var header: some View {
    HStack(spacing: 4) {
      IconButton(systemName: "chevron.left", label: store.s("back")) { store.go(.main) }
      Text(store.s("usageTitle")).font(.system(size: 13, weight: .bold)).lineLimit(1)
      Spacer(minLength: 8)
      Picker("", selection: $store.usageRange) {
        Text(store.s("range7")).tag(7)
        Text(store.s("range30")).tag(30)
        Text(store.s("range90")).tag(90)
      }
      .pickerStyle(.segmented)
      .labelsHidden()
      .controlSize(.small)
      .fixedSize()
    }
    .padding(EdgeInsets(top: 12, leading: 10, bottom: 8, trailing: 14))
  }

  @ViewBuilder
  private func summary(days: [String], daily: [MBDaily], breakdown: MBUsageBreakdown, totalTokens: Double) -> some View {
    VStack(alignment: .leading, spacing: 2) {
      if let selection, selection < daily.count {
        let row = daily[selection]
        let date = Fmt.day(days[selection])
        let day = breakdown.tokens.count - daily.count + selection
        bigTokenNumber(Fmt.tokens(row.totalTokens))
        caption(Fmt.monthDay(date, locale: store.locale) + " " + Fmt.weekday(date, locale: store.locale))
        let present = breakdown.slices.enumerated()
          .map { (name: $0.element.name, value: breakdown.value(day: day, slice: $0.offset)) }
          .filter { $0.value > 0 }
        caption(present.isEmpty
          ? (row.totalTokens > 0 ? "\(Fmt.tokens(row.totalTokens)) \(store.s("tokenUnit"))" : store.s("noUsage"))
          : present.map { "\($0.name) \(Fmt.tokens($0.value))" }.joined(separator: " · "))
      } else {
        bigTokenNumber(Fmt.tokens(totalTokens))
        let hasTokenCaption = store.strings["wideCaptionTokens"] != nil
          || store.strings["wideCaptionTokens_other"] != nil
          || store.strings["wideCaptionTokens_one"] != nil
        let captionKey = hasTokenCaption ? "wideCaptionTokens" : "wideCaptionMoney"
        caption(store.s(captionKey, ["n": String(store.usageRange)]) + " · " + store.s(scope == "local" ? "scopeLocal" : "scopeAll"))
          .help(scope == "local" ? "" : scopeData?.devicesNote ?? "")
        caption(stats(daily: daily, totalTokens: totalTokens))
      }
    }
  }

  private func bigTokenNumber(_ text: String) -> some View {
    HStack(alignment: .firstTextBaseline, spacing: 5) {
      bigNumber(text)
      Text(store.s("tokenUnit"))
        .font(.system(size: 13, weight: .medium))
        .foregroundStyle(Palette.ink3)
        .lineLimit(1)
    }
  }

  private func bigNumber(_ text: String) -> some View {
    Text(text)
      .font(NumFont.font(34))
      .monospacedDigit()
      .lineLimit(1)
      .minimumScaleFactor(0.7)
      .contentTransition(.numericText())
      .animation(Motion.quick, value: text)
  }

  private func caption(_ text: String) -> some View {
    Text(text)
      .font(.system(size: 11))
      .foregroundStyle(Palette.ink3)
      .monospacedDigit()
      .lineLimit(1)
      .truncationMode(.tail)
  }

  private func stats(daily: [MBDaily], totalTokens: Double) -> String {
    let range = Double(max(1, store.usageRange))
    let paid = daily.reduce(0) { $0 + $1.paid }
    var parts = ["\(store.s("dailyAverage")) \(Fmt.tokens(totalTokens / range)) \(store.s("tokenUnit"))"]
    if paid > 0 {
      parts.append("\(store.s("paid")) \(Fmt.money(paid))")
    }
    return parts.joined(separator: " · ")
  }

  @ViewBuilder
  private func split(_ breakdown: MBUsageBreakdown) -> some View {
    let items = breakdown.slices.enumerated().map { (slice: $0.element, value: breakdown.total(slice: $0.offset)) }
    let shares = roundedSharePercents(items.map(\.value))
    VStack(alignment: .leading, spacing: 8) {
      HarnessBar(values: items.map { (Palette.named($0.slice.color), $0.value) })
        .frame(height: 4)
      if items.isEmpty {
        caption(store.s("noUsage"))
      } else if items.count <= 3 {
        HStack(alignment: .top, spacing: 0) {
          ForEach(Array(items.enumerated()), id: \.element.slice.id) { position, item in
            if position > 0 { Spacer(minLength: 10) }
            splitCell(item.slice, share: shares[position], tokens: item.value)
              .fixedSize(horizontal: false, vertical: true)
          }
        }
      } else {
        LazyVGrid(
          columns: [GridItem(.flexible(), alignment: .leading), GridItem(.flexible(), alignment: .leading)],
          alignment: .leading,
          spacing: 8
        ) {
          ForEach(Array(items.enumerated()), id: \.element.slice.id) { position, item in
            splitCell(item.slice, share: shares[position], tokens: item.value)
              .fixedSize(horizontal: false, vertical: true)
          }
        }
      }
    }
    .accessibilityElement(children: .combine)
  }

  private func harnessName(_ key: String) -> String {
    if let localized = store.strings["harness." + key], !localized.isEmpty { return localized }
    return key == "acp" ? "ACP" : key.uppercased()
  }

  private func splitCell(_ slice: MBUsageSlice, share: Int, tokens: Double) -> some View {
    VStack(alignment: .leading, spacing: 1) {
      HStack(spacing: 5) {
        Circle().fill(Palette.named(slice.color)).frame(width: 6, height: 6)
        Text(slice.name).lineLimit(1).truncationMode(.tail)
        Text("\(share)%")
          .foregroundStyle(Palette.ink3)
          .fixedSize()
      }
      .font(.system(size: 10.5))
      .foregroundStyle(Palette.ink2)
      Text(Fmt.tokens(tokens))
        .font(NumFont.font(16))
        .padding(.leading, 11)
    }
    .monospacedDigit()
  }

  private func dateRange(days: [String]) -> some View {
    HStack {
      if let first = days.first {
        Text(Fmt.monthDay(Fmt.day(first), locale: store.locale))
      }
      Spacer(minLength: 0)
      Text(store.s("today"))
    }
    .font(.system(size: 10))
    .foregroundStyle(Palette.ink3)
    .monospacedDigit()
    .accessibilityHidden(true)
  }

  @ViewBuilder
  private func textTab(_ title: String, active: Bool, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      Text(title)
        .foregroundStyle(active ? Palette.ink : Palette.ink3)
        .font(.system(size: 12, weight: .medium))
        .lineLimit(1)
        .minimumScaleFactor(0.85)
        .frame(minHeight: 28)
        .overlay(alignment: .bottomLeading) {
          Capsule().fill(active ? Palette.ink2 : .clear).frame(width: 12, height: 1.5)
        }
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityAddTraits(active ? .isSelected : [])
  }

  private func planList(_ plans: [MBPlanCapacity]) -> some View {
    let maxFull = max(plans.filter(\.ready).map(\.fullValue).max() ?? 0, 0.01)
    return VStack(spacing: 4) {
      if plans.isEmpty {
        emptyRow(store.s("noUsage"))
      }
      ForEach(plans) { plan in
        UsagePlanRow(plan: plan, maxFull: maxFull) {
          if view.details[plan.sourceId] != nil {
            store.openDetail(plan.sourceId)
          }
        }
      }
    }
  }

  private var taskList: some View {
    let tasks = view.tasks.sorted { $0.tokens != $1.tokens ? $0.tokens > $1.tokens : $0.value > $1.value }
    return VStack(spacing: 0) {
      if tasks.isEmpty {
        emptyRow(store.s("noTasksToday"))
      }
      ForEach(tasks) { task in
        UsageTaskRow(task: task, runningLabel: store.s("running"), tokenUnit: store.s("tokenUnit")) {
          controller.emitAndClose(["type": "open-session", "sessionId": task.sessionId])
        }
      }
    }
  }

  private func emptyRow(_ text: String) -> some View {
    Text(text)
      .font(.system(size: 12))
      .foregroundStyle(Palette.ink3)
      .frame(maxWidth: .infinity, alignment: .leading)
      .padding(.horizontal, 8)
      .frame(height: 26)
  }
}

struct UsagePlanRow: View {
  let plan: MBPlanCapacity
  let maxFull: Double
  let action: () -> Void
  @State private var hovering = false

  var body: some View {
    Button(action: action) {
      VStack(alignment: .leading, spacing: 4) {
        HStack(spacing: 7) {
          LogoView(svg: plan.logoSvg, size: 12)
          Text(plan.name)
            .font(.system(size: 12, weight: .medium))
            .foregroundStyle(Palette.ink)
            .lineLimit(1)
            .truncationMode(.tail)
          if !plan.subtitle.isEmpty {
            Text(plan.subtitle)
              .font(.system(size: 10.5))
              .foregroundStyle(Palette.ink3)
              .lineLimit(1)
              .truncationMode(.tail)
          }
          Spacer(minLength: 6)
          Text(plan.valueLabel)
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(plan.ready ? Palette.ink : Palette.ink3)
            .monospacedDigit()
            .lineLimit(1)
        }
        if plan.ready, plan.fullValue > 0 {
          GeometryReader { geo in
            let totalFraction = CGFloat(min(1, max(0.06, plan.fullValue / maxFull)))
            let remainFraction = totalFraction * CGFloat(min(1, max(0, plan.remainingFraction)))
            let barColor = Palette.named(plan.color)
            ZStack(alignment: .leading) {
              Capsule().fill(Palette.ink5)
              Capsule()
                .fill(barColor.opacity(0.28))
                .frame(width: max(4, geo.size.width * totalFraction))
              if remainFraction > 0.005 {
                Capsule()
                  .fill(barColor)
                  .frame(width: max(4, geo.size.width * remainFraction))
              }
            }
          }
          .frame(height: 4)
        }
        Text(plan.meta)
          .font(.system(size: 10.5))
          .foregroundStyle(Palette.ink3)
          .monospacedDigit()
          .lineLimit(1)
          .truncationMode(.tail)
      }
      .padding(.horizontal, 8)
      .padding(.vertical, 6)
      .background(RoundedRectangle(cornerRadius: 8, style: .circular).fill(hovering ? Palette.ink5 : .clear))
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .onHover { hovering in withAnimation(Motion.quick) { self.hovering = hovering } }
    .accessibilityElement(children: .combine)
    .accessibilityLabel("\(plan.name), \(plan.valueLabel), \(plan.meta)")
  }
}

struct UsageTaskRow: View {
  let task: MBTask
  let runningLabel: String
  let tokenUnit: String
  let action: () -> Void
  @State private var hovering = false
  @Environment(\.accessibilityReduceMotion) private var systemReduceMotion
  @Environment(\.cindyMotionPreference) private var motionPreference
  private var reduceMotion: Bool { cindyEffectiveReduceMotion(system: systemReduceMotion, preference: motionPreference) }

  private var showsTokens: Bool {
    task.tokens > 0 || task.value <= 0
  }

  private var metricText: String {
    showsTokens
      ? Fmt.tokens(task.tokens)
      : Fmt.money(task.value, symbol: Fmt.taskSymbol)
  }

  private var accessibilityMetric: String {
    showsTokens ? "\(metricText) \(tokenUnit)" : metricText
  }

  var body: some View {
    Button(action: action) {
      HStack(spacing: 8) {
        if task.running {
          BreathingDot(animate: !reduceMotion, color: Palette.harness(task.harness), size: 6)
            .overlay {
              if reduceMotion {
                Circle().strokeBorder(Palette.harness(task.harness).opacity(0.5), lineWidth: 1.5).frame(width: 11, height: 11)
              }
            }
        } else {
          Circle().fill(Palette.harness(task.harness)).frame(width: 6, height: 6)
        }
        Text(task.title).lineLimit(1).truncationMode(.tail).frame(maxWidth: .infinity, alignment: .leading)
        Text(metricText).fontWeight(.semibold)
      }
      .font(.system(size: 12))
      .monospacedDigit()
      .padding(.horizontal, 8)
      .frame(height: 26)
      .background(RoundedRectangle(cornerRadius: 8, style: .circular).fill(hovering ? Palette.ink5 : .clear))
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .onHover { hovering in withAnimation(Motion.quick) { self.hovering = hovering } }
    .help(task.title)
    .accessibilityLabel(task.running
      ? "\(task.title), \(runningLabel), \(accessibilityMetric)"
      : "\(task.title), \(accessibilityMetric)")
  }
}

struct HarnessBar: View {
  let values: [(Color, Double)]

  var body: some View {
    GeometryReader { geometry in
      let present = values.filter { $0.1 > 0 }
      let total = max(present.reduce(0) { $0 + $1.1 }, 0.0001)
      let gaps = CGFloat(max(0, present.count - 1)) * 2
      let available = max(0, geometry.size.width - gaps)
      let minimum: CGFloat = 6
      let raw = present.map { CGFloat($0.1 / total) * available }
      let deficit = raw.reduce(0) { $0 + max(0, minimum - $1) }
      let flexible = raw.reduce(0) { $0 + ($1 > minimum ? $1 : 0) }
      HStack(spacing: 2) {
        ForEach(Array(present.enumerated()), id: \.offset) { index, item in
          let width = raw[index] <= minimum ? minimum : raw[index] - deficit * (raw[index] / max(flexible, 0.0001))
          Capsule().fill(item.0).frame(width: max(minimum, width))
        }
      }
    }
  }
}

struct DevicesPage: View {
  @ObservedObject var store: MenubarStore
  let view: MBView
  let controller: StatusController
  @State private var offset: CGFloat = 0
  @State private var contentHeight: CGFloat = 0
  @State private var headerHeight: CGFloat = 0

  private var devices: [MBDevice] { view.devices ?? [] }

  var body: some View {
    VStack(spacing: 0) {
      HStack(spacing: 4) {
        IconButton(systemName: "chevron.left", label: store.s("back")) { store.go(.main) }
        Text(store.s("devicesTitle")).font(.system(size: 13, weight: .bold)).lineLimit(1)
        Spacer(minLength: 0)
      }
      .padding(EdgeInsets(top: 12, leading: 10, bottom: 8, trailing: 14))
      .background(GeometryReader { g in
        Color.clear
          .onAppear { headerHeight = g.size.height }
          .onChange(of: g.size.height) { _, h in headerHeight = h }
      })
      EdgeLine(visible: offset > 2)
      TrackedScroll(offset: $offset, contentHeight: $contentHeight) {
        content
      }
    }
    .onChange(of: contentHeight) { report() }
    .onChange(of: headerHeight) { report() }
  }

  private func report() {
    guard contentHeight > 0 else { return }
    let natural = (headerHeight + contentHeight + 1).rounded(.up)
    if abs(store.devicesContentHeight - natural) > 0.5 { store.devicesContentHeight = natural }
  }

  private var content: some View {
    let online = devices.filter(\.online)
    let offline = devices.filter { !$0.online }
    let controllers = devices.filter(\.controlling).map(\.name)
    return VStack(alignment: .leading, spacing: 0) {
      heading(store.s("devicesOnline"), online.count)
      VStack(spacing: 0) {
        ForEach(online) { DeviceRow(store: store, device: $0, icon: iconSource($0), controllers: controllers) }
      }
      .padding(.horizontal, 8)
      if !offline.isEmpty {
        Button {
          withAnimation(Motion.quick) { store.offlineDevicesShown.toggle() }
        } label: {
          heading(store.s("devicesOffline"), offline.count, expanded: store.offlineDevicesShown)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityHint(store.offlineDevicesShown ? store.s("collapseTasks") : store.s("expand"))
        if store.offlineDevicesShown {
          VStack(spacing: 0) {
            ForEach(offline) { DeviceRow(store: store, device: $0, icon: iconSource($0), controllers: controllers) }
          }
          .padding(.horizontal, 8)
          .transition(.opacity)
        }
      }
      SettingsLinkRow(title: store.s("devicesManage")) {
        controller.emitAndClose(["type": "open-device-management"])
      }
      .padding(EdgeInsets(top: 14, leading: 12, bottom: 12, trailing: 12))
    }
    .frame(width: store.narrowWidth, alignment: .leading)
  }

  private func iconSource(_ device: MBDevice) -> String? {
    guard let key = device.icon else { return nil }
    return view.deviceIcons?[key]
  }

  private func heading(_ title: String, _ count: Int, expanded: Bool? = nil) -> some View {
    HStack(alignment: .center, spacing: 6) {
      Text(title).font(.system(size: 11.5, weight: .medium)).foregroundStyle(Palette.ink3).lineLimit(1)
      Spacer(minLength: 0)
      Text(String(count)).font(.system(size: 11)).foregroundStyle(Palette.ink3).monospacedDigit()
      if let expanded {
        Image(systemName: "chevron.right")
          .font(.system(size: 9, weight: .semibold))
          .foregroundStyle(Palette.ink3)
          .rotationEffect(.degrees(expanded ? 90 : 0))
          .frame(width: 10)
          .accessibilityHidden(true)
      }
    }
    .padding(EdgeInsets(top: 12, leading: 18, bottom: 4, trailing: 18))
  }
}

struct DeviceRow: View {
  @ObservedObject var store: MenubarStore
  let device: MBDevice
  let icon: String?
  let controllers: [String]

  private var status: (text: String, controlled: Bool)? {
    if device.isSelf {
      if !controllers.isEmpty {
        return (store.s("deviceControlledBy", ["names": controllers.joined(separator: " · ")]), true)
      }
      return device.system.isEmpty ? nil : (device.system, false)
    }
    if device.controlling { return (store.s("deviceControlling"), true) }
    let state: String
    if device.online {
      state = store.s(device.busy ? "deviceBusy" : "deviceOnline")
    } else if let seen = device.lastSeenAtMs {
      state = store.s("deviceSeen", ["time": store.ago(seen, now: Date())])
    } else {
      state = store.s("devicesOffline")
    }
    return ([device.system, state].filter { !$0.isEmpty }.joined(separator: " · "), false)
  }

  var body: some View {
    HStack(spacing: 10) {
      DeviceIconView(source: icon, symbol: device.symbol)
        .frame(width: 30, height: 30)
        .background(Circle().fill(Palette.ink5))
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 2) {
        HStack(spacing: 6) {
          Text(device.name)
            .font(.system(size: 12.5, weight: .medium))
            .lineLimit(1)
            .truncationMode(.middle)
          if device.isSelf, device.name != store.s("deviceThisComputer") {
            Text(store.s("deviceThisComputer"))
              .font(.system(size: 10, weight: .medium))
              .foregroundStyle(Palette.ink3)
              .lineLimit(1)
              .padding(.horizontal, 5)
              .frame(height: 16)
              .overlay(Capsule().strokeBorder(Palette.ink4, lineWidth: 0.5))
              .fixedSize()
          }
        }
        if let status {
          HStack(spacing: 5) {
            if status.controlled {
              Circle().fill(Palette.remoteControl).frame(width: 6, height: 6).accessibilityHidden(true)
            }
            Text(status.text)
              .font(.system(size: 11))
              .foregroundStyle(Palette.ink3)
              .lineLimit(1)
              .truncationMode(.tail)
          }
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 6)
    .opacity(device.online ? 1 : 0.6)
    .accessibilityElement(children: .combine)
  }
}

struct DeviceIconView: View {
  let source: String?
  let symbol: String

  var body: some View {
    if let source, let picture = DeviceIcons.picture(source) {
      Image(nsImage: picture)
        .resizable()
        .interpolation(.high)
        .aspectRatio(contentMode: .fill)
        .frame(width: 16, height: 16)
        .clipShape(RoundedRectangle(cornerRadius: 4, style: .continuous))
    } else if let source, Logos.image(source) != nil {
      LogoView(svg: source, size: 16, color: Palette.ink2)
    } else {
      Image(systemName: symbol)
        .font(.system(size: 14, weight: .regular))
        .foregroundStyle(Palette.ink2)
    }
  }
}

enum DeviceIcons {
  private static let prefix = "data:image/png;base64,"
  private static var cache: [String: NSImage] = [:]

  static func picture(_ source: String) -> NSImage? {
    guard source.hasPrefix(prefix) else { return nil }
    if let cached = cache[source] { return cached }
    guard let data = Data(base64Encoded: String(source.dropFirst(prefix.count))),
          let image = NSImage(data: data) else { return nil }
    if cache.count > 64 { cache.removeAll() }
    cache[source] = image
    return image
  }
}

struct SettingsLinkRow: View {
  let title: String
  let action: () -> Void
  @State private var hovering = false

  var body: some View {
    Button(action: action) {
      HStack(spacing: 8) {
        Text(title).font(.system(size: 12.5, weight: .medium)).lineLimit(1)
        Spacer(minLength: 0)
        Image(systemName: "arrow.up.right")
          .font(.system(size: 10, weight: .semibold))
          .foregroundStyle(hovering ? Palette.ink2 : Palette.ink3)
          .accessibilityHidden(true)
      }
      .padding(.horizontal, 14)
      .frame(height: 36)
      .background(RoundedRectangle(cornerRadius: PanelDesign.metric("tileRadius", 14), style: .circular).fill(hovering ? Palette.ink5 : Palette.tile))
      .overlay(RoundedRectangle(cornerRadius: PanelDesign.metric("tileRadius", 14), style: .circular).strokeBorder(Palette.line, lineWidth: 0.5))
      .contentShape(Rectangle())
    }
    .buttonStyle(PressScaleStyle())
    .onHover { value in withAnimation(Motion.quick) { hovering = value } }
  }
}

struct ManagePage: View {
  @ObservedObject var store: MenubarStore
  let view: MBView
  let controller: StatusController
  @State private var offset: CGFloat = 0
  @State private var contentHeight: CGFloat = 0
  @State private var headerHeight: CGFloat = 0
  @State private var dragging: String?

  var body: some View {
    VStack(spacing: 0) {
      HStack(spacing: 4) {
        IconButton(systemName: "chevron.left", label: store.s("back")) { store.go(.main) }
        Text(store.s("manageTitle")).font(.system(size: 13, weight: .bold)).lineLimit(1)
        Spacer(minLength: 0)
        Button { store.go(.main) } label: {
          Text(store.s("done"))
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(Palette.onInk)
            .lineLimit(1)
            .padding(.horizontal, 12)
            .frame(height: 26)
            .background(Capsule().fill(Palette.cta))
        }
        .buttonStyle(PressScaleStyle())
        .keyboardShortcut(.defaultAction)
      }
      .padding(EdgeInsets(top: 12, leading: 10, bottom: 8, trailing: 14))
      .background(GeometryReader { g in
        Color.clear
          .onAppear { headerHeight = g.size.height }
          .onChange(of: g.size.height) { _, h in headerHeight = h }
      })
      EdgeLine(visible: offset > 2)
      TrackedScroll(offset: $offset, contentHeight: $contentHeight) {
        content
      }
    }
    .onChange(of: contentHeight) { report() }
    .onChange(of: headerHeight) { report() }
  }

  private func report() {
    guard contentHeight > 0 else { return }
    let natural = (headerHeight + contentHeight + 1).rounded(.up)
    if abs(store.manageContentHeight - natural) > 0.5 { store.manageContentHeight = natural }
  }

  private var content: some View {
    VStack(alignment: .leading, spacing: 0) {
      section(store.s("sources"), store.s("sourcesShown", [
        "a": String(view.manage.filter { !$0.hidden }.count),
        "b": String(view.manage.count),
      ]))
      sourceList

      section(store.s("statusIcon"), nil)
      StatusPreview(store: store, view: view)
        .padding(.horizontal, 12)
      ChoiceGrid(
        label: store.s("statusIcon"),
        options: ["icon", "lowest", "today", "task"].map { ($0, store.s("statusIconMode." + $0)) },
        selected: view.settings.statusText
      ) { Bridge.emitSettings(["statusText": $0]) }
      .padding(EdgeInsets(top: 8, leading: 12, bottom: 0, trailing: 12))

      section(store.s("other"), nil)
      Tile {
        VStack(spacing: 0) {
          settingRow(store.s("lowAlert"), nil) {
            Toggle("", isOn: Binding(get: { view.settings.lowAlert }, set: { Bridge.emitSettings(["lowAlert": $0]) }))
              .toggleStyle(.switch).controlSize(.small).labelsHidden()
          }
          Hairline()
          settingRow(store.s("privacy"), nil) {
            Toggle("", isOn: Binding(get: { view.settings.privacy }, set: { Bridge.emitSettings(["privacy": $0]) }))
              .toggleStyle(.switch).controlSize(.small).labelsHidden()
          }
          Hairline()
          settingRow(store.s("usageCurrency"), nil) {
            Picker("", selection: Binding(get: { view.settings.currency ?? "auto" },
                                         set: { Bridge.emitSettings(["currency": $0]) })) {
              Text(store.s("automaticCurrency")).tag("auto")
              Text("USD").tag("USD")
              Text("CNY").tag("CNY")
            }.pickerStyle(.segmented).labelsHidden().controlSize(.small).fixedSize()
          }
          Hairline()
          ViewThatFits(in: .horizontal) {
            settingRow(store.s("usageScope"), nil) { scopePicker }
            VStack(alignment: .leading, spacing: 6) {
              Text(store.s("usageScope")).font(.system(size: 12.5))
              scopePicker
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.vertical, 8)
          }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 1)
      }
      .padding(.horizontal, 12)

      Button { controller.emitAndClose(["type": "open-provider-settings"]) } label: {
        Text(store.s("manageFoot"))
          .font(.system(size: 11))
          .foregroundStyle(Palette.ink3)
          .lineSpacing(3)
          .multilineTextAlignment(.leading)
          .fixedSize(horizontal: false, vertical: true)
      }
      .buttonStyle(.plain)
      .padding(EdgeInsets(top: 14, leading: 18, bottom: 16, trailing: 18))
    }
    .frame(width: store.narrowWidth, alignment: .leading)
  }

  private var scopePicker: some View {
    Picker("", selection: Binding(get: { view.settings.scope }, set: { Bridge.emitSettings(["scope": $0]) })) {
      Text(store.s("scopeLocal")).tag("local")
      Text(store.s("scopeAll")).tag("all")
    }
    .pickerStyle(.segmented)
    .labelsHidden()
    .controlSize(.small)
    .fixedSize()
  }

  private func section(_ title: String, _ detail: String?) -> some View {
    HStack(alignment: .firstTextBaseline, spacing: 8) {
      Text(title).font(.system(size: 12.5, weight: .semibold)).lineLimit(1).fixedSize()
      Spacer(minLength: 0)
      if let detail {
        Text(detail).font(.system(size: 11)).foregroundStyle(Palette.ink3).monospacedDigit().lineLimit(1).truncationMode(.tail)
      }
    }
    .padding(EdgeInsets(top: 16, leading: 18, bottom: 6, trailing: 18))
  }

  private func settingRow<Control: View>(_ title: String, _ sub: String?, @ViewBuilder control: () -> Control) -> some View {
    HStack(spacing: 10) {
      VStack(alignment: .leading, spacing: 1) {
        Text(title).font(.system(size: 12.5)).fixedSize(horizontal: false, vertical: true)
        if let sub {
          Text(sub).font(.system(size: 10.5)).foregroundStyle(Palette.ink3).fixedSize(horizontal: false, vertical: true)
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      control()
    }
    .padding(.vertical, 8)
  }

  private var sourceList: some View {
    let rows = store.manageRows
    return Tile {
      VStack(spacing: 0) {
        ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
          ManageRow(
            store: store,
            row: row,
            showDivider: index > 0,
            dragging: dragging == row.id
          )
          .onDrag {
            dragging = row.id
            return NSItemProvider(object: row.id as NSString)
          }
          .onDrop(of: [.text], delegate: ReorderDropDelegate(target: row.id, store: store, dragging: $dragging))
        }
      }
      .padding(3)
    }
    .padding(.horizontal, 12)
  }
}

struct ChoiceGrid: View {
  let label: String
  let options: [(id: String, label: String)]
  let selected: String
  let choose: (String) -> Void

  var body: some View {
    LazyVGrid(columns: [GridItem(.flexible(), spacing: 6), GridItem(.flexible(), spacing: 6)], spacing: 6) {
      ForEach(options, id: \.id) { option in
        ChoiceChip(label: option.label, selected: option.id == selected) { choose(option.id) }
      }
    }
    .accessibilityRepresentation {
      Picker(label, selection: Binding(get: { selected }, set: { choose($0) })) {
        ForEach(options, id: \.id) { option in Text(option.label).tag(option.id) }
      }
      .pickerStyle(.radioGroup)
    }
  }
}

struct ChoiceChip: View {
  let label: String
  let selected: Bool
  let action: () -> Void
  @State private var hovering = false

  var body: some View {
    Button(action: action) {
      Text(label)
        .font(.system(size: 12, weight: selected ? .semibold : .regular))
        .lineLimit(1)
        .minimumScaleFactor(0.85)
        .frame(maxWidth: .infinity)
        .frame(height: 28)
        .padding(.horizontal, 8)
        .foregroundStyle(selected ? Palette.onInk : Palette.ink2)
        .background(
          Capsule()
            .fill(selected ? Palette.ink : (hovering ? Palette.ink5 : Palette.tile))
        )
        .overlay(
          Capsule()
            .strokeBorder(selected ? Color.clear : Palette.line, lineWidth: 0.5)
        )
        .contentShape(Capsule())
    }
    .buttonStyle(PressScaleStyle())
    .onHover { hovering in withAnimation(Motion.quick) { self.hovering = hovering } }
    .accessibilityAddTraits(selected ? [.isButton, .isSelected] : .isButton)
  }
}

struct ReorderDropDelegate: DropDelegate {
  let target: String
  let store: MenubarStore
  @Binding var dragging: String?

  func dropEntered(info: DropInfo) {
    guard let dragging, dragging != target else { return }
    Task { @MainActor in store.move(dragging, into: target) }
  }

  func dropUpdated(info: DropInfo) -> DropProposal? { DropProposal(operation: .move) }

  func performDrop(info: DropInfo) -> Bool {
    Task { @MainActor in
      store.commitOrder()
      dragging = nil
    }
    return true
  }

  func dropExited(info: DropInfo) {}
}

struct ManageRow: View {
  @ObservedObject var store: MenubarStore
  let row: MBManageRow
  let showDivider: Bool
  let dragging: Bool
  @State private var hovering = false
  @State private var shake: CGFloat = 0

  var body: some View {
    HStack(spacing: 9) {
      Image(systemName: "line.3.horizontal")
        .font(.system(size: 10, weight: .semibold))
        .foregroundStyle(Palette.ink3)
        .frame(width: 14, height: 24)
        .accessibilityHidden(true)
      ZStack {
        RoundedRectangle(cornerRadius: 8, style: .circular).fill(Palette.ink5)
        LogoView(svg: row.logoSvg, size: 13)
      }
      .frame(width: 26, height: 26)
      .opacity(row.hidden ? 0.4 : 1)
      VStack(alignment: .leading, spacing: 0) {
        Text(row.title).font(.system(size: 12.5, weight: .semibold)).lineLimit(1)
        Text(row.subtitle).font(.system(size: 10.5)).foregroundStyle(Palette.ink3).lineLimit(1)
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .opacity(row.hidden ? 0.4 : 1)
      Text(row.value)
        .font(.system(size: 11.5))
        .foregroundStyle(Palette.ink3)
        .monospacedDigit()
        .lineLimit(1)
        .fixedSize()
      Toggle("", isOn: Binding(get: { !row.hidden }, set: { _ in store.toggleHidden(row) }))
        .toggleStyle(.switch)
        .controlSize(.small)
        .labelsHidden()
        .offset(x: shake)
        .accessibilityLabel(store.s("showSource", ["name": row.title]))
    }
    .padding(EdgeInsets(top: 6, leading: 6, bottom: 6, trailing: 8))
    .background(RoundedRectangle(cornerRadius: 11, style: .circular).fill(hovering ? Palette.ink5 : .clear))
    .overlay(alignment: .top) {
      if showDivider {
        Rectangle().fill(Palette.line).frame(height: 0.5).padding(.leading, 64).padding(.trailing, 10)
      }
    }
    .opacity(dragging ? 0.35 : 1)
    .contentShape(Rectangle())
    .onHover { hovering in withAnimation(.easeOut(duration: 0.15)) { self.hovering = hovering } }
    .accessibilityElement(children: .contain)
    .accessibilityLabel(row.title)
    .accessibilityHint(store.s("reorderHint"))
    .accessibilityAction(named: store.s("moveUp")) { store.moveBy(row.id, offset: -1) }
    .accessibilityAction(named: store.s("moveDown")) { store.moveBy(row.id, offset: 1) }
    .contextMenu {
      Button(store.s("moveUp")) { store.moveBy(row.id, offset: -1) }
      Button(store.s("moveDown")) { store.moveBy(row.id, offset: 1) }
    }
    .onChange(of: store.shakeId) { _, id in
      guard id == row.id else { return }
      withAnimation(.easeInOut(duration: 0.06).repeatCount(4, autoreverses: true)) { shake = 4 }
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { withAnimation(.easeOut(duration: 0.05)) { shake = 0 } }
    }
  }
}

struct StatusPreview: View {
  @ObservedObject var store: MenubarStore
  let view: MBView
  @Environment(\.colorScheme) private var colorScheme

  var body: some View {
    let text = view.statusTitle
    let dark = colorScheme == .dark
    ZStack(alignment: .topLeading) {
      wallpaper(dark: dark)
      HStack(spacing: 4) {
        Spacer()
        Image(systemName: "wifi").font(.system(size: 12, weight: .semibold)).opacity(0.5).padding(.horizontal, 6)
        HStack(spacing: 5) {
          if let icon = Logos.statusIcon(dark: dark, controlled: view.remotelyControlled == true) {
            Image(nsImage: icon).renderingMode(.original).resizable().frame(width: 18, height: 18)
          }
          if !text.isEmpty {
            Text(text).font(.system(size: 13, weight: .regular)).monospacedDigit().lineLimit(1).fixedSize()
          }
        }
        .padding(.horizontal, 7)
        .frame(height: 22)
        .background(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(dark ? Color.white.opacity(0.18) : Color.black.opacity(0.11)))
        .layoutPriority(1)
        TimelineView(.periodic(from: .now, by: 30)) { context in
          Text(Fmt.clockTime(context.date, locale: store.locale))
            .font(.system(size: 12, weight: .medium))
            .monospacedDigit()
            .lineLimit(1)
            .opacity(0.8)
            .padding(.horizontal, 6)
        }
      }
      .foregroundStyle(dark ? Color(white: 0.957) : Color(white: 0.063))
      .padding(.horizontal, 10)
      .frame(height: 26)
      .background(.ultraThinMaterial)
      .padding(.top, 16)
    }
    .frame(height: 68)
    .frame(maxWidth: .infinity)
    .clipShape(RoundedRectangle(cornerRadius: PanelDesign.metric("tileRadius", 14), style: .circular))
    .overlay(RoundedRectangle(cornerRadius: PanelDesign.metric("tileRadius", 14), style: .circular).strokeBorder(Palette.line, lineWidth: 0.5))
    .animation(Motion.quick, value: text)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(text.isEmpty ? "Cindy" : "Cindy \(text)")
  }

  private func wallpaper(dark: Bool) -> some View {
    ZStack {
      (dark ? Color(red: 0.055, green: 0.059, blue: 0.071) : Color(red: 0.89, green: 0.882, blue: 0.859))
      RadialGradient(colors: [dark ? Color(red: 0.165, green: 0.137, blue: 0.251) : Color(red: 0.965, green: 0.937, blue: 0.894), .clear], center: UnitPoint(x: 0.15, y: 0.15), startRadius: 0, endRadius: 220)
      RadialGradient(colors: [dark ? Color(red: 0.29, green: 0.165, blue: 0.11) : Color(red: 0.941, green: 0.788, blue: 0.651), .clear], center: UnitPoint(x: 0.85, y: 0.25), startRadius: 0, endRadius: 200)
      RadialGradient(colors: [dark ? Color(red: 0.071, green: 0.231, blue: 0.227) : Color(red: 0.663, green: 0.765, blue: 0.776), .clear], center: UnitPoint(x: 0.7, y: 1), startRadius: 0, endRadius: 220)
    }
  }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
  let store = MenubarStore()
  var controller: StatusController?
  private let decoder = JSONDecoder()

  func applicationDidFinishLaunching(_ notification: Notification) {
    NumFont.register()
    controller = StatusController(store: store)
    let args = CommandLine.arguments
    if let index = args.firstIndex(of: "--preview"), index + 1 < args.count {
      startPreview(path: args[index + 1], args: args)
      return
    }
    startReadingStdin()
    Bridge.emit(["type": "ready"])
  }

  private func startPreview(path: String, args: [String]) {
    guard let data = FileManager.default.contents(atPath: path) else {
      Self.failPreview("preview file missing")
    }
    do {
      let view = try decoder.decode(MBView.self, from: data)
      store.apply(view)
    } catch {
      Self.failPreview("preview decode failed: \(error)")
    }
    if let index = args.firstIndex(of: "--appearance"), index + 1 < args.count {
      NSApp.appearance = NSAppearance(named: args[index + 1] == "dark" ? .darkAqua : .aqua)
    }
    var page: Page = .main
    if let index = args.firstIndex(of: "--page"), index + 1 < args.count {
      let value = args[index + 1]
      if value == "usage" || value == "wide" { page = .usage }
      if value == "manage" { page = .manage }
      if value == "devices" { page = .devices }
      if value.hasPrefix("detail:") { page = .detail(String(value.dropFirst(7))) }
    }
    if args.contains("--short") { controller?.forceShort = true }
    if args.contains("--left") { controller?.previewLeft = true }
    var routeStart: [String] = []
    if let index = args.firstIndex(of: "--route"), index + 1 < args.count {
      routeStart = args[index + 1].components(separatedBy: "\t")
    }
    var routeAction: String?
    if let index = args.firstIndex(of: "--route-action"), index + 1 < args.count { routeAction = args[index + 1] }
    var recordDir: String?
    if let index = args.firstIndex(of: "--record"), index + 1 < args.count { recordDir = args[index + 1] }
    var recordFrames = 24
    if let index = args.firstIndex(of: "--frames"), index + 1 < args.count, let value = Int(args[index + 1]) { recordFrames = value }
    var recordGap = 0.04
    if let index = args.firstIndex(of: "--frame-gap"), index + 1 < args.count, let value = Double(args[index + 1]) { recordGap = value }
    var recordLead = 0.0
    if let index = args.firstIndex(of: "--record-lead"), index + 1 < args.count, let value = Double(args[index + 1]) { recordLead = value }
    if let index = args.firstIndex(of: "--list"), index + 1 < args.count, args[index + 1] == "tasks" {
      store.usageList = .tasks
    }
    if let index = args.firstIndex(of: "--lens"), index + 1 < args.count, args[index + 1] == "engines" {
      store.usageLens = .engines
    }
    var snapshotPath: String?
    if let index = args.firstIndex(of: "--snapshot"), index + 1 < args.count {
      snapshotPath = args[index + 1]
    }
    var snapshotDelay = 1.2
    if let index = args.firstIndex(of: "--delay"), index + 1 < args.count, let value = Double(args[index + 1]) {
      snapshotDelay = value
    }
    var stage: String?
    if let index = args.firstIndex(of: "--stage"), index + 1 < args.count { stage = args[index + 1] }
    PanelGlass.suppressed = args.contains("--no-glass") || recordDir != nil || (snapshotPath != nil && stage == nil)
    var hold: Double?
    if let index = args.firstIndex(of: "--hold"), index + 1 < args.count { hold = Double(args[index + 1]) }
    let capturesOutput = snapshotPath != nil || recordDir != nil
    if let hold, !capturesOutput { DispatchQueue.main.asyncAfter(deadline: .now() + hold) { NSApp.terminate(nil) } }
    let shouldPin = capturesOutput || hold != nil
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { [weak self] in
      self?.controller?.openForPreview(page: page, route: routeStart, pinned: shouldPin) {
        guard let window = NSApp.windows.first(where: { $0 is MenubarPanel }) else {
          if capturesOutput { Self.failPreview("preview window unavailable") }
          return
        }
        FileHandle.standardError.write(Data("menubar: preview window \(window.windowNumber)\n".utf8))
        if let stage, !PreviewStage.show(stage, behind: window) {
          Self.failPreview("could not set up the preview backdrop")
        }
        if stage != nil || hold != nil {
          NSApp.activate(ignoringOtherApps: true)
          window.makeKeyAndOrderFront(nil)
        }
        let shoot = {
          if let recordDir {
            Self.record(window, into: recordDir, frames: recordFrames, gap: recordGap, lead: recordLead)
            return
          }
          guard let snapshotPath else { return }
          DispatchQueue.main.asyncAfter(deadline: .now() + snapshotDelay) {
            do {
              if stage != nil {
                if !window.isKeyWindow {
                  FileHandle.standardError.write(Data("menubar: the panel is not key, so its glass is dimmer in this capture than in use\n".utf8))
                }
                try PreviewStage.capture(window, to: snapshotPath)
              } else {
                try Self.writeSnapshot(of: window, to: snapshotPath)
              }
            } catch {
              Self.failPreview("snapshot failed: \(error)")
            }
            NSApp.terminate(nil)
          }
        }
        guard let routeAction, let store = self?.store else { shoot(); return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.6) {
          if routeAction == "back" {
            store.popRoute()
          } else if routeAction == "expiring" {
            store.openExpiring()
          } else if routeAction.hasPrefix("scope:") {
            store.selectRouteScope(String(routeAction.dropFirst(6)))
          } else if routeAction.hasPrefix("open:"), let node = store.view?.routing?.nodes[String(routeAction.dropFirst(5))] {
            store.openRoute(node)
          }
          shoot()
        }
      }
    }
  }

  private static func failPreview(_ message: String) -> Never {
    FileHandle.standardError.write(Data("menubar: \(message)\n".utf8))
    exit(EXIT_FAILURE)
  }

  private static func record(_ window: NSWindow, into dir: String, frames: Int, gap: Double, lead: Double) {
    do {
      try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    } catch {
      failPreview("could not create recording directory: \(error)")
    }
    let started = Date()
    var taken = 0
    func next() {
      let elapsed = Int((Date().timeIntervalSince(started) * 1000).rounded())
      do {
        try writeSnapshot(of: window, to: (dir as NSString).appendingPathComponent(String(format: "frame-%05d.png", elapsed)))
      } catch {
        failPreview("could not write recording frame: \(error)")
      }
      taken += 1
      guard taken < frames else { NSApp.terminate(nil); return }
      let due = started.addingTimeInterval(lead + Double(taken) * gap)
      DispatchQueue.main.asyncAfter(deadline: .now() + max(0.001, due.timeIntervalSinceNow)) { next() }
    }
    if lead > 0 { DispatchQueue.main.asyncAfter(deadline: .now() + lead) { next() } } else { next() }
  }

  private static func writeSnapshot(of window: NSWindow, to path: String) throws {
    guard let view = window.contentView else { throw PreviewCaptureError.renderFailed }
    let scale = window.backingScaleFactor
    let size = view.bounds.size
    guard let rep = NSBitmapImageRep(
      bitmapDataPlanes: nil, pixelsWide: Int(size.width * scale), pixelsHigh: Int(size.height * scale),
      bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
      colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)
    else { throw PreviewCaptureError.renderFailed }
    rep.size = size
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
    let dark = NSApp.effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
    (dark ? NSColor(white: 0.17, alpha: 1) : NSColor(white: 0.93, alpha: 1)).setFill()
    NSBezierPath(roundedRect: view.bounds, xRadius: PanelBackgroundView.radius, yRadius: PanelBackgroundView.radius).fill()
    NSGraphicsContext.restoreGraphicsState()
    view.cacheDisplay(in: view.bounds, to: rep)
    guard let png = rep.representation(using: .png, properties: [:]) else { throw PreviewCaptureError.renderFailed }
    try png.write(to: URL(fileURLWithPath: path))
  }

  private func startReadingStdin() {
    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
      while let line = readLine(strippingNewline: true) {
        self?.handle(line)
      }
      DispatchQueue.main.async { NSApp.terminate(nil) }
    }
  }

  nonisolated private func handle(_ line: String) {
    guard let data = line.data(using: .utf8) else { return }
    let decoder = JSONDecoder()
    do {
      let message = try decoder.decode(MBIncoming.self, from: data)
      switch message.type {
      case "shutdown":
        DispatchQueue.main.async { NSApp.terminate(nil) }
      case "update":
        guard let view = message.view else { return }
        DispatchQueue.main.async { [weak self] in
          MainActor.assumeIsolated { self?.store.apply(view) }
        }
      case "open":
        DispatchQueue.main.async { [weak self] in
          MainActor.assumeIsolated { self?.controller?.open() }
        }
      default:
        break
      }
    } catch {
      Bridge.emit(["type": "error", "message": "Could not decode menu bar update: \(error)"])
    }
  }
}

private enum PreviewCaptureError: Error {
  case renderFailed
  case screenCaptureFailed(status: Int32)
  case emptyScreenCapture
}

@MainActor
enum PreviewStage {
  private static var window: NSWindow?
  private static let margin: CGFloat = 40

  static func show(_ kind: String, behind panel: NSWindow) -> Bool {
    guard let screen = panel.screen ?? NSScreen.main else { return false }
    let sheet = panel.frame.insetBy(dx: PanelGlass.bleed, dy: PanelGlass.bleed)
    let top = sheet.maxY + margin
    let bottom = max(screen.frame.minY, sheet.minY - margin - 240)
    let frame = NSRect(x: sheet.minX - margin, y: bottom, width: sheet.width + margin * 2, height: top - bottom)
    let stage = NSWindow(contentRect: frame, styleMask: [.borderless], backing: .buffered, defer: false)
    stage.level = NSWindow.Level(rawValue: panel.level.rawValue - 1)
    stage.isOpaque = true
    stage.hasShadow = false
    stage.ignoresMouseEvents = true
    stage.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient, .ignoresCycle]
    if kind.hasPrefix("page") {
      stage.contentView = NSHostingView(rootView: StagePage(forced: kind == "page-light" ? .light : kind == "page-dark" ? .dark : nil))
    } else if let image = NSImage(contentsOfFile: kind) {
      stage.contentView = StageWallpaper(image: image, screenFrame: screen.frame, mirrored: sheet.midX < screen.frame.midX)
    } else {
      return false
    }
    stage.setFrame(frame, display: true)
    stage.order(.below, relativeTo: panel.windowNumber)
    window = stage
    return true
  }

  static func capture(_ panel: NSWindow, to path: String) throws {
    let files = FileManager.default
    let folder = files.temporaryDirectory.appendingPathComponent("cindy-menubar-capture-\(UUID().uuidString)", isDirectory: true)
    try files.createDirectory(at: folder, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
    defer { try? files.removeItem(at: folder) }
    let image = folder.appendingPathComponent("snapshot.png")
    let primaryHeight = NSScreen.screens.first?.frame.height ?? panel.screen?.frame.height ?? 0
    let frame = panel.frame.insetBy(dx: PanelGlass.bleed - margin, dy: PanelGlass.bleed - margin)
    let rect = [frame.minX, primaryHeight - frame.maxY, frame.width, frame.height].map { String(Int($0.rounded())) }.joined(separator: ",")
    let task = Process()
    task.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
    task.arguments = ["-x", "-t", "png", "-R", rect, image.path]
    try task.run()
    task.waitUntilExit()
    guard task.terminationReason == .exit, task.terminationStatus == 0 else {
      throw PreviewCaptureError.screenCaptureFailed(status: task.terminationStatus)
    }
    let png = try Data(contentsOf: image)
    guard !png.isEmpty else { throw PreviewCaptureError.emptyScreenCapture }
    try png.write(to: URL(fileURLWithPath: path), options: .atomic)
  }
}

private final class StageWallpaper: NSView {
  private let image: NSImage
  private let screenFrame: NSRect
  private let mirrored: Bool

  init(image: NSImage, screenFrame: NSRect, mirrored: Bool) {
    self.image = image
    self.screenFrame = screenFrame
    self.mirrored = mirrored
    super.init(frame: .zero)
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) is unavailable") }

  override func draw(_ dirtyRect: NSRect) {
    guard let window else { return }
    var origin = window.convertPoint(fromScreen: screenFrame.origin)
    if mirrored, let context = NSGraphicsContext.current?.cgContext {
      context.translateBy(x: bounds.width, y: 0)
      context.scaleBy(x: -1, y: 1)
      origin.x = bounds.width - (origin.x + screenFrame.width)
    }
    let scale = max(screenFrame.width / image.size.width, screenFrame.height / image.size.height)
    let size = NSSize(width: image.size.width * scale, height: image.size.height * scale)
    let target = NSRect(
      x: origin.x + (screenFrame.width - size.width) / 2, y: origin.y + (screenFrame.height - size.height) / 2,
      width: size.width, height: size.height)
    image.draw(in: target, from: .zero, operation: .copy, fraction: 1)
  }
}

private struct StagePage: View {
  let forced: ColorScheme?
  @Environment(\.colorScheme) private var ambient
  private var scheme: ColorScheme { forced ?? ambient }
  private static let paragraph = "The quick brown fox jumps over the lazy dog while the menu bar panel floats above. 敏捷的棕色狐狸跳过了懒狗，菜单栏面板悬浮在文字上方，仍然要读得清楚。"

  var body: some View {
    let dark = scheme == .dark
    VStack(alignment: .leading, spacing: 14) {
      Text("Release notes").font(.system(size: 30, weight: .bold))
      ForEach(0..<3, id: \.self) { _ in
        Text(Self.paragraph).font(.system(size: 14)).lineSpacing(4)
      }
      HStack(spacing: 10) {
        RoundedRectangle(cornerRadius: 8).fill(Color(red: 0.16, green: 0.47, blue: 0.96)).frame(height: 96)
        RoundedRectangle(cornerRadius: 8).fill(Color(red: 0.95, green: 0.33, blue: 0.24)).frame(height: 96)
        RoundedRectangle(cornerRadius: 8).fill(Color(red: 0.2, green: 0.72, blue: 0.4)).frame(height: 96)
      }
      ForEach(0..<8, id: \.self) { _ in
        Text(Self.paragraph).font(.system(size: 14)).lineSpacing(4)
      }
      Spacer(minLength: 0)
    }
    .padding(24)
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    .foregroundStyle(dark ? Color.white.opacity(0.9) : Color.black.opacity(0.88))
    .background(dark ? Color(white: 0.11) : Color.white)
  }
}

#if !MENUBAR_TEST
@main
enum MenubarHelperMain {
  static func main() {
    let app = NSApplication.shared
    let delegate = AppDelegate()
    app.delegate = delegate
    app.setActivationPolicy(.accessory)
    withExtendedLifetime(delegate) { app.run() }
  }
}
#endif

let cindySilhouettePath = "M 18.163,3.549 C 18.561,3.879 18.876,4.238 19.198,4.64 C 19.268,4.71 19.339,4.78 19.411,4.852 C 19.492,4.934 19.574,5.015 19.658,5.099 C 19.707,5.148 19.756,5.196 19.807,5.246 C 20.975,6.474 21.548,8.384 21.521,10.044 C 21.495,10.615 21.368,11.261 20.977,11.697 C 20.936,11.732 20.894,11.768 20.852,11.805 C 20.852,11.562 20.852,11.32 20.852,11.07 C 20.633,11.931 20.637,12.526 20.946,13.369 C 21.317,14.501 21.213,15.792 20.72,16.867 C 20.364,17.549 20.364,17.549 20.025,17.775 C 20.039,17.703 20.054,17.631 20.068,17.557 C 20.077,17.511 20.077,17.511 20.123,17.275 C 20.141,17.183 20.159,17.09 20.178,16.994 C 20.188,16.919 20.198,16.843 20.209,16.764 C 20.178,16.734 20.148,16.704 20.117,16.673 C 20.107,16.753 20.098,16.833 20.088,16.915 C 19.896,17.855 19.189,18.653 18.463,19.244 C 17.965,19.568 17.495,19.757 16.902,19.796 C 17.054,19.644 17.205,19.492 17.361,19.336 C 17.086,19.336 17.086,19.336 16.81,19.428 C 16.621,19.435 16.431,19.436 16.242,19.434 C 16.142,19.433 16.042,19.432 15.939,19.431 C 15.863,19.43 15.787,19.429 15.708,19.428 C 15.799,19.368 15.89,19.307 15.983,19.244 C 15.898,19.247 15.813,19.249 15.725,19.251 C 15.611,19.253 15.498,19.254 15.381,19.256 C 15.269,19.258 15.157,19.26 15.042,19.262 C 14.677,19.243 14.4,19.174 14.055,19.061 C 14.149,18.786 14.248,18.513 14.347,18.24 C 14.374,18.162 14.401,18.084 14.429,18.003 C 14.638,17.438 14.638,17.438 14.908,17.298 C 15.231,17.321 15.513,17.399 15.823,17.494 C 16.353,17.646 16.809,17.746 17.361,17.683 C 17.713,17.485 17.801,17.281 17.918,16.902 C 18.096,16.333 18.096,16.333 18.372,16.122 C 18.432,16.122 18.493,16.122 18.555,16.122 C 18.55,16.051 18.544,15.981 18.538,15.909 C 18.555,15.662 18.555,15.662 18.693,15.533 C 18.87,15.345 18.853,15.256 18.848,15.002 C 18.875,14.596 19.004,14.442 19.302,14.17 C 19.37,14.114 19.439,14.059 19.509,14.002 C 19.658,13.825 19.658,13.825 19.651,13.601 C 19.559,13.348 19.446,13.159 19.29,12.941 C 18.966,12.484 18.91,12.168 18.897,11.606 C 18.895,11.541 18.894,11.477 18.892,11.41 C 18.886,11.203 18.882,10.996 18.877,10.788 C 18.858,9.96 18.837,9.138 18.739,8.314 C 18.678,8.314 18.618,8.314 18.555,8.314 C 18.538,8.426 18.521,8.538 18.504,8.653 C 18.133,10.262 16.849,11.349 15.68,12.413 C 14.855,13.168 14.222,13.835 14.115,14.994 C 14.099,15.675 14.158,16.228 14.422,16.856 C 14.109,16.759 13.87,16.672 13.595,16.489 C 13.563,16.603 13.531,16.716 13.498,16.833 C 13.279,17.493 12.925,18.134 12.467,18.657 C 12.309,18.877 12.309,18.877 12.315,19.07 C 12.413,19.269 12.522,19.396 12.677,19.554 C 12.985,19.893 13.235,20.25 13.481,20.634 C 13.515,20.688 13.55,20.741 13.585,20.797 C 14.146,21.686 14.146,21.686 14.146,22 C 13.75,21.874 13.374,21.722 12.993,21.558 C 11.378,20.9 9.722,20.714 7.992,20.622 C 8.028,20.575 8.064,20.528 8.101,20.479 C 8.37,20.121 8.637,19.761 8.894,19.394 C 8.947,19.317 9.001,19.241 9.056,19.162 C 9.187,18.969 9.187,18.969 9.278,18.785 C 9.245,18.78 9.245,18.78 9.077,18.756 C 8.797,18.688 8.6,18.576 8.36,18.418 C 8.36,18.478 8.36,18.539 8.36,18.602 C 7.479,18.463 6.695,17.922 6.155,17.224 C 5.981,16.926 5.832,16.623 5.696,16.305 C 5.74,16.453 5.784,16.6 5.828,16.747 C 5.853,16.829 5.877,16.911 5.903,16.996 C 5.954,17.164 6.008,17.332 6.064,17.499 C 5.299,17.281 4.772,16.857 4.318,16.213 C 3.714,15.033 3.82,13.901 4.043,12.631 C 3.577,13.432 3.387,14.102 3.308,15.019 C 2.824,14.591 2.572,13.903 2.481,13.274 C 2.397,11.547 3.913,10.126 4.944,8.882 C 5.479,8.227 5.879,7.592 6.224,6.822 C 6.567,6.064 6.997,5.455 7.533,4.824 C 7.593,4.75 7.652,4.675 7.713,4.599 C 10.235,1.556 15.063,1.158 18.163,3.549 Z"
let cindyMarkPath = cindySilhouettePath + " M 11.024,12.539 L 13.412,14.009 L 13.412,14.56 L 11.024,16.03 L 11.024,15.203 L 12.585,14.284 L 11.024,13.366 L 11.024,12.539 Z"
