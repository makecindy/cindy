import XCTest
@testable import CindyWatchVoiceCore

final class CindyWatchStandaloneTests: XCTestCase {
  private let now: Int64 = 1_700_000_000_000

  private var bundle: [String: Any] {
    [
      "version": 1, "accountId": "a", "realm": "global", "authScheme": "Bearer",
      "relayWsUrl": "wss://relay.example.invalid/api/device-link/ws",
      "accessToken": "invalid-test-value", "issuedAtMs": now, "expiresAtMs": now + 90_000,
      "knownHosts": [["deviceId": "d", "name": "Mac", "online": true]],
    ]
  }

  func testCredentialMustHaveASecureEndpointAndFiniteClock() throws {
    let credential = try XCTUnwrap(CindyWatchStandaloneCredential.fromDictionary(bundle))
    XCTAssertTrue(credential.permits("d"))
    XCTAssertFalse(credential.permits("another"))
    XCTAssertTrue(credential.isValid(nowMs: now + 59_999))
    XCTAssertFalse(credential.isValid(nowMs: now + 60_000))
    XCTAssertFalse(credential.isValid(nowMs: .min))
    for endpoint in [
      "ws://relay.example.invalid/api/device-link/ws",
      "wss://a@relay.example.invalid/api/device-link/ws",
      "wss://relay.example.invalid/api/device-link/ws?foo=bar",
      "wss:///api/device-link/ws", "wss://relay.example.invalid/other",
    ] {
      var raw = bundle
      raw["relayWsUrl"] = endpoint
      XCTAssertNil(CindyWatchStandaloneCredential.fromDictionary(raw))
    }
    for time in [Double.greatestFiniteMagnitude, .infinity, .nan, -1, 1.5] {
      var raw = bundle
      raw["expiresAtMs"] = time
      XCTAssertNil(CindyWatchStandaloneCredential.fromDictionary(raw))
    }
    var raw = bundle
    raw["version"] = true
    XCTAssertNil(CindyWatchStandaloneCredential.fromDictionary(raw))
    raw = bundle
    raw["accessToken"] = "invalid\r\nheader"
    XCTAssertNil(CindyWatchStandaloneCredential.fromDictionary(raw))
  }

  func testLockedOrRevokedStorageCannotBeBypassedWithCachedCredential() throws {
    let store = LockedStore()
    let auth = CindyWatchStandaloneAuthManager(storage: store)
    let first = try XCTUnwrap(CindyWatchStandaloneCredential.fromDictionary(bundle))
    XCTAssertTrue(auth.store(first))
    var raw = bundle
    raw["issuedAtMs"] = now + 500
    let newer = try XCTUnwrap(CindyWatchStandaloneCredential.fromDictionary(raw))
    XCTAssertTrue(auth.store(newer))
    XCTAssertFalse(auth.store(first))
    XCTAssertFalse(auth.revoke(matchingAccountId: "elsewhere"))
    store.locked = true
    XCTAssertNil(auth.validCredential(nowMs: now))
    XCTAssertFalse(auth.status(nowMs: now).valid)
    store.locked = false
    XCTAssertEqual(auth.validCredential(nowMs: now)?.issuedAtMs, now + 500)
    store.locked = true
    XCTAssertFalse(auth.revoke())
    store.locked = false
    XCTAssertNil(auth.currentCredential())
  }

