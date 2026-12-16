import XCTest
@testable import CindyWatchVoiceCore

final class CindyWatchHostContractTests: XCTestCase {
  func testListArgumentsFollowHostOrder() {
    XCTAssertEqual(CindyWatchHostContract.sessionListArgs.first as? Int, 20)
    XCTAssertEqual(CindyWatchHostContract.sessionListArgs.last as? String, "active")
  }

  func testQueuedMessageCarriesEverythingTheHostRequires() throws {
    let session: [String: Any] = [
      "agentKind": "cc", "model": "m1", "effort": "high", "permissionMode": "auto",
      "workingDir": "/work", "fastMode": "ultrafast", "sdkSessionId": "sdk-1", "providerId": "p1",
    ]
    let message = try XCTUnwrap(CindyWatchHostContract.queuedMessage(
      text: " 继续 ", clientId: "c1", session: session, now: Date(timeIntervalSince1970: 0), language: "zh-CN"
    ))
    XCTAssertEqual(message["text"] as? String, "继续")
    XCTAssertEqual(message["persistedContent"] as? String, "{\"files\":[],\"images\":[],\"text\":\"继续\"}")
    let chat = try XCTUnwrap(message["chatMessage"] as? [String: Any])
    XCTAssertEqual(chat["role"] as? String, "user")
    XCTAssertEqual(chat["createdAt"] as? String, "1970-01-01T00:00:00.000Z")
    let options = try XCTUnwrap(message["createOpts"] as? [String: Any])
    XCTAssertEqual(options["agentKind"] as? String, "claude-code")
    XCTAssertEqual(options["resumeSessionId"] as? String, "sdk-1")
    XCTAssertEqual(options["fastMode"] as? String, "ultrafast")
    XCTAssertTrue(JSONSerialization.isValidJSONObject(message))
  }

  func testQueuedMessageRefusesUnsupportedEngine() {
    XCTAssertNil(CindyWatchHostContract.queuedMessage(
      text: "继续", clientId: "c1", session: ["agentKind": "acp", "model": "m1"], now: Date(), language: "zh-CN"
    ))
  }

  func testCreateOptionsNeedAMatchingModelRoute() {
    let route: [String: Any] = ["model": "m1", "providerId": "p1", "selectedAgentKind": "codex", "fastMode": false]
    let options = CindyWatchHostContract.createOptions(sessionId: "s1", defaults: route, agentKind: "codex", title: nil)
    XCTAssertEqual(options?["providerId"] as? String, "p1")
    XCTAssertEqual(options?["fastMode"] as? Bool, false)
    XCTAssertNil(options?["title"])
    XCTAssertNil(CindyWatchHostContract.createOptions(sessionId: "s1", defaults: route, agentKind: "pi", title: nil))
    XCTAssertNil(CindyWatchHostContract.createOptions(sessionId: "s1", defaults: [:], agentKind: "codex", title: nil))
  }

  func testStatusComesFromLiveActivity() {
    let active = CindyWatchHostContract.activeSnapshots([
      ["sessionId": "a", "activityPhase": "running"],
      ["sessionId": "b", "isTurnRunning": true],
      ["sessionId": "c", "activityPhase": "error", "isTurnRunning": false],
    ])
    XCTAssertEqual(CindyWatchHostContract.status(active: active["a"], pendingCount: 0), "running")
    XCTAssertEqual(CindyWatchHostContract.status(active: active["a"], pendingCount: 1), "waiting_approval")
    XCTAssertEqual(CindyWatchHostContract.status(active: active["b"], pendingCount: 0), "running")
    XCTAssertEqual(CindyWatchHostContract.status(active: active["c"], pendingCount: 0), "error")
    XCTAssertEqual(CindyWatchHostContract.status(active: nil, pendingCount: 0), "idle")
  }

  func testUpdatedTimeUsesTheRowInsteadOfNow() {
    XCTAssertEqual(CindyWatchHostContract.updatedAtMs(["updatedAt": "1970-01-01T00:00:01.500Z"]), 1_500)
    XCTAssertEqual(CindyWatchHostContract.updatedAtMs(["updatedAt": "1970-01-01T00:00:02Z"]), 2_000)
    XCTAssertEqual(CindyWatchHostContract.updatedAtMs([:]), 0)
  }

  func testMessageTextValidatesUTF16LengthAndRejectsOversizedQueuedMessages() {
    let exactMax = String(repeating: "a", count: CindyWatchMessageText.maxUTF16Length)
    XCTAssertEqual(CindyWatchMessageText.validated(" \(exactMax) "), exactMax)
    XCTAssertNil(CindyWatchMessageText.validated("   \n\t "))
    XCTAssertNil(CindyWatchMessageText.validated(String(repeating: "a", count: CindyWatchMessageText.maxUTF16Length + 1)))
    XCTAssertNil(CindyWatchMessageText.validated(String(repeating: "😀", count: 1_001)))
    XCTAssertEqual(CindyWatchMessageText.validated(String(repeating: "😀", count: 1_000))?.utf16.count, 2_000)
    XCTAssertNil(CindyWatchHostContract.queuedMessage(
      text: String(repeating: "😀", count: 1_001),
      clientId: "c1",
      session: ["agentKind": "cc", "model": "m1"],
      now: Date(),
      language: "en"
    ))
  }
}
