import ApplicationServices
import AppKit
import Carbon
import Foundation

func emitJson(_ payload: [String: Any]) {
  do {
    let data = try JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys])
    if let line = String(data: data, encoding: .utf8) {
      print(line)
      fflush(stdout)
    }
  } catch {
    fputs("{\"type\":\"error\",\"message\":\"Could not encode listener event.\"}\n", stderr)
    fflush(stderr)
  }
}

func preflightListenEventAccess() -> Bool {
  if #available(macOS 10.15, *) {
    return CGPreflightListenEventAccess()
  }
  return true
}

func requestListenEventAccess() -> Bool {
  if #available(macOS 10.15, *) {
    return CGRequestListenEventAccess()
  }
  return true
}

if CommandLine.arguments.contains("--preflight-listen-event-access") {
  let granted = preflightListenEventAccess()
  emitJson(["type": "permission", "permission": "input-monitoring", "granted": granted])
  exit(0)
}

if CommandLine.arguments.contains("--request-listen-event-access") {
  let granted = requestListenEventAccess()
  emitJson(["type": "permission", "permission": "input-monitoring", "granted": granted])
  exit(0)
}

FileHandle.standardInput.readabilityHandler = { handle in
  if handle.availableData.isEmpty { exit(0) }
}

enum RegisteredHotKey {
  static var keyDown = false
  static var active = false
  static let shortcutModifiers: NSEvent.ModifierFlags = [.command, .option, .control, .shift, .function]
  static var requiredModifiers: NSEvent.ModifierFlags = []
  static var keyDownCountAtPress: UInt32 = 0
  static var shortcutTimer: Timer?

  static var keyDownCount: UInt32 {
    CGEventSource.counterForEventType(.combinedSessionState, eventType: .keyDown)
  }

  static func update(down next: Bool) {
    guard keyDown != next else { return }
    keyDown = next
    guard next else {
      release(cancelled: keyDownCount != keyDownCountAtPress || hasExtraModifiers)
      return
    }
    guard !hasExtraModifiers else { return }
    keyDownCountAtPress = keyDownCount
    active = true
    emitJson(["type": "hotkey", "down": true])
    shortcutTimer = Timer.scheduledTimer(withTimeInterval: 0.012, repeats: true) { _ in
      let modifiers = NSEvent.modifierFlags.intersection(shortcutModifiers)
      let extraKeyDown = keyDownCount != keyDownCountAtPress
      if extraKeyDown || modifiers != requiredModifiers {
        release(cancelled: extraKeyDown || !modifiers.isSubset(of: requiredModifiers))
      }
    }
  }

  static var hasExtraModifiers: Bool {
    !NSEvent.modifierFlags.intersection(shortcutModifiers).isSubset(of: requiredModifiers)
  }

  static func release(cancelled: Bool) {
    guard active else { return }
    active = false
    shortcutTimer?.invalidate()
    shortcutTimer = nil
    emitJson(["type": "hotkey", "down": false, "cancelled": cancelled])
  }

  static func run(code: UInt32, modifiers: UInt32) -> Never {
    if modifiers & UInt32(cmdKey) != 0 { requiredModifiers.insert(.command) }
    if modifiers & UInt32(shiftKey) != 0 { requiredModifiers.insert(.shift) }
    if modifiers & UInt32(optionKey) != 0 { requiredModifiers.insert(.option) }
    if modifiers & UInt32(controlKey) != 0 { requiredModifiers.insert(.control) }
    let application = NSApplication.shared
    let target = GetApplicationEventTarget()
    var events = [
      EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed)),
      EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyReleased)),
    ]
    var reference: EventHotKeyRef?
    let installed = InstallEventHandler(target, { _, event, _ in
      guard let event = event else { return OSStatus(eventNotHandledErr) }
      RegisteredHotKey.update(down: GetEventKind(event) == UInt32(kEventHotKeyPressed))
      return noErr
    }, 2, &events, nil, nil)
    let identifier = EventHotKeyID(signature: 0x43494E44, id: 1)
    guard installed == noErr,
      RegisterEventHotKey(code, modifiers, identifier, target, UInt32(kEventHotKeyExclusive), &reference) == noErr else {
      emitJson(["type": "error", "message": "Could not register the voice shortcut. It may be in use."])
      exit(3)
    }
    emitJson(["type": "ready"])
    application.run()
    exit(0)
  }
}

if CommandLine.arguments.count == 4, CommandLine.arguments[1] == "--hotkey",
  let code = UInt32(CommandLine.arguments[2]), let modifiers = UInt32(CommandLine.arguments[3]) {
  RegisteredHotKey.run(code: code, modifiers: modifiers)
}

let keyCodeNames: [Int64: String] = [
  55: "MetaLeft",
  54: "MetaRight",
  58: "AltLeft",
  61: "AltRight",
  59: "ControlLeft",
  62: "ControlRight",
  56: "ShiftLeft",
  60: "ShiftRight",
  63: "Fn",
]

let functionKeyCodeNames: [Int64: String] = [
  64: "Function:F17",
  79: "Function:F18",
  80: "Function:F19",
  90: "Function:F20",
  96: "Function:F5",
  97: "Function:F6",
  98: "Function:F7",
  99: "Function:F3",
  100: "Function:F8",
  101: "Function:F9",
  103: "Function:F11",
  105: "Function:F13",
  106: "Function:F16",
  107: "Function:F14",
  109: "Function:F10",
  111: "Function:F12",
  113: "Function:F15",
  118: "Function:F4",
  120: "Function:F2",
  122: "Function:F1",
]

