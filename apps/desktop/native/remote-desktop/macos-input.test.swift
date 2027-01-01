do {
  let app = AXUIElementCreateApplication(getpid())
  let field = AXUIElementCreateApplication(getppid())
  let leaf = AXUIElementCreateApplication(1)
  func hit(_ role: String, focused: AXUIElement? = nil, enabled: Bool = true,
           writable: Bool = true, child: String? = nil) -> Bool? {
    desktopEditableHit(child == nil ? field : leaf, in: app, read: { node, key in
      switch key {
      case kAXRoleAttribute: return (CFEqual(node, leaf) ? child! : role) as CFString
      case kAXEnabledAttribute: return enabled as CFBoolean
      case kAXFocusedUIElementAttribute: return focused
      case kAXParentAttribute: return CFEqual(node, leaf) ? field : nil
      case kAXSubroleAttribute, kAXFocusedAttribute: return nil
      default: preconditionFailure("Unexpected field attribute")
      }
    }, writable: { _ in writable })
  }
  precondition(hit(kAXScrollAreaRole) == nil)
  precondition(hit("AXWebArea") == nil)
  for role in ["AXTextField", "AXTextArea", "AXSearchField", "AXComboBox"] {
    precondition(hit(role, focused: field) == true)
    precondition(hit(role, focused: field, child: "AXStaticText") == true)
    precondition(hit(role, focused: field, child: "AXButton") == false)
    precondition(hit(role, focused: field, child: "AXLink") == false)
    precondition(hit(role, focused: app) == false)
    precondition(hit(role, focused: field, enabled: false) == false)
    precondition(hit(role, focused: field, writable: false) == false)
  }
  precondition(hit("AXButton", focused: field) == false)
  precondition(hit("AXCheckBox", focused: field) == false)
}

do {
  let child = AXUIElementCreateApplication(getpid())
  let parent = AXUIElementCreateApplication(getppid())
  precondition(handoffSecureResult(nil)["error"] as? String == "unavailable")
  for failure in [AXError.cannotComplete, .apiDisabled, .invalidUIElement] {
    let failed = handoffSecureResult(child) { _, _ in (failure, nil) }
    precondition(failed["error"] as? String == "unavailable")
    let failedParent = handoffSecureResult(child) { _, key in
      key == kAXSubroleAttribute ? (.attributeUnsupported, nil) : (failure, nil)
    }
    precondition(failedParent["error"] as? String == "unavailable")
  }
  let ordinary = handoffSecureResult(child) { _, key in
    key == kAXSubroleAttribute ? (.attributeUnsupported, nil) : (.noValue, nil)
  }
  precondition(ordinary["secure"] as? Bool == false)
  let protected = handoffSecureResult(child) { target, key in
    if key == kAXParentAttribute { return (.success, parent) }
    return CFEqual(target, parent) ? (.success, "AXSecureTextField" as CFString) : (.noValue, nil)
  }
  precondition(protected["secure"] as? Bool == true)
  precondition(handoffSecureTarget(["pid": Int(getpid()), "point": [1.0]])["error"] as? String == "unavailable")
}

do {
  let initialLocation = location
  let initialClickTime = lastClickAt
  prewarmMouseEventCreation()
  precondition(buttons.isEmpty && keys.isEmpty && location == initialLocation)
  precondition(clickCount == 0 && lastClickButton == -1 && lastClickAt == initialClickTime)
}

