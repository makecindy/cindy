import Foundation

@main struct VoiceKeyboardTests {
  static func main() {
    var lines = [String]()
    let trace = VoiceKeyboardTrace(enabled: true) { lines.append($0) }
    func event(_ stage: VoiceKeyboardTrace.Stage, _ round: String? = nil, _ focused: Bool = false, _ visible: Bool = false) {
      trace.record(stage, round: round, key: true, focused: focused, visible: visible)
    }
    event(.beforeTap, "ios-tap-1", true, true)
    event(.afterEndEditing)
    event(.dismissRequest)
    event(.dismissComplete, "ios-tap-1")
    event(.writeOK, "ios-tap-1")
    event(.focusEnd, nil, true)
    event(.didHide, nil, true)
    precondition(lines[0].contains("focused=true visible=true"))
    precondition(lines[6].contains("focused=true visible=false"))
    event(.beforeTap, "ios-tap-2")
    event(.dismissRequest)
    event(.writeOK, "ios-tap-2")
    event(.focusEnd)
    event(.dismissComplete, "ios-tap-2")
    precondition(lines[7].contains("focused=false visible=false"))
    precondition(lines[10].contains("focusEnd key=true focused=false visible=false"))
    precondition(lines[11].contains("round=2 dismissComplete"))
    event(.beforeTap, "ios-tap-3")
    event(.dismissComplete, "ios-tap-2")
    event(.writeOK, "ios-tap-2")
    event(.writeFailed, "ios-tap-3")
    precondition(lines.count == 14 && lines.last!.contains("round=3 writeFailed"))
    event(.dismissComplete, "ios-tap-3")
    precondition(lines.last!.contains("round=3 dismissComplete"))
    trace.reset()
    event(.didShow)
    precondition(lines.count == 15)
    let off = VoiceKeyboardTrace(enabled: false) { _ in fatalError("disabled") }
    off.record(.beforeTap, round: "ios-tap-1", key: true, focused: true, visible: true)
    print("Voice keyboard scenarios passed")
  }
}
