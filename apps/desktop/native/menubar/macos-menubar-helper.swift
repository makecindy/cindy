// Cindy menu bar quota helper (macOS).
//
// Main (TypeScript) owns data, product wording and settings; it sends a complete view
// model as newline-delimited JSON on stdin. This process owns the NSStatusItem, the panel
// window and the SwiftUI pages, and reports user intent back on stdout.
//
// Built with `-parse-as-library` so SwiftUI state behaves normally (the top-level script
// mode used by the Agent Island helper drops `@State` initial values).

import AppKit
import Charts
import Combine
import CoreText
import SwiftUI

// MARK: - Protocol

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
  /// Quota scope the user last chose; main already applies it as `routing.defaultScope`.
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
  /// Optional cycle (e.g. weekly) remaining fraction shown behind the usable liquid when 5h throttles below it.
  let cycleFill: Double?
  let reserve: Bool
  /// A running task is drawing on this source; its liquid ripples. Optional for older main.
  let active: Bool?
  let when: String
  let whenLevel: String
  /// Average remaining percent (0–100) of expiring-unused quota(s) inside this node; draws the pie beside `when`.
  let expiringPercent: Double?
  /// Unique measured subscription accounts behind this tube when > 1; scales width and shows `×N`.
  let accountCount: Int?
  /// Colored and still counted on (the All models verdict counts it). Optional for older main.
  let low: Bool?
  /// The pooled provider row this account joins on the All models tab (`MBGroup.id`).
  let groupId: String?
  let accessibilityLabel: String

  /// Used up with nothing keeping the account working: its bar's wall carries the color.
  var drained: Bool { low == true && fill == 0 }
}

/// The line above the All models rows: what needs the user, before any number.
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

/// A provider whose accounts share one row on the All models tab once the list is long; main decides which.
struct MBGroup: Decodable, Identifiable, Equatable {
  let id: String
  let logoSvg: String
  let name: String
  /// The members' average level, judged by main. Optional for preview fixtures.
  let fill: Double?
  let cycleFill: Double?
  let level: String?
  let summary: MBGroupSummary?
  let accessibilityLabel: String
}

/// The All models tab after the routing scopes; main sends it only when it shows something they do not.
struct MBAllModels: Decodable, Equatable {
  let label: String
}

/// What needs the user among the tubes on screen (everything used up, only the balance left, some used up).
/// Main judges it per layer; the helper only draws the pill beside the expiring one.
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

/// One stacked layer of the usage chart and its legend entry.
struct MBUsageSlice: Decodable, Equatable {
  let id: String
  let name: String
  let color: String
}

/// Tokens of one 7/30/90-day range: one row per day, oldest first, one value per slice.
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

/// One of the account's devices (`MenubarDevice`): main orders them and resolves names.
struct MBDevice: Decodable, Identifiable, Equatable {
  let id: String
  let name: String
  /// "computer", "laptop", "phone" or "tablet".
  let kind: String
  let system: String
  let online: Bool
  let busy: Bool
  let isSelf: Bool
  let controlling: Bool
  let lastSeenAtMs: Double?
  /// Key into `MBView.deviceIcons`; optional for older main, which sends only the kind.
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

/// Largest-remainder integer percentages so displayed shares sum to 100% instead of 99%/101%.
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
  /// Chart tabs ("models", "engines") by range ("7", "30", "90"); absent from older main processes.
  let breakdowns: [String: [String: MBUsageBreakdown]]?
  let note: String
  /// Which devices "All devices" covers and how fresh each is: the tooltip of the scope caption.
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

/// One deduplicated expiring-unused account surfaced when clicking the top-right expiring pill.
struct MBExpiringItem: Decodable, Equatable, Identifiable {
  let id: String
  let cell: MBCell
  let title: String
  let subtitle: String?
  let detailId: String
  let detailGroupId: String?
  let resetsAtMs: Double
}

/// A tube in the routing tree: a merged provider, a custom route, one of its rows, or an account.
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
  /// Judged on this node's children, the tubes on screen once it is opened.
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

/// Merged providers and custom routes as a tree; absent when the user has neither.
struct MBRouting: Decodable, Equatable {
  /// A scope id, or `all` for the All models tab.
  let defaultScope: String
  let scopes: [MBRoutingScope]
  let nodes: [String: MBRouteNode]
  /// Every account on its own row (`MBView.sources`), as the last tab; absent when the scopes already show that.
  let allModels: MBAllModels?
}

struct MBPanelDesign: Decodable, Equatable {
  let metrics: [String: Double]
  let colors: [String: [String]]
}

/// Defaults keep older preview fixtures readable; production values arrive from shared/quotaPanelDesign.ts.
enum PanelDesign {
  static var current: MBPanelDesign?
  static func metric(_ name: String, _ fallback: CGFloat) -> CGFloat {
    current?.metrics[name].map { CGFloat($0) } ?? fallback
  }
}

struct MBView: Decodable, Equatable {
  let presentation: MBPanelDesign?
  let locale: String
  let taskMoneySymbol: String?
  let moneySymbol: String
  let strings: [String: String]
  let statusTextByMode: [String: String?]
  let attentionCount: Int?
  let activities: [MBActivity]?
  let remotelyControlled: Bool?
  /// Optional for older main: without it the header shows no devices chip.
  let devices: [MBDevice]?
  /// The devices' icons by `MBDevice.icon`: an SVG document or `cindy:mark` drawn as a template,
  /// or the user's PNG as a data URL drawn as is.
  let deviceIcons: [String: String]?
  let updatedAtMs: Double?
  let headlinePrimary: String
  let headlineSecondary: String?
  /// The second line warns about sources running low; it gets the warning dot.
  let headlineAlert: Bool?
  /// Section label for the unified compact flat header ("Providers" / "供应商").
  let providersLabel: String?
  /// Short breadcrumb title for the expiring focus layer ("Use freely" / "尽情用").
  let expiringLabel: String?
  let headlineExpiringPercent: Double?
  let headlineExpiringBadge: String?
  let headlineExpiringDetail: String?
  let expiringItems: [MBExpiringItem]?
  /// Alert for the flat row of `sources`; absent when every tube has room or main is older.
  let quotaAlert: MBQuotaAlert?
  let sources: [MBCell]
  /// The All models tab's verdict over `sources`; sent with `routing.allModels`.
  let quotaVerdict: MBVerdict?
  /// Providers pooled into one row on the All models tab; a cell joins through `groupId`.
  let sourceGroups: [MBGroup]?
  /// Optional for older main: without it the quota area is the flat list of `sources`.
  let routing: MBRouting?
  let details: [String: MBDetail]
  let taskSummary: String
  let tasks: [MBTask]
  let usage: MBUsage
  let manage: [MBManageRow]
  let settings: MBSettings
  /// "sign-in" until the user signs in or skips sign-in; nothing was read.
  let gate: String?

  /// The real item and its settings preview always use the same text.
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

// MARK: - Palette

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

  // Every neutral is Cindy's warm black (Light) or warm white (Dark) at an opacity, never a
  // fixed gray: the panel is translucent, so a fixed gray's contrast drifts with whatever
  // shows through, while an opacity darkens or lightens what is behind it and keeps the
  // relationship steady. Only state, brand and harness colors stay solid.
  private static let warmBlack: UInt32 = 0x26221C
  private static let warmWhite: UInt32 = 0xF2EFE9
  private static func neutral(_ light: CGFloat, _ dark: CGFloat) -> Color {
    dynamic(hex(warmBlack, light), hex(warmWhite, dark))
  }
  /// Titles and values: nearly opaque so they stay crisp.
  static var ink: Color { shared("ink", neutral(0.92, 0.94)) }
  static var ink2: Color { shared("ink2", neutral(0.60, 0.62)) }
  /// Times, units and captions.
  static var ink3: Color { shared("ink3", neutral(0.42, 0.42)) }
  /// Outlines and tube borders.
  static var ink4: Color { shared("ink4", neutral(0.14, 0.13)) }
  /// Faint fills: hover, ring tracks.
  static var ink5: Color { shared("ink5", neutral(0.05, 0.05)) }
  static var line: Color { shared("line", neutral(0.08, 0.07)) }
  static var tile: Color { shared("tile", dynamic(NSColor(white: 1, alpha: 0.45), hex(warmWhite, 0.05))) }
  static var segmentThumb: Color { shared("segmentThumb", dynamic(NSColor(white: 1, alpha: 0.90), hex(warmWhite, 0.16))) }
  static var edge: Color { shared("edge", dynamic(NSColor(white: 1, alpha: 0.8), hex(warmWhite, 0.09))) }
  /// Solid fill for the primary pill: it is the one control that must read at full contrast.
  static var cta: Color { shared("cta", dynamic(hex(0x1F1E1C), hex(warmWhite))) }
  // The liquid is the ink color at partial opacity, not a flat gray: the glass well shows
  // through, so it reads as water instead of paint, and it stays softer than text so seven
  // full tubes do not read as hard black or white bars.
  /// One flat tone, no gradient: warm black (Light) or warm white (Dark) at an opacity.
  static var liquid: Color { shared("liquid", neutral(0.46, 0.72)) }
  /// Neutral ring arcs (Grok, a balance) share the liquid's color; nested neutral rings step down.
  static var fill: Color { shared("fill", neutral(0.42, 0.80)) }
  static var fill2: Color { shared("fill2", neutral(0.24, 0.36)) }
  static var fill3: Color { shared("fill3", neutral(0.14, 0.21)) }
  /// Text on an `ink` pill.
  static var onInk: Color { shared("onInk", dynamic(hex(0xFFFFFF), hex(0x0E0E0D))) }
  /// Warm tint and glows laid over the popover material.
  static var panelTint: Color { shared("panelTint", dynamic(hex(0xF8F7F3, 0.5), hex(0x1A1918, 0.54))) }
  /// Scrim over system glass. Glass takes the color and the brightness of whatever is behind it
  /// (a red alert on a red desktop disappears, white text over a white page washes out); this
  /// much of Cindy's warm neutral keeps text and state colors readable while color still comes through.
  static var glassScrim: Color { shared("glassScrim", dynamic(hex(0xF8F7F3, 0.3), hex(0x1A1918, 0.5))) }
  static var panelGlow: Color { shared("panelGlow", dynamic(hex(0xEA6B17, 0.09), hex(0xEA6B17, 0.12))) }
  static var panelGlow2: Color { shared("panelGlow2", dynamic(NSColor(white: 1, alpha: 0.55), hex(0xFFF4E4, 0.04))) }
  /// Glass well behind the liquid.
  static var wellTop: Color { shared("wellTop", dynamic(NSColor(white: 1, alpha: 0.7), hex(warmWhite, 0.07))) }
  static var wellBottom: Color { shared("wellBottom", dynamic(NSColor(white: 1, alpha: 0.5), hex(warmWhite, 0.025))) }
  static var wellShade: Color { shared("wellShade", dynamic(NSColor(white: 0, alpha: 0.06), NSColor(white: 0, alpha: 0.34))) }
  /// Soft ambient light caught by the glass itself (hairline rim and feathered wash).
  static var sheen: Color { shared("sheen", dynamic(NSColor(white: 1, alpha: 0.45), hex(warmWhite, 0.11))) }
  /// Red of the Cindy logo's ">" mark (the logo red, not a state color).
  static var brand: Color { shared("brand", Color(nsColor: hex(0xF70121))) }
  /// Quota yellow (30% or less left, `@cindy/maker-shared/quota-level`); `error` is 10% or less.
  static var warn: Color { shared("warn", Color(nsColor: hex(0xF3A115))) }
  /// "Use freely" teal (owner decision 2026-12-05): quota that will not be used up before it
  /// refills is good news, not a warning. The pie, the pill and the time until the refill wear
  /// this one tone on every surface; it never steps up to yellow or red as the reset nears.
  static var spare: Color { shared("spare", dynamic(hex(0x14B8A6), hex(0x2DD4BF))) }
  /// Shared by the menu-bar dot and its explanation inside the panel.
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
  /// Usage chart categories, the `--usage-model-1` … `--usage-model-5` seed values.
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