for down in [true, false] {
  keys = []
  let desktop = makeKeyEvent(103, down)!
  precondition(desktop.flags.contains(.maskSecondaryFn), "F11 must match the system shortcut")
  precondition(!desktop.flags.contains(.maskControl))

  keys = [59]
  let windows = makeKeyEvent(126, down)!
  precondition(windows.flags.contains([.maskControl, .maskSecondaryFn, .maskNumericPad]),
               "Control-Up must retain both the remote modifier and intrinsic arrow flags")

  keys = [55, 56]
  let letter = makeKeyEvent(0, down)!
  precondition(letter.flags.contains([.maskCommand, .maskShift]))
  precondition(!letter.flags.contains(.maskSecondaryFn), "Letters must not become function keys")

  keys = []
  precondition(!makeKeyEvent(0, down)!.flags.contains(.maskCommand), "Released modifiers must clear")
  letter.flags.formUnion([.maskSecondaryFn, .maskNumericPad, .maskControl])
  configureKeyFlags(letter, 0, down)
  precondition(letter.flags.intersection([.maskSecondaryFn, .maskNumericPad, .maskControl, .maskCommand, .maskShift]).isEmpty,
               "Previous shortcut flags must not leak into ordinary typing")
  let control = makeKeyEvent(59, down)!
  precondition(control.type == .flagsChanged, "Modifier keys must emit flagsChanged")
  precondition(!control.flags.contains(.maskSecondaryFn), "Control must not inherit F11's Fn state")

  keys = [60]
  let rightShift = makeKeyEvent(60, down)!
  precondition(rightShift.type == .flagsChanged && rightShift.flags.contains(.maskShift))
  precondition((rightShift.flags.rawValue & 0x000004) != 0, "Right Shift must set right-side mask")

  keys = [54]
  let rightCmd = makeKeyEvent(54, down)!
  precondition(rightCmd.type == .flagsChanged && rightCmd.flags.contains(.maskCommand))
  precondition((rightCmd.flags.rawValue & 0x000010) != 0, "Right Command must set right-side mask")

  keys = []
  capsLockActive = true
  let caps = makeKeyEvent(57, down)!
  precondition(caps.type == .flagsChanged && caps.flags.contains(.maskAlphaShift))
  let upperLetter = makeKeyEvent(0, down)!
  precondition(upperLetter.type == (down ? .keyDown : .keyUp))
  precondition(upperLetter.flags.contains(.maskAlphaShift))
  capsLockActive = false
}
precondition(keyCodes["CapsLock"] == 57 && keyCodes["ShiftRight"] == 60 && keyCodes["ControlRight"] == 62 && keyCodes["AltRight"] == 61 && keyCodes["MetaRight"] == 54)
keys = []
capsLockActive = false
precondition(applyCapsLockState(true) && capsLockActive)
precondition(!applyCapsLockState(true) && capsLockActive)
precondition(!applyCapsLockState(false) && capsLockActive)
keys = [57]
releaseAll()
precondition(keys.isEmpty && capsLockActive, "releaseAll must clear held keys without resetting latched Caps Lock")
precondition(applyCapsLockState(true) && !capsLockActive)
precondition(!applyCapsLockState(false) && !capsLockActive)
precondition(nextInputSourceIndex(ids: [], currentId: nil) == nil)
precondition(nextInputSourceIndex(ids: ["abc"], currentId: "abc") == nil)
precondition(nextInputSourceIndex(ids: ["abc", "pinyin"], currentId: "abc") == 1)
precondition(nextInputSourceIndex(ids: ["abc", "pinyin"], currentId: "pinyin") == 0)
precondition(nextInputSourceIndex(ids: ["abc", "pinyin"], currentId: "other") == 0)
print("native keyboard flags passed")
do {
  func layout(_ id: String) -> Data {
    let filter = [kTISPropertyInputSourceID: id] as CFDictionary
    let sources = TISCreateInputSourceList(filter, true).takeRetainedValue() as! [TISInputSource]
    let raw = TISGetInputSourceProperty(sources[0], kTISPropertyUnicodeKeyLayoutData)!
    return Unmanaged<CFData>.fromOpaque(raw).takeUnretainedValue() as Data
  }
  let us = textStrokes(layout: layout("com.apple.keylayout.US"), keyboardType: 40)
  precondition(us["a"] == TextStroke(code: 0, modifiers: []))
  precondition(us["Z"] == TextStroke(code: 6, modifiers: [56]))
  precondition(us["1"] == TextStroke(code: 18, modifiers: []))
  precondition(us["!"] == TextStroke(code: 18, modifiers: [56]))
  precondition(us[" "] == TextStroke(code: 49, modifiers: []))
  precondition(us["\n"]?.code == 36 && us["\r\n"]?.code == 36 && us["\t"]?.code == 48)
  for scalar in 0x20...0x7e {
    precondition(us[Character(UnicodeScalar(UInt8(scalar)))] != nil, "US layout must reach printable ASCII")
  }
  precondition(us["\u{8}"] == nil && us["\u{1b}"] == nil)

  let french = textStrokes(layout: layout("com.apple.keylayout.French"), keyboardType: 41)
  precondition(french["a"] == TextStroke(code: 12, modifiers: []))
  precondition(french["1"] == TextStroke(code: 18, modifiers: [56]))
  precondition(french["^"]?.code != 33, "Dead keys must not stand in for the finished character")

  let steps = textKeySteps("aBCd", strokes: us)!
  precondition(steps == [
    TextKeyStep(code: 0, down: true), TextKeyStep(code: 0, down: false),
    TextKeyStep(code: 56, down: true),
    TextKeyStep(code: 11, down: true), TextKeyStep(code: 11, down: false),
    TextKeyStep(code: 8, down: true), TextKeyStep(code: 8, down: false),
    TextKeyStep(code: 56, down: false),
    TextKeyStep(code: 2, down: true), TextKeyStep(code: 2, down: false),
  ])
  for text in ["ab中", "🚀ab", "a\u{8}"] {
    precondition(textKeySteps(text, strokes: us) == nil, "Unreachable text must not be typed in part")
  }
  precondition(textKeySteps("", strokes: us) == [])

  precondition(textStepCost([], modifierCount: 2, restoreCapsLock: true) == 0)
  precondition(textStepCost(steps, modifierCount: 1, restoreCapsLock: true) == steps.count + 4)

  do {
    var budget = physicalTextMaxBatchSteps
    var sleeps: [useconds_t] = []
    let first = textKeySteps(String(repeating: "a", count: 150), strokes: us)!
    let second = textKeySteps(String(repeating: "b", count: 150), strokes: us)!
    precondition(postTextKeySteps(first, remainingSteps: &budget, sleepMicros: { sleeps.append($0) }, post: { _ in }))
    precondition(budget == physicalTextMaxBatchSteps - 300)
    precondition(!postTextKeySteps(second, remainingSteps: &budget, sleepMicros: { sleeps.append($0) }, post: { _ in }),
                 "Second text exceeding remaining batch step budget must be refused without partial typing")
    precondition(sleeps.count == 300 && sleeps.allSatisfy { $0 == physicalTextIntervalMicros },
                 "Every emitted physical step must keep the full 8 ms interval")
    let small = textKeySteps("ok", strokes: us)!
    precondition(postTextKeySteps(small, remainingSteps: &budget, sleepMicros: { sleeps.append($0) }, post: { _ in }),
                 "Small text fitting in remaining batch steps must still succeed")
    precondition(Int(physicalTextIntervalMicros) * physicalTextMaxBatchSteps <= 4_000_000,
                 "Full batch sleep bound must stay well below watchdog and host timeout")
  }

  do {
    var fakeTime = Date(timeIntervalSince1970: 1000)
    let reply = applyEventBatch([["kind": "text", "text": "a"]], now: { fakeTime }) { _, _ in
      fakeTime = fakeTime.addingTimeInterval(6)
    }
    precondition(reply == "ok")
    precondition(
      fakeTime.timeIntervalSince(lastSeen) < 0.001,
      "Batch completion must refresh lastSeen so the 5s idle watchdog does not call releaseAll"
    )
  }

  keys = [55]
  capsLockActive = true
  var posted: [(code: Int64, flags: CGEventFlags)] = []
  var modBudget = physicalTextMaxBatchSteps
  var modSleeps: [useconds_t] = []
  precondition(postTextKeySteps(textKeySteps("aB", strokes: us)!, remainingSteps: &modBudget, sleepMicros: { modSleeps.append($0) }) { event in
    posted.append((event!.getIntegerValueField(.keyboardEventKeycode), event!.flags))
  })
  precondition(posted.map(\.code) == [55, 57, 0, 0, 56, 11, 11, 56, 57, 55])
  precondition(modSleeps.count == posted.count && modSleeps.allSatisfy { $0 == physicalTextIntervalMicros })
  precondition(modBudget == physicalTextMaxBatchSteps - posted.count)
  for event in posted[2...3] {
    precondition(event.flags.intersection([.maskCommand, .maskShift, .maskAlphaShift]).isEmpty)
  }
  for event in posted[5...6] {
    precondition(event.flags.contains(.maskShift))
    precondition(event.flags.intersection([.maskCommand, .maskAlphaShift]).isEmpty)
  }
  precondition(keys == [55] && capsLockActive, "Typing must restore held modifiers")
  var emptyPosted = 0
  precondition(postTextKeySteps([], remainingSteps: &modBudget, sleepMicros: { _ in }) { _ in emptyPosted += 1 })
  precondition(emptyPosted == 0, "Empty text must not toggle held modifiers")
  keys = []
  capsLockActive = false

  precondition(forwardsKeycodes(target: nil, candidates: [7], isFrontmost: { $0 == 7 }))
  precondition(!forwardsKeycodes(target: nil, candidates: [7], isFrontmost: { _ in false }))
  precondition(!forwardsKeycodes(target: nil, candidates: [], isFrontmost: { _ in true }))
  precondition(forwardsKeycodes(target: 7, candidates: [7], isFrontmost: { _ in false }))
  precondition(!forwardsKeycodes(target: 8, candidates: [7], isFrontmost: { _ in true }))
  precondition(keycodeForwardingBundles == ["com.apple.ScreenSharing"])
}
print("native keycode text passed")


