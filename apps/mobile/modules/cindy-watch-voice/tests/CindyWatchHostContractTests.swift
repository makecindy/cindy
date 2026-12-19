import XCTest
@testable import CindyWatchVoiceCore

final class CindyWatchHostContractTests: XCTestCase {
  func testTimeoutStillAcceptsOnlyTheExpectedPhoneReceipt() throws {
    var dispatch = CindyWatchDispatch()
    let sent = dispatch.start(deviceId: "mac", text: "Draft", viaPhone: true)
    let round = try XCTUnwrap(dispatch.round)
    XCTAssertTrue(dispatch.timeout(round))
    XCTAssertFalse(dispatch.timeout(round))
    XCTAssertEqual(dispatch.statusQuery, [
      "type": "check_dispatch", "deviceId": "mac", "clientRequestId": sent.sessionId,
    ])
    XCTAssertFalse(dispatch.receive(requestId: "other", deviceId: "mac", accepted: true))
    XCTAssertFalse(dispatch.receive(requestId: sent.sessionId, deviceId: "other", accepted: true))
    XCTAssertTrue(dispatch.receive(requestId: sent.sessionId, deviceId: "mac", accepted: true))
    XCTAssertFalse(dispatch.receive(requestId: sent.sessionId, deviceId: "mac", accepted: false))
    XCTAssertNil(dispatch.statusQuery)
    XCTAssertNotEqual(dispatch.start(deviceId: "mac", text: "Draft", viaPhone: true), sent)
  }

  func testPhoneAndDirectRetriesShareIdentityButNotTimeouts() throws {
    var dispatch = CindyWatchDispatch()
    let first = dispatch.start(deviceId: "mac", text: "Draft", viaPhone: true)
    let oldRound = try XCTUnwrap(dispatch.round)
    XCTAssertTrue(dispatch.receive(requestId: first.sessionId, deviceId: "mac", accepted: false))
    XCTAssertEqual(dispatch.start(deviceId: "mac", text: "Draft", viaPhone: true), first)
    XCTAssertFalse(dispatch.timeout(oldRound))
    XCTAssertTrue(dispatch.timeout(try XCTUnwrap(dispatch.round)))
    XCTAssertEqual(dispatch.start(deviceId: "mac", text: "Draft", viaPhone: false), first)
    XCTAssertNil(dispatch.statusQuery)
    XCTAssertFalse(dispatch.receive(requestId: first.sessionId, deviceId: "mac", accepted: true))
    dispatch.finish(accepted: false)
    XCTAssertEqual(dispatch.start(deviceId: "mac", text: "Draft", viaPhone: true), first)
    XCTAssertNotEqual(dispatch.start(deviceId: "mac", text: "Edited", viaPhone: true), first)
    let other = dispatch.start(deviceId: "other", text: "Edited", viaPhone: true)
    XCTAssertFalse(dispatch.receive(requestId: first.sessionId, deviceId: "mac", accepted: true))
    dispatch = CindyWatchDispatch()
    XCTAssertNil(dispatch.statusQuery)
    XCTAssertNotEqual(dispatch.start(deviceId: "other", text: "Edited", viaPhone: true), other)
  }

  func testLateSuccessCanSettleAnEarlierFailureUntilTheDraftIsReplaced() {
    var dispatch = CindyWatchDispatch()
    let sent = dispatch.start(deviceId: "mac", text: "Draft", viaPhone: true)
    XCTAssertTrue(dispatch.receive(requestId: sent.sessionId, deviceId: "mac", accepted: false))
    XCTAssertTrue(dispatch.receive(requestId: sent.sessionId, deviceId: "mac", accepted: true))
    XCTAssertFalse(dispatch.receive(requestId: sent.sessionId, deviceId: "mac", accepted: false))
    XCTAssertNil(dispatch.attempt)
  }

  func testUnsentRetryPreservesAnUnconfirmedDispatchAndItsLateReceipt() throws {
    var dispatch = CindyWatchDispatch()
    let first = dispatch.start(deviceId: "mac", text: "Draft", viaPhone: true)
    XCTAssertTrue(dispatch.timeout(try XCTUnwrap(dispatch.round)))
    let previous = dispatch
    for viaPhone in [true, false] {
      XCTAssertEqual(dispatch.start(deviceId: "mac", text: "Draft", viaPhone: viaPhone), first)
      dispatch.restoreAfterUnsentRetry(previous)
      XCTAssertEqual(dispatch.statusQuery?["clientRequestId"], first.sessionId)
      XCTAssertNil(dispatch.round)
    }
    XCTAssertTrue(dispatch.receive(requestId: first.sessionId, deviceId: "mac", accepted: false, unconfirmed: true))
    XCTAssertNotNil(dispatch.statusQuery)
    XCTAssertTrue(dispatch.receive(requestId: first.sessionId, deviceId: "mac", accepted: true))
    XCTAssertNil(dispatch.attempt)
  }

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
}
