import Foundation
import ApplicationServices
import AppKit
import IOKit.graphics
import Security
import Darwin
import Vision
import LocalAuthentication
import LocalAuthenticationEmbeddedUI

#if !DESKTOP_INPUT_TEST
// This guard precedes every entrypoint, including selection and permission UI.
// The owner prompt ships as its own bundle (`Contents/CindyOwnerPrompt.app`) and keeps a
// sealed, byte-identical copy of its executable at
// `Resources/tools/remote-desktop/cindy-owner-prompt`, so it authenticates against that
// resource instead of the input helper's (2026-11-24: signing the two separately changes
// the bytes, and the sealed-resource check is byte-exact).
let ownerPromptEntry =
  CommandLine.arguments.count == 3 && CommandLine.arguments[1] == "--owner-prompt-app"
let inputCaller =
  DesktopInputCaller.authenticate()
  ?? (ownerPromptEntry ? DesktopInputCaller.authenticate(resourceName: "cindy-owner-prompt") : nil)
guard let inputCaller else { exit(77) }
#endif

// Both one-shot and persistent queries recheck the OS session on every read.
func clipboardCounter(portable: Bool) -> String {
  let session = CGSessionCopyCurrentDictionary() as? [String: Any]
  guard let session = session, !(session["CGSSessionScreenIsLocked"] as? Bool ?? false) else { return "unavailable" }
  if portable && (NSPasteboard.general.pasteboardItems?.count ?? 0) > 1 { return "unsupported" }
  return String(NSPasteboard.general.changeCount)
}
#if !DESKTOP_INPUT_TEST
if CommandLine.arguments == [CommandLine.arguments[0], "--clipboard-counter"] {
  // Bounded input and idle exit also release the process if Main disappears.
  var bytes: [UInt8] = []
  while true {
    var descriptor = pollfd(fd: STDIN_FILENO, events: Int16(POLLIN), revents: 0)
    guard poll(&descriptor, 1, 5000) > 0 else { exit(0) }
    var byte: UInt8 = 0
    guard read(STDIN_FILENO, &byte, 1) == 1 else { exit(0) }
    if byte != 10 {
      bytes.append(byte)
      if bytes.count > 32 { exit(2) }
      continue
    }
    autoreleasepool {
      guard inputCaller.code() != nil else { exit(77) }
      let parts = String(bytes: bytes, encoding: .utf8)?.split(separator: " ") ?? []
      guard parts.count == 2, parts[0].count <= 16, UInt64(parts[0]) != nil,
        parts[1] == "0" || parts[1] == "1" else { exit(2) }
      print("\(parts[0]) \(clipboardCounter(portable: parts[1] == "1"))"); fflush(stdout)
    }
    bytes.removeAll(keepingCapacity: true)
  }
}
#endif
// Expose only the clipboard change counter, never clipboard content on stdout.
if CommandLine.arguments.count == 2 && ["--clipboard-version", "--clipboard-content-version"].contains(CommandLine.arguments[1]) {
  let value = clipboardCounter(portable: CommandLine.arguments[1] == "--clipboard-content-version")
  if value == "unavailable" { exit(2) }
  if value == "unsupported" { exit(3) }
  print(value); exit(0)
}

// Read the actual accessibility selection instead of attributing arbitrary
// background pasteboard changes to a copy shortcut.
if CommandLine.arguments.count == 2 && ["--clipboard-selection", "--clipboard-content-selection"].contains(CommandLine.arguments[1]) {
  let session = CGSessionCopyCurrentDictionary() as? [String: Any]
  guard let session = session, !(session["CGSSessionScreenIsLocked"] as? Bool ?? false),
    AXIsProcessTrusted(), let app = NSWorkspace.shared.frontmostApplication else { exit(2) }
  let root = AXUIElementCreateApplication(app.processIdentifier)
  var focused: CFTypeRef?
  guard AXUIElementCopyAttributeValue(root, kAXFocusedUIElementAttribute as CFString, &focused) == .success,
    let focused = focused, CFGetTypeID(focused) == AXUIElementGetTypeID() else { exit(2) }
  let element = focused as! AXUIElement
  var subrole: CFTypeRef?
  _ = AXUIElementCopyAttributeValue(element, kAXSubroleAttribute as CFString, &subrole)
  guard subrole as? String != "AXSecureTextField" else { exit(2) }
  var raw: CFTypeRef?
  let selectionResult = AXUIElementCopyAttributeValue(element, kAXSelectedTextAttribute as CFString, &raw)
  var role: CFTypeRef?
  _ = AXUIElementCopyAttributeValue(element, kAXRoleAttribute as CFString, &role)
  let nonText = CommandLine.arguments[1] == "--clipboard-content-selection"
    && selectionResult == .attributeUnsupported
    && ["AXImage", "AXButton", "AXGroup", "AXScrollArea", "AXList", "AXTable", "AXOutline", "AXRow", "AXCell"].contains(role as? String ?? "")
  // A confirmed empty selection is different from a failed accessibility read.
  guard selectionResult == .success || selectionResult == .noValue || nonText else { exit(2) }
  let selectionText: String? = (selectionResult == .noValue || nonText) ? "" : raw as? String
  guard let text = selectionText, text.utf16.count <= 16384,
    NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier,
    let data = try? JSONSerialization.data(withJSONObject: ["text": text]),
    let json = String(data: data, encoding: .utf8) else { exit(2) }
  var current: CFTypeRef?
  guard let latest = CGSessionCopyCurrentDictionary() as? [String: Any],
    !(latest["CGSSessionScreenIsLocked"] as? Bool ?? false),
    AXUIElementCopyAttributeValue(root, kAXFocusedUIElementAttribute as CFString, &current) == .success,
    let current = current, CFEqual(current, element) else { exit(2) }
  print(json); exit(0)
}

// Display configuration is a separate one-shot command; it does not acquire
// input ownership or require Accessibility permission. Only enumerated modes
// can be applied, and changes last for the login session (not permanently).
if CommandLine.arguments.count >= 3 && ["--display-modes", "--display-mode"].contains(CommandLine.arguments[1]) {
  guard let display = UInt32(CommandLine.arguments[2]), CGDisplayIsOnline(display) != 0,
    let modes = CGDisplayCopyAllDisplayModes(display, [kCGDisplayShowDuplicateLowResolutionModes: true] as CFDictionary) as? [CGDisplayMode],
    let current = CGDisplayCopyDisplayMode(display) else { exit(2) }
  if CommandLine.arguments[1] == "--display-modes" {
    var preferred: [String: CGDisplayMode] = [:]
    for mode in modes where mode.isUsableForDesktopGUI() {
      let key = "\(mode.width)x\(mode.height)"
      if let prior = preferred[key], prior.ioDisplayModeID == current.ioDisplayModeID ||
        (mode.ioDisplayModeID != current.ioDisplayModeID && prior.pixelWidth >= mode.pixelWidth && prior.refreshRate >= mode.refreshRate) { continue }
      preferred[key] = mode
    }
    let result = preferred.values.sorted { $0.width == $1.width ? $0.height < $1.height : $0.width < $1.width }.map {
      ["id": String($0.ioDisplayModeID), "width": $0.width, "height": $0.height,
       "current": $0.ioDisplayModeID == current.ioDisplayModeID,
       "native": ($0.ioFlags & UInt32(kDisplayModeNativeFlag)) != 0] as [String: Any]
    }
    guard let data = try? JSONSerialization.data(withJSONObject: result), let json = String(data: data, encoding: .utf8) else { exit(2) }
    print(json); exit(0)
  }
  guard CommandLine.arguments.count == 4, let modeID = UInt32(CommandLine.arguments[3]),
    let mode = modes.first(where: { $0.ioDisplayModeID == modeID && $0.isUsableForDesktopGUI() }) else { exit(2) }
  var config: CGDisplayConfigRef?
  guard CGBeginDisplayConfiguration(&config) == .success, let config = config else { exit(3) }
  guard CGConfigureDisplayWithDisplayMode(config, display, mode, nil) == .success else {
    CGCancelDisplayConfiguration(config); exit(3)
  }
  guard CGCompleteDisplayConfiguration(config, .forSession) == .success else { exit(3) }
  print("ready"); exit(0)
}

// A private event source keeps remote modifiers separate from physical keyboard state.
let source = CGEventSource(stateID: .privateState)
// Never post events from this source: posted F11/arrow flags accumulate in
// a source's state table and must not become defaults for the next letter.
let keyMetadataSource = CGEventSource(stateID: .privateState)
var keys = Set<CGKeyCode>()
var buttons = Set<Int>()
var location = CGPoint.zero
var lastSeen = Date()
var lastClickAt = Date.distantPast
var lastClickLocation = CGPoint.zero
var lastClickButton = -1
var clickCount: Int64 = 0
let lock = NSLock()
let keyCodes: [String: CGKeyCode] = [
  "KeyA":0,"KeyS":1,"KeyD":2,"KeyF":3,"KeyH":4,"KeyG":5,"KeyZ":6,"KeyX":7,"KeyC":8,"KeyV":9,
  "KeyB":11,"KeyQ":12,"KeyW":13,"KeyE":14,"KeyR":15,"KeyY":16,"KeyT":17,
  "Digit1":18,"Digit2":19,"Digit3":20,"Digit4":21,"Digit6":22,"Digit5":23,"Equal":24,"Digit9":25,"Digit7":26,"Minus":27,"Digit8":28,"Digit0":29,
  "BracketRight":30,"KeyO":31,"KeyU":32,"BracketLeft":33,"KeyI":34,"KeyP":35,"Enter":36,"KeyL":37,"KeyJ":38,"Quote":39,"KeyK":40,"Semicolon":41,"Backslash":42,"Comma":43,"Slash":44,"KeyN":45,"KeyM":46,"Period":47,
  "Tab":48,"Space":49,"Backquote":50,"Backspace":51,"Escape":53,"MetaLeft":55,"ShiftLeft":56,"AltLeft":58,"ControlLeft":59,
  "F1":122,"F2":120,"F3":99,"F4":118,"F5":96,"F6":97,"F7":98,"F8":100,"F9":101,"F10":109,"F11":103,"F12":111,
  "Insert":114,"Home":115,"PageUp":116,"Delete":117,"End":119,"PageDown":121,"ArrowLeft":123,"ArrowRight":124,"ArrowDown":125,"ArrowUp":126,
]
func flags() -> CGEventFlags {
  var result: CGEventFlags = []
  for (key, flag) in [(55, CGEventFlags.maskCommand), (56,.maskShift), (58,.maskAlternate), (59,.maskControl)] {
    if keys.contains(CGKeyCode(key)) { result.insert(flag) }
  }
  return result
}
func configureKeyFlags(_ event: CGEvent, _ code: CGKeyCode, _ down: Bool) {
  // Quartz adds intrinsic flags for function keys, arrows and modifier sides.
  // Replace only our managed modifiers; dropping the intrinsic flags prevents
  // system shortcuts such as F11 and Control-Up from matching.
  let metadata = CGEvent(keyboardEventSource: keyMetadataSource, virtualKey: code, keyDown: down)
  var nativeFlags = metadata?.flags ?? []
  nativeFlags.subtract([.maskCommand, .maskShift, .maskAlternate, .maskControl, .maskAlphaShift])
  event.flags = nativeFlags.union(flags())
}
func makeKeyEvent(_ code: CGKeyCode, _ down: Bool) -> CGEvent? {
  let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down)
  if let event = event { configureKeyFlags(event, code, down) }
  return event
}
/// macOS 27.3 with control limited to chosen apps: system-wide (HID) input is
/// dropped, even for a chosen app. Measured on 27.3 beta 2 (26C5047e): keys and
/// text posted to a chosen app's process arrive; wheel events there are dropped;
/// clicks posted there reach the app but no control (a button stays unpressed,
/// with or without the window fields), and could land elsewhere in a large
/// window. So only keys go to the process, and pointer input is not sent; button
/// presses and focus use accessibility. Set only for a chosen target app; nil
/// keeps the system-wide path used on whole-Mac control and earlier macOS.
var inputTargetPid: pid_t?
let pointerEventTypes: Set<CGEventType> = [.leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp,
  .otherMouseDown, .otherMouseUp, .mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged, .scrollWheel]
