import Foundation

enum MacWidgetText {
  static func text(_ key: String, language: String) -> String? { nil }
}

enum ComputerEntity {
  static let autoID = "auto"
}

extension WidgetStore {
  static var fileURL: URL? { nil }
}

@main
enum UsageWidgetWindowsTest {
  static func source(_ id: String, value: Int = 60, fill: Double = 0.6, extra: String = "") -> String {
    let fields = [
      "\"id\":\"\(id)\"", "\"kind\":\"subscription\"", "\"name\":\"Claude\"", "\"logo\":\"claude\"",
      "\"monogram\":\"C\"", "\"value\":\"\(value)\"", "\"unit\":\"%\"", "\"label\":null", "\"level\":\"normal\"",
      "\"fill\":\(fill)", "\"reserve\":false", "\"emphasized\":false", "\"when\":\"\"", "\"resetsAtMs\":null",
    ]
    return "{" + (fields + [extra]).filter { !$0.isEmpty }.joined(separator: ",") + "}"
  }

  static func main() throws {
    let sources = [
      source("sample", extra: "\"shortFill\":0.05,\"weekFill\":0.6"),
      source("old"),
      source("short-only", extra: "\"shortFill\":0.05"),
      source("week-only", extra: "\"weekFill\":0.6"),
      source("high", value: 40, fill: 0.4, extra: "\"shortFill\":0.8,\"weekFill\":0.4"),
      source("equal", value: 40, fill: 0.4, extra: "\"shortFill\":0.4,\"weekFill\":0.4"),
      source("spent", value: 0, fill: 0, extra: "\"cycleFill\":0.6,\"shortFill\":0,\"weekFill\":0.6"),
    ].joined(separator: ",")
    let json = "{\"version\":1,\"generatedAtMs\":0,\"locale\":\"en\",\"moneySymbol\":\"$\",\"sources\":[\(sources)],"
      + "\"usage\":{\"scope\":\"local\",\"days\":[],\"daily\":[]},\"strings\":{}}"
    let snapshot = try JSONDecoder().decode(WidgetSnapshot.self, from: Data(json.utf8))
    let byId = Dictionary(uniqueKeysWithValues: snapshot.sources.map { ($0.id, $0) })

    guard let sample = byId["sample"]?.quotaWindows else { fatalError("sample windows missing") }
    precondition(sample.shortPercent == 5 && sample.weekPercent == 60)
    precondition(sample.shortFill == 0.05 && sample.weekFill == 0.6)
    precondition(byId["old"]?.quotaWindows == nil)
    precondition(byId["short-only"]?.quotaWindows == nil)
    precondition(byId["week-only"]?.quotaWindows == nil)

    guard let high = byId["high"]?.quotaWindows else { fatalError("high windows missing") }
    precondition(high.shortPercent == 80 && high.weekPercent == 40)
    guard let equal = byId["equal"]?.quotaWindows else { fatalError("equal windows missing") }
    precondition(equal.shortPercent == 40 && equal.weekPercent == 40)

    guard let spent = byId["spent"]?.quotaWindows else { fatalError("spent windows missing") }
    precondition(spent.shortFill == 0 && spent.shortPercent == 0 && spent.weekPercent == 60)
    precondition(byId["spent"]?.cycleFill == 0.6)

    print("PASS: usage widget two-window contract")
  }
}
