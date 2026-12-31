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

func row(_ id: String, _ name: String, _ logo: String, _ value: Int, _ extra: String = "") -> String {
  #"{"id":"\#(id)","kind":"subscription","name":"\#(name)","logo":"\#(logo)","monogram":"\#(name.prefix(1))","value":"\#(value)","unit":"%","level":"normal","fill":\#(Double(value) / 100),"reserve":false,"emphasized":false,"when":"2h"\#(extra)}"#
}
func member(_ group: String, _ id: String, _ name: String, _ logo: String, _ value: Int) -> String {
  row("\(group)/a:\(id)", name, logo, value, #","sourceId":"\#(id)""#)
}
func group(_ id: String, _ name: String, _ logo: String, _ value: Int, count: Int, _ children: [String]) -> String {
  row(id, name, logo, value, #","accountCount":\#(count),"children":[\#(children.joined(separator: ","))]"#)
}
func state(flat: [String], overview: [String], locale: String = "en") -> WidgetState {
  let json = #"{"kind":"snapshot","receivedAtMs":1,"deviceName":"Synthetic Mac","snapshot":{"version":1,"generatedAtMs":1,"locale":"\#(locale)","moneySymbol":"$","sources":[\#(flat.joined(separator: ","))],"routing":{"defaultScope":"merged","scopes":[{"id":"merged","sources":[\#(overview.joined(separator: ","))]}]},"usage":{"scope":"all","days":[],"daily":[]},"strings":{}}}"#
  return try! JSONDecoder().decode(WidgetState.self, from: Data(json.utf8))
}
func arranged(_ state: WidgetState, hidden: [String]? = nil) -> WidgetState {
  state.arranged(pinned: nil, hidden: hidden)!.state
}
func walk(_ rows: [WidgetSource], capacity: Int) -> [[String]] {
  var pages: [[String]] = []
  var index = 0
  repeat {
    let page = WidgetPage(rows, capacity: capacity, page: index)
    pages.append(page.rows.map(\.id))
    index = page.next ?? 0
  } while index != 0 && pages.count < 20
  return pages
}

func store(_ automatic: String) -> WidgetStore {
  let json = #"{"version":2,"autoDeviceId":"laptop",\#(automatic)"computers":[{"id":"laptop","name":"Laptop"}],"states":{"studio":{"kind":"snapshot","receivedAtMs":1,"deviceName":"Studio","snapshot":{"version":1,"generatedAtMs":1,"locale":"en","moneySymbol":"$","sources":[],"usage":{"scope":"all","days":[],"daily":[]},"strings":{}}}}}"#
  return try! JSONDecoder().decode(WidgetStore.self, from: Data(json.utf8))
}
let settled = store(#""automatic":{"deviceId":"laptop","checkedOn":"2026-12-23","behindDays":0},"#)
let borrowed = store(#""automatic":{"deviceId":"studio","checkedOn":"2026-12-23","behindDays":0},"#)
let unsettled = store("")
check(settled.automaticName == "Laptop" && settled.automaticStandsInFor == nil, "the usual computer is shown on its own")
check(borrowed.automaticName == "Laptop" && borrowed.automaticStandsInFor == "Studio", "a stand-in names the offline computer it covers for")
check(unsettled.automaticName == "Laptop" && unsettled.automaticStandsInFor == nil, "data saved by an older app still names its computer")

let gpt = (1...8).map { (id: "c\($0)", name: "GPT-\($0)", value: 20 + $0 * 4) }
let claude = [(id: "k1", name: "Claude A", value: 61), (id: "k2", name: "Claude B", value: 73)]
let many = state(
  flat: gpt.map { row($0.id, $0.name, "codex", $0.value) } + claude.map { row($0.id, $0.name, "claude", $0.value) },
  overview: [
    group("p:codex", "ChatGPT", "codex", 41, count: 8, gpt.map { member("p:codex", $0.id, $0.name, "codex", $0.value) }),
    group("p:claude", "Claude", "claude", 67, count: 2, claude.map { member("p:claude", $0.id, $0.name, "claude", $0.value) }),
  ]
)
let overview = arranged(many)
let top = overview.snapshot!.sources
check(top.map(\.id) == ["p:codex", "p:claude"], "overview keeps both providers grouped")
check(top[0].countLabel == "×8" && top[1].countLabel == "×2", "overview keeps account counts")

let opened = overview.expanded(path: ["p:codex"])!
let accounts = opened.state.snapshot!.sources
let all = gpt.map { "p:codex/a:\($0.id)" }
check(accounts.map(\.id) == all, "expanding ChatGPT yields all eight accounts")
check(opened.parent.id == "p:codex", "expanded header belongs to ChatGPT")

for (family, capacity, sizes) in [("small", QuotaColumns.small, [4, 4]), ("medium", QuotaColumns.medium, [6, 2]), ("large", QuotaColumns.large, [7, 1])] {
  let pages = walk(accounts, capacity: capacity)
  check(pages.map(\.count) == sizes, "\(family): page sizes \(pages.map(\.count)) should be \(sizes)")
  check(pages.flatMap { $0 } == all, "\(family): pages reach every account once and in order")
  check(pages[0] == Array(all.prefix(capacity)), "\(family): first page matches the columns shown before paging")
  let first = WidgetPage(accounts, capacity: capacity, page: 0)
  let last = WidgetPage(accounts, capacity: capacity, page: 1)
  check(first.label == "1/2" && first.next == 1, "\(family): first page offers the next page")
  check(last.label == "2/2" && last.next == 0, "\(family): last page wraps to the first")
  check(WidgetPage(accounts, capacity: capacity, page: 9).index == 1, "\(family): stale page clamps to the last page")
  check(WidgetPage(accounts, capacity: capacity, page: -3).index == 0, "\(family): negative page clamps to the first page")
}
check(walk(accounts + [accounts[0]], capacity: QuotaColumns.small).map(\.count) == [4, 4, 1], "nine columns need three small pages")

let pair = overview.expanded(path: ["p:claude"])!.state.snapshot!.sources
for capacity in [QuotaColumns.small, QuotaColumns.medium, QuotaColumns.large] {
  let page = WidgetPage(pair, capacity: capacity, page: 0)
  check(page.rows.count == 2 && page.count == 1 && page.next == nil && page.label == nil, "two Claude accounts stay on one page without a pager")
  let topPage = WidgetPage(top, capacity: capacity, page: 0)
  check(topPage.rows.map(\.id) == top.map(\.id) && topPage.next == nil, "overview stays on one page")
}
check(WidgetPage([], capacity: 4, page: 2).rows.isEmpty && WidgetPage([], capacity: 4, page: 2).count == 1, "empty list has one empty page")

let small = WidgetExpansion.scope(computer: "mac-1", family: "systemSmall", pinned: nil, hidden: nil)
let medium = WidgetExpansion.scope(computer: "mac-1", family: "systemMedium", pinned: nil, hidden: nil)
let other = WidgetExpansion.scope(computer: "mac-2", family: "systemSmall", pinned: nil, hidden: nil)
let start = Date(timeIntervalSince1970: 1_800_000_000)
var stored: [String: Any] = [:]
stored = WidgetExpansion.updated(stored, path: ["p:codex"], page: 0, scope: small, now: start)
stored = WidgetExpansion.updated(stored, path: ["p:codex"], page: 0, scope: medium, now: start)
stored = WidgetExpansion.updated(stored, path: ["p:codex"], page: 1, scope: small, now: start.addingTimeInterval(300))
stored = try! PropertyListSerialization.propertyList(
  from: PropertyListSerialization.data(fromPropertyList: stored, format: .binary, options: 0), format: nil) as! [String: Any]
var live = WidgetExpansion.live(stored, now: start.addingTimeInterval(301))
check(live[small]?.page == 1 && live[small]?.path == ["p:codex"], "paging keeps the opened group and stores the page")
check(live[medium]?.page == 0, "another widget size keeps its own page")
check(live[other] == nil, "another computer's widget is not expanded")
check(live[small]?.until == start.addingTimeInterval(300 + WidgetExpansion.lifetime), "a page turn restarts the ten minute window")
check(live[medium]?.until == start.addingTimeInterval(WidgetExpansion.lifetime), "an untouched widget keeps its original deadline")
live = WidgetExpansion.live(stored, now: start.addingTimeInterval(WidgetExpansion.lifetime))
check(live[medium] == nil && live[small]?.page == 1, "each widget collapses on its own deadline")
check(WidgetExpansion.live(stored, now: start.addingTimeInterval(300 + WidgetExpansion.lifetime)).isEmpty, "every expansion collapses after ten idle minutes")
let legacy: [String: Any] = [small: ["path": ["p:codex"], "at": start.timeIntervalSince1970]]
check(WidgetExpansion.live(legacy, now: start.addingTimeInterval(1))[small]?.page == 0, "state saved before paging opens the first page")
let closed = WidgetExpansion.updated(stored, path: [], page: 0, scope: small, now: start.addingTimeInterval(301))
check(closed[small] == nil && closed[medium] != nil, "going back only collapses that widget")
let pruned = WidgetExpansion.updated(stored, path: ["p:claude"], page: 0, scope: other, now: start.addingTimeInterval(700))
check(pruned[medium] == nil && pruned[small] != nil && pruned[other] != nil, "expired entries are dropped on the next change")

let trio = [(id: "c0", name: "ChatGPT", value: 26), (id: "c2", name: "GPT-2", value: 32), (id: "c3", name: "GPT-3", value: 38)]
let upgraded = state(
  flat: trio.map { row($0.id, $0.name, "codex", $0.value) } + claude.map { row($0.id, $0.name, "claude", $0.value) },
  overview: [
    group("p:codex", "ChatGPT", "codex", 26, count: 3, trio.map { member("p:codex", $0.id, $0.name, "codex", $0.value) }),
    group("p:claude", "Claude", "claude", 67, count: 2, claude.map { member("p:claude", $0.id, $0.name, "claude", $0.value) }),
  ]
)
let legacyHidden = AccountKey(source: upgraded.snapshot!.sources[0]).encoded
let kept = arranged(upgraded, hidden: [legacyHidden])
let summary = kept.snapshot!.sources[0]
check(kept.snapshot!.sources.map(\.id) == ["p:codex", "p:claude"], "a partly hidden provider stays in the overview")
check(summary.countLabel == "×3" && summary.value == "26" && summary.fill == 0.26, "the provider summary stays as the computer reported it")
let rest = kept.expanded(path: ["p:codex"])!
check(rest.parent.countLabel == "×3" && rest.parent.value == "26", "the expanded header repeats the reported summary")
check(rest.state.snapshot!.sources.map(\.name) == ["GPT-2", "GPT-3"], "the account hidden in the old version stays hidden when expanded")
check(walk(rest.state.snapshot!.sources, capacity: QuotaColumns.small) == [["p:codex/a:c2", "p:codex/a:c3"]], "no page reveals the hidden account")

let english = WidgetFormat(snapshot: state(flat: [], overview: [], locale: "en").snapshot, now: start)
let middle = WidgetPage(accounts + accounts, capacity: QuotaColumns.small, page: 1)
let closing = WidgetPage(accounts, capacity: QuotaColumns.small, page: 1)
for language in ["zh-Hans", "zh-Hant", "ja", "ko", "de", "es", "fr", "pt-BR", "pt-PT", "en", "id"] {
  let format = WidgetFormat(snapshot: state(flat: [], overview: [], locale: language).snapshot, now: start)
  check(WidgetText.language(format.locale) == language, "\(language): the snapshot locale picks its own strings")
  let spoken = [middle.action(format), closing.action(format), middle.progress(format), closing.progress(format), format.s("pageBack")]
  check(spoken.allSatisfy { !$0.isEmpty && !$0.contains("{{") && !$0.hasPrefix("page") }, "\(language): paging is announced with real words, got \(spoken)")
  check(middle.progress(format).contains("2") && middle.progress(format).contains("4"), "\(language): progress names the current page and the page count")
  check(closing.progress(format).contains("2") && !closing.progress(format).contains("4"), "\(language): progress follows the page being shown")
  check(middle.action(format) != closing.action(format), "\(language): the last page announces going back to the first page")
  if language != "en" {
    check(middle.action(format) != middle.action(english) && closing.action(format) != closing.action(english)
            && middle.progress(format) != middle.progress(english), "\(language): paging is not announced in English")
  }
}

func notes(_ state: WidgetState) -> [String: HiddenNote] {
  let snapshot = state.snapshot!
  return Dictionary(uniqueKeysWithValues: snapshot.sources.flatMap { $0.nodes { _ in true } }
    .compactMap { row in snapshot.hiddenNote(row).map { (row.id, $0) } })
}
let oneOfThree = HiddenNote(total: 3, hidden: 1)
check(notes(kept) == ["p:codex": oneOfThree], "only the provider that lost an account is marked, got \(notes(kept))")
check(rest.state.snapshot!.hiddenNote(rest.parent) == oneOfThree, "the expanded header counts the hidden account")
check(rest.state.snapshot!.sources.allSatisfy { rest.state.snapshot!.hiddenNote($0) == nil }, "visible accounts carry no hidden mark")
check(oneOfThree.text(english) == "3 accounts, including 1 hidden" && oneOfThree.text(english, short: true) == "1 hidden", "English names the total and the hidden count")
let chinese = WidgetFormat(snapshot: state(flat: [], overview: [], locale: "zh-Hans").snapshot, now: start)
check(oneOfThree.text(chinese) == "共 3 个，含 1 个隐藏账号" && oneOfThree.text(chinese, short: true) == "含 1 隐藏", "Chinese reads 共 3 个，含 1 个隐藏账号")
for paged in [0, 1] {
  let shown = WidgetPage(rest.state.snapshot!.sources, capacity: 1, page: paged)
  check(shown.rows.count == 1 && rest.state.snapshot!.hiddenNote(rest.parent) == oneOfThree, "turning pages keeps the same hidden count")
}

let everyone = upgraded.snapshot!.sources.map { AccountKey(source: $0).encoded }
let allHidden = arranged(upgraded, hidden: everyone)
check(allHidden.snapshot!.sources.map(\.leafCount) == [3, 2] && notes(allHidden).isEmpty, "an old setting that hides everything shows all accounts without a hidden mark, got \(notes(allHidden))")
let claudeGone = arranged(upgraded, hidden: Array(everyone.suffix(2)))
check(claudeGone.snapshot!.sources.map(\.id) == ["p:codex"] && notes(claudeGone).isEmpty, "a fully hidden provider disappears and marks nothing else")
check(notes(arranged(upgraded)).isEmpty, "turning hiding off removes the mark")
let pinnedOnly = upgraded.arranged(pinned: [AccountKey(source: upgraded.snapshot!.sources[3]).encoded], hidden: [])!.state
check(pinnedOnly.snapshot!.sources.first?.id == "p:claude" && notes(pinnedOnly).isEmpty, "pinning without hiding marks nothing")

check(notes(overview).isEmpty && opened.state.snapshot!.hiddenNote(opened.parent) == nil, "eight accounts split over pages are not hidden")
let deduped = state(
  flat: gpt.map { row($0.id, $0.name, "codex", $0.value) },
  overview: [group("p:codex", "ChatGPT", "codex", 41, count: 9, gpt.map { member("p:codex", $0.id, $0.name, "codex", $0.value) })]
)
let dedupedOpen = arranged(deduped).expanded(path: ["p:codex"])!
check(dedupedOpen.state.snapshot!.hiddenNote(dedupedOpen.parent) == nil, "a reported count above the listed members is not shown as hidden")
let dedupedKept = arranged(deduped, hidden: [AccountKey(source: deduped.snapshot!.sources[0]).encoded])
check(notes(dedupedKept) == ["p:codex": HiddenNote(total: 9, hidden: 1)] && dedupedKept.snapshot!.sources[0].value == "41",
      "the total keeps the computer's count and the hidden count only covers filtered members, got \(notes(dedupedKept))")

let nested = state(
  flat: gpt.prefix(4).map { row($0.id, $0.name, "codex", $0.value) },
  overview: [
    group("p:codex", "ChatGPT", "codex", 41, count: 4, [
      group("p:codex/r:pro", "Pro", "codex", 30, count: 2, gpt.prefix(2).map { member("p:codex/r:pro", $0.id, $0.name, "codex", $0.value) }),
      group("p:codex/r:plus", "Plus", "codex", 50, count: 2, gpt[2..<4].map { member("p:codex/r:plus", $0.id, $0.name, "codex", $0.value) }),
    ]),
  ]
)
let nestedKept = arranged(nested, hidden: [AccountKey(source: nested.snapshot!.sources[0]).encoded])
check(notes(nestedKept) == ["p:codex": HiddenNote(total: 4, hidden: 1), "p:codex/r:pro": HiddenNote(total: 2, hidden: 1)],
      "only groups that actually lost a member are marked, got \(notes(nestedKept))")
let twoHidden = arranged(nested, hidden: nested.snapshot!.sources.prefix(2).map { AccountKey(source: $0).encoded })
check(notes(twoHidden) == ["p:codex": HiddenNote(total: 4, hidden: 2)], "a fully hidden route is counted in its provider, got \(notes(twoHidden))")

func model(_ id: String, _ name: String, _ ids: [Int]) -> String {
  let picked = ids.map { gpt[$0] }
  if picked.count == 1 { return row(id, name, "codex", picked[0].value, #","sourceId":"\#(picked[0].id)""#) }
  return group(id, name, "codex", 40, count: picked.count, picked.map { member(id, $0.id, $0.name, "codex", $0.value) })
}
let sharedModels = state(
  flat: gpt.prefix(3).map { row($0.id, $0.name, "codex", $0.value) },
  overview: [
    group("r:daily", "Daily", "codex", 40, count: 2, [model("r:daily/c:0", "Astra", [0, 1]), model("r:daily/c:1", "Nova", [0]), model("r:daily/c:2", "Mini", [0])]),
    group("r:night", "Night", "codex", 40, count: 3, [model("r:night/c:0", "Astra", [0, 1]), model("r:night/c:1", "Nova", [0, 2])]),
  ]
)
let sharedKeys = sharedModels.snapshot!.sources.map { AccountKey(source: $0).encoded }
let sharedKept = arranged(sharedModels, hidden: [sharedKeys[0]])
check(notes(sharedKept) == ["r:daily": HiddenNote(total: 2, hidden: 1), "r:daily/c:0": HiddenNote(total: 2, hidden: 1),
                            "r:night": HiddenNote(total: 3, hidden: 1), "r:night/c:0": HiddenNote(total: 2, hidden: 1), "r:night/c:1": HiddenNote(total: 2, hidden: 1)],
      "an account serving several models counts once in every group, got \(notes(sharedKept))")
let sharedOpen = sharedKept.expanded(path: ["r:night"])!
check(sharedOpen.state.snapshot!.hiddenNote(sharedOpen.parent) == HiddenNote(total: 3, hidden: 1), "the expanded route counts the shared account once")
let sharedTwo = arranged(sharedModels, hidden: [sharedKeys[0], sharedKeys[2]])
check(notes(sharedTwo)["r:daily"] == HiddenNote(total: 2, hidden: 1) && notes(sharedTwo)["r:night"] == HiddenNote(total: 3, hidden: 2),
      "different hidden accounts still add up, got \(notes(sharedTwo))")
check(notes(arranged(sharedModels)).isEmpty, "an account repeated across models is not hidden by itself")
let uncounted = state(
  flat: gpt.prefix(2).map { row($0.id, $0.name, "codex", $0.value) },
  overview: [row("r:daily", "Daily", "codex", 40, #","children":[\#([model("r:daily/c:0", "Astra", [0]), model("r:daily/c:1", "Nova", [0]), model("r:daily/c:2", "Mini", [1])].joined(separator: ","))]"#)]
)
check(notes(arranged(uncounted, hidden: [AccountKey(source: uncounted.snapshot!.sources[0]).encoded])) == ["r:daily": HiddenNote(total: 2, hidden: 1)],
      "without a reported count the total also counts each account once")
let unsourced = WidgetSource(id: "g", kind: "subscription", name: "G", logo: nil, monogram: "G", value: nil, unit: nil, label: nil, level: "normal", fill: 0,
                             reserve: false, emphasized: false, when: "", resetsAtMs: nil, children: sharedModels.snapshot!.sources)
check(unsourced.leafCount == 3, "rows without a source id are told apart by their own id")

let twoOfFive = HiddenNote(total: 5, hidden: 2)
for language in ["zh-Hans", "zh-Hant", "ja", "ko", "de", "es", "fr", "pt-BR", "pt-PT", "en", "id"] {
  let format = WidgetFormat(snapshot: state(flat: [], overview: [], locale: language).snapshot, now: start)
  let spoken = [oneOfThree.text(format), oneOfThree.text(format, short: true), twoOfFive.text(format), twoOfFive.text(format, short: true)]
  check(spoken.allSatisfy { !$0.contains("{{") && !$0.hasPrefix("hidden") }, "\(language): hidden accounts are named in real words, got \(spoken)")
  check(spoken[0].contains("3") && spoken[0].contains("1") && spoken[2].contains("5") && spoken[2].contains("2"), "\(language): the full text names the total and the hidden count")
  check(spoken[1].contains("1") && !spoken[1].contains("3") && spoken[3].contains("2") && !spoken[3].contains("5"), "\(language): the short text keeps only the hidden count")
  check(spoken.allSatisfy { !$0.contains("ChatGPT") && !$0.contains("GPT-") && !$0.contains("c0") }, "\(language): the hidden account stays anonymous")
  if language != "en" {
    check(spoken[0] != oneOfThree.text(english) && spoken[1] != oneOfThree.text(english, short: true), "\(language): hidden accounts are not announced in English")
  }
}
for language in ["es", "fr", "pt-BR", "pt-PT"] {
  let format = WidgetFormat(snapshot: state(flat: [], overview: [], locale: language).snapshot, now: start)
  check(twoOfFive.text(format, short: true) != HiddenNote(total: 5, hidden: 1).text(format, short: true).replacingOccurrences(of: "1", with: "2"), "\(language): two hidden accounts use the plural")
}

func listed(_ live: [String], older: [String] = [], balances: [String] = [], shares: [String] = [], count: Int?) -> WidgetState {
  let ids = live + older + balances + shares
  func cell(_ id: String, _ name: String, _ extra: String = "") -> String {
    if balances.contains(name) {
      return row(id, name, "codex", 12, extra).replacingOccurrences(of: #""unit":"%""#, with: #""unit":null"#)
    }
    return row(id, name, "codex", 50, extra + (older.contains(name) ? #","stale":true"# : ""))
  }
  let children = ids.map { cell("m:mixed/a:\($0)", $0, #","sourceId":"\#($0)""#) }.joined(separator: ",")
  let counted = count.map { #","accountCount":\#($0)"# } ?? ""
  return state(flat: ids.map { cell($0, $0) }, overview: [row("m:mixed", "Mixed", "codex", 50, #"\#(counted),"children":[\#(children)]"#)])
}
func hiddenText(_ state: WidgetState, _ ids: [String], short: Bool = false) -> String? {
  let keys = state.snapshot!.sources.filter { ids.contains($0.id) }.map { AccountKey(source: $0).encoded }
  let snapshot = arranged(state, hidden: keys).snapshot!
  let format = WidgetFormat(snapshot: snapshot, now: start)
  return snapshot.hiddenNote(snapshot.sources[0]).map { $0.text(format, short: short) }
}
let oneOlder = listed(["a", "b"], older: ["old"], count: 2)
check(hiddenText(oneOlder, ["a", "b"]) == "3 accounts, including 2 hidden", "an account with only an older reading still counts in the total, got \(hiddenText(oneOlder, ["a", "b"]) ?? "nil")")
check(hiddenText(oneOlder, ["old"]) == "3 accounts, including 1 hidden", "hiding the older reading keeps it in the total, got \(hiddenText(oneOlder, ["old"]) ?? "nil")")
let twoOlder = listed(["a", "b"], older: ["old", "older"], count: 2)
check(hiddenText(twoOlder, ["a", "b", "old"]) == "4 accounts, including 3 hidden", "the hidden count never exceeds the total, got \(hiddenText(twoOlder, ["a", "b", "old"]) ?? "nil")")
let oneBalance = listed(["a", "b"], balances: ["wallet"], count: 2)
check(hiddenText(oneBalance, ["a", "b"]) == "3 accounts, including 2 hidden", "an account that only reports a balance counts in the total, got \(hiddenText(oneBalance, ["a", "b"]) ?? "nil")")
check(hiddenText(listed(["a"], older: ["old"], count: nil), ["a"]) == "2 accounts, including 1 hidden", "one live and one older account count as two")
check(hiddenText(listed(["a", "b"], count: 5), ["a"]) == "5 accounts, including 1 hidden", "a larger reported count is kept")
check(arranged(oneOlder, hidden: [AccountKey(source: oneOlder.snapshot!.sources[0]).encoded]).snapshot!.sources[0].countLabel == "×2", "the tube keeps the computer's live account count")
let repeated = state(flat: ["a", "b", "old"].map { row($0, $0, "codex", 50) }, overview: [group("r:mix", "Mix", "codex", 50, count: 2, [
  group("r:mix/c:0", "Astra", "codex", 50, count: 2, ["a", "b", "old"].map { member("r:mix/c:0", $0, $0, "codex", 50) }),
  group("r:mix/c:1", "Nova", "codex", 50, count: 2, ["a", "b", "old"].map { member("r:mix/c:1", $0, $0, "codex", 50) }),
])])
check(hiddenText(repeated, ["a", "b"]) == "3 accounts, including 2 hidden", "the total counts a source listed under two models once, got \(hiddenText(repeated, ["a", "b"]) ?? "nil")")

let sharing = listed(["a", "b"], older: ["old"], shares: ["share:one"], count: 5)
for short in [false, true] {
  check(hiddenText(sharing, ["a", "b"], short: short) == "2 hidden", "a share of unknown size leaves only the known hidden count, got \(hiddenText(sharing, ["a", "b"], short: short) ?? "nil")")
  check(hiddenText(sharing, ["share:one"], short: short) == "Hidden accounts", "a hidden share is mentioned without a number, got \(hiddenText(sharing, ["share:one"], short: short) ?? "nil")")
  check(hiddenText(sharing, ["a", "share:one"], short: short) == "Hidden accounts", "a hidden share next to a hidden account gives no number, got \(hiddenText(sharing, ["a", "share:one"], short: short) ?? "nil")")
}
check(hiddenText(sharing, []) == nil, "a share by itself is not a hidden account")
for language in ["zh-Hans", "zh-Hant", "ja", "ko", "de", "es", "fr", "pt-BR", "pt-PT", "en", "id"] {
  let format = WidgetFormat(snapshot: state(flat: [], overview: [], locale: language).snapshot, now: start)
  let strings = NSDictionary(contentsOfFile: "\(CommandLine.arguments[1])/\(language).lproj/Localizable.strings") as? [String: String]
  check(strings?["Hidden accounts"] == format.s("hiddenSome"), "\(language): the text without a number matches the widget settings, got \(format.s("hiddenSome"))")
}

if failures > 0 { print("FAILED: \(failures)"); exit(1) }
print("PASS: usage widget pages, per-widget expansion state, legacy hidden account summary, paging announcements in 11 languages, hidden account counts, older readings, balances and shares")
`;

const directory = mkdtempSync(join(tmpdir(), 'cindy-usage-widget-pages-'));
try {
  const main = join(directory, 'main.swift');
  writeFileSync(main, driver);
  execFileSync('xcrun', ['swiftc', '-swift-version', '5', '-module-cache-path', join(directory, 'module-cache'), model, main, '-o', join(directory, 'test')], { stdio: 'inherit' });
  execFileSync(join(directory, 'test'), [dirname(model)], { stdio: 'inherit' });
} finally {
  rmSync(directory, { recursive: true, force: true });
}
