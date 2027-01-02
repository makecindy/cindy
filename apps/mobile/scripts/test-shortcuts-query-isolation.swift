import Foundation

@main
enum ShortcutsQueryIsolationTest {
  static func writeAccountACache(in root: URL) throws {
    let catalog: [String: Any] = [
      "version": 1,
      "accountId": "account-A",
      "updatedAtMs": 1_700_000_000_000.0,
      "defaultDeviceId": "mac-A",
      "computers": [
        ["id": "mac-A", "name": "Mac A", "online": true],
      ],
      "companions": [],
      "taskStatus": [
        "waitingCount": 3,
        "unreadCount": 2,
        "runningCount": 1,
        "updatedAtMs": 1_700_000_000_000.0,
        "topTaskTitle": "Account A Secret Task",
        "topTaskDeviceName": "Mac A",
        "topTaskLink": "cindy://sessions/s-a?deviceId=mac-A",
      ],
    ]
    let catalogData = try JSONSerialization.data(withJSONObject: catalog)
    try catalogData.write(to: root.appendingPathComponent(CindyShortcutsStore.catalogFileName), options: .atomic)

    let usage: [String: Any] = [
      "version": 2,
      "accountId": "account-A",
      "autoDeviceId": "mac-A",
      "computers": [
        ["id": "mac-A", "name": "Mac A"],
      ],
      "states": [
        "mac-A": [
          "kind": "snapshot",
          "receivedAtMs": 1_700_000_000_000.0,
          "deviceName": "Mac A",
          "snapshot": [
            "sources": [
              [
                "kind": "subscription",
                "name": "Claude",
                "value": "77",
                "unit": "%",
                "fill": 0.77,
                "reserve": false,
              ],
            ],
          ],
        ],
      ],
    ]
    let usageData = try JSONSerialization.data(withJSONObject: usage)
    try usageData.write(to: root.appendingPathComponent(CindyShortcutsStore.usageSnapshotFileName), options: .atomic)
  }

  static func expectQueryError(
    _ expected: CindyShortcutQueryError,
    label: String,
    _ body: () async throws -> Void
  ) async {
    do {
      try await body()
      fatalError("Expected \(expected) for \(label), but succeeded")
    } catch let error as CindyShortcutQueryError {
      precondition(error == expected, "Expected \(expected) for \(label), got \(error)")
    } catch {
      fatalError("Expected CindyShortcutQueryError.\(expected) for \(label), got \(error)")
    }
  }