func deliver(_ event: CGEvent?) {
  guard let event = event else { return }
  guard let pid = inputTargetPid else { event.post(tap: .cghidEventTap); return }
  if !pointerEventTypes.contains(event.type) { event.postToPid(pid) }
}
/// Whether the target app takes keys now, asked of the app itself: with chosen
/// apps only, the system-wide focused-app query fails (-25204 on 27.3 beta 2).
func targetIsFrontmost(_ pid: pid_t) -> Bool {
  let app = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(app, 0.3)
  return handoffBool(app, kAXFrontmostAttribute) == true
}
func key(_ code: CGKeyCode, _ down: Bool) {
  if down { keys.insert(code) } else { keys.remove(code) }
  deliver(makeKeyEvent(code, down))
  // Give WindowServer time to observe modifier transitions before the next key.
  usleep(8000)
}
func mouse(_ button: Int, _ down: Bool) {
  let b: CGMouseButton = button == 2 ? .right : button == 1 ? .center : .left
  let type: CGEventType = button == 2 ? (down ? .rightMouseDown : .rightMouseUp) : button == 1 ? (down ? .otherMouseDown : .otherMouseUp) : (down ? .leftMouseDown : .leftMouseUp)
  if down { buttons.insert(button) } else { buttons.remove(button) }
  if down {
    let nearby = hypot(location.x-lastClickLocation.x, location.y-lastClickLocation.y) < 5
    clickCount = button == lastClickButton && nearby && Date().timeIntervalSince(lastClickAt) < 0.5 ? min(3, clickCount + 1) : 1
    lastClickAt = Date(); lastClickLocation = location; lastClickButton = button
  }
  let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: location, mouseButton: b)
  event?.setIntegerValueField(.mouseEventClickState, value: clickCount)
  event?.flags = flags()
  deliver(event)
}
func releaseAll() {
  for b in Array(buttons) { mouse(b, false) }
  for k in Array(keys) { key(k, false) }
}
// ── 代输入 live view: input reaches only one window of one app ──
// Started with `--window <CGWindowID> <pid>`. Pointer positions arrive as 0–1
// fractions of that window and follow it if it moves; a press or hover must land
// where the window is on top, a drag stays inside it, and releases always land.
// Keys and text go only while the app is focused, never to system shortcuts.
struct HandoffConfine { let window: CGWindowID; let pid: Int32 }
var confine: HandoffConfine?
func confineFrame(_ c: HandoffConfine) -> CGRect? {
  guard let infos = CGWindowListCopyWindowInfo([.optionIncludingWindow], c.window) as? [[String: Any]],
    let info = infos.first, (info[kCGWindowOwnerPID as String] as? Int32) == c.pid,
    info[kCGWindowIsOnscreen as String] as? Bool ?? false,
    let raw = info[kCGWindowBounds as String] as? NSDictionary,
    let bounds = CGRect(dictionaryRepresentation: raw), bounds.width >= 1, bounds.height >= 1 else { return nil }
  return bounds
}
/** The app taking keyboard input right now, read live (a CLI tool's NSWorkspace can lag). */
func confineFocusedPid() -> Int32? {
  let system = AXUIElementCreateSystemWide()
  AXUIElementSetMessagingTimeout(system, 0.3)
  guard let app = handoffElement(handoffAttr(system, kAXFocusedApplicationAttribute)) else {
    return inputTargetPid.flatMap { targetIsFrontmost($0) ? $0 : nil }
  }
  var pid: Int32 = 0
  return AXUIElementGetPid(app, &pid) == .success ? pid : nil
}
/**
 * Keys go to the focused window of the focused app. Only the confined window
 * itself may take them: another window of the same app (another browser
 * window) is refused, whatever the live view shows.
 */
func confineFocusedWindow(_ c: HandoffConfine) -> Bool {
  guard confineFocusedPid() == c.pid, let bounds = confineFrame(c) else { return false }
  let app = AXUIElementCreateApplication(c.pid)
  AXUIElementSetMessagingTimeout(app, 0.3)
  guard let window = handoffElement(handoffAttr(app, kAXFocusedWindowAttribute)), let frame = handoffFrame(window) else { return false }
  return handoffSameFrame(frame, [Double(bounds.minX), Double(bounds.minY), Double(bounds.width), Double(bounds.height)])
}
let confineSystemKeys: Set<String> = ["Tab", "Space", "Backquote", "Escape", "ArrowLeft", "ArrowRight", "ArrowDown", "ArrowUp"]
func confined(_ event: [String: Any], _ c: HandoffConfine) -> [String: Any]? {
  switch event["kind"] as? String {
  case "move", "button":
    let up = event["kind"] as? String == "button" && event["down"] as? Bool == false
    guard let frame = confineFrame(c) else {
      // The window is gone: only let go of what is held, where it is.
      return up ? event.merging(["x": Double(location.x), "y": Double(location.y)]) { $1 } : nil
    }
    guard let x = event["x"] as? Double, let y = event["y"] as? Double, x.isFinite, y.isFinite else { return nil }
    let point = CGPoint(x: frame.minX + min(max(x, 0), 1) * (frame.width - 1),
                        y: frame.minY + min(max(y, 0), 1) * (frame.height - 1))
    let result = event.merging(["x": Double(point.x), "y": Double(point.y)]) { $1 }
    if up || !buttons.isEmpty { return result }
    return handoffOwnsPoint(c.pid, point) ? result : nil
  case "key":
    guard let code = event["code"] as? String, let native = keyCodes[code], let down = event["down"] as? Bool else { return nil }
    if !down { return keys.contains(native) ? event : nil }
    if code.hasPrefix("F"), code.count <= 3, Int(code.dropFirst()) != nil { return nil }
    let command = keys.contains(55), control = keys.contains(59)
    if (command || control) && confineSystemKeys.contains(code) || command && control { return nil }
    return confineFocusedWindow(c) ? event : nil
  case "text":
    return confineFocusedWindow(c) ? event : nil
  case "scroll":
    guard let frame = confineFrame(c), frame.contains(location), handoffOwnsPoint(c.pid, location) else { return nil }
    return event
  default:
    return nil
  }
}
func apply(_ event: [String: Any]) {
  if let c = confine, event["kind"] as? String != "release" {
    guard let allowed = confined(event, c) else { return }
    applyEvent(allowed)
  } else {
    applyEvent(event)
  }
}
func applyEvent(_ event: [String: Any]) {
  guard let kind = event["kind"] as? String else { return }
  if kind == "release" { releaseAll(); return }
  if kind == "move" || kind == "button" {
    guard let x = event["x"] as? Double, let y = event["y"] as? Double, x.isFinite, y.isFinite else { return }
    location = CGPoint(x:x,y:y)
    if kind == "button", let button = event["button"] as? Int, let down = event["down"] as? Bool { mouse(button, down) }
    else {
      let b = buttons.contains(0) ? 0 : buttons.contains(2) ? 2 : buttons.contains(1) ? 1 : -1
      let type: CGEventType = b == 0 ? .leftMouseDragged : b == 2 ? .rightMouseDragged : b == 1 ? .otherMouseDragged : .mouseMoved
      let e = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: location, mouseButton: b == 2 ? .right : b == 1 ? .center : .left)
      e?.flags = flags(); deliver(e)
    }
  } else if kind == "key", let code = event["code"] as? String, let native = keyCodes[code], let down = event["down"] as? Bool {
    key(native, down)
  } else if kind == "scroll", let dy = event["dy"] as? Double, let dx = event["dx"] as? Double {
    deliver(CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2, wheel1: -Int32(dy), wheel2: -Int32(dx), wheel3: 0))
  } else if kind == "text", let text = event["text"] as? String {
    // Character boundaries prevent splitting a UTF-16 surrogate pair.
    for character in text.prefix(4096) {
      var units = Array(String(character).utf16)
      for down in [true, false] {
        let e = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: down)
        e?.keyboardSetUnicodeString(stringLength: units.count, unicodeString: &units)
        deliver(e)
      }
    }
  }
}

// Armed -> draining -> confirming. Draining lets the input helper release its
// pressed keys/buttons before Main opens a dialog; confirming rejects injection.
// Held initiating keys/buttons are consumed through release (including repeats).
/// Physical pointer movement under the privacy screen brings its notice back to full
/// brightness (docs/product-rules/privacy-screen.md). Reported as the fixed word
/// `pointer`, at most once per interval; it never locks and never carries positions.
struct PointerNotice {
  static let interval = 2.0
  private var lastAt = -Double.infinity
  static func isMove(_ type: CGEventType) -> Bool {
    [.mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged].contains(type)
  }
  mutating func due(_ now: Double) -> Bool {
    if now - lastAt < Self.interval { return false }
    lastAt = now
    return true
  }
}

/// Raw CGEventType values (matching NSEvent.EventType) for trackpad multi-touch
/// gestures and hardware special/media keys that can invoke Mission Control,
/// App Exposé, Spaces, Launchpad, or Show Desktop while a privacy screen is up.
enum PrivacyExtraEvent {
  static let systemDefined: UInt32 = 14
  static let rotate: UInt32 = 18
  static let beginGesture: UInt32 = 19
  static let endGesture: UInt32 = 20
  static let gesture: UInt32 = 29
  static let magnify: UInt32 = 30
  static let swipe: UInt32 = 31
  static let smartMagnify: UInt32 = 32
  static let quickLook: UInt32 = 33
  static let pressure: UInt32 = 34
  /// CoreGraphics field carrying the HID gesture kind on raw gesture (29) events.
  static let gestureTypeField = CGEventField(rawValue: 110)!
  /// NX_SUBTYPE_AUX_CONTROL_BUTTONS (F3 Mission Control, F4 Launchpad, media keys).
  static let auxControlSubtype: Int16 = 8
  static let auxKeyDownState: Int = 0x0A

  static let gestureRawValues: Set<UInt32> = [
    rotate, beginGesture, endGesture, gesture, magnify, swipe, smartMagnify, quickLook, pressure,
  ]
  static let allRawValues: [UInt32] = [
    systemDefined, rotate, beginGesture, endGesture, gesture, magnify, swipe, smartMagnify, quickLook, pressure,
  ]

  static func isGesture(_ rawType: UInt32) -> Bool {
    gestureRawValues.contains(rawType)
  }

  /// Classifies a physical gesture or system-defined event into `(swallow, trigger)`.
  /// Raw gesture (29) is always swallowed so fluid Dock gestures (Mission Control,
  /// App Exposé, Spaces, Show Desktop, Launchpad) cannot bypass the cover; it
  /// triggers presence for active gesture kinds (excluding raw touch 0, generic
  /// begin/end 1/2, and 2-finger scroll phase 6 which `.scrollWheel` gates).
  /// Non-key `systemDefined` events (power/lid/display) pass through untouched.
  static func classify(
    rawType: UInt32,
    gestureType: Int64 = 0,
    systemSubtype: Int16 = 0,
    systemData1: Int = 0
  ) -> (swallow: Bool, trigger: Bool) {
    if rawType == systemDefined {
      guard systemSubtype == auxControlSubtype else { return (false, false) }
      let keyState = (systemData1 & 0xFF00) >> 8
      return (true, keyState == auxKeyDownState)
    }
    switch rawType {
    case beginGesture, endGesture:
      return (true, false)
    case rotate, magnify, swipe, smartMagnify, quickLook, pressure:
      return (true, true)
    case gesture:
      let active = gestureType != 0 && gestureType != 1 && gestureType != 2 && gestureType != 6
      return (true, active)
    default:
      return (false, false)
    }
  }
}

func privacyEventMask() -> CGEventMask {
  let standard: [CGEventType] = [.keyDown, .keyUp, .flagsChanged, .leftMouseDown, .leftMouseUp,
    .rightMouseDown, .rightMouseUp, .otherMouseDown, .otherMouseUp, .mouseMoved,
    .leftMouseDragged, .rightMouseDragged, .otherMouseDragged, .scrollWheel]
  var mask = standard.reduce(CGEventMask(0)) { $0 | (CGEventMask(1) << $1.rawValue) }
  for raw in PrivacyExtraEvent.allRawValues {
    mask |= (CGEventMask(1) << UInt64(raw))
  }
  return mask
}

