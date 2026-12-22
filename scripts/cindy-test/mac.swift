import AppKit
import ApplicationServices
import ScreenCaptureKit

func send(_ value: String) {
    FileHandle.standardOutput.write(Data((value + "\n").utf8))
}

func stop(_ code: String) -> Never {
    send("ERR " + code)
    exit(1)
}

func checkAccess() {
    guard CGPreflightScreenCaptureAccess(), AXIsProcessTrusted() else { stop("MAC_PERMISSION_REQUIRED") }
}

func attribute(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, key as CFString, &value) == .success else { return nil }
    return value
}

func frame(_ element: AXUIElement) -> CGRect? {
    var origin = CGPoint.zero
    var size = CGSize.zero
    guard let p = attribute(element, kAXPositionAttribute), CFGetTypeID(p) == AXValueGetTypeID(),
          let s = attribute(element, kAXSizeAttribute), CFGetTypeID(s) == AXValueGetTypeID(),
          AXValueGetValue(p as! AXValue, .cgPoint, &origin),
          AXValueGetValue(s as! AXValue, .cgSize, &size) else { return nil }
    return CGRect(origin: origin, size: size)
}

func background(_ pid: pid_t) -> Bool {
    guard let front = NSWorkspace.shared.frontmostApplication, front.processIdentifier != pid,
          let app = NSRunningApplication(processIdentifier: pid), !app.isActive, !app.isHidden,
          !app.isTerminated, app.activationPolicy == .regular else { return false }
    return attribute(AXUIElementCreateApplication(pid), kAXFrontmostAttribute) as? Bool == false
}

@available(macOS 14.0, *)
struct Target {
    let window: SCWindow
    let pid: pid_t
    let id: String
    let title: String

    init?(_ window: SCWindow) {
        guard window.windowLayer == 0, window.isOnScreen, let owner = window.owningApplication,
              let app = NSRunningApplication(processIdentifier: owner.processID),
              let launch = app.launchDate, let name = window.title, !name.isEmpty,
              window.frame.width >= 1, window.frame.height >= 1,
              window.frame.width <= 16384, window.frame.height <= 16384,
              window.frame.width * window.frame.height <= 33554432,
              background(owner.processID) else { return nil }
        self.window = window
        pid = owner.processID
        title = owner.applicationName + " · " + name
        id = "\(window.windowID)-\(owner.processID)-\(Int64(launch.timeIntervalSince1970 * 1000))-\(Int(window.frame.width))-\(Int(window.frame.height))"
    }

    func press(_ x: Int, _ y: Int) {
        let rect = window.frame
        let point = CGPoint(x: rect.minX + CGFloat(x), y: rect.minY + CGFloat(y))
        let app = AXUIElementCreateApplication(pid)
        var hit: AXUIElement?
        var hitPID: pid_t = 0
        guard rect.contains(point), let windows = attribute(app, kAXWindowsAttribute) as? [AXUIElement] else {
            stop("WINDOW_LOST")
        }
        let matching = windows.filter { frame($0) == rect && attribute($0, kAXTitleAttribute) as? String == window.title }
        guard matching.count == 1, let bound = matching.first,
              attribute(bound, kAXSubroleAttribute) as? String == kAXStandardWindowSubrole,
              AXUIElementCopyElementAtPosition(app, Float(point.x), Float(point.y), &hit) == .success,
              let button = hit, AXUIElementGetPid(button, &hitPID) == .success, hitPID == pid,
              let parent = attribute(button, kAXWindowAttribute), CFEqual(parent, bound),
              attribute(button, kAXRoleAttribute) as? String == kAXButtonRole,
              [nil, "AXUnknown"].contains(attribute(button, kAXSubroleAttribute) as? String),
              attribute(button, kAXEnabledAttribute) as? Bool == true,
              let buttonRect = frame(button), rect.contains(buttonRect), buttonRect.contains(point),
              frame(bound) == rect else { stop("MAC_BUTTON_REQUIRED") }
        checkAccess()
        guard background(pid) else { stop("WINDOW_FOREGROUND") }
        guard AXUIElementPerformAction(button, kAXPressAction as CFString) == .success else { stop("MAC_PRESS_FAILED") }
        guard background(pid) else { stop("WINDOW_FOREGROUND") }
    }

    func capture() async throws -> String {
        let config = SCStreamConfiguration()
        config.width = Int(window.frame.width)
        config.height = Int(window.frame.height)
        config.showsCursor = false
        config.ignoreShadowsSingleWindow = true
        let filter = SCContentFilter(desktopIndependentWindow: window)
        let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
        guard image.width == config.width, image.height == config.height,
              let data = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else {
            stop("WINDOW_INVALID_FRAME")
        }
        return data.base64EncodedString()
    }
}

@available(macOS 14.0, *)
func lookup(_ id: String?) async throws -> [Target] {
    checkAccess()
    let windows = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true).windows
    let candidates = windows.filter { window in
        id.map { $0.hasPrefix("\(window.windowID)-") } ?? true
    }.compactMap(Target.init)
    return candidates.filter { target in
        (id == nil || target.id == id) && windows.filter {
            $0.owningApplication?.processID == target.pid && $0.frame == target.window.frame &&
            $0.title == target.window.title && $0.windowLayer == 0
        }.count == 1
    }
}

@available(macOS 14.0, *)
func serve() async throws {
    var binding: String?
    while let line = readLine() {
        let parts = line.split(separator: " ").map(String.init)
        if line == "list", binding == nil {
            let items = try await lookup(nil).map { ["id": $0.id, "title": $0.title] }
            send(String(decoding: try JSONSerialization.data(withJSONObject: items), as: UTF8.self))
            return
        }
        if parts.count == 2, parts[0] == "bind", binding == nil {
            guard try await lookup(parts[1]).count == 1 else { stop("WINDOW_LOST") }
            binding = parts[1]
            send("OK")
            continue
        }
        guard let id = binding, let target = try await lookup(id).first else { stop("WINDOW_LOST") }
        if line == "capture" {
            let data = try await target.capture()
            guard try await lookup(id).count == 1 else { stop("WINDOW_LOST") }
            send(data)
        } else if parts.count == 3, parts[0] == "click", let x = Int(parts[1]), let y = Int(parts[2]) {
            target.press(x, y)
            send("OK")
        } else {
            stop("WINDOW_PROTOCOL_ERROR")
        }
    }
}

if #available(macOS 14.0, *) {
    do { try await serve() } catch { stop("MAC_CAPTURE_FAILED") }
} else {
    stop("MAC_VERSION_REQUIRED")
}
