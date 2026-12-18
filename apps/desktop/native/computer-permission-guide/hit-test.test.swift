private enum PermissionGuideHitTests {
    static func main() {
        NSApplication.shared.setActivationPolicy(.prohibited)
        var failures = [String]()
        var checks = 0
        func check(_ condition: Bool, _ message: String) {
            checks += 1
            if !condition { failures.append(message); print("FAIL: \(message)") }
        }
        let start = Date(timeIntervalSinceReferenceDate: 0)
        let settled = start.addingTimeInterval(settingsPaneSettleInterval)
        var target = SettingsTarget()
        check(target.accepts(pid: 1, window: 10, title: "Screen Recording", targetTitles: screenRecordingPaneTitles, at: start), "first pane")
        check(!target.accepts(pid: 1, window: 11, title: "Screen Recording", targetTitles: screenRecordingPaneTitles, at: start), "other window hidden")
        check(!target.accepts(pid: 2, window: 10, title: nil, targetTitles: screenRecordingPaneTitles, at: start), "other process hidden")
        check(!target.accepts(pid: 1, window: 10, title: "Accessibility", targetTitles: screenRecordingPaneTitles, at: settled), "other pane hidden")
        check(target.accepts(pid: 1, window: 10, title: nil, targetTitles: screenRecordingPaneTitles, at: settled), "missing title keeps pane")
        check(target.accepts(pid: 1, window: 10, title: "Screen Recording", targetTitles: screenRecordingPaneTitles, at: settled), "return to pane")
        var quickSwitch = SettingsTarget()
        check(quickSwitch.accepts(pid: 1, window: 10, title: "录屏与系统录音", targetTitles: screenRecordingPaneTitles, at: start), "starts on target pane")
        check(!quickSwitch.accepts(pid: 1, window: 10, title: "蓝牙", targetTitles: screenRecordingPaneTitles, at: start.addingTimeInterval(1)), "leaving target pane within settle window hides immediately")
        check(quickSwitch.accepts(pid: 1, window: 10, title: "录屏与系统录音", targetTitles: screenRecordingPaneTitles, at: settled.addingTimeInterval(1)), "returning to target pane after settle window restores guide")
        var navigating = SettingsTarget()
        check(navigating.accepts(pid: 1, window: 10, title: "Bluetooth", targetTitles: screenRecordingPaneTitles, at: start), "previous pane accepted before navigation")
        check(navigating.accepts(pid: 1, window: 10, title: "Screen Recording", targetTitles: screenRecordingPaneTitles, at: start.addingTimeInterval(1)), "navigation updates bound pane")
        check(!navigating.accepts(pid: 1, window: 10, title: "Bluetooth", targetTitles: screenRecordingPaneTitles, at: settled), "leaving navigated pane hidden")
        check(navigating.accepts(pid: 1, window: 10, title: "Screen Recording", targetTitles: screenRecordingPaneTitles, at: settled), "returning to navigated pane accepted")
        var slowNavigation = SettingsTarget()
        check(slowNavigation.accepts(pid: 1, window: 10, title: "Bluetooth", targetTitles: screenRecordingPaneTitles, at: start), "old titled pane accepted before slow navigation")
        check(!slowNavigation.accepts(pid: 1, window: 10, title: "Bluetooth", targetTitles: screenRecordingPaneTitles, at: settled), "unconfirmed pane hidden after settle window")
        check(slowNavigation.accepts(pid: 1, window: 10, title: "Screen Recording", targetTitles: screenRecordingPaneTitles, at: settled.addingTimeInterval(1)), "late navigation to target pane restores guide")
        check(!slowNavigation.accepts(pid: 1, window: 10, title: "Bluetooth", targetTitles: screenRecordingPaneTitles, at: settled.addingTimeInterval(2)), "leaving late navigated pane hidden")
        var fromUntitled = SettingsTarget()
        check(fromUntitled.accepts(pid: 1, window: 10, title: "", targetTitles: screenRecordingPaneTitles, at: start), "untitled previous pane accepted")
        check(fromUntitled.accepts(pid: 1, window: 10, title: "Screen Recording", targetTitles: screenRecordingPaneTitles, at: start.addingTimeInterval(4)), "navigation from untitled pane accepts target after settle window")
        check(!fromUntitled.accepts(pid: 1, window: 10, title: "Bluetooth", targetTitles: screenRecordingPaneTitles, at: settled.addingTimeInterval(2)), "leaving after untitled navigation hidden")
        var accessibility = SettingsTarget()
        check(accessibility.accepts(pid: 1, window: 10, title: "辅助功能", targetTitles: accessibilityPaneTitles, at: start), "localized accessibility target pane accepted")
        check(!accessibility.accepts(pid: 1, window: 10, title: "录屏与系统录音", targetTitles: accessibilityPaneTitles, at: start.addingTimeInterval(1)), "screen recording pane rejected while guiding accessibility")
        check(accessibility.accepts(pid: 1, window: 10, title: "辅助功能", targetTitles: accessibilityPaneTitles, at: settled), "accessibility pane restored after settle window")
        var override = SettingsTarget()
        check(override.accepts(pid: 1, window: 10, title: "System & App Protection Override", targetTitles: accessibilityPaneTitles, at: start), "protection override pane accepted")
        check(!override.accepts(pid: 1, window: 10, title: "Bluetooth", targetTitles: accessibilityPaneTitles, at: start.addingTimeInterval(1)), "leaving protection override pane hidden")
        for appearance in [NSAppearance.Name.aqua, .darkAqua] {
            for origin in [NSPoint.zero, NSPoint(x: 37, y: 21)] {
                let controller = PermissionCardController(
                    appURL: URL(fileURLWithPath: "/System/Applications/Calculator.app"), locale: .en
                )
                let host = PassthroughHostView(frame: NSRect(origin: .zero, size: hostSize))
                let parent = NSView(frame: NSRect(x: 0, y: 0, width: 600, height: 300))
                host.frame.origin = origin
                parent.addSubview(host)
                host.appearance = NSAppearance(named: appearance)
                func hit(_ point: NSPoint) -> NSView? {
                    host.hitTest(host.convert(point, to: parent))
                }
                let card = controller.view
                card.frame = cardFrame
                host.addSubview(card)
                host.interactiveView = card
                host.layoutSubtreeIfNeeded()

                func findRow(_ view: NSView) -> DraggableApplicationView? {
                    if let row = view as? DraggableApplicationView { return row }
                    return view.subviews.lazy.compactMap { findRow($0) }.first
                }
                guard let row = findRow(card) else { fatalError("Production card has no app row") }
                check(row.accessibilityLabel() == "CuaDriver", "preserves the computer-use drag label")
                let remote = PermissionCardController(
                    appURL: URL(fileURLWithPath: "/state/CindyRemoteDaemon.app"), locale: .zhCN, remoteName: "Cindy 远程桌面"
                )
                let remoteCard = remote.view
                remoteCard.appearance = NSAppearance(named: appearance)
                remoteCard.frame = cardFrame
                remote.update(accessibilityGranted: true, screenRecordingGranted: false,
                              draggedAccessibility: false, draggedScreenRecording: false)
                remoteCard.layoutSubtreeIfNeeded()
                guard let drag = findRow(remoteCard) else { fatalError("Missing remote desktop drag row") }
                func texts(_ view: NSView) -> [String] {
                    if let label = view as? NSTextField { return [label.stringValue] }
                    return view.subviews.flatMap(texts)
                }
                check(drag.accessibilityLabel() == "Cindy 远程桌面", "remote desktop drag label")
                check(texts(remoteCard).contains("Cindy 远程桌面") && !texts(remoteCard).contains("CuaDriver"), "remote desktop identity")
                check(drag.dragEnabled && drag.frame.width == 400, "remote desktop initially draggable")
                drag.onDragEnded?([])
                check(drag.dragEnabled && texts(remoteCard).contains(where: { $0.contains("拖入") }), "failed drag can retry")
                drag.onDragEnded?(.copy)
                check(drag.dragEnabled && texts(remoteCard).contains(where: { $0.contains("旁的开关") }), "drop still requires consent")
                for language in [GuideLocale.en, .zhCN] {
                    for modern in [false, true] {
                        let control = PermissionCardController(appURL: URL(fileURLWithPath: "/System/Applications/Calculator.app"),
                            locale: language, remoteName: "Cindy Remote Desktop", protectionOverride: modern)
                        _ = control.view
                        control.update(accessibilityGranted: false, screenRecordingGranted: true,
                                       draggedAccessibility: false, draggedScreenRecording: false)
                        let labels = texts(control.view)
                        check(labels.contains("System & App Protection Override") == modern, "control pane follows desktop version")
                        check(labels.contains(where: { $0.contains("整机") || $0.contains("entire Mac") }) == modern, "whole Mac control")
                    }
                }
                var closed = false
                remote.onClose = { closed = true }
                remoteCard.subviews.compactMap { $0 as? NonactivatingCloseButton }.first?.performClick(nil)
                check(closed, "can dismiss without granting")
                check(row.frame.width == 400 && row.frame.height == 64, "real app row layout")
                for (name, point) in [
                    ("icon", NSPoint(x: 34, y: 32)),
                    ("blank", NSPoint(x: 240, y: 32)),
                    ("lower edge", NSPoint(x: 120, y: 5)),
                ] {
                    let inHost = row.convert(point, to: host)
                    let expected = card.hitTest(inHost)
                    check(expected === row || expected?.isDescendant(of: row) == true,
                          "\(name): fixture is inside the production row")
                    check(hit(inHost) === expected, "\(appearance.rawValue) \(name): routes to the row")
                }
                let rightPoint = NSPoint(x: cardFrame.maxX - 10, y: cardFrame.minY + 50)
                check(hit(rightPoint) === card.hitTest(rightPoint), "right side retains native routing")
                check(hit(NSPoint(x: 10, y: 10)) == nil, "outside card passes through")
                let titlePoint = NSPoint(x: cardFrame.midX, y: cardFrame.maxY - 40)
                check(hit(titlePoint) === card.hitTest(titlePoint), "title retains native routing")
                card.isHidden = true
                check(hit(NSPoint(x: cardFrame.midX, y: cardFrame.midY)) == nil,
                      "hidden card passes through")
                card.isHidden = false
                host.interactiveView = nil
                check(hit(titlePoint) == nil, "missing card passes through")
            }
        }
        print("\(checks) AppKit checks; \(failures.count) failures")
        if !failures.isEmpty { exit(1) }
    }
}

PermissionGuideHitTests.main()