  /// Color of the time under a tube. `whenLevel` is "warn" or "error" exactly when that quota
  /// will still be left when it refills, so both read as the same "use freely" teal.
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

/// The open/fill curve shared by tubes, rings, page slides and the panel width.
enum Motion {
  static let fill = Animation.timingCurve(0.22, 1, 0.36, 1, duration: 0.5)
  /// Tube liquid rises slower than the rings, like a liquid settling.
  static let liquid = Animation.timingCurve(0.22, 1, 0.36, 1, duration: 0.9)
  static let page = Animation.timingCurve(0.22, 1, 0.36, 1, duration: 0.5)
  static let quick = Animation.easeOut(duration: 0.2)
  /// Walking the routing tree: tubes travel between layers with a little weight and no bounce-back.
  static let route = Animation.spring(response: 0.5, dampingFraction: 0.84)
  /// The layer being left clears out of the way before the next one has settled.
  static let routeExit = Animation.linear(duration: 0.12)
  /// A tube coming out from behind the one that stands where the opened tube stood.
  static let routeEnter = Animation.easeOut(duration: 0.16)
  /// A tube poured out into several: each liquid finds its own level as its tube slides away.
  static let routePour = Animation.spring(response: 0.55, dampingFraction: 0.82)
  /// Several tubes going back into one: quicker than the way out, and finished before the layer changes.
  static let routeMerge = Animation.spring(response: 0.3, dampingFraction: 0.92)
  static let routeMergeDuration: Double = 0.2
}

// MARK: - Liquid Glass

/// Liquid Glass, macOS 26 and later: the panel is one sheet of system glass, and the tubes, the
/// header pills and the icon buttons are glass of their own. Older systems, Reduce Transparency
/// and a toolchain without the macOS 26 SDK keep the popover material and everything drawn on it.
enum PanelGlass {
  /// Whether the panel now showing is glass. Set when a panel is built and kept for its life, so
  /// the sheet and everything drawn on it always agree.
  private(set) static var on = false
  /// Preview only: keep the popover material (`--no-glass`, and the offscreen snapshot, which
  /// cannot sample a material).
  static var suppressed = false
  /// Concentric with the 13pt tubes and the 22pt pills inside it.
  static var radius: CGFloat { PanelDesign.metric("glassRadius", 26) }
  /// Room the window keeps around the sheet. System glass casts its own soft shadow, about this
  /// far, and a window cut at the sheet clips it into square corners. The window server routes a
  /// click by what is drawn, so this margin and the shadow in it pass clicks to what is behind
  /// (the menu bar above the panel included); only the sheet takes them.
  static var bleed: CGFloat { on ? 36 : 0 }

  /// What a panel built now would be.
  static var wanted: Bool {
    #if compiler(>=6.2)
    if #available(macOS 26.0, *) {
      return !suppressed && !NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency
    }
    #endif
    return false
  }

  /// Decides the look of the panel about to be built.
  static func settle() { on = wanted }

  /// One sheet of system glass holding `content`, inset by `bleed` in a view of `frame`. It
  /// frosts and bends what is behind the panel and follows the system's clear or tinted glass
  /// setting on its own. Regular glass, not clear: clear lets a page of text behind the panel
  /// through sharp enough to read between its lines.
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
  /// System glass behind the view while the panel is glass; `fallback` everywhere else.
  /// Always regular glass: clear glass lit the top of a tube too brightly and turned an empty
  /// one stark white in Light (owner feedback, 2026-12-05). A state color is drawn over
  /// the glass and never given to it as a tint: the system drops a tint whenever the panel is
  /// not the key window, and the color would come and go.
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

  /// The capsule behind a header pill: its state color as a wash with a hairline, and on a glass
  /// panel the same wash over a capsule of glass, whose own rim replaces the hairline.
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

// MARK: - Formatting

enum Fmt {
  /// Currency symbol of the usage ledger ($ on Global, ¥ in mainland China); set by main.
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

// MARK: - Logos

enum Logos {
  private static var cache: [String: NSImage] = [:]

  /// Main sends this instead of the Cindy mark's long path; see `MENUBAR_CINDY_LOGO`.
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

  /// Opaque silhouette with tonal, tapered strands and a larger, left-shifted earring.
  /// Fit the mark to the 18pt status canvas; other brand surfaces keep their original mark.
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
    // Gray overlays sit on the opaque silhouette rather than cutting holes in it.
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
    // Brighter orange for this small menu-bar indicator. The clear rim lets
    // wallpaper show through and keeps the 5pt dot distinct from the silhouette.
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

// MARK: - Store

enum Page: Equatable {
  case main
  case detail(String)
  case usage
  case manage
  case devices
}

/// The list under the usage chart. Models left it on 2026-12-05: the chart's Models tab shows them.
enum UsageList: String {
  case tasks
  case plans
}

/// The usage chart's tabs: which models used the tokens, and which engines ran them.
enum UsageLens: String {
  case models
  case engines
}

@MainActor
final class MenubarStore: ObservableObject {
  @Published var view: MBView?
  @Published var page: Page = .main
  /// Bumped every time the panel opens; tubes and rings replay their fill from zero.
  @Published var fillToken = 0
  @Published var refreshing = false
  @Published var usageRange = 30
  @Published var usageList: UsageList = .tasks
  @Published var usageLens: UsageLens = .models
  /// The unread list shows every task instead of the first few.
  @Published var tasksExpanded = false
  @Published var runningExpanded = false
  /// Manage list order while the user drags, before main echoes the saved settings back.
  @Published var draftOrder: [String]?
  @Published var mainContentHeight: CGFloat = 0
  /// Width of the narrow pages, set by the widest layer of tubes.
  @Published var narrowWidth: CGFloat = StatusController.narrowWidth
  /// Natural height of the open detail page; the panel grows to fit it when main is shorter.
  @Published var detailContentHeight: CGFloat = 0
  /// Natural height of the usage page; the panel takes it instead of the main page's height.
  @Published var usageContentHeight: CGFloat = 0
  /// Natural height of the manage page; the panel takes it instead of the main page's height.
  @Published var manageContentHeight: CGFloat = 0
  /// Natural height of the devices page; the panel takes it instead of the main page's height.
  @Published var devicesContentHeight: CGFloat = 0
  /// Offline devices stay folded under their heading until asked for; every opening folds them again.
  @Published var offlineDevicesShown = false
  @Published var shakeId: String?
  /// Set when the panel opens on a short screen (13–14" laptops at default scaling): tubes,
  /// rings and the task list tighten so the main page stays well clear of the Dock.
  @Published var short = false
  /// True from `open` until the closing fade has ordered the panel out. While false the pages
  /// are not rendered, so their clocks and repeating animations stop instead of running in a
  /// hidden window.
  @Published var panelVisible = false
  /// Quota scope picked in this panel; nil follows `routing.defaultScope` (what main remembers).
  @Published var routeScope: String?
  /// Nodes walked into, outermost first; each has a layer below it.
  @Published var routePath: [String] = []
  /// How the layer now on screen arrived, so it can choreograph its own entrance.
  @Published var routeMotion: RouteMotion = .open
  /// The layer on screen is sliding back into the tube it came out of; the layer changes right after.
  @Published var routeCollapsing = false
  /// True when the user tapped the top-right expiring pill to inspect expiring-unused quotas.
  @Published var showingExpiring = false
  /// Optional model-pool id to preselect when opening a grouped `DetailPage` (e.g. from an expiring item).
  @Published var detailGroupId: String? = nil
  /// Incremented on every `openDetail` so reopening the same account resets any previous manual tab pick.
  @Published var detailOpenToken: Int = 0
  /// `routeScope` was set to keep the open panel where it was, not by the user; the next opening drops it.
  var routeScopeHeld = false
  /// Pooled providers listed open on the All models tab; every opening of the panel folds them again.
  @Published var openPools: Set<String> = []

  var strings: [String: String] { view?.strings ?? [:] }

  func s(_ key: String) -> String { strings[key] ?? key }

  /// Fills `{{name}}` placeholders. A count in `n` picks the `_one` / `_other` variant when
  /// main sent one, so languages with singular forms read naturally.
  func s(_ key: String, _ values: [String: String]) -> String {
    var resolved = key
    if let n = values["n"], let count = Int(n) {
      let variant = "\(key)_\(count == 1 ? "one" : "other")"
      if strings[variant] != nil { resolved = variant }
    }
    return Fmt.template(s(resolved), values)
  }

  /// A counted line ("2 unread"). An older main sends no such template: its plain label
  /// stands in, followed by the count.
  func counted(_ key: String, _ n: Int, legacy: String) -> String {
    strings[key] != nil || strings["\(key)_other"] != nil ? s(key, ["n": String(n)]) : "\(s(legacy)) \(n)"
  }

  var locale: String { view?.locale ?? "en" }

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
    if NSWorkspace.shared.accessibilityDisplayShouldReduceMotion { change() } else { withAnimation(Motion.page, change) }
  }