  func testHelloMatchesTheAccountAndProtocolAndRejectsScopedFrames() throws {
    let hello = try XCTUnwrap(CindyWatchDeviceLinkWire.decodeEnvelope(
      #"{"kind":"hello-ack","v":1,"payload":{"userId":"a","deviceId":"watch","serverProtocolVersion":1}}"#
    ))
    XCTAssertTrue(CindyWatchDeviceLinkWire.acceptsHello(hello, accountId: "a"))
    XCTAssertFalse(CindyWatchDeviceLinkWire.acceptsHello(hello, accountId: "b"))
    var bad = hello
    bad["payload"] = ["userId": "a", "deviceId": "watch", "serverProtocolVersion": 2]
    XCTAssertFalse(CindyWatchDeviceLinkWire.acceptsHello(bad, accountId: "a"))
    XCTAssertNil(CindyWatchDeviceLinkWire.decodeEnvelope(#"{"kind":"push","v":true}"#))
    XCTAssertNil(CindyWatchDeviceLinkWire.flag(1))
    XCTAssertEqual(CindyWatchDeviceLinkWire.flag(false), false)
    XCTAssertNil(CindyWatchDeviceLinkWire.decodeEnvelope(#"{"kind":"push","v":1,"providerShare":{}}"#))
    XCTAssertNil(CindyWatchDeviceLinkWire.decodeEnvelope(#"{"kind":"push","v":1,"sharedTask":{}}"#))
  }

  func testActivityRequiresCompleteCountsAndMatchingOwner() throws {
    var raw: [String: Any] = [
      "schemaVersion": 1, "accountId": "a", "version": "17", "complete": true,
      "waitingCount": 2, "unreadCount": 3, "runningCount": 4, "badgeCount": 5,
    ]
    func decode(_ account: String) throws -> CindyWatchTaskActivityCounts? {
      CindyWatchTaskActivityCounts.parse(try JSONSerialization.data(withJSONObject: raw), accountId: account)
    }
    XCTAssertEqual(try decode("a")?.runningCount, 4)
    XCTAssertNil(try decode("b"))
    raw["complete"] = false
    XCTAssertNil(try decode("a"))
    raw["complete"] = true
    raw["badgeCount"] = 4
    XCTAssertNil(try decode("a"))
  }

  func testActiveSnapshotV2AndLegacyRowsAreEquivalent() {
    let rows: [[String: Any]] = [
      ["sessionId": "a", "activityPhase": "needs-interaction", "isTurnRunning": true],
      ["sessionId": "b", "activityPhase": "completed", "isTurnRunning": true],
      ["sessionId": "c", "activityPhase": "error", "activityAttention": false],
    ]
    let current: [String: Any] = ["format": "active-sessions-v2", "sessions": rows]
    for body in [current, rows] as [Any] {
      let active = CindyWatchHostContract.activeSnapshots(body)
      XCTAssertEqual(CindyWatchHostContract.status(active: active["a"], pendingCount: 0), "waiting_approval")
      XCTAssertEqual(CindyWatchHostContract.status(active: active["b"], pendingCount: 0), "idle")
      XCTAssertEqual(CindyWatchHostContract.status(active: active["c"], pendingCount: 0), "idle")
    }
    XCTAssertNil(CindyWatchHostContract.activeRows(["format": "other", "sessions": rows]))
    XCTAssertNil(CindyWatchHostContract.activeRows(nil))
    XCTAssertEqual(CindyWatchHostContract.messageText(["message": "  Done.  "]), "Done.")
    XCTAssertNil(CindyWatchHostContract.messageText(["type": "image"]))
  }

  func testExplicitRetryReusesOnlyTheSameDeliveryAndModelRoute() throws {
    let first = CindyWatchSendAttempt.prepare(deviceId: "d", sessionId: nil, text: "draft", retry: nil)
    let retry = CindyWatchSendAttempt.prepare(deviceId: "d", sessionId: nil, text: "draft", retry: first)
    XCTAssertEqual(first, retry)
    XCTAssertNotEqual(first, CindyWatchSendAttempt.prepare(deviceId: "e", sessionId: nil, text: "draft", retry: first))
    XCTAssertNotEqual(first, CindyWatchSendAttempt.prepare(deviceId: "d", sessionId: nil, text: "changed", retry: first))
    let reply = CindyWatchSendAttempt.prepare(deviceId: "d", sessionId: "s", text: "reply", retry: nil)
    XCTAssertEqual(reply, CindyWatchSendAttempt.prepare(deviceId: "d", sessionId: "s", text: "reply", retry: reply))
    XCTAssertNotEqual(reply, CindyWatchSendAttempt.prepare(deviceId: "d", sessionId: "s2", text: "reply", retry: reply))
    let options = try XCTUnwrap(CindyWatchHostContract.createOptions(
      sessionId: first.sessionId, defaults: ["model": "m", "fastMode": true, "fastModeTier": "ultrafast"],
      agentKind: "codex", title: nil
    ))
    let message = try XCTUnwrap(CindyWatchHostContract.queuedMessage(
      text: retry.text, clientId: retry.clientId, session: options, now: Date(), language: "en"
    ))
    XCTAssertEqual(message["clientId"] as? String, first.clientId)
    XCTAssertEqual(message["durableDelivery"] as? Bool, true)
    XCTAssertEqual((message["createOpts"] as? [String: Any])?["fastMode"] as? String, "ultrafast")
    XCTAssertNil(CindyWatchHostContract.queuedMessage(
      text: "hello", clientId: "c", session: ["agentKind": "pi", "model": " "], now: Date(), language: "en"
    ))
  }

  func testDispatchRetainsExplicitTargetThenPrioritizesCompanionAndRecentOnlineWork() {
    func target(_ preferred: String, _ companion: String?, _ primary: String?, recent: Bool = true) -> String? {
      CindyWatchHostContract.dispatchTarget(
        hosts: [("first", true), ("recent", true), ("offline", false), ("home", true)],
        preferred: preferred, companion: companion, primary: primary,
        recent: recent ? [("first", 10), ("offline", 30), ("recent", 20)] : []
      )
    }
    XCTAssertEqual(target("offline", "home", "first"), "offline")
    XCTAssertEqual(target("gone", "home", "first"), "home")
    XCTAssertEqual(target("", nil, "home"), "home")
    XCTAssertEqual(target("", "offline", "gone"), "recent")
    XCTAssertEqual(target("", nil, nil, recent: false), "first")
    XCTAssertNil(CindyWatchHostContract.dispatchTarget(hosts: [], preferred: "", companion: nil, primary: nil, recent: []))
  }

  func testAcknowledgementsAreBoundToTheExpectedTaskAndAction() {
    let success: [String: Any] = ["ok": true, "result": ["sessionId": "s", "status": "accepted"]]
    XCTAssertTrue(CindyWatchHostContract.created(success, sessionId: "s"))
    XCTAssertFalse(CindyWatchHostContract.created(success, sessionId: "other"))
    XCTAssertFalse(CindyWatchHostContract.created(["ok": true, "result": ["sessionId": "s", "status": "archived"]], sessionId: "s"))
    XCTAssertFalse(CindyWatchHostContract.accepted(nil))
    XCTAssertFalse(CindyWatchHostContract.accepted(["ok": true, "result": ["accepted": false]]))
    XCTAssertFalse(CindyWatchHostContract.accepted(["ok": false]))
    let probe: [String: Any] = [
      "selfSubnets": ["192.0.2.0/24"],
      "wakeableTargets": [["deviceId": "d", "subnetCidrs": ["192.0.2.0/24"]], ["deviceId": "x"]],
    ]
    XCTAssertEqual(CindyWatchHostContract.wakeTargets(probe), ["d"])
    let wake: [String: Any] = ["targetDeviceId": "d", "proxyDeviceId": "p", "packetsSent": 1]
    XCTAssertTrue(CindyWatchHostContract.wakeSent(wake, target: "d", proxy: "p"))
    XCTAssertFalse(CindyWatchHostContract.wakeSent(wake, target: "d", proxy: "x"))
    XCTAssertFalse(CindyWatchHostContract.wakeSent(wake, target: "x", proxy: "p"))
  }

  func testSendAttemptPreservesRequestIdentityAcrossUnchangedRetries() {
    let first = CindyWatchSendAttempt.prepare(
      deviceId: "pc-1", sessionId: nil, text: "Run checks", title: "CI", retry: nil
    )
    XCTAssertTrue(first.requestId.hasPrefix("watch-"))
    XCTAssertEqual(first.requestId, first.sessionId)
    XCTAssertEqual(first.clientId, "watch-init-\(first.requestId)")
    XCTAssertLessThanOrEqual(first.clientId.utf16.count, 128)

    let retried = CindyWatchSendAttempt.prepare(
      deviceId: "pc-1", sessionId: nil, text: "Run checks", title: "CI", retry: first
    )
    XCTAssertEqual(retried, first)

    let changedText = CindyWatchSendAttempt.prepare(
      deviceId: "pc-1", sessionId: nil, text: "Run different checks", title: "CI", retry: first
    )
    XCTAssertNotEqual(changedText.requestId, first.requestId)
    XCTAssertNotEqual(changedText.sessionId, first.sessionId)

    let changedTitle = CindyWatchSendAttempt.prepare(
      deviceId: "pc-1", sessionId: nil, text: "Run checks", title: "Other", retry: first
    )
    XCTAssertNotEqual(changedTitle.requestId, first.requestId)

    let changedDevice = CindyWatchSendAttempt.prepare(
      deviceId: "pc-2", sessionId: nil, text: "Run checks", title: "CI", retry: first
    )
    XCTAssertNotEqual(changedDevice.requestId, first.requestId)
  }
}

private final class LockedStore: CindyWatchCredentialStorage {
  private let memory = CindyWatchMemoryCredentialStore()
  var locked = false
  func save(_ data: Data) -> Bool { !locked && memory.save(data) }
  func load() -> Data? { locked ? nil : memory.load() }
  func clear() -> Bool { !locked && memory.clear() }
}
