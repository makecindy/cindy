#if os(watchOS)
import Foundation
import WidgetKit

/// Non-sensitive glance metadata shared between the watchOS App and the
/// `CindyWatchWidgets` WidgetKit Complication extension via App Group UserDefaults.
/// Never stores auth tokens, credentials, or raw tool arguments.
struct CindyWatchComplicationSnapshot: Codable, Sendable, Equatable {
  let companionName: String
  let pendingApprovalCount: Int
  let activeSessionTitle: String?
  let activeSessionStatus: String
  let transportMode: String
  let updatedAtMs: Int64

  static let empty = CindyWatchComplicationSnapshot(
    companionName: "Cindy",
    pendingApprovalCount: 0,
    activeSessionTitle: nil,
    activeSessionStatus: "idle",
    transportMode: "offline",
    updatedAtMs: 0
  )
}

enum CindyWatchComplicationStore {
  private static let storageKey = "cindy.watch.complication.snapshot.v1"

  static func appGroupSuiteName() -> String? {
    let id = Bundle.main.object(forInfoDictionaryKey: "CindyAppGroupId") as? String
    let trimmed = id?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return trimmed.isEmpty ? nil : trimmed
  }

  private static func defaults() -> UserDefaults {
    if let suite = appGroupSuiteName(), let shared = UserDefaults(suiteName: suite) {
      return shared
    }
    return .standard
  }

  static func load() -> CindyWatchComplicationSnapshot {
    guard let data = defaults().data(forKey: storageKey),
          let decoded = try? JSONDecoder().decode(CindyWatchComplicationSnapshot.self, from: data) else {
      return .empty
    }
    return decoded
  }

  static func save(_ snapshot: CindyWatchComplicationSnapshot) {
    guard let data = try? JSONEncoder().encode(snapshot) else { return }
    defaults().set(data, forKey: storageKey)
    WidgetCenter.shared.reloadAllTimelines()
  }
}
#endif