func isPhysicalPrivacyEvent(_ type: CGEventType, _ event: CGEvent) -> Bool {
  if event.getIntegerValueField(.eventSourceUnixProcessID) != 0 { return false }
  let raw = type.rawValue
  if PrivacyExtraEvent.isGesture(raw) || raw == PrivacyExtraEvent.systemDefined { return true }
  return event.getIntegerValueField(.eventSourceStateID) == Int64(CGEventSourceStateID.hidSystemState.rawValue)
}

struct PrivacyInputGate {
  var phase = 0
  var swallowed = Set<Int64>()
  var pointer = PointerNotice()
  /// The tap itself, so its callback can turn it back on after macOS disables it.
  var tap: CFMachPort?
  mutating func consume(
    physical: Bool,
    press: Int64?,
    down: Bool,
    trigger: Bool,
    scroll: Bool = false,
    swallowPassive: Bool = false
  ) -> (Bool, Bool) {
    if !physical { return (phase == 2, false) }
    if scroll {
      let notify = phase == 0
      if notify { phase = 1 }
      return (true, notify)
    }
    if let press = press, swallowed.contains(press) {
      if !down { swallowed.remove(press) }
      return (true, false)
    }
    if phase == 0 && trigger {
      phase = 1
      if let press = press, down { swallowed.insert(press) }
      return (true, true)
    }
    if phase == 1 {
      if let press = press, down { swallowed.insert(press) }
      return (true, false)
    }
    if swallowPassive && phase != 2 {
      return (true, false)
    }
    return (false, false)
  }
}

/// Away guard: which physical input at a covered Mac means "someone is here". Only a
/// deliberate press counts. Releases, pointer drift, Caps Lock and a stray scroll tick
/// are swallowed without locking: idle mice, wireless receivers and some keypads emit
/// these on their own (2026-11-06 previews locked within 0.1 s of covering).
struct AwayInputGate {
  static let scrollPoints = 30.0
  private var scrollSum = 0.0
  private var scrollStart = -Double.infinity
  mutating func isPresence(_ type: CGEventType, flags: CGEventFlags, scroll: Double, now: Double) -> Bool {
    switch type {
    case .keyDown, .leftMouseDown, .rightMouseDown, .otherMouseDown:
      return true
    case .flagsChanged:
      // A modifier going down; releases and Caps Lock carry none of these.
      return !flags.intersection([.maskCommand, .maskShift, .maskControl, .maskAlternate]).isEmpty
    case .scrollWheel:
      if now - scrollStart > 1 { scrollStart = now; scrollSum = 0 }
      scrollSum += abs(scroll)
      return scrollSum >= Self.scrollPoints
    default:
      return false
    }
  }
}

// MARK: - Input handoff (代输入)
// One JSON request on stdin, one JSON reply on stdout. Owner values arrive only
// on stdin and are never printed. Text fields only report whether they contain
// text; secure fields never report a value or length.

let handoffMaxWalked = 6000
let handoffMaxEmitted = 1500
let handoffMaxDepth = 64
let handoffInteresting: Set<String> = [
  "AXButton", "AXLink", "AXTextField", "AXTextArea", "AXComboBox", "AXPopUpButton",
  "AXCheckBox", "AXRadioButton", "AXRadioGroup", "AXMenuButton", "AXStaticText",
  "AXHeading", "AXWebArea", "AXDateTimeArea", "AXDisclosureTriangle", "AXTabGroup", "AXSearchField",
  "AXMenuItem", "AXSheet",
]

func handoffAttr(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
  var value: CFTypeRef?
  return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}
func handoffString(_ element: AXUIElement, _ name: String, limit: Int = 300) -> String? {
  guard let raw = handoffAttr(element, name) else { return nil }
  var text: String?
  if let value = raw as? String { text = value }
  else if let value = raw as? NSAttributedString { text = value.string }
  else if CFGetTypeID(raw) == CFURLGetTypeID() { text = (raw as! URL).absoluteString }
  guard let result = text?.trimmingCharacters(in: .whitespacesAndNewlines), !result.isEmpty else { return nil }
  return String(result.prefix(limit))
}
func handoffBool(_ element: AXUIElement, _ name: String) -> Bool? {
  guard let raw = handoffAttr(element, name) else { return nil }
  if let value = raw as? Bool { return value }
  if let value = raw as? NSNumber { return value.boolValue }
  return nil
}
func handoffFrame(_ element: AXUIElement) -> [Double]? {
  var point = CGPoint.zero, size = CGSize.zero
  guard let p = handoffAttr(element, kAXPositionAttribute), let s = handoffAttr(element, kAXSizeAttribute),
    CFGetTypeID(p) == AXValueGetTypeID(), CFGetTypeID(s) == AXValueGetTypeID(),
    AXValueGetValue(p as! AXValue, .cgPoint, &point), AXValueGetValue(s as! AXValue, .cgSize, &size) else { return nil }
  return [Double(point.x), Double(point.y), Double(size.width), Double(size.height)]
}
func handoffChildren(_ element: AXUIElement) -> [AXUIElement] {
  guard let raw = handoffAttr(element, kAXChildrenAttribute), let children = raw as? [AXUIElement] else { return [] }
  return children
}
func handoffElement(_ raw: CFTypeRef?) -> AXUIElement? {
  guard let raw = raw, CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
  return (raw as! AXUIElement)
}
func handoffIsSecure(_ element: AXUIElement) -> Bool {
  handoffString(element, kAXSubroleAttribute) == "AXSecureTextField"
}
/** Identity checked before acting: structure and labels only, never values. */
func handoffFingerprint(_ element: AXUIElement) -> String {
  let titleElement = handoffElement(handoffAttr(element, kAXTitleUIElementAttribute))
  return [
    handoffString(element, kAXRoleAttribute) ?? "",
    handoffString(element, kAXSubroleAttribute) ?? "",
    handoffString(element, kAXTitleAttribute) ?? "",
    handoffString(element, kAXDescriptionAttribute) ?? "",
    handoffString(element, kAXPlaceholderValueAttribute) ?? "",
    titleElement.flatMap { handoffString($0, kAXValueAttribute) ?? handoffString($0, kAXTitleAttribute) } ?? "",
  ].joined(separator: "|")
}
func handoffPrepare(_ app: AXUIElement) {
  AXUIElementSetMessagingTimeout(app, 0.5)
  // Electron only builds its web accessibility tree for assistive clients. Browsers do not know this one: see handoffExposePage.
  AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)
}
/** Asks a browser to build its page for accessibility, or to stop. Costs the browser, so it is not left on: the caller takes it back. */
func handoffExposePage(_ request: [String: Any]) -> [String: Any] {
  guard let pid = handoffPid(request), NSRunningApplication(processIdentifier: pid) != nil else { return ["error": "target_gone"] }
  let app = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(app, 0.5)
  let on = request["on"] as? Bool ?? false
  let attribute = "AXEnhancedUserInterface"
  // Already as asked (another assistive tool, say): not this request's to change, or to take back later.
  if (handoffBool(app, attribute) ?? false) == on { return ["changed": false] }
  AXUIElementSetAttributeValue(app, attribute as CFString, on ? kCFBooleanTrue : kCFBooleanFalse)
  // Chrome takes the value yet answers with an error code: only reading it back tells.
  return ["changed": (handoffBool(app, attribute) ?? false) == on]
}
func handoffWindows(_ app: AXUIElement) -> (windows: [AXUIElement], error: AXError) {
  var raw: CFTypeRef?
  let error = AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &raw)
  return (error == .success ? (raw as? [AXUIElement] ?? []) : [], error)
}
func handoffResolveWindow(_ app: AXUIElement, _ request: [String: Any]) -> (AXUIElement, Int)? {
  let windows = handoffWindows(app).windows
  if let spec = request["window"] as? [String: Any] {
    // Once bound, a missing/ambiguous identity must never fall back to a reused title or index.
    if let id = spec["windowId"] as? Int {
      var pid: pid_t = 0
      guard AXUIElementGetPid(app, &pid) == .success else { return nil }
      let ids = handoffWindowIdentities(pid, windows)
      let matches = ids.indices.filter { ids[$0] == id }
      guard matches.count == 1 else { return nil }
      let index = matches[0]
      return (windows[index], index)
    }
    let title = spec["title"] as? String
    if let index = spec["index"] as? Int, index >= 0, index < windows.count,
      title == nil || handoffString(windows[index], kAXTitleAttribute) ?? "" == title! { return (windows[index], index) }
    if let title = title, let index = windows.firstIndex(where: { handoffString($0, kAXTitleAttribute) ?? "" == title }) {
      return (windows[index], index)
    }
    return nil
  }
  for name in [kAXFocusedWindowAttribute, kAXMainWindowAttribute] {
    if let window = handoffElement(handoffAttr(app, name)),
      let index = windows.firstIndex(where: { CFEqual($0, window) }) { return (window, index) }
  }
  return windows.isEmpty ? nil : (windows[0], 0)
}
func handoffResolveRef(_ window: AXUIElement, _ ref: String) -> AXUIElement? {
  var element = window
  for part in ref.split(separator: ".") {
    guard let index = Int(part) else { return nil }
    let children = handoffChildren(element)
    guard index >= 0, index < children.count else { return nil }
    element = children[index]
  }
  return element
}
func handoffNode(_ element: AXUIElement, ref: String, depth: Int, inAlert: Bool) -> [String: Any]? {
  guard let role = handoffString(element, kAXRoleAttribute) else { return nil }
  let subrole = handoffString(element, kAXSubroleAttribute)
  let alertGroup = subrole == "AXApplicationAlert" || subrole == "AXApplicationAlertDialog"
  guard handoffInteresting.contains(role) || alertGroup else { return nil }
  var node: [String: Any] = ["ref": ref, "role": role, "depth": depth, "fp": handoffFingerprint(element)]
  if let subrole = subrole { node["subrole"] = subrole }
  if let title = handoffString(element, kAXTitleAttribute) { node["title"] = title }
  if let description = handoffString(element, kAXDescriptionAttribute) { node["desc"] = description }
  if let placeholder = handoffString(element, kAXPlaceholderValueAttribute) { node["placeholder"] = placeholder }
  if let help = handoffString(element, kAXHelpAttribute) { node["help"] = help }
  if let identifier = handoffString(element, "AXDOMIdentifier", limit: 64) { node["domId"] = identifier }
  if let titleElement = handoffElement(handoffAttr(element, kAXTitleUIElementAttribute)),
    let text = handoffString(titleElement, kAXValueAttribute) ?? handoffString(titleElement, kAXTitleAttribute) {
    node["titleElement"] = text
  }
  node["enabled"] = handoffBool(element, kAXEnabledAttribute) ?? true
  if handoffBool(element, kAXFocusedAttribute) == true { node["focused"] = true }
  if handoffBool(element, "AXRequired") == true { node["required"] = true }
  if let frame = handoffFrame(element) { node["frame"] = frame }
  if inAlert || alertGroup { node["alert"] = true }
  switch role {
  case "AXTextField", "AXTextArea", "AXComboBox", "AXSearchField", "AXDateTimeArea":
    if handoffIsSecure(element) {
      node["secure"] = true
    } else if let raw = handoffAttr(element, kAXValueAttribute), let text = raw as? String {
      node["hasValue"] = !text.isEmpty
    }
  case "AXCheckBox", "AXRadioButton":
    if let raw = handoffAttr(element, kAXValueAttribute), let number = raw as? NSNumber { node["checked"] = number.intValue != 0 }
  case "AXPopUpButton", "AXStaticText", "AXHeading":
    if let value = handoffString(element, kAXValueAttribute) { node["value"] = value }
  case "AXWebArea", "AXLink":
    if let url = handoffString(element, kAXURLAttribute, limit: 2048) { node["url"] = url }
  default: break
  }
  if role == "AXPopUpButton" || role == "AXComboBox" {
    let items = handoffMenuItems(element, limit: 200)
    if !items.isEmpty { node["options"] = items }
  }
  if handoffBool(element, kAXExpandedAttribute) == true { node["expanded"] = true }
  return node
}
/** Menu items already exposed under a pop-up (web selects) without opening it. */
func handoffMenuItems(_ element: AXUIElement, limit: Int) -> [String] {
  var result: [String] = []
  var stack: [(AXUIElement, Int)] = handoffChildren(element).map { ($0, 0) }
  while result.count < limit, case let (current, depth)? = stack.popLast() {
    let role = handoffString(current, kAXRoleAttribute)
    if role == "AXMenuItem" || role == "AXListItem" || role == "AXStaticText" && depth > 0 {
      if let title = handoffString(current, kAXTitleAttribute) ?? handoffString(current, kAXValueAttribute)
        ?? handoffString(current, kAXDescriptionAttribute) {
        result.append(title)
        continue
      }
    }
    if depth < 3 { stack.append(contentsOf: handoffChildren(current).reversed().map { ($0, depth + 1) }) }
  }
  return result
}
func handoffSnapshot(_ request: [String: Any]) -> [String: Any] {
  guard let pid = request["pid"] as? Int32 ?? (request["pid"] as? Int).map({ Int32($0) }),
    let running = NSRunningApplication(processIdentifier: pid) else { return ["error": "target_gone"] }
  let app = AXUIElementCreateApplication(pid)
  handoffPrepare(app)
  guard let resolved = handoffResolveWindow(app, request) else { return ["error": "target_gone"] }
  let (window, index) = resolved
  var nodes: [[String: Any]] = []
  var walked = 0
  var depthTruncated = false
  var stack: [(AXUIElement, String, Int, Bool)] = handoffChildren(window).enumerated().reversed().map { ($0.element, String($0.offset), 1, false) }
  while case let (element, ref, depth, inAlert)? = stack.popLast() {
    walked += 1
    if walked > handoffMaxWalked || nodes.count >= handoffMaxEmitted { break }
    let node = handoffNode(element, ref: ref, depth: depth, inAlert: inAlert)
    if let node = node { nodes.append(node) }
    let role = node?["role"] as? String
    // Interactive leaves: their children are presentation details or menu items read above.
    if ["AXButton", "AXTextField", "AXTextArea", "AXPopUpButton", "AXComboBox", "AXStaticText", "AXCheckBox", "AXRadioButton", "AXSearchField", "AXMenuItem"].contains(role ?? "") { continue }
    if depth >= handoffMaxDepth {
      if !handoffChildren(element).isEmpty { depthTruncated = true }
      continue
    }
    let alert = inAlert || node?["alert"] as? Bool == true
    let children = handoffChildren(element)
    for (offset, child) in children.enumerated().reversed() { stack.append((child, "\(ref).\(offset)", depth + 1, alert)) }
  }
  var result: [String: Any] = [
    "pid": Int(pid), "app": running.localizedName ?? "", "bundleId": running.bundleIdentifier ?? "",
    "frontmost": NSWorkspace.shared.frontmostApplication?.processIdentifier == pid,
    "window": ["index": index, "title": handoffString(window, kAXTitleAttribute) ?? "",
               "frame": handoffFrame(window) ?? [], "modal": handoffBool(window, kAXModalAttribute) ?? false] as [String: Any],
    "nodes": nodes, "truncated": depthTruncated || walked > handoffMaxWalked || nodes.count >= handoffMaxEmitted,
  ]
  if let focused = handoffElement(handoffAttr(app, kAXFocusedUIElementAttribute)), handoffIsSecure(focused) {
    result["secureFocused"] = true
  }
  return result
}
/**
 * Whether the agent's next keystrokes would land in a password field: the
 * element at a screen point (top-left origin) of this app, or the app's
 * focused element. Reads roles only, never values.
 */
