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