for press: Int64 in [36, 100000] {
  var gate = PrivacyInputGate()
  precondition(gate.consume(physical: false, press: press, down: true, trigger: true) == (false, false))
  precondition(gate.consume(physical: true, press: press, down: true, trigger: true) == (true, true))
  precondition(gate.consume(physical: false, press: press, down: false, trigger: false) == (false, false))
  gate.phase = 2
  precondition(gate.consume(physical: false, press: press, down: true, trigger: true) == (true, false))
  precondition(gate.consume(physical: true, press: press, down: true, trigger: true) == (true, false))
  precondition(gate.consume(physical: true, press: press, down: false, trigger: false) == (true, false))
  precondition(gate.consume(physical: true, press: press, down: true, trigger: true) == (false, false))
  gate.phase = 0
  precondition(gate.consume(physical: false, press: press, down: true, trigger: true) == (false, false))
}

var wheelGate = PrivacyInputGate()
for phase in [0, 1, 2, 0] {
  wheelGate.phase = phase
  precondition(wheelGate.consume(physical: false, press: nil, down: false, trigger: false, scroll: true) == (phase == 2, false))
  precondition(wheelGate.consume(physical: true, press: nil, down: false, trigger: false, scroll: true) == (true, phase == 0))
  precondition(wheelGate.swallowed.isEmpty)
}

