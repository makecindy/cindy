#if os(watchOS)
import Foundation
import WidgetKit

struct CindyWatchComplicationSnapshot: Codable, Sendable, Equatable {
  let needsYouCount: Int
  let runningCount: Int
  let updatedAtMs: Int64

  static let empty = CindyWatchComplicationSnapshot(needsYouCount: 0, runningCount: 0, updatedAtMs: 0)
  static let preview = CindyWatchComplicationSnapshot(needsYouCount: 1, runningCount: 2, updatedAtMs: 0)

  var stale: CindyWatchComplicationSnapshot {
    CindyWatchComplicationSnapshot(needsYouCount: needsYouCount, runningCount: 0, updatedAtMs: updatedAtMs)
  }

  func showsSameCounts(as other: CindyWatchComplicationSnapshot) -> Bool {
    needsYouCount == other.needsYouCount && runningCount == other.runningCount
  }
}

enum CindyWatchComplicationStore {
  private static let storageKey = "cindy.watch.complication.snapshot.v2"
  private static let legacyStorageKey = "cindy.watch.complication.snapshot.v1"
  private static let refreshAfterMs: Int64 = 30 * 60 * 1_000

  private static func defaults() -> UserDefaults {
    let id = (Bundle.main.object(forInfoDictionaryKey: "CindyAppGroupId") as? String) ?? ""
    return (id.isEmpty ? nil : UserDefaults(suiteName: id)) ?? .standard
  }

  static func load() -> CindyWatchComplicationSnapshot {
    guard let data = defaults().data(forKey: storageKey),
          let decoded = try? JSONDecoder().decode(CindyWatchComplicationSnapshot.self, from: data) else {
      return .empty
    }
    return decoded
  }

  static func save(_ snapshot: CindyWatchComplicationSnapshot) {
    let previous = load()
    let aged = snapshot.runningCount > 0 && snapshot.updatedAtMs - previous.updatedAtMs > refreshAfterMs
    guard !snapshot.showsSameCounts(as: previous) || aged,
          let data = try? JSONEncoder().encode(snapshot) else { return }
    defaults().removeObject(forKey: legacyStorageKey)
    defaults().set(data, forKey: storageKey)
    WidgetCenter.shared.reloadTimelines(ofKind: "CindyWatchComplication")
  }
}
#endif
