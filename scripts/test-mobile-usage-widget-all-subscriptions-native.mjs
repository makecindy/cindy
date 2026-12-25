import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const model = fileURLToPath(new URL('../apps/mobile/plugins/usage-widgets/UsageWidgetModel.swift', import.meta.url));
const driver = String.raw`
import Foundation

enum ComputerEntity { static let autoID = "auto" }
extension WidgetStore { static var fileURL: URL? { nil } }
enum MacWidgetText { static func text(_ key: String, language: String) -> String? { nil } }

var failures = 0
func check(_ ok: @autoclosure () -> Bool, _ message: String) {
  if !ok() { failures += 1; print("FAIL: \(message)") }
}

func row(_ id: String, _ name: String, _ logo: String, _ value: Int, resetHours: Int, extra: String = "") -> String {
  #"{"id":"\#(id)","kind":"subscription","name":"\#(name)","logo":"\#(logo)","monogram":"\#(name.prefix(1))","value":"\#(value)","unit":"%","level":"normal","fill":\#(Double(value) / 100),"reserve":false,"emphasized":false,"when":"2h","resetsAtMs":\#(1_800_000_000_000 + Double(resetHours) * 3_600_000)\#(extra)}"#
}
func member(_ group: String, _ id: String, _ name: String, _ logo: String, _ value: Int, resetHours: Int) -> String {
  row("\(group)/a:\(id)", name, logo, value, resetHours: resetHours, extra: #","sourceId":"\#(id)""#)
}
func group(_ id: String, _ name: String, _ logo: String, _ value: Int, count: Int, _ children: [String]) -> String {
  row(id, name, logo, value, resetHours: 0, extra: #","accountCount":\#(count),"children":[\#(children.joined(separator: ","))]"#)
}
let plans = [
  (id: "c1", name: "Plan 1", logo: "claude", value: 11, reset: 1),
  (id: "c2", name: "Plan 2", logo: "codex", value: 22, reset: 2),
  (id: "c3", name: "Plan 3", logo: "claude", value: 33, reset: 3),
  (id: "c4", name: "Plan 4", logo: "codex", value: 44, reset: 4),
  (id: "c5", name: "Plan 5", logo: "grok", value: 55, reset: 5),
]
let flat = plans.map { row($0.id, $0.name, $0.logo, $0.value, resetHours: $0.reset) }
func state(overview: [String]?) -> WidgetState {
  let routing = overview.map { rows in
    #","routing":{"defaultScope":"routes","scopes":[{"id":"routes","label":"Routes","sources":[\#(rows.joined(separator: ","))]}]}"#
  } ?? ""
  let json = #"{"kind":"snapshot","receivedAtMs":1,"deviceName":"Synthetic Mac","snapshot":{"version":1,"generatedAtMs":1,"locale":"en","moneySymbol":"$","sources":[\#(flat.joined(separator: ","))]\#(routing),"usage":{"scope":"all","days":[],"daily":[]},"strings":{}}}"#
  return try! JSONDecoder().decode(WidgetState.self, from: Data(json.utf8))
}
func all(_ state: WidgetState, pinned: [String]? = nil, hidden: [String]? = nil, allSubscriptions: Bool = true) -> (state: WidgetState, pinnedCount: Int) {
  state.arranged(pinned: pinned, hidden: hidden, allSubscriptions: allSubscriptions)!
}
func ids(_ state: WidgetState) -> [String] { state.snapshot!.sources.map(\.id) }
func values(_ state: WidgetState) -> [String] { state.snapshot!.sources.map { $0.value ?? "" } }
func key(_ flatIndex: Int) -> String {
  let snapshot = state(overview: nil).snapshot!
  return AccountKey(source: snapshot.sources[flatIndex]).encoded
}

let aggregate = group("p:all", "Combined", "route", 33, count: 5, plans.map { member("p:all", $0.id, $0.name, $0.logo, $0.value, resetHours: $0.reset) })
let routed = state(overview: [aggregate])

let summary = routed.arranged(pinned: nil, hidden: nil)!
check(ids(summary.state) == ["p:all"], "default keeps the single combined routing row, got \(ids(summary.state))")
check(values(summary.state) == ["33"], "default keeps the combined percentage")
check(summary.pinnedCount == 0, "default keeps no pinned count")
check(routed.arranged(pinned: [], hidden: [], allSubscriptions: false)!.state.snapshot!.sources.map(\.id) == ["p:all"], "explicit summary mode is unchanged")

let expanded = all(routed)
check(ids(expanded.state) == ["c1", "c2", "c3", "c4", "c5"], "all subscriptions lists each account, got \(ids(expanded.state))")
check(values(expanded.state) == ["11", "22", "33", "44", "55"], "all subscriptions keeps each account value, got \(values(expanded.state))")
check(expanded.state.snapshot!.sources.map { Int($0.resetsAtMs ?? 0) } == plans.map { 1_800_000_000_000 + $0.reset * 3_600_000 }, "all subscriptions keeps each reset time")
check(expanded.pinnedCount == 0, "all subscriptions without pins has no pinned count")
check(expanded.state.snapshot!.groupedSources == nil || expanded.state.snapshot!.groupedSources?.count == 1, "all mode no longer exposes the grouped summary")

let hiddenPlan = all(routed, hidden: [key(1)])
check(ids(hiddenPlan.state) == ["c1", "c3", "c4", "c5"], "a hidden account leaves the all subscriptions list, got \(ids(hiddenPlan.state))")
check(values(hiddenPlan.state) == ["11", "33", "44", "55"], "the hidden account value stays out")
for page in 0..<3 {
  let shown = WidgetPage(hiddenPlan.state.snapshot!.sources, capacity: QuotaColumns.small, page: page)
  check(!shown.rows.contains(where: { $0.id == "c2" || $0.value == "22" }), "paging never reveals the hidden account")
}

let aggregateKey = AccountKey(source: routed.snapshot!.groupedSources![0]).encoded
let hiddenAll = all(routed, hidden: [aggregateKey])
check(ids(hiddenAll.state).isEmpty && values(hiddenAll.state).isEmpty,
      "hiding the combined routing row hides every subscription in all mode, got \(ids(hiddenAll.state))")
check(hiddenAll.pinnedCount == 0, "hiding every subscription leaves no pinned count")
let hiddenAllPinned = all(routed, pinned: [key(3)], hidden: [aggregateKey])
check(ids(hiddenAllPinned.state).isEmpty && hiddenAllPinned.pinnedCount == 0,
      "a pinned account stays hidden when hiding covers every subscription, got \(ids(hiddenAllPinned.state))")
let hiddenEach = all(routed, hidden: (0..<5).map { key($0) })
check(ids(hiddenEach.state).isEmpty,
      "hiding each subscription keeps them all hidden, got \(ids(hiddenEach.state))")

let pinnedAccount = all(routed, pinned: [key(3)])
check(ids(pinnedAccount.state) == ["c4", "c1", "c2", "c3", "c5"], "a pinned account comes first in all mode, got \(ids(pinnedAccount.state))")
check(pinnedAccount.pinnedCount == 1, "a pinned account counts once")
let pinnedTwo = all(routed, pinned: [key(1), key(3)])
check(ids(pinnedTwo.state) == ["c2", "c4", "c1", "c3", "c5"] && pinnedTwo.pinnedCount == 2, "pins keep the configured order, got \(ids(pinnedTwo.state))")
let pinnedHidden = all(routed, pinned: [key(3)], hidden: [key(1)])
check(ids(pinnedHidden.state) == ["c4", "c1", "c3", "c5"] && pinnedHidden.pinnedCount == 1, "hiding and pinning still work together, got \(ids(pinnedHidden.state))")

let twoGroups = state(overview: [
  group("p:codex", "Codex", "codex", 40, count: 2, [
    member("p:codex", "c2", "Plan 2", "codex", 22, resetHours: 2),
    member("p:codex", "c4", "Plan 4", "codex", 44, resetHours: 4),
  ]),
  group("p:claude", "Claude", "claude", 50, count: 3, [
    member("p:claude", "c1", "Plan 1", "claude", 11, resetHours: 1),
    member("p:claude", "c3", "Plan 3", "claude", 33, resetHours: 3),
    member("p:claude", "c5", "Plan 5", "grok", 55, resetHours: 5),
  ]),
])
let groupKey = AccountKey(source: twoGroups.snapshot!.groupedSources![0]).encoded
let groupPinned = AccountKey(source: twoGroups.snapshot!.groupedSources![1]).encoded
let withoutCodex = all(twoGroups, hidden: [groupKey])
check(ids(withoutCodex.state) == ["c1", "c3", "c5"], "hiding a provider group hides its accounts in all mode, got \(ids(withoutCodex.state))")
let claudeFirst = all(twoGroups, pinned: [groupPinned])
check(ids(claudeFirst.state) == ["c1", "c3", "c5", "c2", "c4"], "pinning a provider group keeps its accounts first, got \(ids(claudeFirst.state))")
check(claudeFirst.pinnedCount == 3, "pinning a provider group counts all of its accounts")
let hiddenAndPinnedGroup = all(twoGroups, pinned: [groupPinned], hidden: [groupKey])
check(ids(hiddenAndPinnedGroup.state) == ["c1", "c3", "c5"] && hiddenAndPinnedGroup.pinnedCount == 3, "a pinned hidden group leaves only visible accounts, got \(ids(hiddenAndPinnedGroup.state))")

let unmapped = state(overview: nil)
check(unmapped.arranged(pinned: nil, hidden: nil) == nil, "an old snapshot without routing still yields no arranged summary")
let fallback = unmapped.snapshot!
check(fallback.sources.count == 5 && values(.snapshot(receivedAtMs: 1, deviceName: "Synthetic Mac", snapshot: fallback)) == ["11", "22", "33", "44", "55"],
      "an old snapshot without routing falls back to all its sources")
let oldAll = all(unmapped)
check(ids(oldAll.state) == ["c1", "c2", "c3", "c4", "c5"] && values(oldAll.state) == ["11", "22", "33", "44", "55"],
      "all subscriptions also works without routing, got \(ids(oldAll.state))")
check(WidgetState.empty.arranged(pinned: nil, hidden: nil, allSubscriptions: true) == nil, "non-snapshots stay empty in all mode")
let balancesOnly = try! JSONDecoder().decode(WidgetState.self, from: Data(#"{"kind":"snapshot","receivedAtMs":1,"deviceName":"Mac","snapshot":{"version":1,"generatedAtMs":1,"locale":"en","moneySymbol":"$","sources":[{"id":"wallet","kind":"balance","name":"Wallet","logo":null,"monogram":"W","value":"$5","unit":null,"label":null,"level":"normal","fill":0,"reserve":false,"emphasized":false,"when":""},{"id":"second","kind":"balance","name":"Second","logo":null,"monogram":"W","value":"$5","unit":null,"label":null,"level":"normal","fill":0,"reserve":false,"emphasized":false,"when":""}],"usage":{"scope":"all","days":[],"daily":[]},"strings":{}}}"#.utf8))
check(balancesOnly.arranged(pinned: nil, hidden: nil, allSubscriptions: true) == nil, "all subscriptions stays empty when there is no subscription")
let wallets = balancesOnly.snapshot!.sources.map { AccountKey(source: $0).encoded }
let filtered = balancesOnly.arranged(pinned: nil, hidden: [wallets[0]], allSubscriptions: true)
check(ids(filtered?.state ?? balancesOnly) == ["second"], "balance fallback respects hiding")
let reordered = balancesOnly.arranged(pinned: [wallets[1]], hidden: nil, allSubscriptions: true)
check(ids(reordered?.state ?? balancesOnly) == ["second", "wallet"] && reordered?.pinnedCount == 1, "balance fallback respects pins")
let none = balancesOnly.arranged(pinned: nil, hidden: wallets, allSubscriptions: true)
check(ids(none?.state ?? balancesOnly).isEmpty, "all hidden balances stay hidden")


let rows = expanded.state.snapshot!.sources
for (name, capacity, expected) in [("small", QuotaColumns.small, [["c1", "c2", "c3", "c4"], ["c5"]]), ("medium", QuotaColumns.medium, [["c1", "c2", "c3", "c4", "c5"]]), ("large", QuotaColumns.large, [["c1", "c2", "c3", "c4", "c5"]])] {
  var pages: [[String]] = []
  var index = 0
  repeat {
    let page = WidgetPage(rows, capacity: capacity, page: index)
    pages.append(page.rows.map(\.id))
    index = page.next ?? 0
  } while index != 0 && pages.count < 20
  check(pages == expected, "\(name): all subscriptions pages \(pages) should be \(expected)")
}
let smallFirst = WidgetPage(rows, capacity: QuotaColumns.small, page: 0)
let smallLast = WidgetPage(rows, capacity: QuotaColumns.small, page: 1)
check(smallFirst.label == "1/2" && smallFirst.next == 1, "the first small page shows the page number and offers the next page")
check(smallLast.label == "2/2" && smallLast.next == 0 && smallLast.rows.map(\.id) == ["c5"], "the last small page is reachable and wraps back")
let mediumPage = WidgetPage(rows, capacity: QuotaColumns.medium, page: 1)
check(mediumPage.label == nil && mediumPage.next == nil && mediumPage.rows.count == 5, "five accounts fit one medium widget without a pager")

let summaryScope = WidgetExpansion.scope(computer: "mac-1", family: "systemSmall", pinned: nil, hidden: nil)
let allScope = WidgetExpansion.scope(computer: "mac-1", family: "systemSmall", pinned: nil, hidden: nil, allSubscriptions: true)
check(summaryScope != allScope, "the all subscriptions mode keeps its own paging state")
let start = Date(timeIntervalSince1970: 1_800_000_000)
var stored: [String: Any] = [:]
stored = WidgetExpansion.updated(stored, path: [], page: 0, scope: allScope, now: start)
check(stored.isEmpty, "the first page stores no expansion")
stored = WidgetExpansion.updated(stored, path: [], page: 1, scope: allScope, now: start)
check(WidgetExpansion.live(stored, now: start.addingTimeInterval(1))[allScope]?.page == 1, "turning the top-level page stores its page")
check(WidgetExpansion.live(stored, now: start.addingTimeInterval(1))[allScope]?.path == [], "top-level paging keeps an empty path")
check(WidgetExpansion.live(stored, now: start.addingTimeInterval(WidgetExpansion.lifetime)).isEmpty, "top-level paging collapses after ten idle minutes")
let wrapped = WidgetExpansion.updated(stored, path: [], page: 0, scope: allScope, now: start.addingTimeInterval(2))
check(wrapped[allScope] == nil, "the last page wraps to the first and clears top-level paging")
stored = WidgetExpansion.updated(stored, path: ["p:codex"], page: 0, scope: summaryScope, now: start)
check(WidgetExpansion.live(stored, now: start.addingTimeInterval(3))[summaryScope]?.path == ["p:codex"], "the summary expansion still works next to top-level paging")
check(WidgetExpansion.live(stored, now: start.addingTimeInterval(3))[allScope]?.page == 1, "the summary expansion does not touch all subscriptions paging")

if failures > 0 { print("FAILED: \(failures)"); exit(1) }
print("PASS: all subscriptions mode lists each account, keeps hidden and pinned semantics, reaches the last page, falls back without routing and stores top-level paging separately")
`;

const directory = mkdtempSync(join(tmpdir(), 'cindy-usage-widget-all-'));
try {
  const main = join(directory, 'main.swift');
  writeFileSync(main, driver);
  execFileSync('xcrun', ['swiftc', '-swift-version', '5', '-module-cache-path', join(directory, 'module-cache'), model, main, '-o', join(directory, 'test')], { stdio: 'inherit' });
  execFileSync(join(directory, 'test'), [], { stdio: 'inherit' });
} finally {
  rmSync(directory, { recursive: true, force: true });
}