do {
  let target = HandoffConfine(window: 71, pid: 20)
  let point = CGPoint(x: -80, y: -50)
  precondition(confineHit(target, point, primaryHeight: 900) { hit in
    hit == CGPoint(x: -80, y: 950) ? 71 : 0
  })
  precondition(!confineHit(target, point, primaryHeight: 900) { _ in 72 }, "Another window of the same app must block input")
  precondition(!confineHit(target, point, primaryHeight: 900) { _ in 0 }, "An unknown recipient must block input")
}
do {
  let target = HandoffConfine(window: 71, pid: 20)
  let bounds = CGRect(x: -400, y: 100, width: 201, height: 101)
  let center = CGPoint(x: -300, y: 150)
  func editable(_ x: Double = 0.5, _ y: Double = 0.5, frame: CGRect? = bounds,
                owned: Bool = true, field: Bool = true) -> Bool {
    confinedEditableAt(target, x, y, frame: { _ in frame },
                       owns: { $0.window == 71 && $1 == center && owned },
                       editable: { $0.pid == 20 && $1 == center && field })
  }
  precondition(editable(), "A field is looked up where the window is, not where the display starts")
  precondition(!editable(field: false))
  precondition(!editable(owned: false), "A field in a window on top is never reported")
  precondition(!editable(frame: nil), "No window, no field")
  precondition(!editable(1.2, 0.5) && !editable(.nan, 0.5), "Points outside the window are refused")
}
do {
  let absent = HandoffConfine(window: 0xFFFF_FFF0, pid: 99_999_999)
  keys = []; buttons = []; location = CGPoint(x: 40, y: 50)
  precondition(confined(["kind": "move", "x": 0.5, "y": 0.5], absent) == nil, "No window, no pointer")
  precondition(confined(["kind": "button", "button": 0, "down": true, "x": 0.5, "y": 0.5], absent) == nil)
  let release: [String: Any] = ["kind": "button", "button": 0, "down": false, "x": 0.9, "y": 0.9]
  precondition(confined(release, absent) == nil, "A blocked press must not send a stray release")
  buttons = [0]
  let up = confined(release, absent)
  buttons = []
  precondition(up?["x"] as? Double == 40 && up?["y"] as? Double == 50, "A release always lands where the pointer is")
  precondition(confined(["kind": "scroll", "dx": 0.0, "dy": 3.0], absent) == nil)
  precondition(confined(["kind": "text", "text": "a"], absent) == nil, "Typing only while the app is focused")
  precondition(confined(["kind": "key", "code": "KeyA", "down": true], absent) == nil)
  precondition(confined(["kind": "key", "code": "F3", "down": true], absent) == nil, "No function keys")
  precondition(confined(["kind": "key", "code": "KeyA", "down": false], absent) == nil, "Nothing to release")
  keys = [0]
  precondition(confined(["kind": "key", "code": "KeyA", "down": false], absent) != nil, "A held key is always released")
  keys = [55]
  precondition(confined(["kind": "key", "code": "Tab", "down": true], absent) == nil, "No app switcher")
  keys = [55, 59]
  precondition(confined(["kind": "key", "code": "KeyQ", "down": true], absent) == nil, "No lock-screen shortcut")
  precondition(confined(["kind": "wheel"], absent) == nil)
  keys = []
}
do {
  let main: [Double] = [0, 0, 800, 600]
  let bubble: [Double] = [10, 10, 250, 100]
  func info(_ id: Int, _ frame: [Double], _ pid: Int32 = 20, alpha: Double? = nil, onscreen: Bool? = nil) -> [String: Any] {
    var entry: [String: Any] = [kCGWindowOwnerPID as String: pid, kCGWindowNumber as String: id,
     kCGWindowBounds as String: CGRect(x: frame[0], y: frame[1], width: frame[2], height: frame[3]).dictionaryRepresentation]
    if let alpha = alpha { entry[kCGWindowAlpha as String] = alpha }
    if let onscreen = onscreen { entry[kCGWindowIsOnscreen as String] = onscreen }
    return entry
  }
  let original = info(71, main)
  let auxiliary = info(72, bubble)
  precondition(handoffWindowIdentities(20, [main, bubble], [auxiliary, original]) == [71, 72], "New auxiliary windows cannot replace the main window's identity")
  precondition(handoffWindowIdentities(20, [main], [info(99, main)]) == [99], "A same-frame replacement has a different identity")
  precondition(handoffWindowIdentities(20, [main, main], [original]) == [nil, nil], "Two AX windows at the same frame are ambiguous")
  precondition(handoffWindowIdentities(20, [main], [original, info(99, main)]) == [nil], "Two server windows at the same frame are ambiguous")
  precondition(handoffWindowIdentities(20, [main], [info(71, main, alpha: 1, onscreen: true), info(99, main, alpha: 0, onscreen: true)]) == [71], "Invisible overlays cannot make a visible window ambiguous")
  precondition(handoffWindowIdentities(20, [main], [info(71, main, onscreen: true), info(98, main, onscreen: false), info(99, main)]) == [nil], "An offscreen AX target cannot be distinguished by the visibility of same-frame CG windows")
  precondition(handoffWindowIdentities(20, [main], [info(71, main, onscreen: true), info(99, main, onscreen: true)]) == [nil], "Two onscreen server windows at the same frame remain ambiguous")
  precondition(handoffWindowIdentities(20, [main], [info(71, main, 21)]) == [nil], "Another process is never the target")
  precondition(handoffWindowIdentities(20, [[], [0, 0, 0, 0]], [original]) == [nil, nil], "Invalid frames provide no identity")
}
print("native window confinement passed")

do {
  let filter = CIFilter(name: "CIQRCodeGenerator")!
  filter.setValue("https://login.example.com/qr?token=abc".data(using: .utf8), forKey: "inputMessage")
  let code = filter.outputImage!.transformed(by: CGAffineTransform(scaleX: 8, y: 8))
  let canvas = CIImage(color: .white).cropped(to: CGRect(x: 0, y: 0, width: 1200, height: 800))
  let placed = code.transformed(by: CGAffineTransform(translationX: 700, y: 300)).composited(over: canvas)
  let rep = NSBitmapImageRep(ciImage: placed)
  let jpeg = rep.representation(using: .jpeg, properties: [.compressionFactor: 0.85])!
  let codes = handoffDetectQr(jpeg)
  precondition(codes.count == 1 && codes[0]["text"] as? String == "https://login.example.com/qr?token=abc", "The code says what it was made with")
  let box = codes[0]["box"] as! [Double]
  precondition(box[0] > 0.55 && box[0] < 0.65 && box[1] > 0.2 && box[1] < 0.36, "Top-left origin, as fractions")
  precondition(handoffDetectQr(Data([1, 2, 3])).isEmpty, "Not a picture, no codes")
}
print("native qr detection passed")

