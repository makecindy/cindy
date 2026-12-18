import Foundation

@main
struct ActivityFreshnessTests {
  static func main() throws {
    let legacy = Data(#"{"status":"attention","title":"Example","detail":"Waiting","count":3,"runningCount":2,"attentionCount":1,"url":"cindy:///","staleDetail":"Old error wording"}"#.utf8)
    var state = try JSONDecoder().decode(CindyAgentActivityAttributes.ContentState.self, from: legacy)
    precondition(state.confirmedAt == nil, "Old push content must decode without inventing a timestamp")
    precondition(state.noticeCount == 1)
    precondition(state.freshnessInterval == 15 * 60, "A waiting headline must not hide running-task freshness")
    precondition(state.localFreshnessInterval == 3 * 60)
    let mixed = state.displayState(isStale: true)
    precondition(mixed.runningCount == 0 && mixed.count == 1 && mixed.noticeCount == 1)
    precondition(mixed.status == "attention" && mixed.detail == state.detail)
    var running = state
    running.status = "running"
    running.detail = "Running"
    running.staleDetail = "Waiting for update"
    running.attentionCount = 0
    running.count = running.runningCount
    let stale = running.displayState(isStale: true)
    precondition(stale.status == "stale" && stale.detail == running.staleDetail)
    precondition(stale.title == running.title && stale.url == running.url)
    precondition(stale.runningCount == 0 && stale.noticeCount == 0)
    precondition(running.displayState(isStale: false) == running, "Renewal restores the original state")
    state.runningCount = 0
    precondition(state.freshnessInterval == 60 * 60)
    precondition(state.localFreshnessInterval == state.freshnessInterval)
    state.attentionCount = 0
    for status in ["completed", "error"] {
      state.status = status
      precondition(state.freshnessInterval == 4 * 60 * 60)
      precondition(state.displayState(isStale: true) == state, "Keep unread results visible")
      precondition(state.localFreshnessInterval == state.freshnessInterval)
    }
    state.status = "future-status"
    precondition(state.freshnessInterval == 180, "Unknown states remain conservative")
    state.confirmedAt = 1_794_355_200
    let roundtrip = try JSONDecoder().decode(CindyAgentActivityAttributes.ContentState.self, from: JSONEncoder().encode(state))
    precondition(roundtrip == state, "Confirmation time survives ActivityKit Codable round trips")
    print("PASS: legacy decoding, expired progress, renewal, mixed counts, waiting/results policy, timestamp round trip")
  }
}
