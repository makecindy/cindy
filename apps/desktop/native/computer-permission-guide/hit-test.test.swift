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
        let now = Date(timeIntervalSinceReferenceDate: 100)
        check(resolveCardMode(complete: true, dragging: true, confirming: true, dragged: true, listReadable: true,
                              row: nil, switchHint: false, now: now) == .complete, "complete wins")
        check(resolveCardMode(complete: false, dragging: true, confirming: false, dragged: false, listReadable: true,
                              row: nil, switchHint: false, now: now) == .dropping, "dragging shows the drop prompt")
        check(resolveCardMode(complete: false, dragging: false, confirming: true, dragged: true, listReadable: true,
                              row: nil, switchHint: false, now: now) == .confirming, "auth sheet after a drop asks to confirm")
        check(resolveCardMode(complete: false, dragging: false, confirming: false, dragged: false, listReadable: true,
                              row: ListRowObservation(enabled: false, enabledSince: nil), switchHint: false, now: now)
              == .turnOn(located: true), "an existing switched-off row is pointed at")
        check(resolveCardMode(complete: false, dragging: false, confirming: false, dragged: true, listReadable: true,
                              row: ListRowObservation(enabled: true, enabledSince: now.addingTimeInterval(-2)),
                              switchHint: false, now: now) == .verifying, "a fresh switch waits for the grant")
        check(resolveCardMode(complete: false, dragging: false, confirming: false, dragged: true, listReadable: true,
                              row: ListRowObservation(enabled: true, enabledSince: now.addingTimeInterval(-enabledRowGrace)),
                              switchHint: false, now: now) == .stale, "a switch that never takes effect is called out")
        check(resolveCardMode(complete: false, dragging: false, confirming: false, dragged: true, listReadable: true,
                              row: nil, switchHint: true, now: now) == .drag, "a readable list without the app asks to drag again")
        check(resolveCardMode(complete: false, dragging: false, confirming: false, dragged: true, listReadable: false,
                              row: nil, switchHint: true, now: now) == .turnOn(located: true), "legacy switch target still points")
        check(resolveCardMode(complete: false, dragging: false, confirming: false, dragged: true, listReadable: false,
                              row: nil, switchHint: false, now: now) == .turnOn(located: false), "unreadable list falls back to text")

        let names = ["Cindy 远程桌面", "CindyRemoteDaemon", "claude"]
        check(matchListName("CindyRemoteDaemon", candidates: names) == 1, "legacy list name matches the service")
        check(matchListName("Claude", candidates: ["claude"]) == 1, "case-insensitive match ranks after exact")
        check(matchListName("Claude", candidates: ["Claude", "claude"]) == 0, "exact case wins")
        check(matchListName("Cindy", candidates: names) == nil, "Cindy itself is never mistaken for the service")
        let tempBundle = FileManager.default.temporaryDirectory.appendingPathComponent("guide-\(UUID().uuidString)/CindyRemoteDaemon.app")
        let lproj = tempBundle.appendingPathComponent("Contents/Resources/zh-Hans.lproj")
        try? FileManager.default.createDirectory(at: lproj, withIntermediateDirectories: true)
        try? """
        <?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>
        <key>CFBundleName</key><string>CindyRemoteDaemon</string>
        <key>CFBundleExecutable</key><string>CindyRemoteDaemon</string>
        <key>CFBundleIdentifier</key><string>app.cindy.remote-daemon</string>
        </dict></plist>
        """.write(to: tempBundle.appendingPathComponent("Contents/Info.plist"), atomically: true, encoding: .utf8)
        try? "\"CFBundleDisplayName\" = \"Cindy 远程桌面\";\n".write(
            to: lproj.appendingPathComponent("InfoPlist.strings"), atomically: true, encoding: .utf8)
        let bundleNames = applicationNameCandidates(appURL: tempBundle, extra: ["Cindy Remote Desktop"])
        check(bundleNames.first == "Cindy Remote Desktop", "caller name is tried first")
        check(bundleNames.contains("CindyRemoteDaemon") && bundleNames.contains("Cindy 远程桌面"),
              "bundle and localized names are candidates: \(bundleNames)")
        check(Set(bundleNames).count == bundleNames.count, "candidates are unique")
        try? FileManager.default.removeItem(at: tempBundle.deletingLastPathComponent())

        let visible = NSRect(x: 0, y: 0, width: 1440, height: 900)
        let size = NSSize(width: cardWidth, height: 150)
        let below = guideCardFrame(size: size, settingsFrame: NSRect(x: 300, y: 300, width: 740, height: 560), visibleFrame: visible)
        check(below.maxY == 300 - cardGap && below.midX == 670, "card sits centered below System Settings")
        let right = guideCardFrame(size: size, settingsFrame: NSRect(x: 100, y: 40, width: 740, height: 820), visibleFrame: visible)
        check(right.minX == 840 + cardGap, "no room below moves the card beside the window")
        let wide = guideCardFrame(size: size, settingsFrame: NSRect(x: 0, y: 20, width: 1440, height: 860), visibleFrame: visible)
        check(visible.contains(wide), "full-screen settings keeps the card on screen")

        func texts(_ view: NSView) -> [String] {
            if let label = view as? NSTextField { return label.isHidden ? [] : [label.stringValue] }
            return view.subviews.flatMap(texts)
        }
        func labels(_ view: NSView) -> [NSTextField] {
            if let label = view as? NSTextField { return [label] }
            return view.subviews.flatMap(labels)
        }
        func findRow(_ view: NSView) -> DraggableApplicationView? {
            if let row = view as? DraggableApplicationView { return row }
            return view.subviews.lazy.compactMap { findRow($0) }.first
        }
        let modes: [CardMode] = [.drag, .dropping, .confirming, .turnOn(located: true), .turnOn(located: false), .verifying, .stale]

        for appearance in [NSAppearance.Name.aqua, .darkAqua] {
            let controller = PermissionCardController(appURL: URL(fileURLWithPath: "/Applications/CuaDriver.app"), locale: .en)
            let host = PassthroughHostView(frame: NSRect(x: 0, y: 0, width: cardWidth, height: 200))
            let parent = NSView(frame: NSRect(x: 0, y: 0, width: 600, height: 300))
            host.frame.origin = NSPoint(x: 37, y: 21)
            parent.addSubview(host)
            host.appearance = NSAppearance(named: appearance)
            let card = controller.view
            card.frame = host.bounds
            host.addSubview(card)
            host.interactiveView = card
            host.layoutSubtreeIfNeeded()
            guard let row = findRow(card) else { fatalError("Production card has no app row") }
            check(row.accessibilityLabel() == "CuaDriver", "preserves the computer-use drag label")
            check(row.frame.height == 44 && row.frame.width >= 200, "token layout")
            let center = row.convert(NSPoint(x: row.bounds.midX, y: row.bounds.midY), to: host)
            let routed = host.hitTest(host.convert(center, to: parent))
            check(routed === row || routed?.isDescendant(of: row) == true, "\(appearance.rawValue): token receives the drag")
            check(host.hitTest(NSPoint(x: 5, y: 5)) == nil, "outside the card passes through")
            card.isHidden = true
            check(host.hitTest(host.convert(center, to: parent)) == nil, "hidden card passes through")
            card.isHidden = false
            host.interactiveView = nil
            check(host.hitTest(host.convert(center, to: parent)) == nil, "missing card passes through")

            let remote = PermissionCardController(
                appURL: URL(fileURLWithPath: "/state/CindyRemoteDaemon.app"), locale: .zhCN, remoteName: "Cindy 远程桌面"
            )
            let remoteCard = remote.view
            remoteCard.appearance = NSAppearance(named: appearance)
            remote.update(accessibilityGranted: true, screenRecordingGranted: false,
                          draggedAccessibility: false, draggedScreenRecording: false, step: 1, stepCount: 2)
            guard let drag = findRow(remoteCard) else { fatalError("Missing remote desktop drag row") }
            check(drag.accessibilityLabel() == "Cindy 远程桌面", "remote desktop drag label")
            check(texts(remoteCard).contains("Cindy 远程桌面") && !texts(remoteCard).contains("CuaDriver"), "remote desktop identity")
            check(texts(remoteCard).contains(where: { $0.hasPrefix("第 1 步，共 2 步") }), "step is shown")
            check(drag.dragEnabled && texts(remoteCard).contains("拖到上方列表里"), "remote desktop initially draggable")
            drag.onDragEnded?([])
            check(!remote.hasBeenDragged && drag.dragEnabled, "failed drag can retry")
            drag.onDragEnded?(.copy)
            check(remote.hasBeenDragged && drag.dragEnabled, "drop still allows dragging again")
            remote.present(.turnOn(located: true), listName: "CindyRemoteDaemon")
            check(texts(remoteCard).contains("打开「CindyRemoteDaemon」的开关") && drag.name == "CindyRemoteDaemon",
                  "card uses the name shown in System Settings")
            remote.update(accessibilityGranted: true, screenRecordingGranted: true,
                          draggedAccessibility: false, draggedScreenRecording: true, step: 1, stepCount: 2)
            check(remote.mode == .complete && drag.completed && !drag.dragEnabled, "grant shows completion")
            check(texts(remoteCard).contains(where: { $0.hasSuffix("已开启") }), "completion names the permission")
            var closed = false
            remote.onClose = { closed = true }
            func buttons(_ view: NSView) -> [NonactivatingCloseButton] {
                (view as? NonactivatingCloseButton).map { [$0] } ?? view.subviews.flatMap(buttons)
            }
            buttons(remoteCard).first?.performClick(nil)
            check(closed, "can dismiss without granting")
            remote.prepareForDismissal()

            for language in [GuideLocale.en, .zhCN] {
                for modern in [false, true] {
                    let control = PermissionCardController(appURL: URL(fileURLWithPath: "/System/Applications/Calculator.app"),
                        locale: language, remoteName: "Cindy Remote Desktop", protectionOverride: modern)
                    _ = control.view
                    control.update(accessibilityGranted: false, screenRecordingGranted: true,
                                   draggedAccessibility: false, draggedScreenRecording: false)
                    check(control.requestedPane == (modern ? .protectionOverride : .accessibility), "control target follows desktop version")
                    let shown = texts(control.view)
                    check(shown.contains("System & App Protection Override") == modern, "control pane follows desktop version")
                    check(shown.contains(where: { $0.contains("整台 Mac") || $0.contains("entire Mac") }) == modern, "whole Mac control")
                    control.livePaneTitle = "设备控制和数据访问"
                    control.present(.dropping, listName: nil)
                    check(texts(control.view).contains("设备控制和数据访问") == modern, "live pane title names the override pane")
                }
            }
        }

        for locale in GuideLocale.allCases {
            for remoteName in [String?.none, "Cindy Remote Desktop"] {
                let controller = PermissionCardController(appURL: URL(fileURLWithPath: "/Applications/CuaDriver.app"),
                                                          locale: locale, remoteName: remoteName)
                let card = controller.view
                controller.update(accessibilityGranted: false, screenRecordingGranted: false,
                                  draggedAccessibility: false, draggedScreenRecording: false, step: 1, stepCount: 2)
                for mode in modes {
                    controller.present(mode, listName: "Codex Computer Use Helper")
                    card.layoutSubtreeIfNeeded()
                    check(card.fittingSize.width == cardWidth, "\(locale.rawValue) \(mode): width is stable")
                    check(card.fittingSize.height <= 200, "\(locale.rawValue) \(mode): compact height \(card.fittingSize.height)")
                    for label in labels(card) where !label.isHidden && label.maximumNumberOfLines == 2 {
                        let font = label.font ?? .systemFont(ofSize: 13)
                        let needed = (label.stringValue as NSString).boundingRect(
                            with: NSSize(width: cardWidth - 40, height: 1000),
                            options: [.usesLineFragmentOrigin, .usesFontLeading],
                            attributes: [.font: font]
                        ).height
                        let lineHeight = ceil(font.ascender - font.descender + font.leading)
                        check(needed <= lineHeight * 2 + 1, "\(locale.rawValue) \(mode): '\(label.stringValue)' fits two lines")
                    }
                }
                controller.prepareForDismissal()
            }
        }
        print("\(checks) AppKit checks; \(failures.count) failures")
        if !failures.isEmpty { exit(1) }
    }
}

PermissionGuideHitTests.main()