  static func main() async throws {
    let root = FileManager.default.temporaryDirectory
      .appendingPathComponent("cindy-shortcuts-query-isolation-" + UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }

    try writeAccountACache(in: root)

    await expectQueryError(.notSignedIn, label: "task status not_signed_in with A cache") {
      _ = try await CindyShortcutsQueryResolver.resolveTaskStatus(
        refreshLive: true,
        containerURL: root
      ) { _, _, _ in
        ["ok": false, "errorCode": "not_signed_in"]
      }
    }

    await expectQueryError(.notSignedIn, label: "quota not_signed_in with A cache") {
      _ = try await CindyShortcutsQueryResolver.resolveSubscriptionQuota(
        requestedDeviceId: nil,
        refreshLive: true,
        containerURL: root
      ) { _, _, _ in
        ["ok": false, "errorCode": "not_signed_in"]
      }
    }

    await expectQueryError(.timedOut, label: "task status timed_out response with A cache") {
      _ = try await CindyShortcutsQueryResolver.resolveTaskStatus(
        refreshLive: true,
        containerURL: root
      ) { _, _, _ in
        ["ok": false, "errorCode": "timed_out"]
      }
    }

    await expectQueryError(.timedOut, label: "quota timed_out response with A cache") {
      _ = try await CindyShortcutsQueryResolver.resolveSubscriptionQuota(
        requestedDeviceId: nil,
        refreshLive: true,
        containerURL: root
      ) { _, _, _ in
        ["ok": false, "errorCode": "timed_out"]
      }
    }

    for (label, thrown, expected) in [
      ("bridge timedOut", CindyShortcutBridgeError.timedOut as Error, CindyShortcutQueryError.timedOut),
      ("bridge cancelled", CindyShortcutBridgeError.cancelled as Error, CindyShortcutQueryError.timedOut),
      ("bridge deviceLocked", CindyShortcutBridgeError.deviceLocked as Error, CindyShortcutQueryError.deviceLocked),
      ("task CancellationError", CancellationError() as Error, CindyShortcutQueryError.timedOut),
    ] {
      await expectQueryError(expected, label: "task status \(label)") {
        _ = try await CindyShortcutsQueryResolver.resolveTaskStatus(
          refreshLive: true,
          containerURL: root
        ) { _, _, _ in
          throw thrown
        }
      }
      await expectQueryError(expected, label: "quota \(label)") {
        _ = try await CindyShortcutsQueryResolver.resolveSubscriptionQuota(
          requestedDeviceId: nil,
          refreshLive: true,
          containerURL: root
        ) { _, _, _ in
          throw thrown
        }
      }
    }

    await expectQueryError(.failed(""), label: "task status failed without accountId") {
      _ = try await CindyShortcutsQueryResolver.resolveTaskStatus(
        refreshLive: true,
        containerURL: root
      ) { _, _, _ in
        ["ok": false, "errorCode": "failed"]
      }
    }

    await expectQueryError(.failed(""), label: "quota failed without accountId") {
      _ = try await CindyShortcutsQueryResolver.resolveSubscriptionQuota(
        requestedDeviceId: nil,
        refreshLive: true,
        containerURL: root
      ) { _, _, _ in
        ["ok": false, "errorCode": "failed"]
      }
    }

    let mismatchedTask = try await CindyShortcutsQueryResolver.resolveTaskStatus(
      refreshLive: true,
      containerURL: root
    ) { _, _, _ in
      ["ok": false, "errorCode": "failed", "accountId": "account-B"]
    }
    precondition(mismatchedTask == nil, "Account B fallback must not return Account A cached task status")

    let mismatchedQuota = try await CindyShortcutsQueryResolver.resolveSubscriptionQuota(
      requestedDeviceId: nil,
      refreshLive: true,
      containerURL: root
    ) { _, _, _ in
      ["ok": false, "errorCode": "failed", "accountId": "account-B"]
    }
    precondition(mismatchedQuota == nil, "Account B fallback must not return Account A cached quota")

    let matchedTask = try await CindyShortcutsQueryResolver.resolveTaskStatus(
      refreshLive: true,
      containerURL: root
    ) { _, _, _ in
      ["ok": false, "errorCode": "failed", "accountId": "account-A"]
    }
    precondition(matchedTask?.waitingCount == 3 && matchedTask?.topTaskTitle == "Account A Secret Task")

    let matchedQuota = try await CindyShortcutsQueryResolver.resolveSubscriptionQuota(
      requestedDeviceId: nil,
      refreshLive: true,
      containerURL: root
    ) { _, _, _ in
      ["ok": false, "errorCode": "failed", "accountId": "account-A"]
    }
    precondition(matchedQuota?.computerName == "Mac A" && matchedQuota?.lowestRemainingPercent == 77)

    let cachedQuotaSameAccount = try await CindyShortcutsQueryResolver.resolveSubscriptionQuota(
      requestedDeviceId: nil,
      refreshLive: false,
      containerURL: root
    ) { _, _, _ in
      fatalError("refreshLive=false must not call bridge")
    }
    precondition(cachedQuotaSameAccount?.lowestRemainingPercent == 77)

    let catalogB: [String: Any] = [
      "version": 1,
      "accountId": "account-B",
      "updatedAtMs": 1_700_000_001_000.0,
      "computers": [],
      "companions": [],
    ]
    try JSONSerialization.data(withJSONObject: catalogB)
      .write(to: root.appendingPathComponent(CindyShortcutsStore.catalogFileName), options: .atomic)
    let staleQuotaAfterSwitch = try await CindyShortcutsQueryResolver.resolveSubscriptionQuota(
      requestedDeviceId: nil,
      refreshLive: false,
      containerURL: root
    ) { _, _, _ in
      fatalError("refreshLive=false must not call bridge")
    }
    precondition(staleQuotaAfterSwitch == nil, "refreshLive=false must not return Account A usage snapshot once catalog moved to Account B")

    let lateAccountAFailureOnB = try await CindyShortcutsQueryResolver.resolveSubscriptionQuota(
      requestedDeviceId: nil,
      refreshLive: true,
      containerURL: root
    ) { _, _, _ in
      ["ok": false, "errorCode": "failed", "accountId": "account-A"]
    }
    precondition(lateAccountAFailureOnB == nil, "Late Account A live failure must not return Account A usage snapshot once catalog moved to Account B")

    try FileManager.default.removeItem(at: root.appendingPathComponent(CindyShortcutsStore.catalogFileName))
    let quotaWithoutCatalog = try await CindyShortcutsQueryResolver.resolveSubscriptionQuota(
      requestedDeviceId: nil,
      refreshLive: false,
      containerURL: root
    ) { _, _, _ in
      fatalError("refreshLive=false must not call bridge")
    }
    precondition(quotaWithoutCatalog == nil, "refreshLive=false must refuse usage snapshot when catalog has been cleared")

    let lateFailureWithoutCatalog = try await CindyShortcutsQueryResolver.resolveSubscriptionQuota(
      requestedDeviceId: nil,
      refreshLive: true,
      containerURL: root
    ) { _, _, _ in
      ["ok": false, "errorCode": "failed", "accountId": "account-A"]
    }
    precondition(lateFailureWithoutCatalog == nil, "Late live failure must refuse usage snapshot when catalog has been cleared")

    let catalogWithoutAccount: [String: Any] = [
      "version": 1,
      "updatedAtMs": 1_700_000_002_000.0,
      "computers": [],
      "companions": [],
      "taskStatus": [
        "waitingCount": 1,
        "unreadCount": 0,
        "runningCount": 0,
        "updatedAtMs": 1_700_000_002_000.0,
      ],
    ]
    try JSONSerialization.data(withJSONObject: catalogWithoutAccount)
      .write(to: root.appendingPathComponent(CindyShortcutsStore.catalogFileName), options: .atomic)
    let quotaWithoutCatalogAccount = try await CindyShortcutsQueryResolver.resolveSubscriptionQuota(
      requestedDeviceId: nil,
      refreshLive: false,
      containerURL: root
    ) { _, _, _ in
      fatalError("refreshLive=false must not call bridge")
    }
    precondition(quotaWithoutCatalogAccount == nil, "refreshLive=false must refuse usage snapshot when catalog lacks accountId")

    let taskWithoutCatalogAccount = try await CindyShortcutsQueryResolver.resolveTaskStatus(
      refreshLive: false,
      containerURL: root
    ) { _, _, _ in
      fatalError("refreshLive=false must not call bridge")
    }
    precondition(taskWithoutCatalogAccount == nil, "refreshLive=false must refuse cached task status when catalog lacks accountId")

    print("PASS: shortcuts native query isolation verified (not_signed_in, timed_out, native cancel/timeout, account-scoped fallback, cleared/mismatched catalog)")
  }
}
