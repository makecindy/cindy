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

    // Usage page model list: a plugin engine (tokens, no value) used to be filtered out.
    let listed = MBModelUsage.listed([
      MBModelUsage(name: "Gemini", harness: "acp", money: 0, tokens: 29_000_000),
      MBModelUsage(name: "Idle", harness: "codex", money: 0, tokens: 0),
      MBModelUsage(name: "Claude", harness: "claude-code", money: 8, tokens: 1_000_000),
      MBModelUsage(name: "GPT", harness: "codex", money: 0, tokens: 1_000_000),
    ])
    check(listed.map(\.name) == ["Claude", "Gemini", "GPT"], "token-only models listed after valued ones")
    print("PASS: usage model list keeps token-only models")

    // Integration: the production chart accessor must accept snapshots with three slots,
    // and account for the fifth token slot and separate estimate on new snapshots.
    let old = try! JSONDecoder().decode(MBDaily.self, from: Data(#"{"money":[1,2,0],"paid":1,"tokens":[10,20,0]}"#.utf8))
    let plugin = try! JSONDecoder().decode(MBDaily.self, from: Data(#"{"money":[1,2,0],"paid":1,"tokens":[10,20,0,0,40],"acpEstimate":4,"acpMissingPrice":true}"#.utf8))
    precondition(old.usage(at: 4, money: false) == 0 && old.usage(at: 4, money: true) == 0)
    precondition(plugin.usage(at: 4, money: false) == 40 && plugin.usage(at: 4, money: true) == 4)
    precondition(plugin.acpMissingPrice == true)
    print("PASS: legacy and plugin usage chart amounts")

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
    try checkExpiringRefreshStaysInRoute()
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
      let scope: [String: Any] = ["id": "merged", "label": "Providers", "headlinePrimary": "", "headlineAlert": false,
                                  "nodeIds": ["provider", "sibling"],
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

    let after = try snapshot(parentExpiring: false)
    store.apply(after)
    check(!store.showingExpiring && store.routePath == ["provider"], "cleared expiring quota returns to the same provider")
    check(store.routeLayer(after.routing!)?.expiringItems.isEmpty == true, "drilled-in layer never borrows sibling expiring accounts")
    store.popRoute(to: 0)
    check(store.routeLayer(after.routing!)?.expiringItems.map { $0.id } == ["sibling"], "scope root still lists its expiring accounts")
    print("PASS: expiring refresh stays in the selected route layer")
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
