import XCTest
@testable import CindyWatchVoiceCore

final class CindyWatchTaskCoreTests: XCTestCase {
  private func task(
    _ id: String,
    status: String = "idle",
    at: Int64 = 0,
    pending: Int = 0,
    device: String = "mac"
  ) -> CindyWatchTaskRecord {
    CindyWatchTaskRecord(
      sessionId: id, deviceId: device, hostName: nil, title: id, conclusion: "",
      status: status, updatedAtMs: at, pendingCount: pending, unread: false
    )
  }

  func testGroupsPutWaitingFirstAndKeepSameTaskIdOnTwoComputersApart() {
    let groups = CindyWatchTaskList.groups([
      task("done", at: 9),
      task("run", status: "running", at: 5),
      task("ask", status: "running", at: 1, pending: 1),
      task("failed", status: "error", at: 2),
      task("run", status: "running", at: 6, device: "studio"),
    ])
    XCTAssertEqual(groups.map(\.bucket), [.needsYou, .running, .done])
    XCTAssertEqual(groups[0].tasks.map(\.sessionId), ["failed", "ask"])
    XCTAssertEqual(groups[1].tasks.map(\.id), ["studio/run", "mac/run"])
  }

  func testRecentKeepsWaitingTaskWhenMoreThanTwentyAreNewer() {
    let newer = (0..<25).map { task("done-\($0)", at: Int64(100 + $0)) }
    let recent = CindyWatchTaskList.recent(newer + [task("ask", at: 1, pending: 1)])
    XCTAssertEqual(recent.count, 20)
    XCTAssertEqual(recent.first?.sessionId, "ask")
  }

  func testConclusionMatchesVectorsSharedWithPhone() throws {
    struct Vector: Decodable { let raw: String; let short: String }
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("conclusion-vectors.json")
    for vector in try JSONDecoder().decode([Vector].self, from: Data(contentsOf: url)) {
      XCTAssertEqual(CindyWatchConclusion.condense(vector.raw), vector.short, vector.raw)
    }
  }

  func testConclusionNeverExceedsFiftyCharacters() {
    let long = String(repeating: "很长的结论", count: 30)
    XCTAssertEqual(CindyWatchConclusion.condense(long).count, 50)
    let emoji = String(repeating: "👨‍👩‍👧‍👦", count: 80)
    let clipped = CindyWatchConclusion.condense(emoji)
    XCTAssertEqual(clipped.count, 50)
    XCTAssertTrue(clipped.hasSuffix("👨‍👩‍👧‍👦…"))
  }

  func testApprovalNeedsPhoneUnlessFullyVisibleAndKnownLowRisk() {
    XCTAssertFalse(CindyWatchApprovalPolicy.requiresPhone(toolName: "Read", detail: "README.md", riskSummary: nil))
    XCTAssertTrue(CindyWatchApprovalPolicy.requiresPhone(toolName: "Read", detail: "README.md", riskSummary: "risk"))
    XCTAssertTrue(CindyWatchApprovalPolicy.requiresPhone(toolName: "Read", detail: "", riskSummary: nil))
    XCTAssertTrue(CindyWatchApprovalPolicy.requiresPhone(toolName: "Edit", detail: "/home/me/.ssh/config", riskSummary: nil))
    XCTAssertTrue(CindyWatchApprovalPolicy.requiresPhone(
      toolName: "Edit", detail: String(repeating: "a", count: 161), riskSummary: nil))
    for tool in ["Bash", "mcp__mail__send", "ghost_call", "browser", "Unknown"] {
      XCTAssertTrue(CindyWatchApprovalPolicy.requiresPhone(toolName: tool, detail: "x", riskSummary: nil), tool)
    }
  }