do {
  var gate = AwayInputGate()
  for type in [CGEventType.keyUp, .leftMouseUp, .rightMouseUp, .otherMouseUp, .mouseMoved, .leftMouseDragged] {
    precondition(!gate.isPresence(type, flags: [], scroll: 0, now: 0), "Releases and drift are noise")
  }
  precondition(!gate.isPresence(.flagsChanged, flags: [], scroll: 0, now: 0), "A modifier release is noise")
  precondition(!gate.isPresence(.flagsChanged, flags: .maskAlphaShift, scroll: 0, now: 0), "Caps Lock alone is noise")
  precondition(gate.isPresence(.flagsChanged, flags: .maskCommand, scroll: 0, now: 0), "Pressing a modifier is presence")
  precondition(gate.isPresence(.keyDown, flags: [], scroll: 0, now: 0))
  precondition(gate.isPresence(.leftMouseDown, flags: [], scroll: 0, now: 0))
  precondition(!gate.isPresence(.scrollWheel, flags: [], scroll: 10, now: 1), "One wheel tick is noise")
  precondition(!gate.isPresence(.scrollWheel, flags: [], scroll: 10, now: 3), "Ticks seconds apart do not add up")
  precondition(!gate.isPresence(.scrollWheel, flags: [], scroll: 10, now: 3.2))
  precondition(gate.isPresence(.scrollWheel, flags: [], scroll: 10, now: 3.4), "A real scroll is presence")
}
do {
  var gate = AwayInputGate(heldModifiers: [.maskControl, .maskShift])
  precondition(!gate.isPresence(.keyDown, flags: [.maskControl, .maskShift], scroll: 0, now: 0, autorepeat: true),
               "A shortcut key still held down is not someone returning")
  precondition(!gate.isPresence(.keyUp, flags: [.maskControl, .maskShift], scroll: 0, now: 0))
  precondition(!gate.isPresence(.flagsChanged, flags: .maskControl, scroll: 0, now: 0),
               "Letting go of one shortcut modifier while another is held is noise")
  precondition(!gate.isPresence(.flagsChanged, flags: [], scroll: 0, now: 0))
  precondition(gate.isPresence(.flagsChanged, flags: .maskControl, scroll: 0, now: 0),
               "Pressing a modifier again after letting go is presence")
  precondition(!gate.isPresence(.flagsChanged, flags: [], scroll: 0, now: 0))
  precondition(gate.isPresence(.keyDown, flags: [], scroll: 0, now: 0), "A fresh key press is presence")
  var fresh = AwayInputGate()
  precondition(fresh.isPresence(.flagsChanged, flags: [.maskCommand, .maskShift], scroll: 0, now: 0))
  precondition(!fresh.isPresence(.flagsChanged, flags: .maskCommand, scroll: 0, now: 0))
  precondition(fresh.isPresence(.flagsChanged, flags: [.maskCommand, .maskAlternate], scroll: 0, now: 0),
               "Adding a different modifier is presence")
  var caps = AwayInputGate(heldModifiers: .maskAlphaShift)
  precondition(caps.isPresence(.flagsChanged, flags: [.maskAlphaShift, .maskShift], scroll: 0, now: 0),
               "Caps Lock in the starting state does not hide a later modifier press")
}
do {
  var gate = LockKeyGate()
  precondition(LockKeyGate.isTouchIDTap(rawType: PrivacyExtraEvent.systemDefined, subtype: 16))
  precondition(!LockKeyGate.isTouchIDTap(rawType: PrivacyExtraEvent.systemDefined, subtype: 8))
  precondition(!LockKeyGate.isTouchIDTap(rawType: PrivacyExtraEvent.systemDefined, subtype: 17))
  precondition(!LockKeyGate.isTouchIDTap(rawType: 10, subtype: 16))
  precondition(!gate.hasPending)
  precondition(gate.pollInterval == LockKeyGate.idleCheckInterval)
  precondition(gate.press(now: 10))
  precondition(gate.hasPending)
  precondition(gate.pollInterval == LockKeyGate.pendingCheckInterval)
  precondition(!gate.press(now: 10.3))
  precondition(!gate.press(now: 10.9))
  precondition(!gate.overdue(now: 11.9))
  precondition(gate.overdue(now: 12.1))
  precondition(!gate.hasPending)
  precondition(gate.pollInterval == LockKeyGate.idleCheckInterval)
  precondition(!gate.overdue(now: 15))
  precondition(gate.press(now: 20))
  precondition(gate.hasPending)
  gate.acknowledge()
  precondition(!gate.hasPending)
  precondition(gate.pollInterval == LockKeyGate.idleCheckInterval)
  precondition(!gate.overdue(now: 30))
  precondition(!gate.takePending())
  precondition(gate.press(now: 31))
  precondition(gate.takePending())
  precondition(!gate.takePending())

  var health = LockKeyHealthSchedule()
  precondition(health.due(now: 10.0))
  precondition(!health.due(now: 10.25))
  precondition(!health.due(now: 11.4))
  precondition(health.due(now: 11.5))
  precondition(!health.due(now: 12.9))
  precondition(health.due(now: 13.0))

  var results: [(Bool, Int32)] = []
  let pendingExit = LockKeys { results.append(($0, $1)) }
  precondition(pendingExit.gate.press(now: 1))
  pendingExit.finish(code: 0)
  pendingExit.finish(code: 2)
  precondition(pendingExit.ended)
  precondition(results.count == 1 && results[0] == (true, 0))

  results = []
  let ackedExit = LockKeys { results.append(($0, $1)) }
  precondition(ackedExit.gate.press(now: 1))
  ackedExit.gate.acknowledge()
  ackedExit.finish(code: 0)
  precondition(results.count == 1 && results[0] == (false, 0))

  results = []
  let idleExit = LockKeys { results.append(($0, $1)) }
  idleExit.finish(code: 2)
  precondition(results.count == 1 && results[0] == (false, 2))

  results = []
  let fallbackExit = LockKeys { results.append(($0, $1)) }
  fallbackExit.finish(code: 0, fallback: true)
  precondition(results.count == 1 && results[0] == (true, 0))
}
do {
  var health = AwayGuardHealth(lastPing: 10)
  precondition(health.lockReason(now: 39.99, callerAlive: true) == nil)
  health.lastPing = 39
  precondition(health.lockReason(now: 40, callerAlive: true) == nil)
  precondition(health.lockReason(now: 40, callerAlive: false) == "main-gone")
  precondition(health.lockReason(now: 69, callerAlive: true) == "main-timeout")
  precondition(health.needsRetry(now: 69, callerAlive: true))
  precondition(!health.needsRetry(now: 69, callerAlive: false))
  health.lastPing = 70
  precondition(!health.needsRetry(now: 71, callerAlive: true))
}
print("native away input gate passed")