  /// A running task shows its clock, any other how long ago it last moved.
  func activityTime(_ activity: MBActivity, now: Date) -> String {
    if activity.phase == "running", let started = activity.startedAtMs {
      return Fmt.clock(max(0, now.timeIntervalSince1970 - started / 1000))
    }
    return ago(activity.lastActivityAtMs, now: now)
  }

  /// "5m ago", in the same words as the task list.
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
    // Signed out, or the account's devices gone with device link: nothing left to list.
    if page == .devices, next.gate != nil || (next.devices ?? []).isEmpty { page = .main }
    reconcileRoute(next.routing, previous: previousRouting)
    let activeExpiring: [MBExpiringItem] = next.routing.flatMap { routing in
      allModelsShown(routing) ? next.expiringItems ?? [] : routeLayer(routing)?.expiringItems
    } ?? next.expiringItems ?? []
    if showingExpiring && activeExpiring.isEmpty { showingExpiring = false }
    let width = Self.narrowWidth(tubes: next.gate == nil ? Self.widestLayer(next) : 0)
    if width != narrowWidth { narrowWidth = width }
  }

  /// Every layer shares one panel width, so walking the tree never resizes the window.
  private static func widestLayer(_ view: MBView) -> Int {
    guard let routing = view.routing else { return view.sources.filter { $0.fill != nil }.count }
    let measured: ([String]) -> Int = { ids in ids.filter { routing.nodes[$0]?.cell.fill != nil }.count }
    let tubes = max(routing.scopes.map { measured($0.nodeIds) }.max() ?? 0, routing.nodes.values.map { measured($0.childIds) }.max() ?? 0)
    // An account row needs the full width for its name, bar, value and reset time.
    return routing.allModels != nil ? max(tubes, 5) : tubes
  }

  // MARK: Routing tree

  /// Keeps the scope and path pointing at things that still exist after an update.
  private func reconcileRoute(_ routing: MBRouting?, previous: MBRouting?) {
    guard let routing else {
      if routeScope != nil { routeScope = nil }
      if !routePath.isEmpty { routePath = [] }
      return
    }
    if let scope = routeScope, !routing.scopes.contains(where: { $0.id == scope }),
       !(scope == Self.allModelsScope && routing.allModels != nil) { routeScope = nil }
    // All models can go and come back with live readings. While the panel stays open it does not
    // jump to that tab when it reappears; the next opening follows the saved choice again.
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
    if NSWorkspace.shared.accessibilityDisplayShouldReduceMotion { change() } else { withAnimation(Motion.route, change) }
  }

  /// The All models tab's id in `routeScope` and the saved `routingScope` setting.
  static let allModelsScope = "all"

  /// The All models tab is the one on screen: main offers it, and it is picked here or was last time.
  func allModelsShown(_ routing: MBRouting) -> Bool {
    routing.allModels != nil && (routeScope ?? routing.defaultScope) == Self.allModelsScope
  }

  /// The tabs above the quota area: the scopes of the tree, then All models when main offers it.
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
    if NSWorkspace.shared.accessibilityDisplayShouldReduceMotion { change() } else { withAnimation(Motion.route, change) }
  }

  func closeExpiring() {
    guard showingExpiring else { return }
    let change = { self.showingExpiring = false }
    if NSWorkspace.shared.accessibilityDisplayShouldReduceMotion { change() } else { withAnimation(Motion.route, change) }
  }

  func openDetail(_ id: String, groupId: String? = nil) {
    detailGroupId = groupId
    detailOpenToken += 1
    go(.detail(id))
  }

  static let routeInset: CGFloat = 16
  /// Gap between the tubes of a layer.
  static func routeSpacing(columns: Int) -> CGFloat { columns > 6 ? 4 : 8 }

  /// Center of each tube of a layer, across the panel: the columns share the row equally.
  func routeColumnCenters(_ columns: Int) -> [CGFloat] {
    guard columns > 0 else { return [] }
    let spacing = Self.routeSpacing(columns: columns)
    let column = (narrowWidth - Self.routeInset * 2 - spacing * CGFloat(columns - 1)) / CGFloat(columns)
    return (0..<columns).map { Self.routeInset + column / 2 + CGFloat($0) * (column + spacing) }
  }

  /// Where the tube `layer` came out of stands in the layer above: its tubes pour out of that
  /// spot and go back into it. Nil at the top of a scope, and when that node is listed as a row.
  func routeOrigin(of layer: RouteLayer) -> CGFloat? {
    guard let parent = layer.parent, let routing = view?.routing else { return nil }
    let above = layer.crumbs.count > 1 ? layer.crumbs[layer.crumbs.count - 2].childIds : layer.scope.nodeIds
    let tubes = above.filter { routing.nodes[$0]?.cell.fill != nil }
    guard let index = tubes.firstIndex(of: parent.id) else { return nil }
    return routeColumnCenters(tubes.count)[index]
  }

  /// A tube with a layer below opens it; an account opens its detail page.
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

  /// Back out to `depth` layers deep (0 = the scope's own tubes). One step back first gathers the
  /// tubes into the one they came out of, then shows the layer that tube belongs to.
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
      && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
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

  /// Five or more tubes use the full 368pt; fewer give width back, down to 320pt, which still
  /// fits the captions, task rows and the month card in every language.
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
    // Coming back to the main page is a page load, not another step in the routing tree.
    if next != .main { routeMotion = .open }
    withAnimation(Motion.page) { page = next }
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

  /// Live reorder while dragging: the dragged row takes the slot of the row it enters, so
  /// entering the next row down moves it down by one (and up likewise).
  func move(_ id: String, into target: String) {
    var order = manageRows.map(\.id)
    guard let from = order.firstIndex(of: id), let to = order.firstIndex(of: target), from != to else { return }
    order.remove(at: from)
    order.insert(id, at: to)
    withAnimation(.spring(response: 0.3, dampingFraction: 0.86)) { draftOrder = order }
  }

  func moveBy(_ id: String, offset: Int) {
    var order = manageRows.map(\.id)
    guard let from = order.firstIndex(of: id) else { return }
    let to = from + offset
    guard to >= 0, to < order.count else { return }
    order.swapAt(from, to)
    withAnimation(.spring(response: 0.3, dampingFraction: 0.86)) { draftOrder = order }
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

// MARK: - Status button

/// A panel update can change task previews without changing anything in the status item.
/// Avoid even assigning equal AppKit properties: setters can invalidate the button's bitmap.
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
    // Logos owns one image per appearance/control state; identity avoids new allocations.
    if button.image !== image { button.image = image }
  }
}

// MARK: - Panel window

final class MenubarPanel: NSPanel {
  override var canBecomeKey: Bool { true }
  override var canBecomeMain: Bool { false }
}

/// Rounded, frosted backing for the panel. Uses the system popover material so the panel
/// reads like other menu bar extras in both appearances.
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
  /// Screens with less visible height than this get the short layout.
  private static var shortScreenHeight: CGFloat { PanelDesign.metric("shortScreenHeight", 1000) }
  /// The panel never takes more than this share of the visible height, so it reads as a
  /// menu and not a window; anything longer scrolls between the fixed header and footer.
  private static var heightShare: CGFloat { PanelDesign.metric("heightShare", 0.86) }
  /// Preview mode only: forces the short layout regardless of the screen.
  var forceShort = false
  /// Preview mode only: focus moving to another app must not close the panel mid-snapshot.
  var pinned = false
  /// Preview mode only: open at the left edge of the screen, away from the real menu bar item.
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
  /** True while the open animation runs; a frame set directly then would be overwritten. */
  private var openAnimating = false
  /** When a press on the status item closed the panel; that click's own action is then ignored. */
  private var closedByStatusPressAt: TimeInterval?

