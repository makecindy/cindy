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

    var freshnessInterval: TimeInterval {
      if runningCount > 0 || status == "running" { return 15 * 60 }
      if attentionCount > 0 || status == "attention" { return 60 * 60 }
      return status == "completed" || status == "error" ? 4 * 60 * 60 : 180
    }

    var noticeCount: Int { max(0, count - runningCount) }
  }
  var accountId: String

  struct Companion: Codable, Hashable {
    var hue: String
    var glyph: String
    var glyphIsInitial: Bool
    var imageJpeg: String?
  }
}
