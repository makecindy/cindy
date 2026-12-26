import Foundation

public enum CindyShortcutBridgeError: Error, Sendable {
  case deviceLocked
  case timedOut
  case cancelled
  case invalidResponse
}

public enum CindyShortcutQueryError: Error, Equatable, Sendable {
  case deviceLocked
  case notSignedIn
  case timedOut
  case failed(String)
}

public struct CindyShortcutResolvedTaskStatus: Equatable, Sendable {
  public let waitingCount: Int
  public let unreadCount: Int
  public let runningCount: Int
  public let topTaskTitle: String?
  public let topTaskDeviceName: String?
  public let topTaskLink: String?
  public let summary: String?
}

public struct CindyShortcutResolvedQuota: Sendable {
  public let computerName: String?
  public let summary: String?
  public let lowestRemainingPercent: Int?
  public let todayTokens: String?
  public let cachedReading: CindyShortcutQuotaReading?
}

public enum CindyShortcutsQueryResolver {
  public typealias BackgroundRequestPerformer = (
    _ kind: String,
    _ payload: [String: Any],
    _ timeoutSeconds: TimeInterval
  ) async throws -> [String: Any]

  public static func mapError(_ error: Error) -> CindyShortcutQueryError {
    if let queryError = error as? CindyShortcutQueryError {
      return queryError
    }
    if error is CancellationError {
      return .timedOut
    }
    if let bridgeError = error as? CindyShortcutBridgeError {
      switch bridgeError {
      case .deviceLocked: return .deviceLocked
      case .timedOut: return .timedOut
      case .cancelled: return .timedOut
      case .invalidResponse: return .failed("")
      }
    }
    return .failed(error.localizedDescription)
  }

  public static func validatedFallbackAccountId(from result: [String: Any]) throws -> String {
    let code = (result["errorCode"] as? String) ?? ""
    let message = (result["errorMessage"] as? String)?
      .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    switch code {
    case "device_locked":
      throw CindyShortcutQueryError.deviceLocked
    case "not_signed_in":
      throw CindyShortcutQueryError.notSignedIn
    case "timed_out":
      throw CindyShortcutQueryError.timedOut
    case "failed":
      let accountId = (result["accountId"] as? String)?
        .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      guard !accountId.isEmpty else {
        throw CindyShortcutQueryError.failed(message)
      }
      return accountId
    default:
      throw CindyShortcutQueryError.failed(message)
    }
  }

  public static func resolveTaskStatus(
    refreshLive: Bool,
    containerURL: URL? = CindyShortcutsStore.containerURL(),
    performRequest: BackgroundRequestPerformer
  ) async throws -> CindyShortcutResolvedTaskStatus? {
    var fallbackAccountId: String? = nil
    if refreshLive {
      let live: [String: Any]
      do {
        live = try await performRequest("get_task_status", ["refreshLive": true], 12)
      } catch {
        throw mapError(error)
      }
      if (live["ok"] as? Bool) == true {
        return CindyShortcutResolvedTaskStatus(
          waitingCount: (live["waitingCount"] as? Int) ?? 0,
          unreadCount: (live["unreadCount"] as? Int) ?? 0,
          runningCount: (live["runningCount"] as? Int) ?? 0,
          topTaskTitle: live["topTaskTitle"] as? String,
          topTaskDeviceName: live["topTaskDeviceName"] as? String,
          topTaskLink: live["topTaskLink"] as? String,
          summary: live["summary"] as? String
        )
      }
      fallbackAccountId = try validatedFallbackAccountId(from: live)
    }

    guard let cached = CindyShortcutsStore.loadCachedTaskStatus(
      expectedAccountId: fallbackAccountId,
      in: containerURL
    ) else {
      return nil
    }
    return CindyShortcutResolvedTaskStatus(
      waitingCount: cached.waitingCount,
      unreadCount: cached.unreadCount,
      runningCount: cached.runningCount,
      topTaskTitle: cached.topTaskTitle,
      topTaskDeviceName: cached.topTaskDeviceName,
      topTaskLink: cached.topTaskLink,
      summary: nil
    )
  }

  public static func resolveSubscriptionQuota(
    requestedDeviceId: String?,
    refreshLive: Bool,
    containerURL: URL? = CindyShortcutsStore.containerURL(),
    performRequest: BackgroundRequestPerformer
  ) async throws -> CindyShortcutResolvedQuota? {
    var fallbackAccountId: String? = nil
    if refreshLive {
      var payload: [String: Any] = ["refreshLive": true]
      if let requestedDeviceId, !requestedDeviceId.isEmpty {
        payload["deviceId"] = requestedDeviceId
      }
      let live: [String: Any]
      do {
        live = try await performRequest("get_quota_summary", payload, 12)
      } catch {
        throw mapError(error)
      }
      if (live["ok"] as? Bool) == true {
        guard let summary = live["summary"] as? String else {
          throw CindyShortcutQueryError.failed("")
        }
        return CindyShortcutResolvedQuota(
          computerName: live["computerName"] as? String,
          summary: summary,
          lowestRemainingPercent: live["lowestRemainingPercent"] as? Int,
          todayTokens: live["todayTokens"] as? String,
          cachedReading: nil
        )
      }
      fallbackAccountId = try validatedFallbackAccountId(from: live)
    }

    guard let reading = CindyShortcutsStore.loadCachedQuota(
      deviceId: requestedDeviceId,
      expectedAccountId: fallbackAccountId,
      in: containerURL
    ) else {
      return nil
    }
    return CindyShortcutResolvedQuota(
      computerName: reading.computerName,
      summary: nil,
      lowestRemainingPercent: CindyShortcutsStore.lowestSubscriptionPercent(from: reading),
      todayTokens: reading.todayTokens.map(CindyShortcutsStore.formatCompactTokens),
      cachedReading: reading
    )
  }
}
