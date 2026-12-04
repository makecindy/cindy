#if os(iOS)
import AppIntents
#if !CINDY_WIDGET_EXTENSION
internal import CindyShortcuts
#endif

@available(iOS 18.0, *)
enum CindyControlAction: String, AppEnum {
  case voiceNewTask = "voice_new_task"
  case voiceCall = "voice_call"
  case newTask = "new_task"
  case openDestination = "open_destination"

  static var typeDisplayRepresentation: TypeDisplayRepresentation = "Action"
  static var caseDisplayRepresentations: [Self: DisplayRepresentation] = [
    .voiceNewTask: "Voice New Task",
    .voiceCall: "Voice Call",
    .newTask: "New Task",
    .openDestination: "Open Cindy",
  ]
}

@available(iOS 18.0, *)
struct CindyControlLaunchIntent: OpenIntent {
  static var title: LocalizedStringResource = "Launch Cindy Control"
  static var isDiscoverable: Bool = false

  @Parameter(title: "Action")
  var target: CindyControlAction

  @Parameter(title: "Computer ID")
  var deviceId: String?

  @Parameter(title: "Buddy ID")
  var companionId: String?

  @Parameter(title: "Destination")
  var destination: String?

  init() {}

  init(target: CindyControlAction, deviceId: String? = nil, companionId: String? = nil, destination: String? = nil) {
    self.target = target
    self.deviceId = deviceId
    self.companionId = companionId
    self.destination = destination
  }

  #if !CINDY_WIDGET_EXTENSION
  func perform() async throws -> some IntentResult {
    var payload: [String: Any] = ["kind": target.rawValue]
    if let deviceId, !deviceId.isEmpty { payload["deviceId"] = deviceId }
    if let companionId, !companionId.isEmpty { payload["companionId"] = companionId }
    if let destination, !destination.isEmpty { payload["destination"] = destination }
    CindyShortcutsBridge.shared.enqueueForegroundAction(payload)
    return .result()
  }
  #endif
}
#endif