func handoffSecureTarget(_ request: [String: Any]) -> [String: Any] {
  guard let pid = request["pid"] as? Int32 ?? (request["pid"] as? Int).map({ Int32($0) }),
    NSRunningApplication(processIdentifier: pid) != nil else { return ["error": "target_gone"] }
  let app = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(app, 0.5)
  var element: AXUIElement?
  if let point = request["point"] as? [Double], point.count == 2 {
    var hit: AXUIElement?
    if AXUIElementCopyElementAtPosition(app, Float(point[0]), Float(point[1]), &hit) == .success { element = hit }
  } else {
    element = handoffElement(handoffAttr(app, kAXFocusedUIElementAttribute))
  }
  // A secure field may report an inner text element at the point; check two parents.
  var current = element
  for _ in 0..<3 {
    guard let candidate = current else { break }
    if handoffIsSecure(candidate) { return ["secure": true] }
    current = handoffElement(handoffAttr(candidate, kAXParentAttribute))
  }
  return ["secure": false]
}
func handoffWindowList(_ request: [String: Any] = [:]) -> [String: Any] {
  var pids = Set<Int32>()
  if let infos = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {
    // Native authentication panels and scripting dialogs can float above normal
    // windows and belong to accessory processes. Their AX windows still identify
    // the exact target; window layer / Dock presence are not eligibility rules.
    for info in infos {
      if let pid = info[kCGWindowOwnerPID as String] as? Int32 { pids.insert(pid) }
    }
  }
  // An app with only minimized windows has nothing on screen (macOS may even report it hidden), yet the step may wait in one of them.
  let onScreen = pids
  let targetPid = (request["targetPid"] as? Int).flatMap { Int32(exactly: $0) }
  if request["background"] as? Bool == true {
    if let targetPid = targetPid {
      // A known off-Space window may belong to an accessory app with no Dock icon.
      pids = [targetPid]
    } else {
      for running in NSWorkspace.shared.runningApplications where running.activationPolicy == .regular {
        pids.insert(running.processIdentifier)
      }
    }
  }
  let chosenAppsOnly = !CGPreflightPostEventAccess() && controlsAllApps() == false
  // Include minimized/off-Space windows. Query once per list, not once per AX window.
  let windowInfos = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
  var apps: [[String: Any]] = []
  for pid in pids {
    guard let running = NSRunningApplication(processIdentifier: pid) else { continue }
    let element = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(element, 0.3)
    let read = handoffWindows(element)
    if targetPid == pid && read.error == .cannotComplete { return ["error": "unavailable"] }
    let controlDenied = chosenAppsOnly && read.error == .apiDisabled
    let focused = read.windows.isEmpty ? nil : handoffElement(handoffAttr(element, kAXFocusedWindowAttribute))
    let frames = read.windows.map { handoffFrame($0) ?? [] }
    let ids = handoffWindowIdentities(pid, frames, windowInfos)
    let windows = read.windows.enumerated().map { offset, window -> [String: Any] in
      var entry: [String: Any] = ["index": offset, "title": handoffString(window, kAXTitleAttribute) ?? "",
       "frame": frames[offset], "focused": focused.map { CFEqual($0, window) } ?? false,
       "minimized": handoffBool(window, kAXMinimizedAttribute) ?? false]
      if let id = ids[offset] { entry["windowId"] = id }
      return entry
    }
    if running.activationPolicy != .regular && windows.isEmpty && !controlDenied { continue }
    // Without `background`, an app is listed only while it has something on screen. With it, every
    // app is, even with no window at all: that is how a closed last window is told from a hidden one.
    if request["background"] as? Bool != true && !onScreen.contains(pid) { continue }
    var app: [String: Any] = ["pid": Int(pid), "app": running.localizedName ?? "",
                              "bundleId": running.bundleIdentifier ?? "", "windows": windows]
    if controlDenied { app["controlDenied"] = true }
    apps.append(app)
  }
  // Read fresh (see handoffFrontPid): NSWorkspace can name another app in this short-lived process.
  return ["frontmost": Int(handoffFrontPid() ?? NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0), "apps": apps]
}
let handoffSource = CGEventSource(stateID: .privateState)
func handoffKey(_ code: CGKeyCode, flags: CGEventFlags = []) {
  for down in [true, false] {
    let event = CGEvent(keyboardEventSource: handoffSource, virtualKey: code, keyDown: down)
    event?.flags = flags
    deliver(event)
    usleep(6000)
  }
}
/// Typed keys travel through the window server's queue, while an accessibility press reaches the
/// app at once: give the queue time to drain so a press right after cannot overtake the last keys.
func handoffTypeAndSettle(_ text: String) {
  handoffType(text)
  usleep(useconds_t(min(1_500_000, 300_000 + 10_000 * text.count)))
}
func handoffType(_ text: String) {
  for character in text {
    var units = Array(String(character).utf16)
    for down in [true, false] {
      let event = CGEvent(keyboardEventSource: handoffSource, virtualKey: 0, keyDown: down)
      event?.flags = []
      event?.keyboardSetUnicodeString(stringLength: units.count, unicodeString: &units)
      deliver(event)
      // Do not collapse successive Unicode key pairs in the target's input queue.
      usleep(10000)
    }
  }
}
func handoffClick(_ frame: [Double]) {
  guard frame.count == 4, frame[2] > 0, frame[3] > 0 else { return }
  let point = CGPoint(x: frame[0] + frame[2] / 2, y: frame[1] + frame[3] / 2)
  for type in [CGEventType.leftMouseDown, .leftMouseUp] {
    let event = CGEvent(mouseEventSource: handoffSource, mouseType: type, mouseCursorPosition: point, mouseButton: .left)
    event?.setIntegerValueField(.mouseEventClickState, value: 1)
    deliver(event)
    usleep(20000)
  }
}
func handoffFocused(_ app: AXUIElement, is element: AXUIElement) -> Bool {
  guard let focused = handoffElement(handoffAttr(app, kAXFocusedUIElementAttribute)) else { return false }
  return CFEqual(focused, element)
}
/// The app that takes typed keys right now, read fresh from accessibility: this short-lived
/// process never runs its event loop, so NSWorkspace's frontmost app goes stale inside it.
func handoffFrontPid() -> Int32? {
  // The system-wide query always fails with chosen apps only; ask the target.
  if let pid = inputTargetPid { return targetIsFrontmost(pid) ? pid : nil }
  let system = AXUIElementCreateSystemWide()
  for _ in 0..<3 {
    if let focused = handoffElement(handoffAttr(system, kAXFocusedApplicationAttribute)) {
      var pid: pid_t = 0
      if AXUIElementGetPid(focused, &pid) == .success { return pid }
    }
    usleep(20000)
  }
  return nil
}
func handoffWaitFront(_ pid: Int32, _ seconds: Double) -> Bool {
  let deadline = Date().addingTimeInterval(seconds)
  while handoffFrontPid() != pid {
    if Date() >= deadline { return false }
    usleep(40000)
  }
  return true
}
/// A minimized window draws nothing and takes no input: bring it back and let the Dock animation finish.
func handoffRestore(_ window: AXUIElement) {
  guard handoffBool(window, kAXMinimizedAttribute) == true else { return }
  AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
  let deadline = Date().addingTimeInterval(1.0)
  while handoffBool(window, kAXMinimizedAttribute) == true && Date() < deadline { usleep(40000) }
  usleep(300000)
}
/// Bring the window forward. Reports whether its app now takes keys: typing must never go anywhere else.
@discardableResult
func handoffActivate(_ pid: Int32, _ window: AXUIElement) -> Bool {
  handoffRestore(window)
  let front = handoffFrontPid() == pid
  if !front {
    _ = NSRunningApplication(processIdentifier: pid)?.activate(options: [.activateIgnoringOtherApps])
    AXUIElementSetAttributeValue(AXUIElementCreateApplication(pid), kAXFrontmostAttribute as CFString, kCFBooleanTrue)
  }
  AXUIElementPerformAction(window, kAXRaiseAction as CFString)
  AXUIElementSetAttributeValue(window, kAXMainAttribute as CFString, kCFBooleanTrue)
  if front || handoffWaitFront(pid, 0.6) { return true }
  // macOS may refuse to bring another app forward for a background helper. A click on the window's
  // own title bar still does, as the owner's click would; only when that spot is the bare window.
  guard let frame = handoffFrame(window), frame[2] > 60, frame[3] > 30 else { return false }
  let point = CGPoint(x: frame[0] + frame[2] / 2, y: frame[1] + 8)
  var hit: AXUIElement?
  guard inputTargetPid == nil, handoffOwnsPoint(pid, point),
    AXUIElementCopyElementAtPosition(AXUIElementCreateApplication(pid), Float(point.x), Float(point.y), &hit) == .success,
    let spot = hit, ["AXWindow", "AXStaticText"].contains(handoffString(spot, kAXRoleAttribute) ?? "")
  else { return false }
  handoffClick([point.x - 0.5, point.y - 0.5, 1, 1])
  return handoffWaitFront(pid, 1.0)
}
/// A synthesized click lands on whatever is on top there: only click where this app's window is.
func handoffClickOwned(_ pid: Int32, _ frame: [Double]) -> Bool {
  // No click reaches a control when only chosen apps may be controlled (see deliver).
  guard inputTargetPid == nil, frame.count == 4, handoffOwnsPoint(pid, CGPoint(x: frame[0] + frame[2] / 2, y: frame[1] + frame[3] / 2)) else { return false }
  handoffClick(frame)
  return true
}
func handoffFocus(_ app: AXUIElement, _ element: AXUIElement) -> Bool {
  AXUIElementSetAttributeValue(element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
  usleep(80000)
  if handoffFocused(app, is: element) { return true }
  var pid: pid_t = 0
  if AXUIElementGetPid(app, &pid) == .success, let frame = handoffFrame(element), handoffClickOwned(pid, frame) { usleep(120000) }
  return handoffFocused(app, is: element)
}
func handoffAct(_ request: [String: Any]) -> [String: Any] {
  guard let pid = request["pid"] as? Int32 ?? (request["pid"] as? Int).map({ Int32($0) }),
    NSRunningApplication(processIdentifier: pid) != nil else { return ["error": "target_gone"] }
  let app = AXUIElementCreateApplication(pid)
  handoffPrepare(app)
  guard let window = handoffResolveWindow(app, request)?.0 else { return ["error": "target_gone"] }
  guard let ref = request["ref"] as? String, ref.count <= 512,
    let element = handoffResolveRef(window, ref) else { return ["error": "stale"] }
  if let expected = request["fp"] as? String, handoffFingerprint(element) != expected { return ["error": "stale"] }
  if handoffBool(element, kAXEnabledAttribute) == false { return ["error": "disabled"] }
  let kind = request["kind"] as? String ?? ""
  let front = handoffActivate(pid, window)
  switch kind {
  case "press":
    if AXUIElementPerformAction(element, kAXPressAction as CFString) != .success {
      guard let frame = handoffFrame(element), handoffClickOwned(pid, frame) else { return ["error": "action_failed"] }
    }
    return ["ok": true]
  case "text":
    guard let value = request["value"] as? String, value.utf16.count <= 4096 else { return ["error": "invalid"] }
    let secure = handoffIsSecure(element)
    let codeCell = !secure && value.unicodeScalars.count == 1 && request["allowFocusAdvance"] as? Bool == true
    // Setting AXValue can submit and remove the last code cell before it can be read back.
    // Use one real key delivery so that a failed read never causes a second write.
    if !codeCell, AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, value as CFString) == .success {
      if secure {
        // A supported native setter delivers the password atomically. Never
        // read or return a secure field's value; only check its character count.
        // Browsers update their accessibility cache asynchronously after AXSetValue.
        // Wait for that acknowledgement without writing the password a second time.
        for attempt in 0..<11 {
          guard let count = handoffAttr(element, kAXNumberOfCharactersAttribute) as? NSNumber else {
            return ["ok": true, "method": "set", "unverified": true]
          }
          if count.intValue == value.utf16.count { return ["ok": true, "method": "set"] }
          if attempt < 10 { usleep(100000) }
        }
        return ["error": "verify_failed"]
      }
      if (handoffAttr(element, kAXValueAttribute) as? String) == value {
        _ = handoffFocus(app, element)
        return ["ok": true, "method": "set"]
      }
    }
    // Keys go to whichever app is in front: never type unless it is this one.
    guard front, handoffFocus(app, element), handoffFrontPid() == pid else { return ["error": "focus_failed"] }
    handoffKey(0, flags: .maskCommand) // select all
    // Empty code cells often use Backspace to focus the previous cell. Replace
    // the selection directly instead, whether this cell is empty or already filled.
    if !codeCell { handoffKey(51) } // delete
    // Focus and selection changes are asynchronous in browsers. Let them
    // settle before the first replacement character arrives.
    usleep(100000)
    guard handoffFocused(app, is: element), handoffFrontPid() == pid else { return ["error": "focus_failed"] }
    handoffTypeAndSettle(value)
    if !handoffFocused(app, is: element) {
      // A one-character code cell can focus its neighbour or submit immediately. There are
      // no remaining characters to leak into that new field. The host checks the page again
      // before the next cell. Passwords and ordinary fields retain the strict focus check.
      guard codeCell, handoffFrontPid() == pid else { return ["error": "focus_lost"] }
      return ["ok": true, "method": "typed", "unverified": true]
    }
    if secure {
      if let count = handoffAttr(element, kAXNumberOfCharactersAttribute) as? NSNumber {
        return count.intValue == value.utf16.count ? ["ok": true, "method": "typed"] : ["error": "verify_failed"]
      }
      return ["ok": true, "method": "typed", "unverified": true]
    }
    return (handoffAttr(element, kAXValueAttribute) as? String) == value
      ? ["ok": true, "method": "typed"] : ["ok": true, "method": "typed", "unverified": true]
  case "key":
    guard let name = request["value"] as? String, let code: CGKeyCode = ["return": 36, "escape": 53, "tab": 48][name]
    else { return ["error": "invalid"] }
    if name == "return", !handoffFocused(app, is: element) { _ = handoffFocus(app, element) }
    guard front, handoffFrontPid() == pid else { return ["error": "focus_failed"] }
    handoffKey(code)
    return ["ok": true]
  default:
    return ["error": "invalid"]
  }
}
// ── Screenshot steps: a step the owner answers on a picture of the window ──
let handoffEditableRoles: Set<String> = ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField"]
func handoffPid(_ request: [String: Any]) -> Int32? {
  request["pid"] as? Int32 ?? (request["pid"] as? Int).map({ Int32($0) })
}
func handoffNumbers(_ raw: Any?, count: Int) -> [Double]? {
  guard let values = raw as? [Any], values.count == count else { return nil }
  let numbers = values.compactMap { ($0 as? NSNumber)?.doubleValue }
  return numbers.count == count && numbers.allSatisfy({ $0.isFinite }) ? numbers : nil
}
func handoffSameFrame(_ a: [Double]?, _ b: [Double]) -> Bool {
  guard let a = a, a.count == 4, b.count == 4 else { return false }
  return zip(a, b).allSatisfy { abs($0 - $1) <= 1 }
}
/** Bring the window to the front so it can be photographed, and report where it is. */
func handoffRaise(_ request: [String: Any]) -> [String: Any] {
  guard let pid = handoffPid(request), NSRunningApplication(processIdentifier: pid) != nil else { return ["error": "target_gone"] }
  let app = AXUIElementCreateApplication(pid)
  handoffPrepare(app)
  guard let window = handoffResolveWindow(app, request)?.0 else { return ["error": "target_gone"] }
  // Whether the app now takes keys: macOS may refuse a background helper, and the owner must be told.
  let activated = handoffActivate(pid, window)
  usleep(180000)
  guard let frame = handoffFrame(window), frame[2] > 0, frame[3] > 0 else { return ["error": "target_gone"] }
  var result: [String: Any] = ["frame": frame, "activated": activated]
  let boundID = (request["window"] as? [String: Any])?["windowId"] as? Int
  if let id = handoffWindowID(pid, frame, boundID: boundID) { result["windowId"] = Int(id) }
  return result
}
/**
 * Associate AX windows with server identities only when geometry is one-to-one in both lists.
 * Ignore fully transparent server surfaces. Equal frames, including offscreen windows,
 * remain ambiguous because an AX window may itself be offscreen.
 */