  init(store: MenubarStore) {
    self.store = store
    statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    super.init()
    // Give macOS a stable identity so menu-bar managers can persist the user's
    // placement across helper restarts and menu-bar reordering.
    statusItem.autosaveName = "cindy.menubar.primary"
    if let button = statusItem.button {
      // Wallpaper can give the menu bar a different appearance from the app.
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
    // Reduce Transparency decides between glass and the popover material; a panel built for
    // the other one is dropped, and the next opening builds it again.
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
    // Right after launch the status item may not be placed in the menu bar yet; its rect is
    // then empty or off every screen. Wait a few runloop turns before falling back.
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
    // A menu reopens at the top of the tree; the scope the user chose stays.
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
        // Opening asks main for fresh data, which often lands mid-animation and changes the
        // content height; settle on the latest frame once the animation is done.
        if self.isOpen { self.layoutPanel(for: self.store.page, animated: false) }
      }
    })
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
      // The window's own shadow follows a glass view's square frame; the glass casts its own.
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

  /// Drops a panel built for the look the system no longer asks for.
  private func rebuildPanelIfLookChanged() {
    guard let panel, PanelGlass.wanted != PanelGlass.on else { return }
    if isOpen {
      removeMonitors()
      statusItem.button?.highlight(false)
      Bridge.emit(["type": "panel", "open": false])
    }
    if isOpen || closing {
      // What the end of the closing animation would have done; it finds `closing` cleared.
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

  /// The status button's rect on screen, or nil while the item is not placed yet.
  private func statusAnchor() -> (rect: NSRect, screen: NSScreen)? {
    guard let button = statusItem.button, let buttonWindow = button.window else { return nil }
    let rect = buttonWindow.convertToScreen(button.convert(button.bounds, to: nil))
    guard rect.width > 0, rect.height > 0 else { return nil }
    let center = NSPoint(x: rect.midX, y: rect.midY)
    guard let screen = NSScreen.screens.first(where: { $0.frame.contains(center) }) else { return nil }
    return (rect, screen)
  }

  /// Keeps the panel's right edge under the status item (inside the screen) and its top just
  /// below the menu bar. Every page shares the narrow width; a detail page may grow the
  /// panel, and the usage and manage pages take their own height.
  private func targetFrame(for page: Page) -> NSRect? {
    let buttonRect: NSRect
    let screen: NSScreen
    if let anchor = statusAnchor() {
      buttonRect = anchor.rect
      screen = anchor.screen
    } else {
      // Not placed: anchor to the top-right of the main screen, where status items live.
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
      // Retarget the running open animation instead of being overwritten by it.
      NSAnimationContext.runAnimationGroup { context in
        context.duration = 0.18
        context.timingFunction = CAMediaTimingFunction(controlPoints: 0.22, 1, 0.36, 1)
        panel.animator().setFrame(target, display: true)
      }
      return
    }
    let widthChanged = abs(panel.frame.width - target.width) > 0.5
    let heightChanged = abs(panel.frame.height - target.height) > 0.5
    if animated && (widthChanged || heightChanged) && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
      NSAnimationContext.runAnimationGroup { context in
        // Width changes slide with the page; a height-only change just settles the bottom edge.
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
        // The menu bar reports a press on our own status item here too, and a quick tap may
        // never reach the item's action. Close on the press and let `toggle` skip that click.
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
      // Escape climbs one level at a time: detail, expiring focus, each layer of the tree, then the panel.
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
    // A press on our own status item takes focus first; its click then toggles the panel
    // closed. Closing here too would let that click reopen it.
    if let event = NSApp.currentEvent,
       event.type == .leftMouseDown || event.type == .rightMouseDown,
       let buttonWindow = statusItem.button?.window,
       event.window === buttonWindow {
      return
    }
    // Clicking another app: behave like a menu.
    if isOpen && !pinned { close() }
  }

  /// Preview mode only: open without a click so screenshots show the panel.
  /// `ready` runs once the requested page is showing, so a snapshot timed from it never
  /// captures the main page instead. Only snapshot/recording runs pin the window; interactive
  /// preview closes on outside clicks just like the real menu bar panel.
  func openForPreview(page: Page, route: [String] = [], pinned: Bool = false, ready: @escaping () -> Void) {
    self.pinned = pinned
    open()
    if let scope = route.first, !scope.isEmpty {
      store.routeScope = scope
      store.routePath = Array(route.dropFirst())
    }
    // `open` may retry until the status item is placed and then shows the main page; switch
    // pages only after it has settled.
    DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { [weak self] in
      guard let self else { return }
      self.store.page = page
      self.layoutPanel(for: page, animated: false)
      ready()
    }
  }
}

// MARK: - Root

struct PanelRoot: View {
  @ObservedObject var store: MenubarStore
  let controller: StatusController

  var body: some View {
    ZStack(alignment: .topTrailing) {
      if !store.panelVisible {
        // Ordered out: render nothing, so no clock or repeating animation keeps running.
      } else if let view = store.view {
        pages(view)
      } else {
        ProgressView().controlSize(.small).frame(maxWidth: .infinity, maxHeight: .infinity)
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topTrailing)
    .background { PanelBackdrop() }
    .overlay {
      // System glass lights its own rim; a drawn hairline on top would flatten it.
      if !PanelGlass.on {
        RoundedRectangle(cornerRadius: PanelBackgroundView.radius, style: .circular)
          .strokeBorder(Palette.edge, lineWidth: 0.5)
          .allowsHitTesting(false)
      }
    }
    .clipShape(RoundedRectangle(cornerRadius: PanelBackgroundView.radius, style: PanelGlass.on ? .continuous : .circular))
    .foregroundStyle(Palette.ink)
    .environment(\.locale, Locale(identifier: store.locale))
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

/// Warm tint over the popover material with a faint Heart Orange glow in the top-left corner.
struct PanelBackdrop: View {
  var body: some View {
    ZStack {
      // On glass the tint is a breath of Cindy's warm neutral, not half a coat of it: the
      // material already frosts what is behind, and a heavier wash would turn it back into a card.
      if PanelGlass.on { Palette.glassScrim } else { Palette.panelTint }
      RadialGradient(colors: [Palette.panelGlow, .clear], center: .topLeading, startRadius: 0, endRadius: 240)
      if !PanelGlass.on {
        RadialGradient(colors: [Palette.panelGlow2, .clear], center: UnitPoint(x: 1, y: 0.18), startRadius: 0, endRadius: 220)
      }
    }
    .allowsHitTesting(false)
  }
}

// MARK: - Shared pieces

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
  /// Opening Cindy itself: the logo's red ">" leads the title, slides in when the panel opens,
  /// leans forward on hover and pushes on press.
  var brandMark = false
  var replayToken = 0
  let action: () -> Void
  @State private var hovering = false

  var body: some View {
    // The style draws the pill itself; the label only names the button for VoiceOver.
    Button(action: action) { Text(title) }
      .buttonStyle(InkPillStyle(title: title, shortcut: shortcut, height: height, fullWidth: fullWidth,
                                brandMark: brandMark, hovering: hovering, replayToken: replayToken))
      .disabled(disabled)
      .opacity(disabled ? 0.4 : 1)
      .onHover { hovering in withAnimation(Motion.quick) { self.hovering = hovering } }
  }
}

private struct InkPillStyle: ButtonStyle {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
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
      // Among glass controls the solid pill catches the same top light, so it sits with them.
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

/// The ">" from the Cindy logo, traced from `cindy-wordmark-*.svg` (normalized to its box).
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
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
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

/// The one hairline of the panel: 0.5pt in the soft `line` color. (A system `Divider` draws its
/// own darker separator, so an overlay on it only made lines heavier.)
struct Hairline: View {
  var body: some View {
    Rectangle().fill(Palette.line).frame(height: 0.5)
  }
}

/// Fixed bar above or below a scroll area; shows a hairline only while content runs under it.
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

/// Scroll view that reports how far it is scrolled and how tall its content is.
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

// MARK: - Tube

struct TubeView: View {
  let fill: Double?
  var cycleFill: Double? = nil
  let level: String
  let reserve: Bool
  /// Set in the use-freely layer: the liquid takes the invitation color, and a low level raises no
  /// alarm there (it refills before long, which is the whole point of the layer).
  var tint: Color? = nil
  /// A running task is drawing on this source: the liquid surface ripples gently.
  var active = false
  /// The pointer just came onto the tube: the liquid gives a small nudge, then settles.
  var hovered = false
  let index: Int
  let fillToken: Int
  var height: CGFloat = 104
  /// Total measured accounts represented by this tube (> 1 draws subtle glass stack echoes behind it).
  var stackCount: Int = 1
  /// How the liquid arrives when the tube appears: rising from empty, or already at its level
  /// and sloshing from having just been carried here.
  var entry: TubeEntry = .rise
  /// How the liquid moves to a new level.
  var fillAnimation: Animation = Motion.liquid
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var shown = true
  /// Set while the opening slosh plays; the wave clock runs for every tube meanwhile.
  @State private var openedAt: Date?
  // The standing ripple of a source in use eases between levels on the wave clock itself
  // (not through SwiftUI's animator, which a per-frame clock would fight and make pop).
  @State private var rippleFrom: CGFloat = 0
  @State private var rippleGoal: CGFloat = 0
  @State private var rippleChangedAt: Date = .distantPast
  /// Keeps the clock alive while a ripple change eases in or out.
  @State private var rippleEasing = false
  /// Drawn anew every time the panel opens, so no two openings slosh the same way.
  @State private var slosh = SloshProfile.random()
  @State private var nudgedAt: Date?
  @State private var nudgeDirection: CGFloat = 1

  private static let inset: CGFloat = 3
  private static let outerRadius: CGFloat = 13
  /// Seconds a carried tube takes to land before its liquid swings.
  private static let settleLanding: Double = 0.26
  /// Peak height of the ripple; small enough that the level still reads exactly.
  private static let rippleAmplitude: CGFloat = 1.5

  // Opening slosh. While the liquid rushes up it stays nearly flat; when it stops, inertia
  // tips the surface from side to side like a damped pendulum (first mode, one side up while
  // the other is down) with a faster, smaller second mode on top, and both decay to still.
  /// Seconds after a tube's own start at which the rising liquid has all but arrived.
  private static let arrival: Double = 0.5
  /// Edge height of the first tilt, in points, for a full tube (less when the tube is lower).
  private static let sloshTilt: CGFloat = 5.0
  /// While rising the surface only shivers this much…
  private static let riseShiver: CGFloat = 0.3
  /// …and rocks a little, quicker and far smaller than the slosh after it stops.
  private static let riseRock: CGFloat = 1.1
  private static let riseRockPeriod: Double = 0.34
  private static let sloshDuration: Double = 4.6
  /// Hover nudge: a small, short sway, a third of the opening slosh.
  private static let nudgeTilt: CGFloat = 1.7
  private static let nudgePeriod: Double = 0.72
  private static let nudgeDecay: Double = 0.5
  private static let nudgeDuration: Double = 2.2

  /// Back glass silhouettes behind a multi-account tube: 1 echo for 2 accounts, 2 for 3+.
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
        // Liquid lives in a well inset 3pt on every side; the well's rounded bottom shapes low
        // levels, so the liquid never touches the tube wall.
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
        // Kept on glass too: over a plain bright or dark backdrop the system rim alone can fade
        // into the sheet, and an empty tube must still read as a tube.
        // Every tube has the same wall: none is singled out as the one to use (owner decision,
        // 2026-12-05), the numbers above them already say which has the most left.
        RoundedRectangle(cornerRadius: Self.outerRadius, style: .circular)
          .strokeBorder(Palette.ink4, lineWidth: 0.5)
      }
    }
    // A real vessel: system glass holds the liquid, and its rim and highlights replace the drawn well.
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

  /// The standing ripple at `now`, easing from where it was toward its goal.
  private func rippleLevel(at now: Date) -> CGFloat {
    let duration = rippleGoal > rippleFrom ? 0.8 : 1.4
    let p = max(0, min(1, now.timeIntervalSince(rippleChangedAt) / duration))
    let eased = CGFloat(p * p * (3 - 2 * p))
    return rippleFrom + (rippleGoal - rippleFrom) * eased
  }

  /// Surface state at `now`, including a hover nudge on top of whatever else is moving.
  private func surfaceState(at now: Date, fraction: Double) -> (ripple: CGFloat, tilt: CGFloat, second: CGFloat) {
    var state = baseSurfaceState(at: now, fraction: fraction)
    if let nudgedAt {
      let u = now.timeIntervalSince(nudgedAt)
      if u >= 0, u < Self.nudgeDuration {
        // Fuller tubes sway a little more; even a low one visibly answers the pointer.
        let m = CGFloat(0.35 + 0.65 * fraction)
        state.tilt += nudgeDirection * Self.nudgeTilt * m
          * CGFloat(exp(-u / Self.nudgeDecay) * sin(2 * .pi * u / Self.nudgePeriod))
        state.second -= nudgeDirection * Self.nudgeTilt * 0.3 * m
          * CGFloat(exp(-u / (Self.nudgeDecay * 0.7)) * sin(2 * .pi * u / (Self.nudgePeriod * 0.48)))
      }
    }
    return state
  }

  /// Surface state at `now`: wave amplitude and the side-to-side tilt, both in points.
  private func baseSurfaceState(at now: Date, fraction: Double) -> (ripple: CGFloat, tilt: CGFloat, second: CGFloat) {
    let standing = rippleLevel(at: now)
    guard let openedAt else { return (standing, 0, 0) }
    let t = now.timeIntervalSince(openedAt) - Double(index) * 0.06
    let arrival = Self.arrival + slosh.arrivalShift
    // How far the liquid climbs sets how hard it moves: a nearly full tube swings widely, a
    // low one barely does (momentum grows faster than the level).
    let momentum = CGFloat(max(0.04, pow(fraction, 1.5)))
    if t < arrival {
      // Rising: a small, quick rock that swells mid-climb and is back to level on arrival
      // (the envelope is zero at both ends), handing over smoothly to the slosh.
      let p = max(0, t) / arrival
      let rock = Self.riseRock * CGFloat(0.5 + 0.5 * fraction) * CGFloat(sin(.pi * p))
        * CGFloat(sin(2 * .pi * max(0, t) / Self.riseRockPeriod)) * slosh.direction
      return (max(standing, Self.riseShiver), rock, 0)
    }
    let s = t - arrival
    // Both modes start from zero (sin), so the surface leans away from flat smoothly the
    // moment the liquid stops rather than snapping to a lean.
    let tilt = slosh.direction * slosh.strength * Self.sloshTilt * momentum
      * CGFloat(exp(-s / slosh.decay) * sin(2 * .pi * s / slosh.period))
    let second = -slosh.direction * slosh.secondRatio * Self.sloshTilt * momentum
      * CGFloat(exp(-s / (slosh.decay * 0.7)) * sin(2 * .pi * s / (slosh.period * slosh.secondPeriodRatio)))
    let shiver = Self.riseShiver * CGFloat(exp(-s / 0.6))
    return (max(standing, shiver), tilt, second)
  }

  @ViewBuilder
  private func surface(color: Color) -> some View {
    // The clock only runs for a source in use; when it stops, the amplitude eases to zero and
    // the frozen phase settles into a flat, still surface.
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
    // While the opening slosh plays the standing ripple waits; the slosh's end calls this.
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
    // Sweeping the pointer across the row should not restart a nudge that just began.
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
      // Carried here already holding its level: nothing rises. The slosh clock is set so the
      // liquid is "arriving" exactly as the tube lands, then swings from that stop.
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
      // The standing ripple restarts from still once the slosh is over.
      rippleFrom = 0
      rippleGoal = 0
    }
    DispatchQueue.main.async {
      withAnimation(Motion.liquid.delay(delay)) { shown = true }
    }
    // The slosh is over once the tilt has decayed; an active source then keeps its ripple.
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

/// Soft satin light on the glass: a continuous cylindrical sheen and a delicate hairline rim,
/// giving subtle depth without a hard specular stripe or harsh edge over the liquid.
struct GlassSheen: View {
  let radius: CGFloat

  var body: some View {
    let shape = RoundedRectangle(cornerRadius: radius, style: .circular)
    ZStack {
      // Continuous cylindrical reflection across the upper-left curve (no discrete bar or seam).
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
      // Hairline rim catch at the top-left curve.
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

/// Pure vector clip excluding a rounded rectangle (via even-odd fill) so stacked back-glass
/// echoes never cross the translucent front liquid and never invoke `.blendMode(.destinationOut)`,
/// which breaks `NSVisualEffectView` backdrop translucency in Dark Mode.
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

/// Subtle glass silhouettes peeking in centered perspective behind the right edge of a multi-account
/// tube (1 echo for 2 accounts, 2 for 3+). Pure even-odd vector clipping keeps the front glass
/// completely untouched in both Light and Dark appearances.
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

/// One opening's slosh: which way the surface first leans, how strongly, how fast it swings and
/// how quickly it dies down. Redrawn on every opening so the tubes never repeat themselves.
struct SloshProfile {
  /// +1 leans left-up first, -1 right-up first.
  var direction: CGFloat
  /// Scales the first tilt (0.8...1.15).
  var strength: CGFloat
  var period: Double
  var decay: Double
  var secondRatio: CGFloat
  var secondPeriodRatio: Double
  /// Moves the instant the liquid stops, so the tubes do not all lurch at once.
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

/// Liquid with a gently waving top edge. The wave stays inside the frame (it dips at most
/// twice the amplitude below the top), and zero amplitude is a flat surface.
struct LiquidSurface: Shape {
  var phase: Double
  var amplitude: CGFloat
  /// First slosh mode: the surface leans, left edge up while the right is down (and back).
  var tilt: CGFloat = 0
  /// Second slosh mode: both edges rise while the middle sinks.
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
      // Both slosh modes average to zero across the width, so the liquid volume is unchanged;
      // the surface may rise above the nominal level (the well clips it).
      let u = Double(x / rect.width)
      let lean = Double(tilt) * (1 - 2 * u)
      let mode2 = Double(second) * cos(2 * Double.pi * u)
      return rect.minY + amp * CGFloat(1 + wave) - CGFloat(lean + mode2)
    }
    // The surface meets the walls in a soft corner rather than a hard angle (owner request,
    // 2026-11-01), the same 4pt as the iPhone widgets; a very low level gets a smaller one.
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

/// Horizontal dashed target waterline at the top edge of a tube's next-recovery layer.
struct RecoveryWaterline: Shape {
  func path(in rect: CGRect) -> Path {
    var path = Path()
    path.move(to: CGPoint(x: rect.minX, y: rect.midY))
    path.addLine(to: CGPoint(x: rect.maxX, y: rect.midY))
    return path
  }
}


// MARK: - Main page

/// Header chip for the account's devices: how many others are online, and the menu-bar dot's orange
/// while one of them controls this computer. Opens the devices page.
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
      // Where the menu-bar icon carries it: the upper-left corner.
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

  /// A fresh reading needs no caption; one old enough to mislead says its age.
  private static let staleAfter: TimeInterval = 600

  private func updatedText(now: Date) -> String {
    guard let updated = view.updatedAtMs else { return "" }
    let seconds = max(0, now.timeIntervalSince1970 - updated / 1000)
    if seconds < Self.staleAfter { return "" }
    if seconds < 3600 { return store.s("updatedMinutes", ["n": String(Int(seconds / 60))]) }
    if seconds < 86400 { return store.s("updatedHours", ["n": String(Int(seconds / 3600))]) }
    return store.s("updatedDays", ["n": String(Int(seconds / 86400))])
  }

  /// Three zones, each opening with what needs the user: quota, tasks, then spend in a line.
  private var content: some View {
    VStack(alignment: .leading, spacing: 0) {
      if let routing = view.routing, let layer = store.routeLayer(routing) {
        // Merged providers or custom routes exist: the quota area is their tree, one layer at a time.
        RouteSection(store: store, routing: routing, layer: layer, controller: controller)
      } else {
        // Unified compact header for flat users (no merged providers or custom routes): matches
        // single-scope RouteSection without the legacy display headline.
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
          // Only sources with a level get a tube; the rest (not read yet, pay-as-you-go) are
          // listed as quiet rows so an empty tube never stands in for missing data.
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

/// Shown before the user signs in or skips sign-in: nothing has been read, so there is
/// nothing to show but the way in.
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

/// Images and fonts shipped next to the helper binary.
enum HelperAssets {
  static let dir: String = ProcessInfo.processInfo.environment["CINDY_MENUBAR_ASSET_DIR"]
    ?? (CommandLine.arguments.first.map { ($0 as NSString).deletingLastPathComponent } ?? "")

  static func path(_ name: String) -> String { (dir as NSString).appendingPathComponent(name) }
}

/// Barlow Condensed for numbers and the % sign (OFL, shipped next to the helper). Falls back
/// to a smaller system font when the files are missing, so numbers still fit their columns.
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

  /// A pure number ("53", "$31.17", "12.5k", "98%") takes the number font. Anything that mixes
  /// in words or Chinese ("15天12时后重置", "周四 14:13", "5d 11h") stays entirely in the system
  /// font: a condensed face next to Chinese reads uneven.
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

/// The wordmark keeps its red ">" and dot, so it is a full-color pair, not a template image.
enum WordmarkAsset {
  private static let dir = HelperAssets.dir
  private static let light = NSImage(contentsOfFile: (dir as NSString).appendingPathComponent("wordmark-light.png"))
  private static let dark = NSImage(contentsOfFile: (dir as NSString).appendingPathComponent("wordmark-dark.png"))

  static func image(dark isDark: Bool) -> NSImage? {
    isDark ? (dark ?? light) : (light ?? dark)
  }
}

/// Small pie showing how much of a quota is free to use before it refills (same mark as the model
/// picker): soft track disc with a clockwise teal wedge from 12 o'clock and no outer stroke.
struct QuotaLeftPieView: View {
  let percent: Double
  var size: CGFloat = 8.5

  var body: some View {
    // 8% minimum visible wedge matches Desktop & Mobile so small pool-total expiring shares stay crisp.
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
    // SwiftUI y points down, so `clockwise: false` sweeps visually clockwise from 12 o'clock.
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

/// Sources without a level: logo, name and why there is no tube, opening the detail page.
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
  /// False for a member of a route the panel has nothing to show for: listed, not a button.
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
  /// Optional override for the caption below the tube (e.g. "Antigravity · sub1" in the expiring view).
  var displayName: String? = nil
  /// Optional tooltip override when there is no routing context.
  var tooltipOverride: String? = nil
  /// Liquid color override for the use-freely layer.
  var liquidTint: Color? = nil
  /// Set for a tube of the routing tree: it arrives from another layer, and may pour out of a tube.
  var route: RouteCellContext? = nil
  let action: () -> Void
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var hovering = false
  /// Routing tree only: the labels (and a tube nothing carried here) ease in after the glass.
  @State private var labelsIn = true
  @State private var vesselIn = true
  /// False while the tube still sits inside the one it is pouring out of.
  @State private var parted = true
  /// False until a tube pouring out has come out from behind the one that stands for the opened tube.
  @State private var emerged = true

  var body: some View {
    Button(action: action) {
      VStack(spacing: 7) {
        valueLabel.frame(height: 22, alignment: .bottom)
          .opacity(labelsShown ? 1 : 0)
          .offset(y: labelsShown ? 0 : 5)
        if let route {
          // Inside the tube it came out of, it is that tube: same place, same level, same color.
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
          // Only one of the tubes gathered in a spot is drawn, or their glass would add up.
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

  /// Tubes pouring out of the one just opened start inside it and slide to their columns; the
  /// tube just stepped back to takes the place of the ones that gathered in it; everything else
  /// eases in, one column after another.
  private func arrive() {
    guard let route, !reduceMotion, route.motion != .open else { return }
    let pours = route.motion == .drill && route.origin != nil
    // Standing where a tube of the layer just left stood, showing what it showed: it is simply
    // there from the first frame, so the liquid never dims while one layer hands over to the next.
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
      // Credits have no percentage denominator. Stack their unit inside the existing
      // 22pt header so five narrow columns keep their widths and tube alignment.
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
      // The % sign uses the number font at about 60% of the value, on the same baseline.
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
      // The number keeps its ink; the liquid and its glow carry the quota color.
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

/// A plain number ("53", "$31.17", "$20.0k") counts up from zero each time the panel opens
/// (`replayToken`), alongside the rising liquid. The final text reserves the width, so the
/// count never shifts its neighbours; anything that is not a plain number shows as-is.
struct CellPressStyle: ButtonStyle {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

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
  /// False for a number the user was looking at a moment ago (stepping back up the routing
  /// tree): it is simply there again, and only a new opening counts it up.
  var countsOnAppear = true
  /// Where the first count starts: the number of the tube this one poured out of. Later
  /// replays (a refresh) count from zero like every other number.
  var from: Double = 0
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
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

  /// The visible count is laid out in the hidden final text's frame and inherits the same
  /// line limit and scale factor, so a long value shrinks together with its placeholder.
  func body(content: Content) -> some View {
    content.overlay(alignment: .trailing) {
      Text(parts.render(progress, from: start)).accessibilityHidden(true)
    }
  }
}

/// "$20.0k" → prefix "$", value 20.0 with one decimal, suffix "k".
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

// MARK: - Zone lines

/// The line that opens a zone: what needs the user, before any number. A level adds the
/// colored dot; `quiet` is the all-clear, which steps back.
struct VerdictLine: View {
  let text: String
  var level = "normal"
  var quiet = false
  /// Right-aligned count ("11 accounts", "2 unread").
  var side: String?
  var detail: String?
  /// Read by VoiceOver only: what the page shows without words.
  var spoken: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 1) {
      HStack(alignment: .firstTextBaseline, spacing: 7) {
        if let color = Palette.level(level) {
          // Centered on the x-height of the first line, so it sits right on wrapped text too.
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

/// Hover fill and hit area shared by every row of the main page.
private struct RowChrome: ViewModifier {
  let hovering: Bool
  func body(content: Content) -> some View {
    content
      .padding(.horizontal, 4)
      .background(RoundedRectangle(cornerRadius: 7, style: .circular).fill(hovering ? Palette.ink5 : .clear))
      .contentShape(RoundedRectangle(cornerRadius: 7, style: .circular))
  }
}

// MARK: - Routing tree

/// How the layer on screen got there; it decides which tubes were carried and which fade in.
enum RouteMotion: Equatable {
  /// The panel just opened: every liquid rises, as in the flat view.
  case open
  /// The other scope was picked; `forward` is the direction the switch moved.
  case scope(forward: Bool)
  /// A tube was opened: the tubes of its layer pour out of it.
  case drill
  /// Back to the layer holding `hero`, the tube the others just gathered into.
  case pop(hero: String)
}

/// The tubes on screen and the way down to them.
struct RouteLayer: Equatable {
  let scope: MBRoutingScope
  /// Opened nodes, outermost first; empty at the top of a scope.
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

/// The tube a layer came out of, as one of that layer's tubes sees it.
struct RouteOrigin: Equatable {
  /// From this tube's own column to where the opened tube stood.
  let dx: CGFloat
  let fill: Double?
  let level: String
  /// The number it read, which each tube pouring out of it counts on from.
  let value: Double?
}

struct RouteCellContext {
  let node: MBRouteNode
  let motion: RouteMotion
  /// Read by VoiceOver and the tooltip of a tube that opens a layer.
  let hint: String
  /// Nil at the top of a scope, and when the opened node had no tube to pour out of.
  var origin: RouteOrigin? = nil
  /// The one tube that stands for the opened tube while the others are inside it.
  var anchor = false
  /// The layer is going back into the tube it came out of.
  var collapsing = false

  /// It takes the place of the tubes that just gathered into it, so it must not ease in over them.
  var carried: Bool {
    if case .pop(let hero) = motion { return hero == node.id }
    return false
  }

  /// Stepping back to a layer already seen: its numbers and levels are simply there again.
  var returning: Bool {
    if case .pop = motion { return true }
    return false
  }

  /// A tube that was on screen a moment ago keeps its level and only sloshes from the move.
  var entry: TubeEntry {
    switch motion {
    case .open, .scope: return .rise
    case .drill: return origin != nil ? .settle : .rise
    case .pop: return .settle
    }
  }
}

/// Compact teal "use freely" pill shared by both the routing header and the unified flat header
/// whenever quota will still be left when it refills; it sits after the quota alert (`HeaderNotices`). Interactive when expiring items are available: tapping opens
/// the focused expiring layer so the user can jump straight to any expiring account/model.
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

/// What needs the user among the tubes on screen, beside the expiring pill: "2 used up",
/// "Everything is used up", "Subscriptions are used up". A status, not a button: the tubes right
/// below carry the colors, and the tooltip and VoiceOver say which ones or when quota is back.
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

/// The expiring pill's content for one layer; `action` opens the expiring layer when it lists items.
struct ExpiringNotice {
  let percent: Double
  let badge: String
  let tooltip: String
  let action: (() -> Void)?
}

/// The right of the quota header: the quota alert first, then the expiring pill. Main sends each
/// only when it applies; when both do not fit on one line they stack.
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

/// Row 2 with notices: on one line when the leading tabs or title and the pills fit together;
/// long locales on narrow panels drop the pills cleanly underneath rather than clipping either side.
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

/// Breadcrumb shown in Row 2 while inspecting the expiring focus layer (`‹ Providers › ◔ Use freely`).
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

/// Focused expiring-quota view opened by tapping the top-right `ExpiringPill`.
/// - 1–4 items: renders native glass tubes sorted soonest-expiring first (keeping panel height steady).
/// - 5+ items: renders a compact urgency-sorted list so names and model pools never truncate away.
/// Tapping any item opens its `DetailPage` (preselecting the expiring model pool when grouped).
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

/// Compact section header for the flat view (no merged providers or custom routes), matching the
/// single-scope `RouteBar` geometry and expiring pill so new and power users share one visual chrome.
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

/// Above the tubes: the scope switch at the top of the tree, the way back once inside it,
/// with the quota alert and the clickable expiring pill on the right when they apply (`HeaderNotices`).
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

  /// The All models tab reads the flat view: its own use-freely pill, and no alert pill, since the
  /// verdict right below says the same in a sentence.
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

/// One tab above the quota area: a scope of the routing tree, or All models.
struct ScopeTab: Identifiable, Equatable {
  let id: String
  let label: String
}

/// Frameless text tabs with a sliding underline.
struct RouteScopeSwitch: View {
  @ObservedObject var store: MenubarStore
  let tabs: [ScopeTab]
  let selectedId: String
  @Namespace private var underlineSpace

  var body: some View {
    // Three tabs in the longest languages ("Todos los modelos") overrun the panel at full size:
    // they tighten first, and only scroll when even that does not fit.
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

/// Back, then every level walked through. Each earlier level is a way straight back to it, and
/// the current layer carries its aggregate percentage right beside its title.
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

  /// A provider inside the merged provider of the same name ("Anthropic › Anthropic") reads as
  /// what that step holds instead ("Anthropic › 3 个账号").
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

/// The fork of the routing map, drawn over a layer's tubes: a stem from the level above that
/// spreads to every tube of this one. It grows outward from the middle once, when the layer
/// arrives, and then stays.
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
    // Stem first, then the rail spreads; a drop falls as the rail passes over each tube.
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
      // How long ago the rail reached this tube, as a share of the whole spread.
      let passed = reach <= 0 ? 1 : min(1, (reach - abs(center - middle)) / max(1, reach) * 3 + (columns == 1 ? 1 : 0))
      let drop = (rect.maxY - railY) * max(0, min(1, passed + (spread >= 1 ? 1 : 0)))
      guard drop > 0 else { continue }
      if abs(center - middle) < 0.5 || columns == 1 {
        path.move(to: CGPoint(x: center, y: railY))
        path.addLine(to: CGPoint(x: center, y: railY + drop))
      } else {
        // The ends of the rail turn down in a small corner instead of a hard elbow.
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

/// The tubes of one layer. Each layer is its own view, so entering and leaving are transitions;
/// the tubes pour out of the one that was opened and gather back into it.
struct RouteLayerView: View {
  @ObservedObject var store: MenubarStore
  let layer: RouteLayer
  let motion: RouteMotion
  /// Gathering back into the tube it came out of. Handed in, not read from the store: the layer
  /// being left must stay gathered while it fades, whatever the store says next.
  let collapsing: Bool
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var rail: CGFloat = 1

  static let railHeight: CGFloat = 12
  private static let inset = MenubarStore.routeInset

  var body: some View {
    // Only nodes with a level get a tube; the rest are listed as quiet rows, as in the flat view.
    let measured = layer.nodes.filter { $0.cell.fill != nil }
    let unmeasured = layer.nodes.filter { $0.cell.fill == nil }
    let spacing = MenubarStore.routeSpacing(columns: measured.count)
    let centers = store.routeColumnCenters(measured.count)
    let parent = layer.parent
    let originX = store.routeOrigin(of: layer)
    // The tube nearest to where the opened one stood is the one that stays put, visually.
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

/// Compact bar and tubes of the routing view; replaces the flat row of sources on the main page.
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

  /// A scope slides in from the side its tab is on; a layer of the tree is assembled by its own
  /// tubes (pouring out, or easing in one by one), so the layer itself must not fade over them.
  private var insertion: AnyTransition {
    if case .scope(let forward) = store.routeMotion {
      return .offset(x: forward ? 28 : -28).combined(with: .opacity)
    }
    return .identity
  }
}

// MARK: - All models

/// The All models tab: the verdict, then every account on its own row with its level lying on its
/// side, so names stay whole and levels compare down the list (the 2026-12-02 account rows, kept as
/// a tab beside the routing tree; owner request, 2026-12-06).
struct AllModelsList: View {
  @ObservedObject var store: MenubarStore
  let view: MBView

  var body: some View {
    // Only sources with a level get a bar; the rest (not read yet, pay-as-you-go) say why instead,
    // so an empty bar never stands in for missing data.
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

/// Column widths shared by every row of the All models tab, so bars, values and reset times line
/// up down the list whatever the row shows.
enum QuotaMetrics {
  static let gap: CGFloat = 8
  static let logo: CGFloat = 16
  static let bar: CGFloat = 88
  static let value: CGFloat = 44
  /// Fits "3d 11h"; longer forms ("3 T. 11 Std.") scale down a little.
  static let when: CGFloat = 60
  static let barThickness: CGFloat = 8
  static func rowHeight(short: Bool) -> CGFloat { short ? 24 : 26 }
}

/// One line of the All models list. Main decides which accounts pool into their provider's row
/// (`MBCell.groupId`); this only arranges them. A pooled provider is one row with a strip of
/// its accounts. Closed, the accounts running low stay listed beneath it, or one line sums
/// them up when main says there are too many to list; open, every account is listed.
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
      // A cell naming a group main did not send stays an ordinary row rather than vanishing.
      guard let groupId = cell.groupId, let group = byId[groupId] else {
        rows.append(.account(cell, child: false))
        continue
      }
      // The pool sits where its first account is, even when the user's order splits them.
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

/// A usage tube lying on its side: the same glass, liquid tones, state colors and credits hatch,
/// run in from the left on the tubes' curve each time the panel opens.
struct QuotaBar: View {
  let fill: Double?
  let level: String
  var cycleFill: Double? = nil
  var reserve = false
  /// Used up with nothing keeping it working: there is no liquid left to carry red, so the wall does.
  var drained = false
  let index: Int
  let fillToken: Int
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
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

/// One account: logo, name, bar, what is left, and when it resets. Opens the detail page.
struct AccountRow: View {
  let cell: MBCell
  /// Listed under its provider's pooled row: no logo of its own.
  var child = false
  let index: Int
  let fillToken: Int
  var short = false
  let action: () -> Void
  @State private var hovering = false

  /// An account with room, listed under its provider, steps back; one running low does not.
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
    // The time column is the reset countdown, or the age of an unreachable computer's reading.
    .accessibilityValue(cell.when)
  }

  @ViewBuilder
  private var valueLabel: some View {
    if cell.reserve, let value = cell.value {
      // Credits have no percentage denominator: their unit sits under the amount, inside the
      // value column, so the bar beside it keeps its length.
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
      // The % sign uses the number font at about 60% of the value, on the same baseline.
      HStack(alignment: .firstTextBaseline, spacing: 1) {
        CountUpText(text: value, font: NumFont.font(16), replayToken: fillToken, delay: Double(index) * 0.04)
          .lineLimit(1)
          .minimumScaleFactor(0.7)
        if let unit = cell.valueUnit {
          Text(unit).font(NumFont.font(10.5)).foregroundStyle(Palette.ink3)
        }
      }
      .monospacedDigit()
      // The number keeps its ink; the liquid carries the quota color.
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

/// A provider with several accounts: brand, how many, and one short bar per account.
/// Clicking lists or folds its accounts.
struct PoolRow: View {
  let group: MBGroup
  let members: [MBCell]
  let open: Bool
  /// What a click does, so VoiceOver tells an open provider from a folded one.
  let hint: String
  let index: Int
  let fillToken: Int
  var short = false
  let action: () -> Void
  @State private var hovering = false

  /// One bar per account stays readable up to this many; a larger pool shows one bar with its
  /// average level instead of slivers.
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
        // Open, the accounts are listed right below with full bars; the strip would repeat them.
        HStack(spacing: 3) {
          if !open, members.count > Self.maxBars {
            QuotaBar(
              fill: group.fill ?? members.compactMap(\.fill).reduce(0, +) / Double(members.count),
              level: group.level ?? "normal",
              cycleFill: group.cycleFill,
              // Red only when no member is kept working by credits or a balance.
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

/// Stands in for a pooled provider's low accounts when there are too many to list.
struct PoolSummaryRow: View {
  let group: MBGroup
  var short = false
  let action: () -> Void
  @State private var hovering = false

  var body: some View {
    Button(action: action) {
      HStack(spacing: QuotaMetrics.gap) {
        // No bar on this line to carry the level, so a dot does. The time keeps its ink: a
        // teal time means quota about to go unused, which is the opposite of this.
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

/// A source without a level on the All models tab: logo, name and why there is no bar, in the
/// same columns as the account rows, opening the detail page.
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

// MARK: - Tasks

/// What the tasks need, most pressing first: the ones waiting for the user, then other unread
/// ones, then those still running, folded into one row.
struct TaskZone: View {
  @ObservedObject var store: MenubarStore
  let view: MBView
  let controller: StatusController

  /// Each task is listed once, under its most pressing reason: waiting for the user, then
  /// unread (even while it runs again, so the list agrees with the menu bar count), then running.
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

/// A turning arc: this task is still running. Still when Reduce Motion is on.
struct RunningGlyph: View {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  private static let period: TimeInterval = 1.1

  var body: some View {
    // The angle comes from the clock, not from a started animation, so the arc stops and
    // resumes the moment Reduce Motion changes while the panel is open.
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

/// One task. The glyph says why it is listed; a task waiting for the user shows what it asks
/// and a failed one what went wrong, the others keep to one line.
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
    // A one-line row shows its state only as a glyph; VoiceOver reads it instead.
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

/// Several running tasks folded into one row: the first one's title and how many more. Open,
/// it is the heading of the list beneath.
struct RunningFold: View {
  let title: String
  let more: String
  let count: String
  let open: Bool
  /// What a click does, so VoiceOver tells an open list from a folded one.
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
    // Folded, the row shows the first task's title beside the count; open, the tasks follow.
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

// MARK: - Spend

/// The last 30 days in one line: the daily token shape, token total, and recorded spend (when > 0).
/// Opens the usage page, which has the chart and the breakdown.
struct SpendRow: View {
  @ObservedObject var store: MenubarStore
  let view: MBView
  @State private var hovering = false

  var body: some View {
    let scope = view.settings.scope
    let data = view.usage.scopes[scope] ?? view.usage.scopes["all"]
    let values = (data?.daily ?? []).suffix(30).map { $0.totalTokens }
    // Older main sends only the two lines of the former card.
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
        // Languages with long amounts drop the "30 days" label rather than cut a number.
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

/// Daily totals as a thin line; days without spend lie on the baseline.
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

// MARK: - Usage chart (Swift Charts)

struct UsagePoint: Identifiable {
  let id: String
  let date: Date
  let slice: String
  let value: Double
}

/// Harness stacking order, bottom to top: Codex, Claude Code, Pi.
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

/// The engine tab from the harness slots, for a main process that sends no breakdowns.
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
  /// Slices stack bottom to top in their order.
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

// MARK: - Detail page

struct RingArc: Shape {
  var progress: Double
  let lineWidth: CGFloat

  var animatableData: Double {
    get { progress }
    set { progress = newValue }
  }

  /// The visible arc including both round caps spans exactly 0...progress of the circle:
  /// the stroke starts half a line width after 12 o'clock and ends half a line width early.
  /// A full ring uses butt caps so two round caps never meet; zero draws nothing.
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
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var shown = true

  var body: some View {
    // Line width follows the ring size so the nested rings keep the same proportions.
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
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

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

  /// Back and the action stay put; only the body between them scrolls when the screen is short.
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
            // The same pie as the pill and the list that led here: this account is one to use freely.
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
      // The panel may be taller than this page (it keeps the main page's height); the
      // action then follows the content instead of sinking to the bottom.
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

  /// Chinese and Japanese run sentences together; other languages need a space between them.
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
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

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

// MARK: - Usage page

/// Usage over 7/30/90 days at the panel's own width: one total, one chart, the harness split
/// and a short list. It slides in like a detail page instead of turning into a dashboard.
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
      // Only the body scrolls, so back and the range switch stay in reach on long task lists.
      TrackedScroll(offset: $offset, contentHeight: $contentHeight) {
        VStack(alignment: .leading, spacing: 0) {
          summary(days: days, daily: daily, breakdown: breakdown, totalTokens: totalTokens)
            .padding(.horizontal, 18)
          // Models lead; the engine split is one tap away. Older main sends only engines.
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
          // Today's tasks, and plan capacity when there is any. A single list is titled, not tabbed.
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

  /// The selected tab's split for this range, or the harness slots from an older main process.
  private func breakdown(data: MBScopeData?, daily: [MBDaily], range: Int) -> MBUsageBreakdown {
    if let tabs = data?.breakdowns, let current = tabs[store.usageLens.rawValue]?[String(range)] {
      return current
    }
    return harnessBreakdown(daily, name: harnessName)
  }

  /// Sizes the panel to the whole page; it only scrolls when the screen is shorter.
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

  /// The total tokens, or the hovered day's token total and its split in the selected tab.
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
          // Which devices the total covers is a tooltip here, never a list under the page.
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

  /// One thin bar and token shares: 3 columns in one row, or a two-column grid with more slices.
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

  /// First day on the left, "Today" on the right; hovering the chart names the exact day.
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
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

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
        // A running task's harness dot breathes; one dot carries both facts. With Reduce
        // Motion the dot stays still, so a ring marks it as running instead.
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

/// Capsule segments in harness order. Each segment is its own capsule, so rounding comes from
/// a single shape per segment and tiny shares keep a readable minimum width.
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

// MARK: - Manage page

/// The account's devices, opened from the header chip: this computer and whoever controls it first,
/// the other online devices, then the offline ones folded under their heading.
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

  /// Sizes the panel to the whole page; it only scrolls when the screen is shorter.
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

  /// A section title with its count; `expanded` adds the disclosure chevron after the count.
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

/// One device: its icon, name, and one quiet line saying what it is doing.
struct DeviceRow: View {
  @ObservedObject var store: MenubarStore
  let device: MBDevice
  /// The icon Cindy shows for this device elsewhere; nil draws the kind's symbol.
  let icon: String?
  /// Names of the devices controlling this computer, for this computer's own line.
  let controllers: [String]

  /// The line under the name, and whether it carries the menu-bar dot's orange.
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
          // Hide personal information already names this computer "This computer".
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

/// A device's icon at the app's tile size: a 16pt glyph tinted like the panel's symbols, or the
/// user's picture with 25% corners; without either, the kind's symbol.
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

  /// The user's uploaded picture; nil for anything that is not a PNG data URL.
  static func picture(_ source: String) -> NSImage? {
    guard source.hasPrefix(prefix) else { return nil }
    if let cached = cache[source] { return cached }
    guard let data = Data(base64Encoded: String(source.dropFirst(prefix.count))),
          let image = NSImage(data: data) else { return nil }
    // A handful of devices at most; a new picture for the same device replaces nothing worth keeping.
    if cache.count > 64 { cache.removeAll() }
    cache[source] = image
    return image
  }
}

/// A full-width quiet row that leaves the panel for a page in Cindy.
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

  /// Sizes the panel to the whole page; it only scrolls when the screen is shorter.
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
      // Four labels never fit one segmented row in every language; two columns always do.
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
          // The picker moves under its title when the two labels don't fit beside it.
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

/// Exclusive choice laid out in two columns of equal chips; used where a segmented control
/// would be wider than the panel in some languages.
/// Two columns of mutually exclusive choices. Assistive technologies see one radio group,
/// like the segmented control it replaces, rather than four separate buttons.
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
      // Starts under the title: 6pt inset + 14pt handle + 9pt + 26pt logo + 9pt.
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

/// A slice of a menu bar over a wallpaper, showing exactly what the status item will look like.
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

// MARK: - App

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

  /// Development preview: render a saved view model and open the panel without main.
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
    // --route "<scope>\t<node>\t<node>" opens the tree at that layer; --route-action runs one step
    // ("open:<node>", "back", "scope:<id>") right before the snapshot timer starts, so --delay
    // samples any moment of the transition.
    var routeStart: [String] = []
    if let index = args.firstIndex(of: "--route"), index + 1 < args.count {
      routeStart = args[index + 1].components(separatedBy: "\t")
    }
    var routeAction: String?
    if let index = args.firstIndex(of: "--route-action"), index + 1 < args.count { routeAction = args[index + 1] }
    // --record <dir> writes numbered frames (--frames, 24 by default, one every --frame-gap seconds)
    // from the moment the step runs, to review a transition as a sequence; then quits. Capturing
    // holds the main thread, so a tight gap starves the animation it is recording: keep the gap
    // wide and run again with another --record-lead (seconds before the first frame) to fill in.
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
    // --stage <picture file | page | page-light | page-dark> puts a known backdrop behind the
    // panel and takes the snapshot from the screen (it needs screen recording access), so a
    // material shows as it really renders. Without it the snapshot is drawn offscreen over a flat
    // stand-in, which cannot sample a material: that one, and --record, always draw the popover
    // look. --no-glass keeps the popover look in a staged or pinned preview too, to compare.
    var stage: String?
    if let index = args.firstIndex(of: "--stage"), index + 1 < args.count { stage = args[index + 1] }
    PanelGlass.suppressed = args.contains("--no-glass") || recordDir != nil || (snapshotPath != nil && stage == nil)
    // --hold <seconds> keeps the panel open over the real desktop to try by hand, then quits.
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
        // Glass is drawn dimmer and flatter while its window is not key. A click on the status
        // item makes the panel key; opened from a shell it often is not, so a staged or held
        // preview takes key itself and shows what users see.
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
        // Let the starting layer settle first, so the step is seen from rest.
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

  /// Preview only: frames of whatever is animating, named by the milliseconds since the first.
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
      // Timed from the start, so a slow capture does not push every later frame back.
      let due = started.addingTimeInterval(lead + Double(taken) * gap)
      DispatchQueue.main.asyncAfter(deadline: .now() + max(0.001, due.timeIntervalSinceNow)) { next() }
    }
    if lead > 0 { DispatchQueue.main.asyncAfter(deadline: .now() + lead) { next() } } else { next() }
  }

  /// Renders the panel into a PNG without screen recording access. The frosted material
  /// cannot be sampled this way, so the backdrop is a flat stand-in for it.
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

/// Development preview only: a window with a known picture right behind the panel, and a
/// snapshot taken from the screen, so a material is reviewed as it really renders.
@MainActor
enum PreviewStage {
  private static var window: NSWindow?
  /// Backdrop kept around the panel in the snapshot, so its edge and shadow are judged too.
  private static let margin: CGFloat = 40

  static func show(_ kind: String, behind panel: NSWindow) -> Bool {
    guard let screen = panel.screen ?? NSScreen.main else { return false }
    // Room below for a page the panel grows into after it opens.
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
      // "page" follows the panel's appearance; "page-light" and "page-dark" are the cross cases
      // (a white web page behind a Dark panel, a dark editor behind a Light one).
      stage.contentView = NSHostingView(rootView: StagePage(forced: kind == "page-light" ? .light : kind == "page-dark" ? .dark : nil))
    } else if let image = NSImage(contentsOfFile: kind) {
      // At the left edge the picture is mirrored, so the panel still sits over the corner of
      // the wallpaper it has under the real menu bar item.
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
    // screencapture measures from the top-left corner of the first display.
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

/// The picture laid out as the desktop wallpaper would be, so the panel sits over the same part of it.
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
      // Flip about the view's own middle, and lay the screen out from its other side.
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

/// A page of text and color, the hardest thing a translucent panel is asked to stay readable over.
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

// The Cindy "A" mark from the brand kit (24pt viewBox, 20pt ink, even-odd `>` cut-out).
let cindySilhouettePath = "M 18.163,3.549 C 18.561,3.879 18.876,4.238 19.198,4.64 C 19.268,4.71 19.339,4.78 19.411,4.852 C 19.492,4.934 19.574,5.015 19.658,5.099 C 19.707,5.148 19.756,5.196 19.807,5.246 C 20.975,6.474 21.548,8.384 21.521,10.044 C 21.495,10.615 21.368,11.261 20.977,11.697 C 20.936,11.732 20.894,11.768 20.852,11.805 C 20.852,11.562 20.852,11.32 20.852,11.07 C 20.633,11.931 20.637,12.526 20.946,13.369 C 21.317,14.501 21.213,15.792 20.72,16.867 C 20.364,17.549 20.364,17.549 20.025,17.775 C 20.039,17.703 20.054,17.631 20.068,17.557 C 20.077,17.511 20.077,17.511 20.123,17.275 C 20.141,17.183 20.159,17.09 20.178,16.994 C 20.188,16.919 20.198,16.843 20.209,16.764 C 20.178,16.734 20.148,16.704 20.117,16.673 C 20.107,16.753 20.098,16.833 20.088,16.915 C 19.896,17.855 19.189,18.653 18.463,19.244 C 17.965,19.568 17.495,19.757 16.902,19.796 C 17.054,19.644 17.205,19.492 17.361,19.336 C 17.086,19.336 17.086,19.336 16.81,19.428 C 16.621,19.435 16.431,19.436 16.242,19.434 C 16.142,19.433 16.042,19.432 15.939,19.431 C 15.863,19.43 15.787,19.429 15.708,19.428 C 15.799,19.368 15.89,19.307 15.983,19.244 C 15.898,19.247 15.813,19.249 15.725,19.251 C 15.611,19.253 15.498,19.254 15.381,19.256 C 15.269,19.258 15.157,19.26 15.042,19.262 C 14.677,19.243 14.4,19.174 14.055,19.061 C 14.149,18.786 14.248,18.513 14.347,18.24 C 14.374,18.162 14.401,18.084 14.429,18.003 C 14.638,17.438 14.638,17.438 14.908,17.298 C 15.231,17.321 15.513,17.399 15.823,17.494 C 16.353,17.646 16.809,17.746 17.361,17.683 C 17.713,17.485 17.801,17.281 17.918,16.902 C 18.096,16.333 18.096,16.333 18.372,16.122 C 18.432,16.122 18.493,16.122 18.555,16.122 C 18.55,16.051 18.544,15.981 18.538,15.909 C 18.555,15.662 18.555,15.662 18.693,15.533 C 18.87,15.345 18.853,15.256 18.848,15.002 C 18.875,14.596 19.004,14.442 19.302,14.17 C 19.37,14.114 19.439,14.059 19.509,14.002 C 19.658,13.825 19.658,13.825 19.651,13.601 C 19.559,13.348 19.446,13.159 19.29,12.941 C 18.966,12.484 18.91,12.168 18.897,11.606 C 18.895,11.541 18.894,11.477 18.892,11.41 C 18.886,11.203 18.882,10.996 18.877,10.788 C 18.858,9.96 18.837,9.138 18.739,8.314 C 18.678,8.314 18.618,8.314 18.555,8.314 C 18.538,8.426 18.521,8.538 18.504,8.653 C 18.133,10.262 16.849,11.349 15.68,12.413 C 14.855,13.168 14.222,13.835 14.115,14.994 C 14.099,15.675 14.158,16.228 14.422,16.856 C 14.109,16.759 13.87,16.672 13.595,16.489 C 13.563,16.603 13.531,16.716 13.498,16.833 C 13.279,17.493 12.925,18.134 12.467,18.657 C 12.309,18.877 12.309,18.877 12.315,19.07 C 12.413,19.269 12.522,19.396 12.677,19.554 C 12.985,19.893 13.235,20.25 13.481,20.634 C 13.515,20.688 13.55,20.741 13.585,20.797 C 14.146,21.686 14.146,21.686 14.146,22 C 13.75,21.874 13.374,21.722 12.993,21.558 C 11.378,20.9 9.722,20.714 7.992,20.622 C 8.028,20.575 8.064,20.528 8.101,20.479 C 8.37,20.121 8.637,19.761 8.894,19.394 C 8.947,19.317 9.001,19.241 9.056,19.162 C 9.187,18.969 9.187,18.969 9.278,18.785 C 9.245,18.78 9.245,18.78 9.077,18.756 C 8.797,18.688 8.6,18.576 8.36,18.418 C 8.36,18.478 8.36,18.539 8.36,18.602 C 7.479,18.463 6.695,17.922 6.155,17.224 C 5.981,16.926 5.832,16.623 5.696,16.305 C 5.74,16.453 5.784,16.6 5.828,16.747 C 5.853,16.829 5.877,16.911 5.903,16.996 C 5.954,17.164 6.008,17.332 6.064,17.499 C 5.299,17.281 4.772,16.857 4.318,16.213 C 3.714,15.033 3.82,13.901 4.043,12.631 C 3.577,13.432 3.387,14.102 3.308,15.019 C 2.824,14.591 2.572,13.903 2.481,13.274 C 2.397,11.547 3.913,10.126 4.944,8.882 C 5.479,8.227 5.879,7.592 6.224,6.822 C 6.567,6.064 6.997,5.455 7.533,4.824 C 7.593,4.75 7.652,4.675 7.713,4.599 C 10.235,1.556 15.063,1.158 18.163,3.549 Z"
let cindyMarkPath = cindySilhouettePath + " M 11.024,12.539 L 13.412,14.009 L 13.412,14.56 L 11.024,16.03 L 11.024,15.203 L 12.585,14.284 L 11.024,13.366 L 11.024,12.539 Z"