  private func approval(_ detail: String = "README.md", requiresPhone: Bool = false) -> CindyWatchApprovalCardModel {
    CindyWatchApprovalCardModel(
      requestId: "r", sessionId: "s 1", deviceId: "mac", sessionTitle: "Review", toolName: "Read",
      title: "Allow?", detail: detail, canAlwaysAllow: true, requiresPhone: requiresPhone
    )
  }

  private var read: [String: Any] {
    ["requestId": "r", "kind": "permission", "toolName": "Read", "input": ["file_path": "README.md"]]
  }

  private var question: [String: Any] {
    ["kind": "ask_user_question", "requestId": "q", "questions": [
      ["id": "color", "question": "Which color?", "options": [["label": "Red"], ["label": "Blue"]]]
    ]]
  }

  func testStandaloneApprovalsRecheckTheWholeRequestBeforeAllowingOnce() {
    let pending = [["request": read]]
    let answer = CindyWatchApprovalPolicy.decision(for: approval(), pending: pending, decision: .allowOnce)
    XCTAssertEqual(answer as? [String: String], ["kind": "permission", "behavior": "allow"])
    XCTAssertNil(CindyWatchApprovalPolicy.decision(for: approval(), pending: pending, decision: .alwaysAllow))
    XCTAssertNil(CindyWatchApprovalPolicy.decision(for: approval(), pending: pending + pending, decision: .allowOnce))
    XCTAssertNil(CindyWatchApprovalPolicy.decision(for: approval("Other"), pending: pending, decision: .allowOnce))
    XCTAssertNil(CindyWatchApprovalPolicy.decision(for: approval(requiresPhone: true), pending: pending, decision: .allowOnce))
    for changed in [
      ["kind": "ask_user_question"], ["requestId": "other"], ["toolName": "Write"], ["toolName": "unknown"],
      ["toolName": "ghost_call"], ["toolName": "mcp__bank__pay"], ["risk": "unknown"], ["expiresAtMs": 1],
      ["metadata": ["autoReviewReason": "Needs review"]], ["input": ["file_path": "README.md", "action": "delete"]],
      ["input": ["file_path": "a/.env"]], ["input": ["path": "C:\\secrets\\token"]],
    ] as [[String: Any]] {
      let live = read.merging(changed) { _, value in value }
      XCTAssertNil(CindyWatchApprovalPolicy.decision(for: approval(), pending: [["request": live]], decision: .allowOnce))
    }
    let command: [String: Any] = ["kind": "permission", "toolName": "Bash"]
    for unsafe in ["git status; git push", "git status --output=x", "npm test", "rm a", "ls\nls"] {
      XCTAssertNil(CindyWatchApprovalPolicy.reviewableDetail(command.merging(["input": ["command": unsafe]]) { _, v in v }))
    }
    XCTAssertEqual(CindyWatchApprovalPolicy.reviewableDetail(
      command.merging(["input": ["command": "git status", "cwd": "/repo"]]) { _, v in v }
    ), "git status\n# cwd: /repo")
  }

  func testQuestionRequiresAnExactLiveChoiceAndNoConsequentialContext() {
    let ask = CindyWatchQuestionChoice(question)
    XCTAssertEqual(ask?.labels, ["Red", "Blue"])
    func answer(_ request: [String: Any], _ option: String = "Blue") -> [String: Any]? {
      CindyWatchQuestionChoice.decision(requestId: "q", question: "Which color?", options: ["Red", "Blue"],
                                        option: option, pending: [["request": request]])
    }
    XCTAssertEqual(answer(question)?["answers"] as? [String: String], ["color": "Blue"])
    XCTAssertNil(answer(question, "Green"))
    for key in ["delivery", "riskSummary", "expiresAt"] {
      var unsafe = question
      unsafe[key] = "unknown"
      XCTAssertNil(answer(unsafe))
    }
    for prompt in ["Which email should I send?", "哪个需要付款？", "删除哪一个？", "Proceed?", "Which to ＤＥＬＥＴＥ?"] {
      XCTAssertFalse(CindyWatchInteraction.isOrdinaryChoice(question: prompt, labels: ["Blue"]))
    }
    for change in [
      ["question": "Which size?"], ["multiSelect": true], ["header": "Send mail"],
      ["options": [["label": "Blue"], ["label": "Red"]]],
      ["options": [["label": "Red"], ["label": "Blue", "description": "transfer funds"]]],
    ] as [[String: Any]] {
      var unsafe = question
      let item = (question["questions"] as! [[String: Any]])[0]
      unsafe["questions"] = [item.merging(change) { _, value in value }]
      XCTAssertNil(answer(unsafe))
    }
  }