func handoffWindowIdentities(_ pid: Int32, _ frames: [[Double]], _ infos: [[String: Any]]) -> [Int?] {
  let candidates = frames.map { frame -> [Int] in
    guard frame.count == 4, frame.allSatisfy({ $0.isFinite }), frame[2] > 0, frame[3] > 0 else { return [] }
    return infos.compactMap { info -> Int? in
      guard (info[kCGWindowOwnerPID as String] as? Int32) == pid,
        (info[kCGWindowAlpha as String] as? Double ?? 1) > 0,
        let raw = info[kCGWindowBounds as String] as? NSDictionary, let bounds = CGRect(dictionaryRepresentation: raw),
        handoffSameFrame([Double(bounds.minX), Double(bounds.minY), Double(bounds.width), Double(bounds.height)], frame),
        let id = info[kCGWindowNumber as String] as? Int, id > 0, id <= Int(UInt32.max) else { return nil }
      return id
    }
  }
  return candidates.map { matches in
    guard matches.count == 1, let id = matches.first,
      candidates.filter({ $0.contains(id) }).count == 1 else { return nil }
    return id
  }
}
func handoffWindowIdentities(_ pid: Int32, _ windows: [AXUIElement]) -> [Int?] {
  let infos = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
  return handoffWindowIdentities(pid, windows.map { handoffFrame($0) ?? [] }, infos)
}
/** The window server's id for this app's window at this frame, for a live view of just that window. */
func handoffWindowID(_ pid: Int32, _ frame: [Double], boundID: Int? = nil) -> CGWindowID? {
  guard let infos = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]
  else { return nil }
  for info in infos where (info[kCGWindowOwnerPID as String] as? Int32) == pid {
    guard let raw = info[kCGWindowBounds as String] as? NSDictionary, let bounds = CGRect(dictionaryRepresentation: raw),
      handoffSameFrame([Double(bounds.minX), Double(bounds.minY), Double(bounds.width), Double(bounds.height)], frame),
      let id = info[kCGWindowNumber as String] as? Int, id > 0,
      boundID.map({ $0 == id }) ?? ((info[kCGWindowLayer as String] as? Int) == 0) else { continue }
    return CGWindowID(id)
  }
  return nil
}
/** The window-server id of the app's window at this frame, without bringing it forward (watching a code). */
func handoffWindowIDFor(_ request: [String: Any]) -> [String: Any] {
  guard let pid = handoffPid(request), NSRunningApplication(processIdentifier: pid) != nil,
    let frame = request["frame"] as? [Double], frame.count == 4, frame.allSatisfy({ $0.isFinite }) else { return ["error": "target_gone"] }
  guard let id = handoffWindowID(pid, frame, boundID: request["windowId"] as? Int) else { return ["error": "target_gone"] }
  return ["windowId": Int(id)]
}
/** Whether the app's focused element takes typing, and whether it is a password field. Roles only. */
func handoffFocusedField(_ request: [String: Any]) -> [String: Any] {
  guard let pid = handoffPid(request), NSRunningApplication(processIdentifier: pid) != nil else { return ["error": "target_gone"] }
  let app = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(app, 0.5)
  guard let focused = handoffElement(handoffAttr(app, kAXFocusedUIElementAttribute)) else { return ["editable": false, "secure": false] }
  let secure = handoffIsSecure(focused)
  let editable = secure || handoffEditableRoles.contains(handoffString(focused, kAXRoleAttribute) ?? "")
  return ["editable": editable, "secure": secure]
}
/** The frontmost on-screen window under a point belongs to this app (a click there reaches it). */
func handoffOwnsPoint(_ pid: Int32, _ point: CGPoint) -> Bool {
  guard let infos = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] else { return false }
  for info in infos {
    if (info[kCGWindowAlpha as String] as? Double ?? 1) <= 0.01 { continue }
    guard let raw = info[kCGWindowBounds as String] as? NSDictionary,
      let bounds = CGRect(dictionaryRepresentation: raw), bounds.contains(point) else { continue }
    return (info[kCGWindowOwnerPID as String] as? Int32) == pid
  }
  return false
}
/**
 * Owner input on a screenshot step. The window must still be where it was
 * photographed; a tap must land inside it and on top; typing goes to the
 * focused field only, and a password goes only into a password field.
 */
