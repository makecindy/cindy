private enum PermissionGuideHitTests {
    static func main() {
        NSApplication.shared.setActivationPolicy(.prohibited)
        var failures = [String]()
        var checks = 0
        func check(_ condition: Bool, _ message: String) {
            checks += 1
            if !condition { failures.append(message); print("FAIL: \(message)") }
        }
        do {
            let remoteSize = NSSize(width: remoteCardWidth, height: 164)
            let desktop = NSRect(x: -1600, y: 30, width: 1600, height: 920)
            let settings = NSRect(x: -1010, y: 120, width: 680, height: 680)
            let left = RemoteGuidePlacement(size: remoteSize, settings: settings, visible: desktop)
            check(left.frame.maxX < settings.minX && left.direction == .right, "drag from the left toward the list")
            check(left.frame.midY > settings.midY && desktop.contains(left.frame), "same display near the top of the list")
            let edge = settings.offsetBy(dx: -560, dy: 0)
            let right = RemoteGuidePlacement(size: remoteSize, settings: edge, visible: desktop)
            check(right.frame.minX > edge.maxX && right.direction == .left && desktop.contains(right.frame),
                  "left edge moves the guide to the right and reverses the arrow")
            let laptop = NSRect(x: 0, y: 60, width: 1280, height: 700)
            let centered = NSRect(x: 300, y: 72, width: 680, height: 662)
            let compact = RemoteGuidePlacement(size: remoteSize, settings: centered, visible: laptop)
            check(laptop.contains(compact.frame) && compact.frame.maxX <= centered.minX + 180 &&
                  compact.direction == .right, "keep list clear on a laptop")
            let narrow = NSRect(x: 0, y: 0, width: 900, height: 920)
            let high = NSRect(x: 100, y: 240, width: 700, height: 670)
            let below = RemoteGuidePlacement(size: remoteSize, settings: high, visible: narrow)
            let low = high.offsetBy(dx: 0, dy: -230)
            let above = RemoteGuidePlacement(size: remoteSize, settings: low, visible: narrow)
            check(below.direction == .up && below.frame.maxY < high.minY, "guide below points up")
            check(above.direction == .down && above.frame.minY > low.maxY, "guide above points down")
            let full = RemoteGuidePlacement(size: remoteSize, settings: narrow, visible: narrow)
            check(narrow.contains(full.frame) && full.frame.maxX < narrow.midX, "full-height settings keep the switches free")
        }
        let start = Date(timeIntervalSinceReferenceDate: 0)
        let settled = start.addingTimeInterval(settingsPaneSettleInterval)
        let pane = CGRect(x: 1020, y: 349, width: 740, height: 641)
        let picker = CGRect(x: 910, y: 381, width: 960, height: 645)
        let attached = attachedAppPicker(windows: [(2, picker), (1, pane)], parentID: 1)
        check(attached?.id == 2 && attached?.frame == picker,
              "a file picker larger than Settings keeps the original recording window attached")
        check(attachedAppPicker(windows: [(1, pane), (2, picker)], parentID: 1) == nil,
              "a window behind Settings is not a sheet")
        check(attachedAppPicker(windows: [(2, picker.offsetBy(dx: 180, dy: 0)), (1, pane)], parentID: 1) == nil,
              "a separate settings window is not a sheet")
        let laptopPane = CGRect(x: 268, y: 84, width: 740, height: 873)
        let shiftedPicker = CGRect(x: 150, y: 170, width: 881, height: 448)
        check(attachedAppPicker(windows: [(2, shiftedPicker), (1, laptopPane)], parentID: 1)?.id == 2,
              "a file picker that is off-center over Settings is still recognized")
        check(attachedAppPicker(windows: [(2, shiftedPicker.offsetBy(dx: 0, dy: 440)), (1, laptopPane)], parentID: 1) == nil,
              "a window over the lower half of Settings is not a file picker")
        let detail = CGRect(x: 300, y: 170, width: 480, height: 400)
        check(attachedAppPicker(windows: [(2, detail), (1, laptopPane)], parentID: 1) == nil,
              "a smaller off-center window is not a file picker")
        check(inferredPickerParent(windows: [(2, picker), (1, pane)], pickerID: 2) == 1,
              "an already-open file picker resolves to its Settings window before binding")
        check(inferredPickerParent(windows: [(1, pane)], pickerID: 1) == nil,
              "a lone Settings window has no picker parent")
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
            ("系统与App保护覆盖", .accessibility), ("系统与App保护覆盖", .protectionOverride),
            ("覆蓋系統與App防護", .protectionOverride), ("系統與App保護覆蓋", .protectionOverride),
            ("设备控制和数据访问", .accessibility), ("设备控制和数据访问", .protectionOverride),
            ("裝置控制與資料取用", .protectionOverride), ("Device Control & Data Access", .accessibility),
            ("Device Control and Data Access", .protectionOverride),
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
        check(matchListName("Claude", candidates: ["claude"]) == 2, "case-insensitive match ranks after exact")
        check(matchListName("Claude", candidates: ["Claude", "claude"]) == 0, "exact case wins")
        check(matchListName("Cindy", candidates: names) == nil, "Cindy itself is never mistaken for the service")
        check(matchListName("Cindy 远程桌面.app", candidates: names) == 3, "localized bundle matches without the extension")
        check(matchListName("CindyRemoteDaemon.app", candidates: names) == 4, "unlocalized bundle matches without the extension")
        check(matchListName("CuaDriver.app", candidates: ["CuaDriver"]) == 1, "computer use app matches without the extension")
        check(matchListName("Cindy.APP", candidates: ["Cindy"]) == 1, "bundle extension is case-insensitive")
        check(matchListName("Cindy.app", candidates: names) == nil, "Cindy.app does not match either service name")
        check(matchListName("CuaDriver.app", candidates: ["CuaDriver", "CuaDriver.app"]) == 1, "original exact match precedes stripped exact")
        check(matchListName("CuaDriver.app", candidates: ["cuadriver.app", "CuaDriver"]) == 3, "stripped exact precedes original folded")
        check(matchListName("cuadriver.app", candidates: ["CuaDriver", "CuaDriver.app"]) == 5, "original folded precedes stripped folded")
        check(matchListName("ＣｕａＤｒｉｖｅｒ.ＡＰＰ", candidates: ["CuaDriver"]) == 3, "stripped folded accepts full-width names")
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

            let board = NSPasteboard.withUniqueName()
            defer { board.releaseGlobally() }
            let appPath = "/Application Support/remote-desktop-service/state/CindyRemoteDaemon.app"
            let remote = PermissionCardController(
                appURL: URL(fileURLWithPath: appPath), locale: .zhCN, remoteName: "Cindy 远程桌面",
                protectionOverride: true, pathPasteboard: board
            )
            let remoteCard = remote.view
            remoteCard.appearance = NSAppearance(named: appearance)
            remote.update(accessibilityGranted: true, screenRecordingGranted: false,
                          draggedAccessibility: false, draggedScreenRecording: false, step: 1, stepCount: 2)
            guard let drag = findRow(remoteCard) else { fatalError("Missing remote desktop drag row") }
            check(drag.accessibilityLabel() == "Cindy 远程桌面", "remote desktop drag label")
            check(texts(remoteCard).contains("Cindy 远程桌面") && !texts(remoteCard).contains("CuaDriver"), "remote desktop identity")
            check(texts(remoteCard).contains(where: { $0.hasPrefix("第 1 步，共 2 步") }), "step is shown")
            remoteCard.frame = NSRect(origin: .zero, size: remoteCard.fittingSize)
            remoteCard.layoutSubtreeIfNeeded()
            check(drag.dragEnabled && remote.usesAppPicker && texts(remoteCard).contains(GuideCopy.resolve(.zhCN).pickerTitle), "remote desktop initially draggable")
            check(!drag.emphasizesDrag && !texts(remoteCard).contains("按住拖动"), "press plus before dragging")
            check(drag.accessibilityHelp() == GuideCopy.resolve(.zhCN).pickerTitle, "accessible picker instructions")
            remote.present(.drag, listName: nil, pickerVisible: true)
            check(drag.emphasizesDrag && texts(remoteCard).contains("按住拖动"), "highlight drag when the picker opens")
            check(texts(remoteCard).contains("把下方 App 拖进文件选择窗口，再点「打开」"), "the picker prompts for the app and Open")
            for direction in [RemoteGuidePlacement.Direction.left, .right, .up, .down] {
                drag.pointTowardList(direction)
                for x in [26, 118, 250, 312] {
                    let point = drag.convert(NSPoint(x: CGFloat(x), y: drag.bounds.midY), to: remoteCard)
                    check(remoteCard.hitTest(point) === drag, "icon, name, arrow and hint allow dragging (\(direction), \(x))")
                }
            }
            remote.present(.dropping, listName: nil)
            check(remote.pathButton.isHidden, "drag session keeps focus on the drop target")
            check(texts(remoteCard).contains(GuideCopy.resolve(.zhCN).pickerTitle), "no list drop prompt during recording drag")
            drag.onDragEnded?(.generic)
            let selected = resolveCardMode(complete: false, dragging: false, confirming: false, dragged: false,
                                           listReadable: false, row: nil, switchHint: false, pickerSelection: true)
            remote.present(selected, listName: nil)
            check(!remote.hasBeenDragged && !drag.completed && texts(remoteCard).contains("核对选中的 App，点「打开」后按系统提示授权"),
                  "open panel selection requires explicit confirmation and never grants permission")
            remote.present(.dropping, listName: nil)
            drag.onDragEnded?([])
            remote.present(.drag, listName: nil)
            check(!remote.hasBeenDragged && drag.dragEnabled, "failed drag can retry")
            let copyPoint = remote.pathButton.convert(NSPoint(x: remote.pathButton.bounds.midX, y: remote.pathButton.bounds.midY), to: remoteCard)
            check(remoteCard.hitTest(copyPoint) === remote.pathButton, "copy path is reachable without dragging")
            check(texts(remoteCard).contains(GuideCopy.resolve(.zhCN).manualAdd), "rejected drag explains manual add")
            remote.pathButton.performClick(nil)
            check(board.string(forType: .string) == appPath, "copy the actual standalone app path")
            check(texts(remoteCard).contains(GuideCopy.resolve(.zhCN).pathCopied) && !remote.hasBeenDragged, "copy gives instructions without assuming success")
            remote.present(.dropping, listName: nil)
            drag.onDragEnded?(.copy)
            remote.present(.drag, listName: nil)
            check(texts(remoteCard).contains(GuideCopy.resolve(.zhCN).manualAdd), "accepted drop without a matching row still offers help")
            remote.present(.turnOn(located: false), listName: nil)
            check(!remote.pathButton.isHidden && texts(remoteCard).contains(GuideCopy.resolve(.zhCN).manualAdd),
                  "unreadable list keeps the add option alongside the switch instruction")
            check(remote.hasBeenDragged && drag.dragEnabled, "drop still allows dragging again")
            remote.present(.turnOn(located: true), listName: "CindyRemoteDaemon")
            check(remote.pathButton.isHidden, "found row hides manual add")
            check(!drag.emphasizesDrag && texts(remoteCard).contains("等待你开启"), "drop moves attention to the switch")
            check(texts(remoteCard).contains("打开「CindyRemoteDaemon」的开关") && drag.name == "CindyRemoteDaemon",
                  "card uses the name shown in System Settings")
            remote.update(accessibilityGranted: true, screenRecordingGranted: true,
                          draggedAccessibility: false, draggedScreenRecording: true, step: 1, stepCount: 2)
            check(remote.pathButton.isHidden, "completion hides manual add")
            check(remote.mode == .complete && drag.completed && !drag.dragEnabled, "grant shows completion")
            check(texts(remoteCard).contains(where: { $0.hasSuffix("已开启") }), "completion names the permission")
            var closed = false
            remote.onClose = { closed = true }
            func buttons(_ view: NSView) -> [NonactivatingButton] {
                (view as? NonactivatingButton).map { [$0] } ?? view.subviews.flatMap(buttons)
            }
            buttons(remoteCard).first(where: { $0 !== remote.pathButton })?.performClick(nil)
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
                    let localized = GuideCopy.resolve(language)
                    let shown = texts(control.view)
                    check(control.usesAppPicker == modern, "only modern control uses the picker")
                    check(shown.contains(modern ? localized.controlAddTitle : localized.remoteDragTitle), "correct control instructions")
                    check(control.appRow.emphasizesDrag == !modern, "modern control starts with the plus button, legacy with a drag")
                    check(control.appRow.dragEnabled, "control app stays draggable before the file picker is recognized")
                    check(control.appRow.accessibilityHelp() == (modern ? localized.controlAddTitle : localized.remoteDragTitle),
                          "control accessibility guidance matches the visible text")
                    let paneName = language == .zhCN ? "系统与App保护覆盖" : "System & App Protection Override"
                    check(shown.contains(paneName) == modern, "control pane follows desktop version and language")
                    check(shown.contains(where: { $0.contains("整台 Mac") || $0.contains("entire Mac") }) == modern, "whole Mac control")
                    control.present(.turnOn(located: true), listName: nil)
                    check(texts(control.view).contains(where: { $0.contains("ⓘ") }) == modern, "review the whole Mac scope after dropping")
                    control.livePaneTitle = "隐私与安全性"
                    if !modern {
                        check(!texts(control.view).contains("隐私与安全性"), "legacy control does not use the transitional pane title")
                    }
                    control.livePaneTitle = "设备控制和数据访问"
                    check(texts(control.view).contains("设备控制和数据访问"), "control title updates while the card mode stays the same")
                    check(texts(control.view).contains(where: { $0.contains("ⓘ") }) == modern, "new pane title does not enable the info button")
                    control.present(.stale, listName: nil)
                    check(texts(control.view).contains(localized.staleSubtitle) == !modern, "control retry follows the system version")
                    control.present(.dropping, listName: nil)
                    check(texts(control.view).contains(localized.dropTitle) == !modern, "only older versions offer a control list drop")
                    check(texts(control.view).contains("设备控制和数据访问"), "live pane title names the control pane")
                    control.present(.drag, listName: nil)
                    check(texts(control.view).contains(GuideCopy.resolve(language).wholeMac) == modern, "whole Mac control remains gated")
                    if modern {
                        control.present(.drag, listName: nil, pickerVisible: true)
                        check(texts(control.view).contains(localized.picker(localized.pickerDropTitle, adding: true)),
                              "control file picker asks to drag the app and click Add")
                        check(control.appRow.emphasizesDrag && control.appRow.dragEnabled,
                              "control file picker highlights dragging")
                        control.present(.dropping, listName: nil, pickerVisible: true)
                        check(texts(control.view).contains(localized.picker(localized.pickerDropTitle, adding: true)),
                              "control drag keeps the picker instructions")
                        control.present(.pickerSelection, listName: nil, pickerVisible: true)
                        check(texts(control.view).contains(where: { $0.contains(localized.pickerAdd) }) &&
                              !texts(control.view).contains(where: { $0.contains(localized.pickerOpen) }),
                              "control selection names the Add button")
                        control.present(.drag, listName: nil)
                    }
                    control.update(accessibilityGranted: true, screenRecordingGranted: false,
                                   draggedAccessibility: false, draggedScreenRecording: false)
                    check(control.usesAppPicker == modern, "recording follows the same OS boundary as control")
                    check(texts(control.view).contains(modern ? localized.pickerTitle : localized.remoteDragTitle),
                          "recording starts with the correct instructions")
                    check(control.appRow.emphasizesDrag == !modern, "only legacy recording points at the list")
                    control.present(.dropping, listName: nil)
                    check(texts(control.view).contains(localized.dropTitle) == !modern, "only legacy recording offers a list drop")
                    control.present(.stale, listName: nil)
                    check(texts(control.view).contains(localized.staleSubtitle) == !modern, "recording retry follows the system version")
                    control.update(accessibilityGranted: false, screenRecordingGranted: true,
                                   draggedAccessibility: false, draggedScreenRecording: false)
                    control.update(accessibilityGranted: true, screenRecordingGranted: true,
                                   draggedAccessibility: false, draggedScreenRecording: false)
                    check(texts(control.view).contains(where: { $0.contains("设备控制和数据访问") }), "completion retains the live control title")
                    let copy = GuideCopy.resolve(language)
                    let completedTitle = copy.permission(copy.doneTitle, "设备控制和数据访问")
                    control.livePaneTitle = language == .zhCN ? "蓝牙" : "Bluetooth"
                    check(control.livePaneTitle == "设备控制和数据访问" && texts(control.view).contains(completedTitle),
                          "completion keeps the granted pane name after navigation")
                }
            }
        }

        for locale in GuideLocale.allCases {
            for (remoteName, modern) in [(String?.none, false), ("Cindy Remote Desktop", false), ("Cindy Remote Desktop", true)] {
                let board = NSPasteboard.withUniqueName()
                defer { board.releaseGlobally() }
                let controller = PermissionCardController(appURL: URL(fileURLWithPath: "/Applications/CuaDriver.app"),
                                                          locale: locale, remoteName: remoteName,
                                                          protectionOverride: modern, pathPasteboard: board)
                let card = controller.view
                controller.update(accessibilityGranted: false, screenRecordingGranted: false,
                                  draggedAccessibility: false, draggedScreenRecording: false, step: 1, stepCount: 2)
                func checkLayout(_ mode: CardMode) {
                    card.layoutSubtreeIfNeeded()
                    check(card.fittingSize.width == (remoteName == nil ? cardWidth : remoteCardWidth), "\(locale.rawValue) \(mode): width is stable")
                    check(card.fittingSize.height <= 200, "\(locale.rawValue) \(mode): compact height \(card.fittingSize.height)")
                    for label in labels(card) where !label.isHidden && label.maximumNumberOfLines == 2 {
                        let font = label.font ?? .systemFont(ofSize: 13)
                        let needed = (label.stringValue as NSString).boundingRect(
                            with: NSSize(width: remoteName == nil ? cardWidth - 40 : remoteCardWidth - 32, height: 1000),
                            options: [.usesLineFragmentOrigin, .usesFontLeading],
                            attributes: [.font: font]
                        ).height
                        let lineHeight = ceil(font.ascender - font.descender + font.leading)
                        check(needed <= lineHeight * 2 + 1, "\(locale.rawValue) \(mode): '\(label.stringValue)' fits two lines")
                    }
                }
                for mode in modes {
                    controller.present(mode, listName: "Codex Computer Use Helper")
                    checkLayout(mode)
                }
                if remoteName != nil {
                    controller.present(.drag, listName: nil)
                    controller.appRow.onDragEnded?([])
                    checkLayout(.drag)
                    controller.present(.turnOn(located: false), listName: nil)
                    checkLayout(controller.mode)
                    controller.pathButton.performClick(nil)
                    checkLayout(controller.mode)
                    controller.update(accessibilityGranted: true, screenRecordingGranted: false,
                                      draggedAccessibility: false, draggedScreenRecording: false)
                    controller.present(.drag, listName: nil)
                    let copy = GuideCopy.resolve(locale)
                    check(texts(card).contains(modern ? copy.pickerTitle : copy.remoteDragTitle), "new pane resets copy and drag feedback")
                    if modern {
                        controller.present(.drag, listName: nil, pickerVisible: true)
                        check(texts(card).contains(copy.picker(copy.pickerDropTitle, adding: false)), "picker instructions follow the sheet")
                        checkLayout(.drag)
                    }
                    for mode in [CardMode.drag, .dropping, .pickerSelection, .stale] {
                        controller.present(mode, listName: nil)
                        checkLayout(mode)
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