do {
  let mask = privacyEventMask()
  for raw in PrivacyExtraEvent.allRawValues {
    precondition((mask & (CGEventMask(1) << UInt64(raw))) != 0, "Mask must include raw event \(raw)")
  }
  precondition(PrivacyExtraEvent.classify(rawType: PrivacyExtraEvent.gesture, gestureType: 23) == (true, true))
  precondition(PrivacyExtraEvent.classify(rawType: PrivacyExtraEvent.gesture, gestureType: 16) == (true, true))
  precondition(PrivacyExtraEvent.classify(rawType: PrivacyExtraEvent.gesture, gestureType: 8) == (true, true))
  for passive in [Int64(0), 1, 2, 6] {
    precondition(PrivacyExtraEvent.classify(rawType: PrivacyExtraEvent.gesture, gestureType: passive) == (true, false))
  }
  for boundary in [PrivacyExtraEvent.beginGesture, PrivacyExtraEvent.endGesture] {
    precondition(PrivacyExtraEvent.classify(rawType: boundary) == (true, false))
  }
  for active in [PrivacyExtraEvent.rotate, PrivacyExtraEvent.magnify, PrivacyExtraEvent.swipe,
                 PrivacyExtraEvent.smartMagnify, PrivacyExtraEvent.quickLook, PrivacyExtraEvent.pressure] {
    precondition(PrivacyExtraEvent.classify(rawType: active) == (true, true))
  }
  precondition(PrivacyExtraEvent.classify(rawType: PrivacyExtraEvent.systemDefined, systemSubtype: 8, systemData1: 0x0A00) == (true, true))
  precondition(PrivacyExtraEvent.classify(rawType: PrivacyExtraEvent.systemDefined, systemSubtype: 8, systemData1: 0x0B00) == (true, false))
  precondition(PrivacyExtraEvent.classify(rawType: PrivacyExtraEvent.systemDefined, systemSubtype: 1, systemData1: 0x0A00) == (false, false))
  var moveGate = PrivacyInputGate()
  precondition(moveGate.consume(physical: true, press: nil, down: false, trigger: false, swallowPassive: true) == (true, false))
  moveGate.phase = 1
  precondition(moveGate.consume(physical: true, press: nil, down: false, trigger: false, swallowPassive: true) == (true, false))
  moveGate.phase = 2
  precondition(moveGate.consume(physical: true, press: nil, down: false, trigger: false, swallowPassive: true) == (false, false))
}
do {
  precondition(ExternalRemoteDesktopMatcher.matches(
    path: "/System/Library/CoreServices/RemoteManagement/ScreensharingAgent.bundle/Contents/MacOS/ScreensharingAgent",
    bundleId: nil
  ))
  precondition(ExternalRemoteDesktopMatcher.matches(
    path: "/System/Library/CoreServices/RemoteManagement/AppleVNCServer.bundle/Contents/MacOS/AppleVNCServer",
    bundleId: nil
  ))
  precondition(ExternalRemoteDesktopMatcher.matches(path: nil, bundleId: "com.apple.ScreensharingAgent"))
  precondition(ExternalRemoteDesktopMatcher.matches(path: nil, bundleId: "com.apple.screensharing.agent"))
  precondition(ExternalRemoteDesktopMatcher.matches(path: nil, bundleId: "com.apple.screensharing.daemon"))
  precondition(ExternalRemoteDesktopMatcher.matches(path: nil, bundleId: "com.netease.uuremote"))
  precondition(ExternalRemoteDesktopMatcher.matches(path: nil, bundleId: "com.netease.uuremote.server"))
  precondition(ExternalRemoteDesktopMatcher.matches(
    path: "/Applications/UURemote.app/Contents/MacOS/UURemoteServer",
    bundleId: nil
  ))
  precondition(ExternalRemoteDesktopMatcher.matches(
    path: "/Users/test/Applications/UU远程.app/Contents/MacOS/UURemoteHelper",
    bundleId: nil
  ))
  precondition(ExternalRemoteDesktopMatcher.matches(path: "/Applications/RustDesk.app/Contents/MacOS/rustdesk", bundleId: nil))
  precondition(!ExternalRemoteDesktopMatcher.matches(
    path: "/Applications/Cindy.app/Contents/Resources/tools/remote-desktop/cindy-macos-desktop-input",
    bundleId: "app.cindy.desktop"
  ))
  precondition(!ExternalRemoteDesktopMatcher.matches(path: "/usr/bin/osascript", bundleId: nil))
  var matcher = ExternalRemoteDesktopMatcher()
  var calls = 0
  precondition(!matcher.isMatch(pid: 0, now: 1) { _ in calls += 1; return (nil, "com.apple.ScreensharingAgent") })
  precondition(calls == 0)
  precondition(matcher.isMatch(pid: 42, now: 1) { _ in calls += 1; return ("/System/Library/CoreServices/RemoteManagement/screensharingd.bundle/Contents/MacOS/screensharingd", nil) })
  precondition(matcher.isMatch(pid: 42, now: 3) { _ in calls += 1; return (nil, nil) })
  precondition(calls == 1)
  precondition(!matcher.isMatch(pid: 42, now: 7) { _ in calls += 1; return ("/usr/bin/osascript", nil) })
  precondition(calls == 2)

  var privacyGate = PrivacyInputGate()
  let resolveExternal: (Int32) -> (path: String?, bundleId: String?) = { pid in
    switch pid {
    case 77:
      return ("/System/Library/CoreServices/RemoteManagement/ScreensharingAgent.bundle/Contents/MacOS/ScreensharingAgent", "com.apple.screensharing.agent")
    case 88:
      return ("/Applications/Cindy.app/Contents/Resources/tools/remote-desktop/cindy-macos-desktop-input", "app.cindy.desktop")
    default:
      return (nil, nil)
    }
  }
  let appleExternal = privacyGate.isExternalRemote(physical: false, pid: 77, now: 1, resolve: resolveExternal)
  let cindySynthetic = privacyGate.isExternalRemote(physical: false, pid: 88, now: 1, resolve: resolveExternal)
  precondition(appleExternal)
  precondition(!cindySynthetic)
  precondition(!PrivacyInputGate.triggersExit(.flagsChanged, flags: [], externalRemote: true))
  precondition(PrivacyInputGate.triggersExit(.flagsChanged, flags: [.maskCommand], externalRemote: true))
  precondition(PrivacyInputGate.triggersExit(.flagsChanged, flags: [], externalRemote: false))
  precondition(privacyGate.consume(
    physical: appleExternal,
    press: nil,
    down: false,
    trigger: PrivacyInputGate.triggersExit(.mouseMoved, flags: [], externalRemote: true),
    swallowPassive: true
  ) == (true, false))
  precondition(privacyGate.consume(
    physical: appleExternal,
    press: 100000,
    down: true,
    trigger: PrivacyInputGate.triggersExit(.leftMouseDown, flags: [], externalRemote: true)
  ) == (true, true))
  precondition(privacyGate.consume(
    physical: appleExternal,
    press: 100000,
    down: false,
    trigger: false
  ) == (true, false))
  privacyGate.phase = 2
  precondition(privacyGate.consume(
    physical: cindySynthetic,
    press: 100000,
    down: true,
    trigger: true
  ) == (true, false))
  precondition(privacyGate.consume(
    physical: appleExternal,
    press: nil,
    down: false,
    trigger: false,
    swallowPassive: true
  ) == (false, false))
  precondition(privacyGate.consume(
    physical: appleExternal,
    press: 100000,
    down: true,
    trigger: true
  ) == (false, false))
}
do {
  let screens: [(CGDirectDisplayID, CGRect)] = [
    (4, CGRect(x: 0, y: 0, width: 3008, height: 1692)),
    (1, CGRect(x: 3008, y: 277, width: 1736, height: 1133)),
    (7, CGRect(x: -1000, y: -400, width: 1000, height: 800))
  ]
  precondition(windowDisplay(CGRect(x: 3010, y: 322, width: 1721, height: 1010), screens) == 1)
  precondition(windowDisplay(CGRect(x: 643, y: 341, width: 1721, height: 1010), screens) == 4)
  precondition(windowDisplay(CGRect(x: 2800, y: 300, width: 1000, height: 700), screens) == 1)
  precondition(windowDisplay(CGRect(x: -800, y: -300, width: 900, height: 600), screens) == 7)
  precondition(windowDisplay(CGRect(x: -800, y: -950, width: 400, height: 300), screens) == nil)
  precondition(windowDisplay(.zero, screens) == nil)
}
do {
  let detector = RemoteWindowFollower()
  let application = URL(fileURLWithPath: "/Applications/Example.app")
  func decoded(_ event: [String: Any]) -> [String: Any] {
    let data = try! JSONSerialization.data(withJSONObject: [event])
    return (try! JSONSerialization.jsonObject(with: data) as! [[String: Any]])[0]
  }
  let press = decoded(["kind": "button", "button": 0, "down": true, "x": 40.0, "y": 800.0, "windowSequence": 1])
  let lift = decoded(["kind": "button", "button": 0, "down": false, "x": 40.0, "y": 800.0, "windowSequence": 2])
  keys.removeAll()
  precondition(detector.gesture(press, dockAt: { _ in application }) == nil)
  guard let match = detector.gesture(lift), case .dock(let url) = match.intent,
    url == application, match.serial == 2 else { fatalError() }
  precondition(detector.gesture(lift) == nil)
  precondition(detector.gesture(press, dockAt: { _ in application }) == nil)
  precondition(detector.gesture(["kind": "move", "x": 52.0, "y": 810.0]) == nil)
  precondition(detector.gesture(lift) == nil)
  func stroke(_ code: String, _ down: Bool) -> WindowIntent? {
    let match = detector.gesture(decoded(["kind": "key", "code": code, "down": down, "windowSequence": 5]),
      focusedPid: { 42 })
    if down { keys.insert(keyCodes[code]!) } else { keys.remove(keyCodes[code]!) }
    if let match = match { precondition(match.serial == 5) }
    return match?.intent
  }
  for command in ["MetaLeft", "MetaRight"] {
    for cancel in [true, false] {
      precondition(stroke(command, true) == nil)
      precondition(stroke("Tab", true) == nil)
      precondition(stroke("Tab", false) == nil)
      if cancel {
        precondition(stroke("Escape", true) == nil)
        precondition(stroke("Escape", false) == nil)
        precondition(stroke(command, false) == nil)
      } else {
        guard case .switched(42)? = stroke(command, false) else { fatalError() }
      }
    }
  }
  for (command, shift) in [("MetaLeft", "ShiftRight"), ("MetaRight", "ShiftLeft"), ("MetaRight", "ShiftRight")] {
    precondition(stroke(command, true) == nil)
    precondition(stroke("Tab", true) == nil)
    precondition(stroke("Tab", false) == nil)
    precondition(stroke(shift, true) == nil)
    precondition(stroke("Tab", true) == nil)
    precondition(stroke("Tab", false) == nil)
    precondition(stroke(shift, false) == nil)
    guard case .switched(42)? = stroke(command, false) else { fatalError() }
  }
}
print("native privacy gesture guard passed")

