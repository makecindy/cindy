import ActivityKit
import Foundation

struct CindyAgentActivityAttributes: ActivityAttributes {
  struct ContentState: Codable, Hashable {
    var status: String
    var runningCount: Int
    var attentionCount: Int
    var attentionTotal: Int?
    var badgeAttentionCount: Int { attentionTotal ?? attentionCount }
    var title: String
    var taskUrl: String?
    var detail: String
    var summary: String
    var companion: Companion?
    var mascot: String
    var countLabels: CountLabels?
  }

  struct CountLabels: Codable, Hashable {
    var attention: String
    var inProgress: String
    var pending: String
    var unread: String
  }

  var appName: String

  struct Companion: Codable, Hashable {
    var hue: String
    var glyph: String
    var glyphIsInitial: Bool
    var imageJpeg: String?
  }
}