func handoffPointer(_ request: [String: Any]) -> [String: Any] {
  guard let pid = handoffPid(request), NSRunningApplication(processIdentifier: pid) != nil else { return ["error": "target_gone"] }
  let app = AXUIElementCreateApplication(pid)
  handoffPrepare(app)
  guard let window = handoffResolveWindow(app, request)?.0 else { return ["error": "target_gone"] }
  guard let expected = handoffNumbers(request["windowFrame"], count: 4) else { return ["error": "invalid"] }
  let front = handoffActivate(pid, window)
  usleep(120000)
  guard handoffSameFrame(handoffFrame(window), expected) else { return ["error": "moved"] }
  switch request["kind"] as? String {
  case "tap":
    guard let point = handoffNumbers(request["point"], count: 2), let area = handoffNumbers(request["area"], count: 4),
      CGRect(x: area[0], y: area[1], width: area[2], height: area[3]).contains(CGPoint(x: point[0], y: point[1]))
    else { return ["error": "invalid"] }
    let target = CGPoint(x: point[0], y: point[1])
    // With chosen apps only, a click cannot be delivered (see deliver): say so.
    guard inputTargetPid == nil else { return ["error": "action_failed"] }
    guard handoffOwnsPoint(pid, target) else { return ["error": "covered"] }
    handoffClick([target.x - 0.5, target.y - 0.5, 1, 1])
    return ["ok": true]
  case "type":
    guard let value = request["value"] as? String, value.utf16.count <= 4096 else { return ["error": "invalid"] }
    guard let focused = handoffElement(handoffAttr(app, kAXFocusedUIElementAttribute)) else { return ["error": "focus_failed"] }
    let secure = handoffIsSecure(focused)
    let wantsSecure = request["secure"] as? Bool ?? false
    guard secure || handoffEditableRoles.contains(handoffString(focused, kAXRoleAttribute) ?? "") else { return ["error": "focus_failed"] }
    // A password typed for a password field never lands in a visible one, and the reverse.
    guard secure == wantsSecure else { return ["error": "moved"] }
    guard front, handoffFrontPid() == pid else { return ["error": "focus_failed"] }
    handoffTypeAndSettle(value)
    if request["submit"] as? Bool == true { handoffKey(36) }
    return ["ok": true]
  default:
    return ["error": "invalid"]
  }
}
func handoffRespond(_ value: [String: Any]) -> Never {
  guard let data = try? JSONSerialization.data(withJSONObject: value), let json = String(data: data, encoding: .utf8) else { exit(2) }
  print(json); fflush(stdout); exit(0)
}

/// 代输入 scan-to-sign-in: the QR codes in one photographed window, with what
/// each says and where it sits (fractions of the picture, top-left origin).
/// The picture arrives in memory and is never written anywhere.
func handoffDetectQr(_ data: Data) -> [[String: Any]] {
  guard let source = CGImageSourceCreateWithData(data as CFData, nil),
    let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else { return [] }
  let request = VNDetectBarcodesRequest()
  request.symbologies = [.qr]
  guard (try? VNImageRequestHandler(cgImage: image, options: [:]).perform([request])) != nil else { return [] }
  var found: [[String: Any]] = []
  var seen = Set<String>()
  for case let code as VNBarcodeObservation in request.results ?? [] {
    guard let text = code.payloadStringValue, !text.isEmpty, text.utf16.count <= 2048, seen.insert(text).inserted else { continue }
    let box = code.boundingBox
    found.append(["text": text, "box": [Double(box.minX), Double(1 - box.maxY), Double(box.width), Double(box.height)]])
    if found.count >= 8 { break }
  }
  return found
}

// macOS 27.3 lets the person allow control of chosen apps only. The per-target
// trust keys exist only there, so they are looked up at run time (nil before).
// Measured on 27.3 beta 2 (26C5047e) with one chosen app: AXIsProcessTrusted()
// is already true while CGPreflightPostEventAccess() is false, and HID-tap
// events are dropped even for the chosen app, so remote keyboard and mouse need
// the whole Mac. Same lookup as macos-text-insertion-helper.swift.
func appControlConstant(_ name: String) -> CFString? {
  guard let handle = dlopen(nil, RTLD_NOW), let symbol = dlsym(handle, name) else { return nil }
  return symbol.assumingMemoryBound(to: Unmanaged<CFString>?.self).pointee?.takeUnretainedValue()
}
/// Whether this process may control `bundleId` (every app when nil); nil before
/// macOS 27.3. Never prompts.
func appControlAllowed(_ bundleId: String?) -> Bool? {
  guard let key = appControlConstant("kAXTrustedCheckOptionTargetBundleIdentifier"),
    let allApps = appControlConstant("kAXTrustedCheckTargetAllApplications") else { return nil }
  let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: false,
    key as String: (bundleId ?? allApps as String)] as CFDictionary
  return AXIsProcessTrustedWithOptions(options)
}
func controlsAllApps() -> Bool? { appControlAllowed(nil) }

#if !DESKTOP_INPUT_TEST
// AX may be scoped to a single app on macOS 27.3. Desktop input posts CGEvents.
func desktopInputAuthorized() -> Bool {
  AXIsProcessTrusted() && CGPreflightPostEventAccess()
}
var inputTargetBundle: String?
/// Input handoff works in one app. With control limited to chosen apps, it may
/// only act on a chosen app and must send that app's input to its process.
/// False when the app is not chosen; true (and nothing set) everywhere else.
func selectInputTarget(_ pid: Int32) -> Bool {
  guard !CGPreflightPostEventAccess(), AXIsProcessTrusted(), controlsAllApps() == false else { return true }
  guard let bundle = NSRunningApplication(processIdentifier: pid)?.bundleIdentifier,
    appControlAllowed(bundle) == true else { return false }
  inputTargetPid = pid
  inputTargetBundle = bundle
  return true
}
if CommandLine.arguments.contains("--check") {
  let postEvents = CommandLine.arguments.contains("--post-events")
  let granted = postEvents ? desktopInputAuthorized() : AXIsProcessTrusted()
  // `--scope` is sent only by a Main that understands the extra word; the
  // readiness answer itself is unchanged.
  if !granted && postEvents && CommandLine.arguments.contains("--scope")
    && AXIsProcessTrusted() && controlsAllApps() == false {
    print("chosen-apps"); exit(0)
  }
  print(granted ? "ready" : "permission"); exit(0)
}
if CommandLine.arguments == [CommandLine.arguments[0], "--handoff-qr"] {
  // One photographed window (JPEG) on stdin: its byte length on a line, then the bytes. Main keeps
  // stdin open (closing it would fail the caller check), so the length marks the end. The reply says
  // only what QR codes it shows.
  let limit = 24 << 20
  var header: [UInt8] = []
  while header.count <= 12 {
    var byte: UInt8 = 0
    guard read(STDIN_FILENO, &byte, 1) == 1 else { break }
    if byte == 10 { break }
    header.append(byte)
  }
  guard let length = Int(String(decoding: header, as: UTF8.self)), length > 0, length <= limit else {
    handoffRespond(["error": "invalid"])
  }
  var data = Data()
  var chunk = [UInt8](repeating: 0, count: 65536)
  while data.count < length {
    let count = read(STDIN_FILENO, &chunk, min(chunk.count, length - data.count))
    if count <= 0 { break }
    data.append(chunk, count: count)
  }
  // Decode only the bytes Main supplied, including screenshots from another
  // device. This never reads the desktop, so it remains usable while locked.
  // Caller authentication above and the --handoff window lock gate still apply.
  guard data.count == length else { handoffRespond(["error": "unavailable"]) }
  handoffRespond(["codes": handoffDetectQr(data)])
}
if CommandLine.arguments.contains("--lock-state") {
  guard let state = CGSessionCopyCurrentDictionary() as? [String: Any],
    state[kCGSessionLoginDoneKey as String] as? Bool == true else { print("unavailable"); exit(0) }
  print(state["CGSSessionScreenIsLocked"] as? Bool == true ? "locked" : "unlocked"); exit(0)
}
if CommandLine.arguments.contains("--request-permission") {
  let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
  // Request only the next missing capability on this explicit local action.
  guard AXIsProcessTrustedWithOptions(options) else { print("permission"); exit(0) }
  let granted = !CommandLine.arguments.contains("--post-events") || CGPreflightPostEventAccess() || CGRequestPostEventAccess()
  print(granted ? "ready" : "permission"); exit(0)
}
func ownedConsoleSession() -> [String: Any]? {
  guard let state = CGSessionCopyCurrentDictionary() as? [String: Any],
    (state[kCGSessionUserIDKey as String] as? NSNumber)?.uint32Value == geteuid(),
    state[kCGSessionOnConsoleKey as String] as? Bool == true,
    state[kCGSessionLoginDoneKey as String] as? Bool == true else { return nil }
  return state
}
/// Why a lock was not confirmed. Fixed words for Main's log, never session contents.
enum SessionLockFailure: String {
  /// Not this user's logged-in console session (fast user switching, login window).
  case session
  /// Main's identity check failed while locking.
  case caller
  /// No system lock entry point and no Accessibility for the shortcut.
  case permission
  /// Requested, but the OS never reported the lock.
  case timeout
}
/// loginwindow's own immediate lock (login.framework). Unlike Control-Command-Q it does
/// not depend on the frontmost app handling the Apple menu's key equivalent: a hung app,
/// a full-screen game or a VM / remote client that captures keys swallowed the shortcut,
/// and the away cover leaves whatever app was frontmost in front. The entry point is
/// private, so it is resolved at run time; a missing symbol only means the shortcut.
func systemLockScreen() -> (@convention(c) () -> Int32)? {
  guard let handle = dlopen("/System/Library/PrivateFrameworks/login.framework/Versions/Current/login", RTLD_LAZY),
    let symbol = dlsym(handle, "SACLockScreenImmediate") else { return nil }
  return unsafeBitCast(symbol, to: (@convention(c) () -> Int32).self)
}
/// Locks this user's own console session and waits until the OS reports it; nil once
/// locked. `requireCaller` is false only for the away guard's orphan path: once Main is
/// gone the only remaining action is locking, which never needs Main's authority.
func lockOwnedSession(requireCaller: Bool) -> SessionLockFailure? {
  func awaitLock(_ seconds: TimeInterval) -> SessionLockFailure? {
    let deadline = Date().addingTimeInterval(seconds)
    repeat {
      guard let current = ownedConsoleSession() else { return .session }
      guard !requireCaller || inputCaller.code() != nil else { return .caller }
      if current["CGSSessionScreenIsLocked"] as? Bool == true { return nil }
      usleep(50_000)
    } while Date() < deadline
    return .timeout
  }
  // Already locked, or not ours to lock: nothing is requested.
  let initial = awaitLock(0)
  if initial != .timeout { return initial }
  let system = systemLockScreen()
  if let lockNow = system {
    _ = lockNow()
    let failure = awaitLock(1.5)
    if failure != .timeout { return failure }
  }
  guard AXIsProcessTrusted() else { return system == nil ? .permission : .timeout }
  // Fallback: the fixed system lock shortcut. No password, shell command or caller key.
  key(59, true); key(55, true); key(12, true)
  key(12, false); key(55, false); key(59, false)
  return awaitLock(3)
}
// `--verify-owner <reason>`: only when the privacy screen could not lock this Mac
// (docs/product-rules/privacy-screen.md). The system's own Touch ID / password prompt
// verifies the owner; this process never sees a credential, only success. Fixed words
// on stdout: verified, denied, unavailable.
if CommandLine.arguments.count == 3 && CommandLine.arguments[1] == "--verify-owner" {
  guard inputCaller.code() != nil, ownedConsoleSession() != nil else { print("unavailable"); exit(2) }
  let context = LAContext()
  var problem: NSError?
  guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &problem) else {
    print("unavailable"); exit(0)
  }
  let reason = String(CommandLine.arguments[2].prefix(200))
  context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { success, _ in
    print(success ? "verified" : "denied"); fflush(stdout); exit(0)
  }
  // The prompt is out of process; keep this one-shot alive until it answers.
  RunLoop.main.run()
  exit(2)
}
// `--owner-prompt <reason>`: while the privacy screen itself keeps the display awake,
// the owner's Touch ID check stays armed so a finger on the sensor uncovers the screen
// instead of pressing a key, which locks (docs/product-rules/privacy-screen.md).
// The system draws its own authentication panel: an app-drawn `LAAuthenticationView`
// never receives the sensor's events from a background helper (2026-11-24 real-device
// test: no `finger-on` at all, at any opacity), so the cover is uncovered only by the
// request macOS itself puts on screen.
// Main takes the prompt down with `stop` on stdin; a closed stdin means Main is gone.
// Fixed words on stdout: `ready owner-prompt`, verified, denied, unavailable, locked, stopped.
if CommandLine.arguments.count == 3 && CommandLine.arguments[1] == "--owner-prompt" {
  guard inputCaller.code() != nil, ownedConsoleSession() != nil else { print("unavailable"); exit(2) }
  if (CGSessionCopyCurrentDictionary() as? [String: Any])?["CGSSessionScreenIsLocked"] as? Bool ?? false {
    print("locked"); exit(0)
  }
  let context = LAContext()
  // Biometrics only: physical keys stay consumed by the input guard, so a password
  // fallback here could not be typed. No enrolled Touch ID means no prompt at all.
  context.localizedFallbackTitle = ""
  var problem: NSError?
  guard context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &problem) else {
    print("unavailable"); exit(0)
  }
  let reason = String(CommandLine.arguments[2].prefix(200))
  var answered = false
  context.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, localizedReason: reason) { success, _ in
    guard !answered else { return }
    answered = true
    print(success ? "verified" : "denied"); fflush(stdout); exit(0)
  }
  // Versioned greeting: an older helper that predates this mode falls through to the
  // generic input loop and would also print a bare `ready`, so Main must not read that as
  // "the system sheet is up". Only this exact token arms the prompt.
  print("ready owner-prompt"); fflush(stdout)
  DispatchQueue.global().async {
    while let command = readLine() {
      guard command.utf8.count <= 16 else { exit(2) }
      if command == "stop" { break }
    }
    DispatchQueue.main.async {
      answered = true
      context.invalidate()
      print("stopped"); fflush(stdout); exit(0)
    }
  }
  RunLoop.main.run()
  exit(0)
}
// `--owner-prompt-app <reason>`: the owner check, hosted in a window of our own, so macOS
// never draws its authentication sheet (docs/product-rules/privacy-screen.md).
//
// `LAAuthenticationView` pauses the sensor through its own `isVisibleToUser` gate when the
// view is hidden, unfocused or covered. That gate lives in this process, and the cover is
// supposed to hide the control, so it is answered here: the control reports itself visible
// while the privacy mask covers it. The system still runs the whole check — only the UI
// lives here (2026-11-24 real-device test: covered control, armed for the whole run, no
// `is being paused`, fingerprint verified).
//
// This mode only works from an .app bundle: a bare executable fails the same handshake.
// Fixed words on stdout: `panel <id>`, `ready owner-prompt`, `verified`, `denied`,
// `unavailable`, `locked`, `fallback` (Main retries with the system sheet), `stopped`.
final class OwnerPromptPanel: NSPanel {
  override var canBecomeKey: Bool { true }
  override var canBecomeMain: Bool { false }
}

