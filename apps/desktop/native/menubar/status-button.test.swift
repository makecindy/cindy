import AppKit

// Issue #9019: exercise the production presentation on a real, offscreen NSButton.
// Existing TS tests cover host messages, not AppKit invalidations. Equal setters still
// matter here: counting their writes catches the reported redraw trigger even when
// the final pixels are unchanged. The minimal regression is the same view applied twice.
// Tier: explicit macOS native integration (Swift/AppKit), outside the unit pool.
// No status item, panel, account, IPC, or running Cindy instance is created.

struct ButtonWrites: Equatable {
  var image = 0
  var title = 0
  var position = 0
  var label = 0
  var tooltip = 0
}

/// Records writes at the real AppKit boundary without replacing its property behavior.
@MainActor
final class RecordingButton: NSButton {
  var writes = ButtonWrites()
  override var image: NSImage? { didSet { writes.image += 1 } }
  override var attributedTitle: NSAttributedString { didSet { writes.title += 1 } }
  override var imagePosition: NSControl.ImagePosition { didSet { writes.position += 1 } }
  override var toolTip: String? { didSet { writes.tooltip += 1 } }
  override func setAccessibilityLabel(_ label: String?) {
    writes.label += 1
    super.setAccessibilityLabel(label)
  }
}

@main
@MainActor
enum StatusButtonTests {
  static func main() throws {
    NSApplication.shared.setActivationPolicy(.prohibited)
    for appearance in [NSAppearance.Name.aqua, .darkAqua] {
      let button = RecordingButton(frame: NSRect(x: 0, y: 0, width: 100, height: 22))
      button.appearance = NSAppearance(named: appearance)
      let dark = appearance == .darkAqua
      let initial = try view()
      StatusButtonPresentation.update(button, view: initial)
      check(button.image != nil && button.image === Logos.statusIcon(dark: dark), "initial icon")
      check(button.attributedTitle.string == "\u{2009}42%", "initial title")
      check(button.imagePosition == .imageLeading, "initial layout")
      check(button.accessibilityLabel() == "Cindy, 42%", "initial accessibility label")
      check(button.toolTip == "Quota available", "initial tooltip")

      button.writes = ButtonWrites()
      StatusButtonPresentation.update(button, view: try view())
      check(button.writes == ButtonWrites(), "identical update must not write any property")
      // A changing preview/timestamp must still reach the panel, without repainting its icon.
      StatusButtonPresentation.update(button, view: try view(preview: "New task output", activityTime: 2))
      check(button.writes == ButtonWrites(), "panel-only update must not write any status property")

      StatusButtonPresentation.update(button, view: try view(title: "43%", attention: 2))
      check(button.writes == ButtonWrites(title: 1, label: 1), "title/count change must only write text and label")
      check(button.attributedTitle.string == "\u{2009}2 · 43%", "unread count and quota remain visible")
      check(button.accessibilityLabel() == "Cindy, 2 · 43%", "accessibility follows title")
      let font = button.attributedTitle.attribute(.font, at: 0, effectiveRange: nil) as? NSFont
      check(font == NSFont.monospacedDigitSystemFont(ofSize: 13, weight: .regular), "title keeps its font")

      button.writes = ButtonWrites()
      StatusButtonPresentation.update(button, view: try view(title: "43%", attention: 2, headline: "Updated quota"))
      check(button.writes == ButtonWrites(tooltip: 1), "headline-only change must only write tooltip")
      check(button.toolTip == "Updated quota", "tooltip stays fresh")

      button.writes = ButtonWrites()
      StatusButtonPresentation.update(button, view: try view(title: "43%", attention: 2, headline: "Updated quota", controlled: true))
      check(button.writes == ButtonWrites(image: 1), "remote control must only change icon")
      check(button.image === Logos.statusIcon(dark: dark, controlled: true), "remote-control dot appears")
      button.writes = ButtonWrites()
      StatusButtonPresentation.updateIcon(button, controlled: true)
      check(button.writes == ButtonWrites(), "unchanged appearance notification is a no-op")
      button.appearance = NSAppearance(named: dark ? .aqua : .darkAqua)
      StatusButtonPresentation.updateIcon(button, controlled: true)
      check(button.writes == ButtonWrites(image: 1), "appearance changes only icon without a new view")
      check(button.image === Logos.statusIcon(dark: !dark, controlled: true), "appearance switch preserves control dot")
      button.writes = ButtonWrites()
      StatusButtonPresentation.updateIcon(button, controlled: false)
      check(button.writes == ButtonWrites(image: 1), "disconnect updates icon immediately")
      check(button.image === Logos.statusIcon(dark: !dark), "remote-control dot clears")

      button.writes = ButtonWrites()
      StatusButtonPresentation.update(button, view: try view(title: "", headline: "Updated quota"))
      check(button.writes == ButtonWrites(title: 1, position: 1, label: 1), "icon-only mode clears title and layout")
      check(button.attributedTitle.string.isEmpty && button.imagePosition == .imageOnly, "icon-only result")
      check(button.accessibilityLabel() == "Cindy", "icon-only accessibility label")
      button.writes = ButtonWrites()
      StatusButtonPresentation.update(button, view: try view(title: "", headline: "Updated quota"))
      check(button.writes == ButtonWrites(), "repeated icon-only update is a no-op")
      StatusButtonPresentation.update(button, view: try view(title: "7", headline: "Updated quota"))
      check(button.writes == ButtonWrites(title: 1, position: 1, label: 1), "text mode restores layout")
      check(button.imagePosition == .imageLeading && button.attributedTitle.string == "\u{2009}7", "text mode restored")

      button.writes = ButtonWrites()
      StatusButtonPresentation.update(button, view: nil)
      check(button.writes == ButtonWrites(title: 1, position: 1, label: 1, tooltip: 1), "empty view clears stale text")
      check(button.toolTip == nil && button.accessibilityLabel() == "Cindy", "empty view clears tooltip and accessibility")
      button.writes = ButtonWrites()
      StatusButtonPresentation.update(button, view: nil)
      check(button.writes == ButtonWrites(), "repeated empty view is a no-op")
    }
    print("PASS: status button updates in Light and Dark")

    // Integration: the production chart accessor must accept snapshots with three slots,
    // and account for the fifth token slot and separate estimate on new snapshots.
    let old = try! JSONDecoder().decode(MBDaily.self, from: Data(#"{"money":[1,2,0],"paid":1,"tokens":[10,20,0]}"#.utf8))
    let plugin = try! JSONDecoder().decode(MBDaily.self, from: Data(#"{"money":[1,2,0],"paid":1,"tokens":[10,20,0,0,40],"acpEstimate":4,"acpMissingPrice":true}"#.utf8))
    precondition(old.usage(at: 4, money: false) == 0 && old.usage(at: 4, money: true) == 0)
    precondition(plugin.usage(at: 4, money: false) == 40 && plugin.usage(at: 4, money: true) == 4)
    precondition(plugin.acpMissingPrice == true)
    print("PASS: legacy and plugin usage chart amounts")

    // Harness share rounding: independent rounding made [54.129, 57.548, 1.762] sum to 101%.
    let shares = roundedSharePercents([54.129, 57.548, 1.762])
    check(shares == [48, 51, 1], "largest-remainder shares sum to 100%, got \(shares)")
    check(shares.reduce(0, +) == 100, "non-zero shares must total 100%")
    check(roundedSharePercents([0, 0, 0]) == [0, 0, 0], "zero shares remain zero")
    check(roundedSharePercents([1, 1, 1]) == [34, 33, 33], "equal three-way split totals 100%")
    check(roundedSharePercents([52.5, 67.1, 0.933, 11.9]).reduce(0, +) == 100, "4-harness split totals 100%")

    // Compact token formatting matches main snapshot formatter without "0K", "1000", "1000K", or "1000M".
    check(Fmt.tokens(0) == "0", "0 tokens")
    check(Fmt.tokens(520) == "520", "520 tokens")
    check(Fmt.tokens(999.4) == "999", "999.4 stays 999")
    check(Fmt.tokens(999.5) == "1.0K", "999.5 carries to 1.0K")
    check(Fmt.tokens(12_400) == "12.4K", "12.4K tokens")
    check(Fmt.tokens(99_949) == "99.9K", "99_949 stays 99.9K")
    check(Fmt.tokens(99_950) == "100K", "99_950 carries to 100K")
    check(Fmt.tokens(450_000) == "450K", "450K tokens")
    check(Fmt.tokens(999_499) == "999K", "999_499 stays 999K")
    check(Fmt.tokens(999_500) == "1.0M", "999_500 carries to 1.0M")
    check(Fmt.tokens(12_400_000) == "12.4M", "12.4M tokens")
    check(Fmt.tokens(99_950_000) == "100M", "99_950_000 carries to 100M")
    check(Fmt.tokens(450_000_000) == "450M", "450M tokens")
    check(Fmt.tokens(999_499_999) == "999M", "999_499_999 stays 999M")
    check(Fmt.tokens(999_500_000) == "1.0B", "999_500_000 carries to 1.0B")
    check(Fmt.tokens(132_500_000_000) == "132.5B", "132.5B tokens")

    // Daily totals include extended token slots (auxiliary + ACP).
    let dailyJson = #"{"money":[10,20,5],"paid":10,"tokens":[100,200,50,10,40],"acpEstimate":4.5}"#.data(using: .utf8)!
    let daily = try JSONDecoder().decode(MBDaily.self, from: dailyJson)
    check(abs(daily.totalTokens - 400) < 1e-9, "totalTokens must include all slots")
    check(abs(daily.acpTokens - 40) < 1e-9, "acpTokens reads index 4")
    let split = harnessTokenTotals([daily, old])
    let splitValues = split.map { $0.value }
    check(split.first { $0.key == "auxiliary" }?.value == 10, "auxiliary tokens appear in the split")
    check(splitValues.reduce(0, +) == daily.totalTokens + old.totalTokens, "token split matches the displayed total")
    check(roundedSharePercents(splitValues).reduce(0, +) == 100, "extended shares sum to 100%")
    check(harnessTokenTotals([old]).map { $0.key } == ["codex", "claude-code", "pi"], "legacy days omit auxiliary and ACP")
    print("PASS: usage harness shares, token formatting, and daily totals")

    // Owner request 2026-12-05: the chart's model and engine tabs arrive per range as main sends
    // them; a main process without them still yields the engine split from the harness slots.
    // Entry: the scope JSON decoded as in production. Minimal failures: `breakdowns` rejected or
    // dropped, a short day row read past its end, or the fallback losing the auxiliary slot.
    let scopeJson = #"{"daily":[],"models":{},"note":"","breakdowns":{"models":{"30":{"slices":[{"id":"model:a","name":"A","color":"model1"},{"id":"other","name":"Other","color":"ink3"}],"tokens":[[3,1],[2]]}}}}"#
    let scope = try JSONDecoder().decode(MBScopeData.self, from: scopeJson.data(using: .utf8)!)
    let models = scope.breakdowns?["models"]?["30"]
    check(models?.slices.map(\.name) == ["A", "Other"], "model tab slices decode in order")
    check(models?.total(slice: 0) == 5 && models?.total(slice: 1) == 1, "slice totals tolerate short day rows")
    let legacyScope = try JSONDecoder().decode(MBScopeData.self, from: #"{"daily":[],"models":{},"note":""}"#.data(using: .utf8)!)
    check(legacyScope.breakdowns == nil, "older main sends no tabs")
    let fallback = harnessBreakdown([daily], name: { "name:" + $0 })
    check(fallback.slices.map(\.id) == ["codex", "claude-code", "pi", "acp", "auxiliary"], "fallback keeps every used harness slot")
    check(fallback.slices.map(\.color) == ["codex", "claude", "pi", "acp", "ink3"], "fallback uses harness colors")
    check(fallback.tokens == [[200, 100, 50, 40, 10]], "fallback rows follow slice order")
    print("PASS: usage chart tabs and their fallback")

    // Task list (same document, main page order): the menu bar count is the island's attention
    // candidates, so the list must show every one of them. Entry: activities decoded as main
    // sends them, then `TaskZone.groups`. Gap: nothing covered which group a task lands in.
    // Minimal failure: a chat with an unread reply that is running again (`attention` with
    // phase running) sat in the folded running row while the panel said "All caught up".
    let activities = try JSONDecoder().decode([MBActivity].self, from: JSONSerialization.data(withJSONObject: [
      ("ask", "needs-interaction", true), ("done", "completed", true), ("chat", "running", true),
      ("busy", "running", false), ("seen", "completed", false),
    ].map { (id: String, phase: String, attention: Bool) -> [String: Any] in
      ["sessionId": id, "title": id, "logoSvg": "", "companion": false, "attention": attention, "phase": phase,
       "preview": "", "status": "", "lastActivityAtMs": 1]
    }))
    let groups = TaskZone.groups(activities)
    check(groups.waiting.map(\.id) == ["ask"], "waiting tasks")
    check(groups.unread.map(\.id) == ["done", "chat"], "unread tasks include one that runs again")
    check(groups.running.map(\.id) == ["busy"], "running tasks are listed once")
    print("PASS: task groups")
    try checkExpiringRefreshStaysInRoute()
  }

  static func checkExpiringRefreshStaysInRoute() throws {
    let cell: [String: Any] = ["id": "account", "kind": "subscription", "logoSvg": "", "name": "Account",
                              "level": "normal", "reserve": false, "emphasized": false, "when": "", "whenLevel": "normal",
                              "accessibilityLabel": "Account"]
    let leaf: [String: Any] = ["id": "account", "cell": cell, "title": "Account", "subtitle": "",
                              "headlinePrimary": "", "headlineAlert": false, "childIds": []]
    func item(_ id: String) -> [String: Any] {
      ["id": id, "cell": cell, "title": id, "detailId": id, "resetsAtMs": 1]
    }
    func snapshot(parentExpiring: Bool) throws -> MBView {
      var parent = leaf
      parent["id"] = "provider"
      parent["childIds"] = ["account"]
      if parentExpiring { parent["expiringItems"] = [item("account")] }
      var sibling = leaf
      sibling["id"] = "sibling"
      sibling["expiringItems"] = [item("sibling")]
      // The quota alert is judged per layer like the expiring items: the scope's alert is about its own tubes.
      let scope: [String: Any] = ["id": "merged", "label": "Providers", "headlinePrimary": "", "headlineAlert": false,
                                  "nodeIds": ["provider", "sibling"],
                                  "quotaAlert": ["level": "error", "badge": "Everything is used up", "detail": "Sibling resets in 3 days."],
                                  "expiringItems": parentExpiring ? [item("account"), item("sibling")] : [item("sibling")]]
      return try view(extra: ["routing": ["defaultScope": "merged", "scopes": [scope],
                                          "nodes": ["provider": parent, "account": leaf, "sibling": sibling]],
                              "expiringItems": [item("flat")]])
    }

    let store = MenubarStore()
    let before = try snapshot(parentExpiring: true)
    store.apply(before)
    store.openRoute(before.routing!.nodes["provider"]!)
    store.openExpiring()
    check(store.routeLayer(before.routing!)?.expiringItems.map { $0.id } == ["account"], "drilled-in layer shows its own expiring accounts")
    // Minimal failure: reading `parent?.quotaAlert ?? scope.quotaAlert` put the scope's
    // "1 used up" (about a sibling tube) over a provider whose own accounts all have room.
    check(store.routeLayer(before.routing!)?.quotaAlert == nil, "drilled-in layer never borrows the scope's quota alert")

    let after = try snapshot(parentExpiring: false)
    store.apply(after)
    check(!store.showingExpiring && store.routePath == ["provider"], "cleared expiring quota returns to the same provider")
    check(store.routeLayer(after.routing!)?.expiringItems.isEmpty == true, "drilled-in layer never borrows sibling expiring accounts")
    store.popRoute(to: 0)
    check(store.routeLayer(after.routing!)?.expiringItems.map { $0.id } == ["sibling"], "scope root still lists its expiring accounts")
    check(store.routeLayer(after.routing!)?.quotaAlert?.badge == "Everything is used up", "scope root shows its own quota alert")

    // Reopening the same account from a specific pool (e.g. Google Gemini) advances detailOpenToken
    // so DetailPage resets any prior manual group tab selection back to detailGroupId.
    let tokenBefore = store.detailOpenToken
    store.openDetail("account", groupId: "gemini models")
    check(store.page == .detail("account") && store.detailGroupId == "gemini models", "openDetail stores target group")
    check(store.detailOpenToken == tokenBefore + 1, "openDetail increments detailOpenToken")
    store.openDetail("account", groupId: "gemini models")
    check(store.detailOpenToken == tokenBefore + 2, "reopening same account increments detailOpenToken again")
    // Opening an account without a specific group (e.g. from Usage -> Plans) clears any prior detailGroupId.
    store.openDetail("account")
    check(store.page == .detail("account") && store.detailGroupId == nil, "openDetail without groupId clears stale group")
    check(store.detailOpenToken == tokenBefore + 3, "openDetail without groupId still increments detailOpenToken")
    store.go(.main)
    check(store.page == .main, "go(.main) leaves detail page")
    print("PASS: expiring refresh and quota alert stay in the selected route layer")
  }

  static func check(_ condition: @autoclosure () -> Bool, _ message: String) {
    // precondition remains active in the optimized build used by this test.
    precondition(condition(), message)
  }

  static func view(title: String = "42%", attention: Int = 0, headline: String = "Quota available",
                   controlled: Bool = false, preview: String = "Working", activityTime: Double = 1,
                   extra: [String: Any] = [:]) throws -> MBView {
    let json: [String: Any] = [
      "locale": "en", "moneySymbol": "$", "strings": [:] as [String: String],
      "statusTextByMode": ["lowest": title], "attentionCount": attention,
      "remotelyControlled": controlled, "headlinePrimary": headline,
      "activities": [["sessionId": "test", "title": "Task", "logoSvg": "", "companion": false,
                      "attention": false, "phase": "running", "preview": preview, "status": "Running",
                      "lastActivityAtMs": activityTime] as [String: Any]],
      "sources": [], "details": [:] as [String: String], "taskSummary": "", "tasks": [], "manage": [],
      "usage": ["days": [], "scopes": [:] as [String: String]] as [String: Any],
      "settings": ["enabled": true, "order": [], "hidden": [], "shown": [], "statusText": "lowest",
                   "lowAlert": false, "privacy": false, "scope": "local"] as [String: Any],
    ]
    return try JSONDecoder().decode(MBView.self, from: JSONSerialization.data(withJSONObject: json.merging(extra) { _, value in value }))
  }
}