let modifierGroups: [String: CGEventFlags] = [
  "MetaLeft": .maskCommand,
  "MetaRight": .maskCommand,
  "AltLeft": .maskAlternate,
  "AltRight": .maskAlternate,
  "ControlLeft": .maskControl,
  "ControlRight": .maskControl,
  "ShiftLeft": .maskShift,
  "ShiftRight": .maskShift,
  "Fn": .maskSecondaryFn,
]

let modifierGroupMembers: [UInt64: Set<String>] = [
  CGEventFlags.maskCommand.rawValue: ["MetaLeft", "MetaRight"],
  CGEventFlags.maskAlternate.rawValue: ["AltLeft", "AltRight"],
  CGEventFlags.maskControl.rawValue: ["ControlLeft", "ControlRight"],
  CGEventFlags.maskShift.rawValue: ["ShiftLeft", "ShiftRight"],
  CGEventFlags.maskSecondaryFn.rawValue: ["Fn"],
]

enum ListenerState {
  static var pressedKeys = Set<String>()
  static var lastEmittedKeys: [String] = []
  static var functionKeyNamesByKeyCode: [Int64: String] = [:]

  static func emit(_ payload: [String: Any]) {
    emitJson(payload)
  }

  static func emitKeysIfChanged() {
    let keys = pressedKeys.sorted()
    if keys == lastEmittedKeys {
      return
    }
    lastEmittedKeys = keys
    emit(["type": "keys", "keys": keys])
  }

  static func handleModifierChanged(keyName: String, flags: CGEventFlags) {
    guard let group = modifierGroups[keyName] else {
      return
    }
    if flags.contains(group) {
      let groupPeers = modifierGroupMembers[group.rawValue] ?? []
      let anotherPeerIsDown = groupPeers.contains { $0 != keyName && pressedKeys.contains($0) }
      if pressedKeys.contains(keyName) && anotherPeerIsDown {
        pressedKeys.remove(keyName)
      } else {
        pressedKeys.insert(keyName)
      }
    } else {
      pressedKeys.remove(keyName)
    }
    emitKeysIfChanged()
  }

  static func functionKeyName(event: CGEvent) -> String? {
    var length = 0
    var characters = [UniChar](repeating: 0, count: 4)
    event.keyboardGetUnicodeString(
      maxStringLength: characters.count,
      actualStringLength: &length,
      unicodeString: &characters
    )
    guard length == 1 else {
      return nil
    }
    let value = Int(characters[0])
    let firstFunctionKey = Int(NSF1FunctionKey)
    let lastFunctionKey = Int(NSF24FunctionKey)
    guard value >= firstFunctionKey && value <= lastFunctionKey else {
      return nil
    }
    return "Function:F\(value - firstFunctionKey + 1)"
  }

  static func handleNonModifierKey(event: CGEvent, down: Bool) {
    let keyCode = event.getIntegerValueField(.keyboardEventKeycode)
    let name: String
    if down {
      let detected = functionKeyName(event: event)
        ?? functionKeyCodeNames[keyCode]
        ?? "KeyCode:\(keyCode)"
      functionKeyNamesByKeyCode[keyCode] = detected
      name = detected
    } else {
      name = functionKeyNamesByKeyCode.removeValue(forKey: keyCode)
        ?? functionKeyName(event: event)
        ?? "KeyCode:\(keyCode)"
    }
    if down {
      pressedKeys.insert(name)
    } else {
      pressedKeys.remove(name)
    }
    emitKeysIfChanged()
  }

  static func eventTapCallback(
    proxy: CGEventTapProxy,
    type: CGEventType,
    event: CGEvent,
    refcon: UnsafeMutableRawPointer?
  ) -> Unmanaged<CGEvent>? {
    let keyCode = event.getIntegerValueField(.keyboardEventKeycode)
    if type == .flagsChanged {
      if let keyName = keyCodeNames[keyCode] {
        handleModifierChanged(keyName: keyName, flags: event.flags)
      }
    } else if type == .keyDown || type == .keyUp {
      if keyCodeNames[keyCode] == nil {
        handleNonModifierKey(event: event, down: type == .keyDown)
      }
    }
    return Unmanaged.passUnretained(event)
  }
}

let eventMask =
  (1 << CGEventType.flagsChanged.rawValue) |
  (1 << CGEventType.keyDown.rawValue) |
  (1 << CGEventType.keyUp.rawValue)

guard let eventTap = CGEvent.tapCreate(
  tap: .cgSessionEventTap,
  place: .headInsertEventTap,
  options: .listenOnly,
  eventsOfInterest: CGEventMask(eventMask),
  callback: { proxy, type, event, refcon in
    ListenerState.eventTapCallback(proxy: proxy, type: type, event: event, refcon: refcon)
  },
  userInfo: nil
) else {
  ListenerState.emit([
    "type": "error",
    "message": "Could not listen for modifier shortcuts. Enable Input Monitoring for Cindy.",
  ])
  exit(3)
}

let runLoopSource = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, eventTap, 0)
CFRunLoopAddSource(CFRunLoopGetCurrent(), runLoopSource, .commonModes)
CGEvent.tapEnable(tap: eventTap, enable: true)
ListenerState.emit(["type": "ready"])
CFRunLoopRun()
