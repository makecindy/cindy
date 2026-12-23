import ActivityKit
import Foundation

struct CindyAgentActivityAttributes: ActivityAttributes {
  struct ContentState: Codable, Hashable {
    var status: String
    var title: String
    var detail: String
    var count: Int
    var runningCount: Int
    var attentionCount: Int
    var url: String
    var staleDetail: String
    var confirmedAt: Double?
    var companion: Companion?

    private var hasProgress: Bool { runningCount > 0 || status == "running" }

    var localFreshnessInterval: TimeInterval { hasProgress ? 3 * 60 : freshnessInterval }

    var freshnessInterval: TimeInterval {
      if hasProgress { return 15 * 60 }
      if attentionCount > 0 || status == "attention" { return 60 * 60 }
      return status == "completed" || status == "error" ? 4 * 60 * 60 : 180
    }

    var noticeCount: Int { max(0, count - runningCount) }

    func displayState(isStale: Bool) -> Self {
      guard isStale && hasProgress else { return self }
      var display = self
      display.count = noticeCount
      display.runningCount = 0
      if status == "running" {
        display.status = "stale"
        display.detail = staleDetail
        display.companion = nil
      }
      return display
    }
  }
  var accountId: String

  struct Companion: Codable, Hashable {
    var hue: String
    var glyph: String
    var glyphIsInitial: Bool
    var imageJpeg: String?
  }
}
