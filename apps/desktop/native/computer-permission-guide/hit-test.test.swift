private enum PermissionGuideHitTests {
    static func main() {
        NSApplication.shared.setActivationPolicy(.prohibited)
        var failures = [String]()
        var checks = 0
        func check(_ condition: Bool, _ message: String) {
            checks += 1
            if !condition { failures.append(message); print("FAIL: \(message)") }
        }
        let desktop = NSRect(x: -1600, y: 30, width: 1600, height: 920)
        let settings = NSRect(x: -1010, y: 120, width: 680, height: 680)
        let left = RemoteGuidePlacement(settings: settings, visible: desktop)
        check(left.frame.maxX < settings.minX && left.direction == .right, "drag from the left toward the list")
        check(left.frame.midY > settings.midY && desktop.contains(left.frame), "same display near the top of the list")
        let edge = settings.offsetBy(dx: -560, dy: 0)
        let right = RemoteGuidePlacement(settings: edge, visible: desktop)
        check(right.frame.minX > edge.maxX && right.direction == .left && desktop.contains(right.frame),
              "left edge moves the guide to the right and reverses the arrow")
        let laptop = NSRect(x: 0, y: 60, width: 1280, height: 700)
        let centered = NSRect(x: 300, y: 72, width: 680, height: 662)
        let compact = RemoteGuidePlacement(settings: centered, visible: laptop)
        check(laptop.contains(compact.frame) && compact.frame.maxX <= centered.minX + 180 &&
              compact.direction == .right, "keep list clear on a laptop")
        let narrow = NSRect(x: 0, y: 0, width: 900, height: 920)
        let high = NSRect(x: 100, y: 240, width: 700, height: 670)
        let below = RemoteGuidePlacement(settings: high, visible: narrow)
        let low = high.offsetBy(dx: 0, dy: -230)
        let above = RemoteGuidePlacement(settings: low, visible: narrow)
        check(below.direction == .up && below.frame.maxY < high.minY, "guide below points up")
        check(above.direction == .down && above.frame.minY > low.maxY, "guide above points down")
        let full = RemoteGuidePlacement(settings: narrow, visible: narrow)
        check(narrow.contains(full.frame) && full.frame.maxX < narrow.midX, "full-height settings keep the switches free")
        let start = Date(timeIntervalSinceReferenceDate: 0)
        let settled = start.addingTimeInterval(settingsPaneSettleInterval)
        var target = SettingsTarget()
        check(target.accepts(pid: 1, window: 10, title: "Screen Recording", requested: .screenRecording, at: start), "first pane")
        check(!target.accepts(pid: 1, window: 11, title: "Screen Recording", requested: .screenRecording, at: start), "other window hidden")
        check(!target.accepts(pid: 2, window: 10, title: nil, requested: .screenRecording, at: start), "other process hidden")
        check(!target.accepts(pid: 1, window: 10, title: "Accessibility", requested: .screenRecording, at: settled), "other pane hidden")
        check(target.accepts(pid: 1, window: 10, title: nil, requested: .screenRecording, at: settled), "missing title keeps pane")
        check(target.accepts(pid: 1, window: 10, title: "Screen Recording", requested: .screenRecording, at: settled), "return to pane")
        var navigating = SettingsTarget()
        check(navigating.accepts(pid: 1, window: 10, title: "General", requested: .screenRecording, at: start), "previous pane accepted before navigation")
        check(navigating.accepts(pid: 1, window: 10, title: "Screen Recording", requested: .screenRecording, at: start.addingTimeInterval(1)), "navigation updates bound pane")
        check(!navigating.accepts(pid: 1, window: 10, title: "General", requested: .screenRecording, at: settled), "leaving navigated pane hidden")
        check(navigating.accepts(pid: 1, window: 10, title: "Screen Recording", requested: .screenRecording, at: settled), "returning to navigated pane accepted")
        let early = start.addingTimeInterval(0.8)
        let later = settled.addingTimeInterval(2)
        var recording = SettingsTarget()
        check(recording.accepts(pid: 1, window: 10, title: "录屏与系统录音", requested: .screenRecording, at: start), "already at recording pane")
        check(!recording.accepts(pid: 1, window: 10, title: "Bluetooth", requested: .screenRecording, at: early), "quick departure hides the guide")
        check(recording.accepts(pid: 1, window: 10, title: "录屏与系统录音", requested: .screenRecording, at: later), "quick departure preserves the recording pane")
        var blank = SettingsTarget()
        check(blank.accepts(pid: 1, window: 10, title: "", requested: .screenRecording, at: start), "initial blank title allows navigation")
        check(blank.accepts(pid: 1, window: 10, title: "Screen Recording", requested: .screenRecording, at: early), "recording after blank title")
        check(!blank.accepts(pid: 1, window: 10, title: "", requested: .screenRecording, at: early), "blank pane hidden during navigation interval")
        check(!blank.accepts(pid: 1, window: 10, title: "", requested: .screenRecording, at: later), "blank pane hidden after navigation interval")
        check(blank.accepts(pid: 1, window: 10, title: "Screen Recording", requested: .screenRecording, at: later), "return from blank pane")
        var switching = SettingsTarget()
        for (title, visible) in [("Accessibility", true), ("Privacy & Security", true),
                                 ("Screen & System Audio Recording", true), ("Battery", false),
                                 ("Screen & System Audio Recording", true)] {
            check(switching.accepts(pid: 1, window: 10, title: title, requested: .screenRecording, at: early) == visible,
                  "recording request navigates through other panes and locks on arrival: \(title)")
        }
        let controlPanes: [(String, SettingsTarget.Pane)] = [
            ("辅助功能", .accessibility), ("System & App Protection Override", .protectionOverride),
        ]
        for (title, requested) in controlPanes {
            var control = SettingsTarget()
            if requested == .protectionOverride {
                check(control.accepts(pid: 1, window: 10, title: "Accessibility", requested: requested, at: start),
                      "override request starts on legacy control pane")
            }
            check(control.accepts(pid: 1, window: 10, title: title, requested: requested, at: early), "control pane reached")
            check(!control.accepts(pid: 1, window: 10, title: "Screen Recording", requested: requested, at: early),
                  "switching away from the control pane hides the guide")
            check(control.accepts(pid: 1, window: 10, title: title, requested: requested, at: later), "return to control")
        }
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
                remoteCard.frame = NSRect(origin: .zero, size: remoteCardSize)
                remoteCard.layoutSubtreeIfNeeded()
                for direction in [RemoteGuidePlacement.Direction.left, .right, .up, .down] {
                    remote.pointTowardList(direction)
                    for x in [26, 118, 238, 312] {
                        let point = drag.convert(NSPoint(x: CGFloat(x), y: drag.bounds.midY), to: remoteCard)
                        check(remoteCard.hitTest(point) === drag, "icon, name, arrow and drag hint start a drag (\(direction), \(x))")
                    }
                }
                check(drag.emphasizesDrag && texts(remoteCard).contains("按住拖动"), "initial drag area is highlighted")
                drag.onDragEnded?([])
                check(drag.dragEnabled && texts(remoteCard).contains(where: { $0.contains("拖入") }), "failed drag can retry")
                drag.onDragEnded?(.copy)
                check(drag.dragEnabled && texts(remoteCard).contains(where: { $0.contains("旁的开关") }), "drop still requires consent")
                check(!drag.emphasizesDrag, "drop shifts attention to the system switch")
                for language in [GuideLocale.en, .zhCN] {
                    for modern in [false, true] {
                        let control = PermissionCardController(appURL: URL(fileURLWithPath: "/System/Applications/Calculator.app"),
                            locale: language, remoteName: "Cindy Remote Desktop", protectionOverride: modern)
                        _ = control.view
                        control.update(accessibilityGranted: false, screenRecordingGranted: true,
                                       draggedAccessibility: false, draggedScreenRecording: false)
                        check(control.requestedPane == (modern ? .protectionOverride : .accessibility), "control target follows desktop version")
                        let labels = texts(control.view)
                        check(labels.contains("System & App Protection Override") == modern, "control pane follows desktop version")
                        check(labels.contains(where: { $0.contains("整机") || $0.contains("entire Mac") }) == modern, "whole Mac control")
                        check(labels.contains(where: { $0.contains("拖入") || $0.contains("Drag the app") }),
                              "review does not replace the drag instructions")
                        if modern {
                            findRow(control.view)?.onDragEnded?(.copy)
                            check(texts(control.view).contains(where: { $0.contains("ⓘ") }),
                                  "after drop show how to review the scope")
                        }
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