@available(macOS 12.0, *)
func makeOwnerControlVisible() {
  let selector = NSSelectorFromString("isVisibleToUser")
  guard let method = class_getInstanceMethod(LAAuthenticationView.self, selector) else { return }
  typealias VisibleImplementation = @convention(c) (AnyObject, Selector) -> Bool
  let alwaysVisible: @convention(c) (AnyObject, Selector) -> Bool = { _, _ in true }
  method_setImplementation(method, unsafeBitCast(alwaysVisible, to: IMP.self))
}
if CommandLine.arguments.count == 3 && CommandLine.arguments[1] == "--owner-prompt-app" {
  // The embedded control needs macOS 12; the packaged helper's deployment target is older.
  guard #available(macOS 12.0, *) else { print("unavailable"); exit(0) }
  guard inputCaller.code() != nil, ownedConsoleSession() != nil else { print("unavailable"); exit(2) }
  if (CGSessionCopyCurrentDictionary() as? [String: Any])?["CGSSessionScreenIsLocked"] as? Bool ?? false {
    print("locked"); exit(0)
  }
  NSApplication.shared.setActivationPolicy(.accessory)
  let context = LAContext()
  context.localizedFallbackTitle = ""
  var problem: NSError?
  guard context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &problem) else {
    print("unavailable"); exit(0)
  }
  makeOwnerControlVisible()
  let reason = String(CommandLine.arguments[2].prefix(200))
  let side: CGFloat = 32
  let panel = OwnerPromptPanel(contentRect: NSRect(x: 0, y: 0, width: side, height: side),
    styleMask: [.borderless], backing: .buffered, defer: false)
  panel.isOpaque = true
  panel.backgroundColor = .black
  panel.alphaValue = 1
  panel.level = .floating
  panel.hasShadow = false
  // Never part of a capture: the owner sees the privacy cover, nothing else.
  panel.sharingType = .none
  panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
  let host = NSView(frame: NSRect(x: 0, y: 0, width: side, height: side))
  let control = LAAuthenticationView(context: context, controlSize: .regular)
  control.frame = NSRect(x: 0, y: 0, width: side, height: side)
  host.addSubview(control)
  panel.contentView = host
  if let screen = NSScreen.main {
    let visible = screen.visibleFrame
    panel.setFrameOrigin(NSPoint(x: visible.midX - side / 2, y: visible.minY + 72))
  }
  panel.makeKeyAndOrderFront(nil)
  print("panel \(panel.windowNumber)"); fflush(stdout)
  var answered = false
  let started = DispatchTime.now()
  DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) {
    context.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, localizedReason: reason) { success, error in
      guard !answered else { return }
      answered = true
      let code = (error as NSError?)?.code
      let instant = DispatchTime.now().uptimeNanoseconds &- started.uptimeNanoseconds < 2_500_000_000
      // This macOS will not accept an embedded control: let Main retry with its sheet.
      if !success, instant, code == LAError.notInteractive.rawValue || code == LAError.systemCancel.rawValue {
        print("fallback"); fflush(stdout); exit(0)
      }
      print(success ? "verified" : "denied"); fflush(stdout); exit(0)
    }
  }
  print("ready owner-prompt"); fflush(stdout)
  DispatchQueue.global().async {
    while let command = readLine() {
      guard command.utf8.count <= 16 else { exit(2) }
      if command == "stop" { break }
    }
    DispatchQueue.main.async {
      answered = true
      context.invalidate()
      panel.orderOut(nil)
      print("stopped"); fflush(stdout); exit(0)
    }
  }
  NSApp.run()
  exit(0)
}
// `--biometry`: which biometry this Mac offers, so the copy names it the way Apple does
// (Touch ID / Face ID / Optic ID; `LAContext.biometryType`). Fixed words only.
if CommandLine.arguments == [CommandLine.arguments[0], "--biometry"] {
  guard inputCaller.code() != nil else { print("unavailable"); exit(2) }
  let context = LAContext()
  var problem: NSError?
  guard context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &problem) else {
    print("none"); exit(0)
  }
  switch context.biometryType {
  case .touchID: print("touchid")
  case .faceID: print("faceid")
  case .opticID: print("opticid")
  default: print("none")
  }
  exit(0)
}
if CommandLine.arguments.count == 2 && CommandLine.arguments[1] == "--lock-screen" {
  if let failure = lockOwnedSession(requireCaller: true) {
    print("lock-failed \(failure.rawValue)"); exit(2)
  }
  print("locked"); exit(0)
}
guard AXIsProcessTrusted() else { print("permission"); fflush(stdout); exit(2) }
if CommandLine.arguments.count == 4 && CommandLine.arguments[1] == "--editable-at" {
  guard let session = ownedConsoleSession(), !(session["CGSSessionScreenIsLocked"] as? Bool ?? false),
    let x = Float(CommandLine.arguments[2]), let y = Float(CommandLine.arguments[3]),
    x.isFinite, y.isFinite else { exit(2) }
  let system = AXUIElementCreateSystemWide()
  AXUIElementSetMessagingTimeout(system, 0.25)
  var hit: AXUIElement?
  guard AXUIElementCopyElementAtPosition(system, x, y, &hit) == .success else { exit(2) }
  // Web fields can expose an inner text node at the tapped point.
  for _ in 0..<5 {
    guard let element = hit, handoffBool(element, kAXEnabledAttribute) != false else { break }
    let role = handoffString(element, kAXRoleAttribute) ?? ""
    if handoffEditableRoles.contains(role) || handoffIsSecure(element) {
      // Clicking a read-only preview can leave focus in the previous editor.
      let focused = handoffElement(handoffAttr(system, kAXFocusedUIElementAttribute))
      let editable = (handoffBool(element, "AXEditable") != false) &&
        (focused.map { CFEqual($0, element) } == true || handoffBool(element, kAXFocusedAttribute) == true)
      print(editable ? "editable" : "other"); exit(0)
    }
    if ["AXButton", "AXLink", "AXWindow", "AXWebArea"].contains(role) { break }
    hit = handoffElement(handoffAttr(element, kAXParentAttribute))
  }
  print("other"); exit(0)
}
if CommandLine.arguments == [CommandLine.arguments[0], "--handoff"] {
  // A single bounded request; values stay on stdin and are never echoed.
  var bytes: [UInt8] = []
  while bytes.count <= 65536 {
    var byte: UInt8 = 0
    guard read(STDIN_FILENO, &byte, 1) == 1 else { break }
    if byte == 10 { break }
    bytes.append(byte)
  }
  guard bytes.count <= 65536, let request = try? JSONSerialization.jsonObject(with: Data(bytes)) as? [String: Any],
    let session = CGSessionCopyCurrentDictionary() as? [String: Any] else { handoffRespond(["error": "unavailable"]) }
  bytes.withUnsafeMutableBufferPointer { buffer in for i in buffer.indices { buffer[i] = 0 } }
  // A locked screen is never read or typed into; the owner unlocks the computer first.
  if session["CGSSessionScreenIsLocked"] as? Bool ?? false { handoffRespond(["error": "locked"]) }
  // An app the person did not choose answers neither reads nor input (macOS 27.3+).
  if let pid = handoffPid(request), !selectInputTarget(pid) { handoffRespond(["error": "permission"]) }
  switch request["op"] as? String {
  case "windows": handoffRespond(handoffWindowList(request))
  case "snapshot": handoffRespond(handoffSnapshot(request))
  case "act": handoffRespond(handoffAct(request))
  case "secure": handoffRespond(handoffSecureTarget(request))
  case "raise": handoffRespond(handoffRaise(request))
  case "windowid": handoffRespond(handoffWindowIDFor(request))
  case "focused": handoffRespond(handoffFocusedField(request))
  case "pointer": handoffRespond(handoffPointer(request))
  case "exposePage": handoffRespond(handoffExposePage(request))
  default: handoffRespond(["error": "invalid"])
  }
}
if CommandLine.arguments == [CommandLine.arguments[0], "--privacy-input"] {
  // Awake time: system sleep must not count as Main going silent.
  var heartbeat = ProcessInfo.processInfo.systemUptime
  var previousApp: NSRunningApplication?
  let mask = privacyEventMask()
  // Context remains alive on this run loop until process exit; callbacks never
  // wait on stdin, Main or network and never print event contents.
  let context = UnsafeMutablePointer<PrivacyInputGate>.allocate(capacity: 1)
  context.initialize(to: PrivacyInputGate())
  guard let tap = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap,
    options: .defaultTap, eventsOfInterest: mask, callback: { _, type, event, info in
      let state = info!.assumingMemoryBound(to: PrivacyInputGate.self)
      if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
        // macOS turns off a tap that was slow or interrupted. Turn it back on; only a tap
        // that stays off (e.g. Accessibility revoked) ends this guard, and Main restarts it.
        if let tap = state.pointee.tap {
          CGEvent.tapEnable(tap: tap, enable: true)
          if CGEvent.tapIsEnabled(tap: tap) { return Unmanaged.passUnretained(event) }
        }
        print("error"); fflush(stdout); exit(2)
      }
      let physical = isPhysicalPrivacyEvent(type, event)
      let rawType = type.rawValue
      if PrivacyExtraEvent.isGesture(rawType) || rawType == PrivacyExtraEvent.systemDefined {
        if !physical { return state.pointee.phase == 2 ? nil : Unmanaged.passUnretained(event) }
        let nsEvent = rawType == PrivacyExtraEvent.systemDefined ? NSEvent(cgEvent: event) : nil
        let gestureType = rawType == PrivacyExtraEvent.gesture
          ? event.getIntegerValueField(PrivacyExtraEvent.gestureTypeField) : 0
        let (swallow, trigger) = PrivacyExtraEvent.classify(
          rawType: rawType,
          gestureType: gestureType,
          systemSubtype: nsEvent?.subtype.rawValue ?? 0,
          systemData1: nsEvent?.data1 ?? 0
        )
        guard swallow else { return Unmanaged.passUnretained(event) }
        if trigger {
          let notify = state.pointee.phase == 0
          if notify { state.pointee.phase = 1; print("local-input"); fflush(stdout) }
        }
        return nil
      }
      let key = type == .keyDown || type == .keyUp
      let mouseDown = [.leftMouseDown, .rightMouseDown, .otherMouseDown].contains(type)
      let mouseUp = [.leftMouseUp, .rightMouseUp, .otherMouseUp].contains(type)
      let press: Int64? = key ? event.getIntegerValueField(.keyboardEventKeycode)
        : (mouseDown || mouseUp ? 100000 + event.getIntegerValueField(.mouseEventButtonNumber) : nil)
      let (consume, notify) = state.pointee.consume(physical: physical, press: press,
        down: type == .keyDown || mouseDown, trigger: type == .keyDown || mouseDown || type == .flagsChanged,
        scroll: type == .scrollWheel, swallowPassive: PointerNotice.isMove(type))
      if notify { print("local-input"); fflush(stdout) }
      else if physical && PointerNotice.isMove(type)
        && state.pointee.pointer.due(ProcessInfo.processInfo.systemUptime) {
        print("pointer"); fflush(stdout)
      }
      return consume ? nil : Unmanaged.passUnretained(event)
    }, userInfo: context), let runSource = CFMachPortCreateRunLoopSource(nil, tap, 0) else {
      print("error"); fflush(stdout); exit(2)
    }
  context.pointee.tap = tap
  CFRunLoopAddSource(CFRunLoopGetMain(), runSource, .commonModes)
  CGEvent.tapEnable(tap: tap, enable: true)
  print("ready"); fflush(stdout)
  DispatchQueue.global().async {
    while let command = readLine() {
      guard command.utf8.count <= 16 else { exit(2) }
      DispatchQueue.main.async {
        heartbeat = ProcessInfo.processInfo.systemUptime
        switch command {
        case "ping": break
        case "confirm":
          previousApp = NSWorkspace.shared.frontmostApplication
          context.pointee.phase = 2; print("confirmed"); fflush(stdout)
        case "resume":
          _ = previousApp?.activate(options: [.activateIgnoringOtherApps])
          previousApp = nil
          context.pointee.phase = 0; print("ready"); fflush(stdout)
        default: exit(2)
        }
      }
    }
    exit(0) // Process exit removes the tap, even if Main died with a dialog up.
  }
  let timer = DispatchSource.makeTimerSource(queue: .main)
  timer.schedule(deadline: .now() + 1, repeating: 1)
  timer.setEventHandler {
    // Main pings every second. A short stall (or system sleep, which is not awake time)
    // must not end the session; only a Main silent for this long releases the tap, so a
    // stuck Cindy cannot shut the person here out. Main restarts the guard afterwards.
    if ProcessInfo.processInfo.systemUptime - heartbeat > 30 || inputCaller.code() == nil
      || !AXIsProcessTrusted() { exit(2) }
  }
  timer.resume()
  CFRunLoopRun()
  exit(0)
}
// Away guard (Settings → Keep working while away): Main shows the privacy masks
// while an Agent works and nobody is at this Mac. Physical input is consumed and
// becomes the real system lock, so the owner unlocks with Touch ID or password;
// injected Agent input passes. Losing Main (EOF, dead parent, being terminated with
// it) locks as well, so a crashed Cindy never leaves an unlocked desktop behind. A Main
// that is merely slow does not: its masks stay up and a touch here still locks.
// All state lives on the main queue; only fixed words cross stdout.
final class AwayGuard {
  var tap: CFMachPort?
  var gate = AwayInputGate()
  var pointer = PointerNotice()
  private(set) var ended = false
  private let lockSession: () -> SessionLockFailure?
  init(lockSession: @escaping () -> SessionLockFailure?) { self.lockSession = lockSession }
  /// `reason` is a fixed word for Main's log; it never carries event contents.
  func finish(lock: Bool, reason: String) {
    if ended { return }
    ended = true
    if lock { print("reason \(reason)"); fflush(stdout) }
    DispatchQueue.global().async { [self] in
      if !lock { print("released"); fflush(stdout); exit(0) }
      if let failure = lockSession() { print("lock-failed \(failure.rawValue)"); fflush(stdout); exit(3) }
      // The lock screen owns input now; never hold the owner's keys or clicks after unlock.
      DispatchQueue.main.sync { if let tap = tap { CGEvent.tapEnable(tap: tap, enable: false) } }
      print("locked"); fflush(stdout); exit(0)
    }
  }
}
if CommandLine.arguments == [CommandLine.arguments[0], "--away-guard"] {
  // Locking is the only action left once Main is gone; it never needs Main's authority.
  let away = AwayGuard(lockSession: { lockOwnedSession(requireCaller: false) })
  // A dead Main closes our stdout; writing the status word must not kill us before
  // the lock (2026-11-06: a force-quit Cindy left the desktop uncovered and unlocked).
  signal(SIGPIPE, SIG_IGN)
  // Being terminated along with Cindy also ends in the lock, never in an open desktop.
  var terminations: [DispatchSourceSignal] = []
  for number in [SIGTERM, SIGHUP, SIGINT] {
    signal(number, SIG_IGN)
    let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
    source.setEventHandler { away.finish(lock: true, reason: "terminated") }
    source.resume()
    terminations.append(source)
  }
  let mask = privacyEventMask()
  guard let tap = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap,
    options: .defaultTap, eventsOfInterest: mask, callback: { _, type, event, info in
      let away = Unmanaged<AwayGuard>.fromOpaque(info!).takeUnretainedValue()
      if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
        // macOS turns off a tap that was slow or interrupted. Turn it back on rather than
        // locking; only a tap that stays off (e.g. Accessibility revoked) ends in the lock.
        if away.ended { return Unmanaged.passUnretained(event) }
        if let tap = away.tap {
          CGEvent.tapEnable(tap: tap, enable: true)
          if CGEvent.tapIsEnabled(tap: tap) { return Unmanaged.passUnretained(event) }
        }
        away.finish(lock: true, reason: "tap-disabled")
        return Unmanaged.passUnretained(event)
      }
      let physical = isPhysicalPrivacyEvent(type, event)
      if !physical { return Unmanaged.passUnretained(event) }
      let rawType = type.rawValue
      if PrivacyExtraEvent.isGesture(rawType) || rawType == PrivacyExtraEvent.systemDefined {
        let nsEvent = rawType == PrivacyExtraEvent.systemDefined ? NSEvent(cgEvent: event) : nil
        let gestureType = rawType == PrivacyExtraEvent.gesture
          ? event.getIntegerValueField(PrivacyExtraEvent.gestureTypeField) : 0
        let (swallow, trigger) = PrivacyExtraEvent.classify(
          rawType: rawType,
          gestureType: gestureType,
          systemSubtype: nsEvent?.subtype.rawValue ?? 0,
          systemData1: nsEvent?.data1 ?? 0
        )
        guard swallow else { return Unmanaged.passUnretained(event) }
        if trigger {
          away.finish(lock: true, reason: rawType == PrivacyExtraEvent.systemDefined ? "key" : "gesture")
        }
        return nil
      }
      // Physical input never reaches the apps behind the cover; only a deliberate press
      // turns into the lock (see AwayInputGate).
      let scroll = Double(abs(event.getIntegerValueField(.scrollWheelEventPointDeltaAxis1))
        + abs(event.getIntegerValueField(.scrollWheelEventPointDeltaAxis2)))
      let now = ProcessInfo.processInfo.systemUptime
      if PointerNotice.isMove(type) && away.pointer.due(now) { print("pointer"); fflush(stdout) }
      if away.gate.isPresence(type, flags: event.flags, scroll: scroll, now: now) {
        let reason = type == .scrollWheel ? "scroll" : type == .flagsChanged ? "modifier"
          : type == .keyDown ? "key" : "click"
        away.finish(lock: true, reason: reason)
      }
      return nil
    }, userInfo: Unmanaged.passUnretained(away).toOpaque()), let runSource = CFMachPortCreateRunLoopSource(nil, tap, 0) else {
      print("error"); fflush(stdout); exit(2)
    }
  away.tap = tap
  CFRunLoopAddSource(CFRunLoopGetMain(), runSource, .commonModes)
  CGEvent.tapEnable(tap: tap, enable: true)
  print("ready"); fflush(stdout)
  DispatchQueue.global().async {
    while let command = readLine() {
      DispatchQueue.main.async {
        switch command {
        case "ping": break
        case "release": away.finish(lock: false, reason: "")
        case "lock": away.finish(lock: true, reason: "requested")
        // Anything unexpected ends in the safe state.
        default: away.finish(lock: true, reason: "command")
        }
      }
    }
    DispatchQueue.main.async { away.finish(lock: true, reason: "main-closed") }
  }
  // No heartbeat lock: a slow Main (or system sleep) left the masks up, and the cover
  // must not turn into a lock nobody asked for. A dead Main still locks.
  let timer = DispatchSource.makeTimerSource(queue: .main)
  timer.schedule(deadline: .now() + 1, repeating: 1)
  timer.setEventHandler {
    if inputCaller.code() == nil { away.finish(lock: true, reason: "main-gone") }
  }
  timer.resume()
  CFRunLoopRun()
  exit(0)
}
if CommandLine.arguments.count == 4 && CommandLine.arguments[1] == "--window" {
  guard let window = UInt32(CommandLine.arguments[2]), window > 0,
    let pid = Int32(CommandLine.arguments[3]), pid > 0 else { exit(2) }
  confine = HandoffConfine(window: window, pid: pid)
}
// Other entrypoints above (e.g. reading a selection) do not post global events.
// Remote control needs the whole Mac; a confined live view may still work in
// its own app when the person chose that app (macOS 27.3+).
guard CGPreflightPostEventAccess() || (confine.map { selectInputTarget($0.pid) } == true && inputTargetPid != nil) else {
  print("permission"); fflush(stdout); exit(2)
}
print("ready"); fflush(stdout)
let watchdog = DispatchSource.makeTimerSource(queue: .global())
watchdog.schedule(deadline: .now() + 1, repeating: 1)
watchdog.setEventHandler {
  lock.lock(); defer { lock.unlock() }
  if inputCaller.code() == nil { releaseAll(); exit(77) }
  let authorized = inputTargetPid == nil ? desktopInputAuthorized()
    : AXIsProcessTrusted() && appControlAllowed(inputTargetBundle) == true
  if !authorized { releaseAll(); print("error"); fflush(stdout); exit(2) }
  if Date().timeIntervalSince(lastSeen) > 5 { releaseAll() }
}
watchdog.resume()
signal(SIGTERM, SIG_IGN)
let termination = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())
termination.setEventHandler { lock.lock(); releaseAll(); lock.unlock(); exit(0) }
termination.resume()
while let line = readLine() {
  guard inputCaller.code() != nil else { lock.lock(); releaseAll(); lock.unlock(); exit(77) }
  guard line.utf8.count <= 65536, let data = line.data(using: .utf8), let events = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] else { continue }
  lock.lock(); lastSeen = Date()
  for event in events { apply(event) }
  lock.unlock()
  print("ok"); fflush(stdout)
}
lock.lock(); releaseAll(); lock.unlock()
#endif
