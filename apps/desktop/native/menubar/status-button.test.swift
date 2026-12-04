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

    // Usage page model list: ranked by tokens first (including unpriced ACP models), falling back to money.
    let listed = MBModelUsage.listed([
      MBModelUsage(name: "Gemini", harness: "acp", money: 0, tokens: 29_000_000),
      MBModelUsage(name: "Idle", harness: "codex", money: 0, tokens: 0),
      MBModelUsage(name: "Claude", harness: "claude-code", money: 8, tokens: 1_000_000),
      MBModelUsage(name: "GPT", harness: "codex", money: 0, tokens: 1_000_000),
      MBModelUsage(name: "Media", harness: "codex", money: 12, tokens: 0),
    ])
    check(listed.map(\.name) == ["Gemini", "Claude", "GPT", "Media"], "models ranked by tokens first, then money")
    print("PASS: usage model list ranks by tokens first")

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

    // Pooled providers (docs/design-rules/macos-menu-bar-quota.md, "Pooled providers"): main
    // marks which accounts share a provider row; the helper decides which lines that makes.
    // Entry: the JSON main sends, decoded as in production, then `QuotaRow.build`. Nothing else
    // checks the arrangement: the snapshot tests stop at `groupId`. Minimal failures: a low
    // account hidden while its pool is closed, a member split from its pool by the user's
    // order listed twice, and a cell from an older main (no `low`, no `groupId`) or naming a
    // group that was not sent dropped instead of staying a plain row.
    let cells = try quotaCells([("cindy", nil, false), ("a", "g", false), ("x", nil, false), ("b", "g", true), ("c", "g", false)])
    let plain = try JSONDecoder().decode(MBGroup.self, from: JSONSerialization.data(withJSONObject: [
      "id": "g", "logoSvg": "", "name": "Codex", "accessibilityLabel": "Codex",
    ]))
    let summed = try JSONDecoder().decode(MBGroup.self, from: JSONSerialization.data(withJSONObject: [
      "id": "g", "logoSvg": "", "name": "Codex", "accessibilityLabel": "Codex",
      "summary": ["text": "3 running low", "when": "45m", "level": "error"],
    ]))
    func lines(_ groups: [MBGroup], open: Set<String> = []) -> [String] {
      QuotaRow.build(cells: cells, groups: groups, open: open).map { row in
        if case .account(_, let child) = row, child { return "  " + row.id }
        return row.id
      }
    }
    check(lines([plain]) == ["cindy", "g", "  b", "x"], "closed pool lists only its low account")
    check(lines([plain], open: ["g"]) == ["cindy", "g", "  a", "  b", "  c", "x"], "open pool lists every account once")
    check(lines([summed]) == ["cindy", "g", "g:summary", "x"], "summary line replaces the low accounts")
    check(lines([]) == ["cindy", "a", "x", "b", "c"], "accounts of an unknown group stay plain rows")
    print("PASS: pooled provider rows")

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
  }

  static func quotaCells(_ specs: [(id: String, group: String?, low: Bool)]) throws -> [MBCell] {
    let json: [[String: Any]] = specs.map { spec in
      var cell: [String: Any] = [
        "id": spec.id, "kind": "subscription", "logoSvg": "", "name": spec.id, "value": "50", "valueUnit": "%",
        "level": spec.low ? "warn" : "normal", "fill": 0.5, "reserve": false, "emphasized": false,
        "when": "3d", "whenLevel": "normal", "accessibilityLabel": spec.id,
      ]
      // Left out entirely otherwise, as an older main sends it.
      if let group = spec.group { cell["groupId"] = group }
      if spec.low { cell["low"] = true }
      return cell
    }
    return try JSONDecoder().decode([MBCell].self, from: JSONSerialization.data(withJSONObject: json))
  }

  static func check(_ condition: @autoclosure () -> Bool, _ message: String) {
    // precondition remains active in the optimized build used by this test.
    precondition(condition(), message)
  }

  static func view(title: String = "42%", attention: Int = 0, headline: String = "Quota available",
                   controlled: Bool = false, preview: String = "Working", activityTime: Double = 1) throws -> MBView {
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
    return try JSONDecoder().decode(MBView.self, from: JSONSerialization.data(withJSONObject: json))
  }
}