do {
  var gate = ViewerShortcutGate()
  precondition(gate.handle(keyCode: 0, down: true, flags: [], frontmostMatchesCaller: true) == .pass)
  precondition(gate.handle(keyCode: 8, down: true, flags: [.maskCommand], frontmostMatchesCaller: true) == .pass)
  precondition(gate.handle(keyCode: 48, down: true, flags: [.maskCommand], frontmostMatchesCaller: false) == .pass)
  precondition(gate.handle(keyCode: 48, down: true, flags: [.maskCommand], frontmostMatchesCaller: true) == .forward(code: "Tab", down: true))
  precondition(gate.handle(keyCode: 48, down: false, flags: [], frontmostMatchesCaller: false) == .forward(code: "Tab", down: false))
  precondition(gate.handle(keyCode: 49, down: true, flags: [.maskCommand], frontmostMatchesCaller: true) == .forward(code: "Space", down: true))
  precondition(gate.handle(keyCode: 49, down: false, flags: [.maskCommand], frontmostMatchesCaller: true) == .forward(code: "Space", down: false))
  precondition(gate.handle(keyCode: 49, down: true, flags: [.maskControl], frontmostMatchesCaller: true) == .forward(code: "Space", down: true))
  precondition(gate.handle(keyCode: 49, down: false, flags: [.maskControl], frontmostMatchesCaller: true) == .forward(code: "Space", down: false))
  precondition(gate.handle(keyCode: 126, down: true, flags: [.maskControl], frontmostMatchesCaller: true) == .forward(code: "ArrowUp", down: true))
  precondition(gate.handle(keyCode: 126, down: false, flags: [.maskControl], frontmostMatchesCaller: true) == .forward(code: "ArrowUp", down: false))
  precondition(gate.handle(keyCode: 4, down: true, flags: [.maskCommand], frontmostMatchesCaller: true) == .forward(code: "KeyH", down: true))
  precondition(gate.handle(keyCode: 4, down: false, flags: [.maskCommand], frontmostMatchesCaller: true) == .forward(code: "KeyH", down: false))
  precondition(gate.handle(keyCode: 53, down: true, flags: [.maskCommand, .maskAlternate], frontmostMatchesCaller: true) == .forward(code: "Escape", down: true))
  precondition(gate.handle(keyCode: 53, down: false, flags: [.maskCommand, .maskAlternate], frontmostMatchesCaller: true) == .forward(code: "Escape", down: false))
  precondition(gate.handle(keyCode: 103, down: true, flags: [], frontmostMatchesCaller: true) == .forward(code: "F11", down: true))
  precondition(gate.handle(keyCode: 103, down: false, flags: [], frontmostMatchesCaller: true) == .forward(code: "F11", down: false))
  precondition(gate.handle(keyCode: 53, down: true, flags: [.maskControl, .maskAlternate], frontmostMatchesCaller: true) == .escape)
  precondition(!gate.active)
  precondition(gate.handle(keyCode: 48, down: true, flags: [.maskCommand], frontmostMatchesCaller: true) == .pass)
  let encoded = viewerShortcutLine(code: "Tab", down: true, flags: [.maskCommand, .maskShift], isRepeat: false)
  precondition(encoded != nil && encoded!.contains("\"Tab\"") && encoded!.contains("\"meta\":true") && encoded!.contains("\"shift\":true"))
}
print("native viewer shortcut gate passed")

