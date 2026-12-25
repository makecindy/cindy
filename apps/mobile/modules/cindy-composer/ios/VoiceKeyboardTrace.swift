import Foundation

final class VoiceKeyboardTrace {
  enum Stage: String {
    case beforeTap, afterEndEditing, dismissRequest, dismissComplete
    case afterKeyboardDismiss, inlineDismissRequest, inlineDismissCommit
    case edit, refocusRequested, refocusSkipped, writeOK, writeFailed
    case focusStart, focusEnd, beganEditing, endedEditing, willShow, didShow, willHide, didHide
  }

  static let enabled = ProcessInfo.processInfo.environment["CINDY_VOICE_KEYBOARD_TRACE"] == "1"
  private let enabledForRun: Bool
  private let emit: (String) -> Void
  private var active: Int?
  private var expires = 0.0

  init(enabled: Bool = VoiceKeyboardTrace.enabled, emit: @escaping (String) -> Void = { NSLog("[VoiceKeyboard] %@", $0) }) {
    enabledForRun = enabled
    self.emit = emit
  }

  func reset() { active = nil }

  func record(_ stage: Stage, round: String? = nil, key: Bool, focused: Bool, visible: Bool) {
    guard enabledForRun else { return }
    let now = ProcessInfo.processInfo.systemUptime
    if let round {
      guard round.hasPrefix("ios-tap-"), let id = Int(round.dropFirst("ios-tap-".count)) else { return }
      if stage == .beforeTap {
        active = id
        expires = now + 600
      }
      guard active == id else { return }
    }
    guard let active, now < expires else { return }
    if stage == .dismissRequest || stage == .inlineDismissRequest { expires = now + 60 }
    emit("ms=\(Int(now * 1000)) round=\(active) \(stage.rawValue) key=\(key) focused=\(focused) visible=\(visible)")
    if stage == .writeFailed || stage == .refocusSkipped || stage == .focusEnd {
      expires = now + 5
    }
  }
}