  func testMirroredActionsMatchTheTaskAndVisibleOperationAndExpire() throws {
    let date = Date()
    let route = "/sessions/s%201?deviceId=mac"
    let action = ["requestId": "r", "kind": "permission"]
    func notice(_ link: String, body: String = "Allow?\nREADME.md") -> CindyWatchTaskNotice? {
      CindyWatchTaskNotice(category: "cindy.permission", body: body, userInfo: ["deepLink": link, "action": action],
                           delivered: date)
    }
    let card = try XCTUnwrap(notice(route))
    XCTAssertTrue(card.canApprove(approval(), now: date))
    XCTAssertFalse(card.canApprove(approval(requiresPhone: true)))
    XCTAssertFalse(card.canApprove(approval("other")))
    XCTAssertFalse(card.canApprove(approval(), now: date.addingTimeInterval(900)))
    XCTAssertFalse(card.canApprove(approval(), now: date.addingTimeInterval(-31)))
    XCTAssertFalse(try XCTUnwrap(notice(route, body: "Allow?\nother\nREADME.md")).canApprove(approval()))
    XCTAssertFalse(try XCTUnwrap(notice("/sessions/s%201?deviceId=pc")).canApprove(approval()))
    XCTAssertNil(notice(route + "&deviceId=pc"))
    XCTAssertNil(notice("https://example.com" + route))
    XCTAssertNil(CindyWatchTaskNotice(category: "cindy.question.card", body: "Which?",
                                     userInfo: ["deepLink": route, "action": action], delivered: date))
    let question = try XCTUnwrap(CindyWatchTaskNotice(
      category: "cindy.question.card", body: "Which?\n1. Red\n2. Blue", userInfo: [
        "deepLink": route, "action": ["requestId": "q", "kind": "question", "options": ["Red", "Blue"]]
      ], delivered: date
    ))
    XCTAssertTrue(question.canAnswer(question: "Which?", labels: ["Red", "Blue"]))
    XCTAssertFalse(question.canAnswer(question: "Which?", labels: ["Blue", "Red"]))
    XCTAssertFalse(question.canAnswer(question: "Which?", labels: ["Red", "Blue"], now: date.addingTimeInterval(901)))
  }

  func testCacheIsBoundToAccountAndCapped() throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let cache = CindyWatchTaskCache(directory: directory)
    XCTAssertTrue(cache.save((0..<30).map { task("t\($0)", at: Int64($0)) }, accountId: "a", nowMs: 1))
    XCTAssertEqual(cache.load(accountId: "a").count, 20)
    XCTAssertEqual(cache.load(accountId: "b"), [])
    XCTAssertEqual(cache.load(accountId: "a"), [], "switching account must remove the previous account's tasks")
  }

  func testSleepDoesNotDoubleCountOverlappingSources() {
    let start = Date(timeIntervalSince1970: 0)
    func span(_ from: Double, _ to: Double) -> DateInterval {
      DateInterval(start: start.addingTimeInterval(from * 3_600), end: start.addingTimeInterval(to * 3_600))
    }
    XCTAssertEqual(CindyWatchSleep.minutes([span(4, 7), span(0, 3), span(0, 3), span(1, 2)]), 360)
    XCTAssertEqual(CindyWatchSleep.minutes([]), 0)
  }
}