do {
  let board = NSPasteboard.withUniqueName()
  defer { board.releaseGlobally() }
  func write(_ value: String, commit: () -> Bool = { true }) -> [String: String] {
    transferClipboardText(board, request: ["content": ["text": value], "version": String(board.changeCount)],
      allowed: { true }, commit: commit)
  }
  func readBoard(allowed: () -> Bool = { true }) -> [String: String] {
    transferClipboardText(board, request: ["version": String(board.changeCount), "selection": false],
      selection: { preconditionFailure("unexpected selection") }, allowed: allowed,
      commit: { preconditionFailure("unexpected write") })
  }
  func manualCopy(textOnly: Bool = false, allowed: () -> Bool = { true },
                  selection: () -> String = { "" }) -> [String: String] {
    transferClipboardText(board, request: ["selection": true, "textOnly": textOnly],
      selection: selection, allowed: allowed, commit: { preconditionFailure("unexpected write") })
  }
  let sample = "sample 中文\n🎉"
  let version = write(sample)["version"]
  precondition(version == String(board.changeCount))
  precondition(board.string(forType: .string) == sample)
  let request: [String: Any] = ["version": String(board.changeCount), "selection": false]
  precondition(readBoard()["text"] == sample)
  precondition(manualCopy(selection: { "selected" })["text"] == "selected")
  precondition(manualCopy()["text"] == sample)
  precondition(manualCopy(textOnly: true)["text"] == sample)
  precondition(version == String(board.changeCount))
  var permitted = true
  precondition(manualCopy(allowed: { permitted }, selection: {
    permitted = false
    return ""
  })["error"] == "DESKTOP_CLIPBOARD_UNAVAILABLE")
  precondition(manualCopy(selection: {
    board.clearContents()
    return ""
  })["error"] == "DESKTOP_CLIPBOARD_CHANGED")
  precondition(write("cancelled", commit: { false })["error"] == "DESKTOP_CLIPBOARD_UNAVAILABLE")
  precondition(write("stale", commit: {
    board.clearContents()
    return board.setString("newer", forType: .string)
  })["error"] == "DESKTOP_CLIPBOARD_CHANGED")
  precondition(board.string(forType: .string) == "newer")
  precondition(transferClipboardText(board, request: request, allowed: { true }, commit: { false })["error"] == "DESKTOP_CLIPBOARD_CHANGED")
  precondition(transferClipboardText(board, request: request, allowed: { false }, commit: { true })["error"] == "DESKTOP_CLIPBOARD_UNAVAILABLE")
  board.clearContents()
  precondition(readBoard()["error"] == "CLIPBOARD_EMPTY")
  precondition(manualCopy()["error"] == "CLIPBOARD_EMPTY")
  var checks = 0
  precondition(readBoard(allowed: {
    checks += 1
    return checks == 1
  })["error"] == "DESKTOP_CLIPBOARD_UNAVAILABLE")
  checks = 0
  precondition(readBoard(allowed: {
    checks += 1
    if checks == 2 { board.clearContents() }
    return true
  })["error"] == "DESKTOP_CLIPBOARD_CHANGED")
  precondition(write(String(repeating: "a", count: 16385))["version"] == String(board.changeCount))
  precondition(manualCopy(textOnly: true)["error"] == "CLIPBOARD_TOO_LONG")
  precondition(write("fixture")["version"] == String(board.changeCount))
  precondition(readBoard()["text"] == "fixture")
  for marker in ["org.nspasteboard.ConcealedType", "org.nspasteboard.TransientType",
                 "org.nspasteboard.AutoGeneratedType", "com.agilebits.onepassword"] {
    board.clearContents()
    precondition(board.setString("fixture", forType: .string))
    precondition(board.setString("", forType: NSPasteboard.PasteboardType(marker)))
    precondition(readBoard()["error"] == "CLIPBOARD_UNSUPPORTED")
    precondition(manualCopy()["error"] == "CLIPBOARD_UNSUPPORTED")
  }
  board.clearContents()
  precondition(board.setString("", forType: .string))
  precondition(readBoard()["error"] == "CLIPBOARD_UNSUPPORTED")
}
print("native clipboard passed")
