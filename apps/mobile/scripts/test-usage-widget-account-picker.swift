import AppIntents
import Foundation

enum MacWidgetText {
  static func text(_ key: String, language: String) -> String? { nil }
}

extension WidgetStore {
  static var testFileURL: URL?
  static var fileURL: URL? { testFileURL }
}

@main
enum UsageWidgetAccountPickerTest {
  static var failures = 0

  static func check(_ ok: @autoclosure () -> Bool, _ message: String) {
    if !ok() {
      failures += 1
      fputs("FAIL: \(message)\n", stderr)
    }
  }

  static func source(_ id: String, name: String, logo: String?, kind: String = "subscription", extra: String = "") -> String {
    let encodedLogo = logo.map { "\"\($0)\"" } ?? "null"
    let fields = [
      "\"id\":\"\(id)\"",
      "\"kind\":\"\(kind)\"",
      "\"name\":\"\(name)\"",
      "\"logo\":\(encodedLogo)",
      "\"monogram\":\"\(name.prefix(1))\"",
      "\"value\":\"60\"",
      "\"unit\":\"%\"",
      "\"label\":null",
      "\"level\":\"normal\"",
      "\"fill\":0.6",
      "\"reserve\":false",
      "\"emphasized\":false",
      "\"when\":\"2h\"",
      "\"resetsAtMs\":null",
    ]
    return "{" + (fields + [extra]).filter { !$0.isEmpty }.joined(separator: ",") + "}"
  }

  static func writeStore(to url: URL, flat: [String], scopeId: String, overview: [String]) throws {
    let snapshot = """
    {
      "version": 1,
      "generatedAtMs": 1,
      "locale": "en",
      "moneySymbol": "$",
      "sources": [\(flat.joined(separator: ","))],
      "routing": {
        "defaultScope": "\(scopeId)",
        "scopes": [{"id": "\(scopeId)", "sources": [\(overview.joined(separator: ","))]}]
      },
      "usage": {"scope": "all", "days": [], "daily": []},
      "strings": {}
    }
    """
    let store = """
    {
      "autoDeviceId": "mac",
      "computers": [{"id": "mac", "name": "Mac"}],
      "states": {
        "mac": {"kind": "snapshot", "receivedAtMs": 1, "deviceName": "Mac", "snapshot": \(snapshot)}
      }
    }
    """
    try Data(store.utf8).write(to: url)
  }

  static func key(_ id: String, _ logo: String?, _ name: String) -> String {
    [id, logo ?? "", name].joined(separator: "\u{1F}")
  }

  static func main() async throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("cindy-picker-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let file = dir.appendingPathComponent("usage-widget-snapshot.json")
    WidgetStore.testFileURL = file

    let flat = [
      source("anthropic", name: "Claude", logo: "claude"),
      source("openai", name: "Work", logo: "codex"),
      source("gem", name: "Gemini", logo: "google"),
      source("wallet", name: "DeepSeek", logo: nil, kind: "balance"),
    ]
    let routeRow = source(
      "r:daily",
      name: "Daily",
      logo: "route",
      extra: "\"children\":[\(source("r:daily/c:0", name: "Sonnet", logo: "claude", extra: "\"sourceId\":\"anthropic\"")),\(source("r:daily/c:1", name: "GPT-5", logo: "codex", extra: "\"sourceId\":\"openai\""))]"
    )
    try writeStore(to: file, flat: flat, scopeId: "routes", overview: [routeRow, source("wallet", name: "DeepSeek", logo: nil, kind: "balance")])

    let query = AccountQuery()
    let suggested = try await query.suggestedEntities()
    check(suggested.count == 2, "expected 2 suggested entries, got \(suggested.count)")
    if let routeEntity = suggested.first(where: { $0.key.id == "r:daily" }) {
      check(
        routeEntity.displayRepresentation.image == DisplayRepresentation.Image(systemName: "sparkles"),
        "smart route should use sparkles SF Symbol instead of missing logo-route asset, got \(String(reflecting: routeEntity.displayRepresentation.image))"
      )
      check(routeEntity.title == "Daily", "smart route title should be Daily")
      check(routeEntity.subtitle == "Sonnet · GPT-5", "smart route subtitle should list models")
    } else {
      check(false, "missing r:daily in suggested entities")
    }
    if let balanceEntity = suggested.first(where: { $0.key.id == "wallet" }) {
      check(balanceEntity.displayRepresentation.image == nil, "balance without logo should have no image")
    } else {
      check(false, "missing wallet in suggested entities")
    }

    let resolvedRoutes = try await query.entities(for: [
      key("r:daily", "route", "Daily"),
      key("anthropic", "claude", "Claude"),
    ])
    check(resolvedRoutes.count == 2, "expected 2 resolved route entities")
    check(
      resolvedRoutes[0].displayRepresentation.image == DisplayRepresentation.Image(systemName: "sparkles"),
      "saved smart route should keep sparkles SF Symbol, got \(String(reflecting: resolvedRoutes[0].displayRepresentation.image))"
    )
    check(
      resolvedRoutes[1].title == nil && resolvedRoutes[1].key.name == "Claude",
      "legacy account nested inside smart route should keep its own name"
    )
    check(
      resolvedRoutes[1].displayRepresentation.image == DisplayRepresentation.Image(named: "logo-claude"),
      "legacy Claude account nested inside smart route should keep Claude logo, got \(String(reflecting: resolvedRoutes[1].displayRepresentation.image))"
    )

    let mergedGroup = source(
      "p:claude",
      name: "Anthropic",
      logo: "claude",
      extra: "\"children\":[\(source("p:claude/a:anthropic", name: "Claude", logo: "claude", extra: "\"sourceId\":\"anthropic\"")),\(source("p:claude/a:gem", name: "Gemini", logo: "google", extra: "\"sourceId\":\"gem\""))]"
    )
    let standaloneCodex = source("a:openai", name: "ChatGPT", logo: "codex", extra: "\"sourceId\":\"openai\"")
    try writeStore(to: file, flat: flat, scopeId: "merged", overview: [mergedGroup, standaloneCodex])

    let resolvedMerged = try await query.entities(for: [
      key("gem", "google", "Gemini"),
      key("openai", "codex", "Work"),
      key("p:claude", "claude", "Anthropic"),
    ])
    check(
      resolvedMerged[0].title == nil && resolvedMerged[0].displayRepresentation.image == DisplayRepresentation.Image(named: "logo-google"),
      "legacy Gemini account lent into Anthropic group should keep Google logo, got \(String(reflecting: resolvedMerged[0].displayRepresentation.image))"
    )
    check(
      resolvedMerged[1].title == "ChatGPT" && resolvedMerged[1].displayRepresentation.image == DisplayRepresentation.Image(named: "logo-codex"),
      "standalone account should keep provider title and Codex logo"
    )
    check(
      resolvedMerged[2].title == "Anthropic" && resolvedMerged[2].displayRepresentation.image == DisplayRepresentation.Image(named: "logo-claude"),
      "provider group should keep Anthropic title and Claude logo"
    )

    if failures > 0 {
      fputs("FAILED: \(failures)\n", stderr)
      exit(1)
    }
    print("PASS: usage widget account picker contract")
  }
}
