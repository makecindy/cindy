import Foundation

enum VoiceKeyboardIPC {
  static let directoryName = "voice-keyboard"
  static let commandsDirectoryName = "commands"
  static let commandFileName = "command.json"
  static let stateFileName = "state.json"
  static let commandNotification = "com.xd.cindy.voice-keyboard.command"
  static let stateNotification = "com.xd.cindy.voice-keyboard.state"
  static let translateLockKey = "cindyVoiceKeyboard.translateLock"
  static let targetLanguageKey = "cindyVoiceKeyboard.targetLanguage"
}

enum VoiceKeyboardTargetLanguage: String, Codable, CaseIterable, Equatable, Sendable {
  case auto
  case en
  case zh
  case ja
  case ko

  var shortLabel: String {
    switch self {
    case .auto: return VoiceKeyboardL10n.string("lang.auto")
    case .en: return VoiceKeyboardL10n.string("lang.en")
    case .zh: return VoiceKeyboardL10n.string("lang.zh")
    case .ja: return VoiceKeyboardL10n.string("lang.ja")
    case .ko: return VoiceKeyboardL10n.string("lang.ko")
    }
  }

  var next: VoiceKeyboardTargetLanguage {
    let all = Self.allCases
    guard let index = all.firstIndex(of: self) else { return .auto }
    return all[(index + 1) % all.count]
  }
}

enum VoiceKeyboardDeliveryMode: String, Codable, Equatable, Sendable {
  case refine
  case translate
}

enum VoiceKeyboardAction: String, Codable, Equatable, Sendable {
  case start
  case stop
  case cancel
  case translateText = "translate_text"
  case ping
}

enum VoiceKeyboardPhase: String, Codable, Equatable, Sendable {
  case idle
  case listening
  case refining
  case translating
  case committed
  case error
}

struct VoiceKeyboardCommand: Codable, Equatable, Sendable {
  let id: String
  let action: VoiceKeyboardAction
  let deliveryMode: VoiceKeyboardDeliveryMode
  let targetLanguage: VoiceKeyboardTargetLanguage
  let contextBefore: String?
  let textToTranslate: String?
  let sentAtMs: Double
}

struct VoiceKeyboardState: Codable, Equatable, Sendable {
  let version: Int
  let armedUntilMs: Double
  let phase: VoiceKeyboardPhase
  let commandId: String
  let settled: String
  let pending: String
  let finalText: String
  let finalMode: VoiceKeyboardDeliveryMode?
  let targetLanguage: VoiceKeyboardTargetLanguage?
  let level: Float
  let errorMessage: String?
  let updatedAtMs: Double

  static let empty = VoiceKeyboardState(
    version: 1,
    armedUntilMs: 0,
    phase: .idle,
    commandId: "",
    settled: "",
    pending: "",
    finalText: "",
    finalMode: nil,
    targetLanguage: nil,
    level: 0,
    errorMessage: nil,
    updatedAtMs: 0
  )

  func isArmed(nowMs: Double = Date().timeIntervalSince1970 * 1000) -> Bool {
    armedUntilMs > nowMs + 1500
  }
}

enum VoiceKeyboardZone: Equatable, Sendable {
  case primary
  case cancel
  case secondary

  static func at(_ point: CGPoint, cancel: CGRect, secondary: CGRect, slack: CGFloat = 18) -> VoiceKeyboardZone {
    if !cancel.isNull, cancel.insetBy(dx: -slack, dy: -slack).contains(point) { return .cancel }
    if !secondary.isNull, secondary.insetBy(dx: -slack, dy: -slack).contains(point) { return .secondary }
    return .primary
  }
}

enum VoiceKeyboardL10n {
  static func string(_ key: String) -> String {
    Bundle.main.localizedString(forKey: key, value: fallback(key), table: "Localizable")
  }

  static func format(_ key: String, _ count: Int) -> String {
    string(key).replacingOccurrences(of: "{count}", with: String(count))
  }

  private static func fallback(_ key: String) -> String {
    switch key {
    case "lang.auto": return "ZH↔EN"
    case "lang.en": return "→EN"
    case "lang.zh": return "→ZH"
    case "lang.ja": return "→JA"
    case "lang.ko": return "→KO"
    case "idle.holdOrTap": return "Hold to speak · Tap hands-free"
    case "idle.armChannel": return "Tap to activate Cindy voice"
    case "idle.openAccess": return "Enable Full Access in Settings"
    case "idle.translateInput": return "Translate text"
    case "idle.undo": return "Undo"
    case "idle.ready": return "Voice ready"
    case "idle.translateLockOn": return "Translate"
    case "idle.translateLockOff": return "Translate"
    case "zone.cancel": return "Cancel"
    case "zone.translate": return "Translate"
    case "zone.original": return "Original"
    case "zone.insert": return "Insert"
    case "hint.releaseInsert": return "Release to insert"
    case "hint.releaseTranslate": return "Release to translate & polish"
    case "hint.releaseOriginal": return "Release to keep original"
    case "hint.releaseCancel": return "Release to cancel"
    case "hint.tapInsert": return "Tap Insert when done"
    case "hint.tapTranslate": return "Tap Translate when done"
    case "hint.secondsLeft": return "{count}s left"
    case "status.refining": return "Polishing…"
    case "status.translating": return "Translating & polishing…"
    case "status.listening": return "Listening…"
    case "status.noText": return "No text to translate"
    case "key.return": return "Return"
    default: return key
    }
  }
}
