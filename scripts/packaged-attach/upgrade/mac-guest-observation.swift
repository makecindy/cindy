import AppKit
import ApplicationServices
import Darwin
import Foundation

private func emit(_ value: Any) throws {
    let data = try JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed])
    FileHandle.standardOutput.write(data)
}

private func scope(_ directory: String, bundle: String) throws -> [String: Any] {
    var mount = statfs()
    var console = stat()
    var guest: Int32 = 0
    var length = MemoryLayout.size(ofValue: guest)
    guard statfs(directory, &mount) == 0, stat("/dev/console", &console) == 0,
          sysctlbyname("kern.hv_vmm_present", &guest, &length, nil, 0) == 0,
          let home = getpwuid(getuid())?.pointee.pw_dir else { throw CocoaError(.fileReadUnknown) }
    let tag = withUnsafeBytes(of: &mount.f_mntfromname) { String(decoding: $0.prefix { $0 != 0 }, as: UTF8.self) }
    let fs = withUnsafeBytes(of: &mount.f_fstypename) { String(decoding: $0.prefix { $0 != 0 }, as: UTF8.self) }
    guard let resolved = realpath(bundle, nil) else { throw CocoaError(.fileReadNoSuchFile) }
    defer { free(resolved) }
    return ["targetBundle": String(cString: resolved), "tag": tag, "fileSystem": fs, "guest": guest == 1, "uid": getuid(),
            "consoleUid": console.st_uid, "home": String(cString: home)]
}

private func attribute(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, key as CFString, &value) == .success else { return nil }
    return value
}

private func elementAttribute(_ node: AXUIElement, _ key: String) -> AXUIElement? {
    guard let value = attribute(node, key), CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
    return (value as! AXUIElement)
}

private func children(_ element: AXUIElement) -> [AXUIElement] {
    var result: CFArray?
    guard AXUIElementCopyAttributeValues(element, kAXChildrenAttribute as CFString, 0, 256, &result) == .success
    else { return [] }
    return (result as? [AXUIElement]) ?? []
}

private func inProcess(_ element: AXUIElement, _ pid: pid_t) -> Bool {
    var actual: pid_t = 0
    return AXUIElementGetPid(element, &actual) == .success && actual == pid
}

private func webEvidence(_ window: AXUIElement, _ pid: pid_t, _ expected: String, _ marker: String) -> (String, String)? {
    var work = [(window, false)]
    var count = 0
    var foundDocument = false
    while let (node, inside) = work.popLast(), count < 8192 {
        count += 1
        guard inProcess(node, pid) else { continue }
        let role = attribute(node, kAXRoleAttribute) as? String
        var mainDocument = inside
        if role == "AXWebArea" {
            let url = attribute(node, kAXURLAttribute) as? URL
            mainDocument = url?.isFileURL == true && (url?.host ?? "").isEmpty && url?.path == expected &&
                url?.query == nil
            foundDocument = foundDocument || mainDocument
            if mainDocument && marker.isEmpty { return (expected, "") }
            if !mainDocument { continue }
        }
        if mainDocument && role == kAXStaticTextRole && attribute(node, kAXValueAttribute) as? String == marker {
            return (expected, marker)
        }
        work.append(contentsOf: children(node).reversed().map { ($0, mainDocument) })
    }
    return foundDocument ? (expected, "") : nil
}

private func identity(_ pid: pid_t) -> String? {
    var info = proc_bsdinfo()
    let size = Int32(MemoryLayout.size(ofValue: info))
    guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size, info.pbi_uid == getuid() else { return nil }
    return "\(info.pbi_start_tvsec).\(info.pbi_start_tvusec)"
}

func qualifiedWindowEvidence<T>(attribute: (String) -> Any?, read: () -> T?) -> T? {
    guard attribute(kAXMainAttribute) as? Bool == true, attribute(kAXRoleAttribute) as? String == kAXWindowRole,
          attribute(kAXSubroleAttribute) as? String == kAXStandardWindowSubrole,
          attribute(kAXMinimizedAttribute) as? Bool == false else { return nil }
    return read()
}

private func frame(_ args: [String]) throws -> [String: Any]? {
    guard let pid = pid_t(args[2]), pid > 0, let started = identity(pid),
          let app = NSRunningApplication(processIdentifier: pid), let root = app.bundleURL?.resolvingSymlinksInPath(),
          let executable = app.executableURL?.resolvingSymlinksInPath().path else { return nil }
    guard root.path == args[4], executable == args[5], started == args[3] else { throw CocoaError(.validationMissingMandatoryProperty) }
    guard AXIsProcessTrusted() else { return nil }
    let appElement = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(appElement, 1)
    guard let window = elementAttribute(appElement, kAXMainWindowAttribute), inProcess(window, pid) else { return nil }
    let expected = root.appendingPathComponent("Contents/Resources/app.asar/.vite/renderer/main_window/index.html").path
    guard let evidence = qualifiedWindowEvidence(attribute: { attribute(window, $0) }, read: { webEvidence(window, pid, expected, args[6]) }),
          let current = elementAttribute(appElement, kAXMainWindowAttribute),
          CFEqual(current, window), identity(pid) == started else { return nil }
    let bytes = try Data(contentsOf: root.appendingPathComponent("Contents/Resources/cindy-source.json"))
    let source = try JSONSerialization.jsonObject(with: bytes) as? [String: Any]
    return ["pid": pid, "axPid": pid, "bundle": root.path, "executable": executable, "started": started,
            "bundleVersion": Bundle(url: root)?.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "",
            "commit": source?["sourceCommit"] as? String ?? "", "main": true, "standard": true,
            "document": evidence.0, "marker": evidence.1]
}

#if MAC_UPGRADE_WINDOW_FIXTURE
SyntheticWindow.verify()
#else
let args = CommandLine.arguments
guard ProcessInfo.processInfo.environment["CI"] == "true", ProcessInfo.processInfo.environment["CINDY_TEST_ALLOW_GUI"] == "1",
      ProcessInfo.processInfo.environment["CINDY_TEST_HEADLESS_ONLY"] != "1" else { exit(4) }
do {
    if args.count == 4 && args[1] == "scope" { try emit(scope(args[2], bundle: args[3])) }
    else if args.count == 3 && args[1] == "birth", let pid = pid_t(args[2]), pid > 0 {
        try emit(identity(pid) as Any? ?? NSNull())
    }
    else if args.count == 7 && args[1] == "window" {
        let end = ProcessInfo.processInfo.systemUptime + 4
        var snapshot = try frame(args)
        while !args[6].isEmpty && snapshot?["marker"] as? String == "" && ProcessInfo.processInfo.systemUptime < end {
            Thread.sleep(forTimeInterval: 0.1)
            snapshot = try frame(args)
        }
        try emit(snapshot as Any? ?? NSNull())
    }
    else { exit(2) }
} catch { exit(5) }
#endif
