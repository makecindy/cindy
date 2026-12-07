#if os(iOS)
import AppIntents
import SwiftUI
import WidgetKit

// MARK: - Buddy Entity for Control Configuration (Read-Only from App Group)

@available(iOS 18.0, *)
private struct ControlCatalogEnvelope: Decodable {
  let companions: [ControlCatalogCompanion]
}

@available(iOS 18.0, *)
private struct ControlCatalogCompanion: Decodable {
  let id: String
  let name: String
  let hostName: String?
  let hostOnline: Bool?
}

@available(iOS 18.0, *)
private func loadControlCompanions() -> [ControlCatalogCompanion] {
  guard let group = Bundle.main.object(forInfoDictionaryKey: "CindyAppGroupId") as? String,
        let root = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)
  else { return [] }
  let url = root.appendingPathComponent("cindy-shortcuts-catalog.json")
  guard let data = try? Data(contentsOf: url),
        let decoded = try? JSONDecoder().decode(ControlCatalogEnvelope.self, from: data)
  else { return [] }
  return decoded.companions
}

@available(iOS 18.0, *)
struct ControlCompanionEntity: AppEntity {
  static let defaultID = "default"
  static let defaultBuddy = ControlCompanionEntity(id: defaultID, name: "", hostName: nil)

  let id: String
  let name: String
  let hostName: String?

  static var typeDisplayRepresentation: TypeDisplayRepresentation = "Buddy"
  static var defaultQuery = ControlCompanionQuery()

  var displayRepresentation: DisplayRepresentation {
    if id == Self.defaultID {
      return DisplayRepresentation(title: "Default Buddy", subtitle: "Cindy or your preferred Buddy")
    }
    if let hostName, !hostName.isEmpty {
      return DisplayRepresentation(title: "\(name)", subtitle: "\(hostName)")
    }
    return DisplayRepresentation(title: "\(name)")
  }
}

@available(iOS 18.0, *)
struct ControlCompanionQuery: EntityQuery {
  func entities(for identifiers: [String]) async throws -> [ControlCompanionEntity] {
    let lookup = Dictionary(uniqueKeysWithValues: all().map { ($0.id, $0) })
    return identifiers.compactMap { lookup[$0] }
  }

  func suggestedEntities() async throws -> [ControlCompanionEntity] {
    all()
  }

  func defaultResult() async -> ControlCompanionEntity? {
    .defaultBuddy
  }

  private func all() -> [ControlCompanionEntity] {
    [.defaultBuddy] + loadControlCompanions().map {
      ControlCompanionEntity(id: $0.id, name: $0.name, hostName: $0.hostName)
    }
  }
}

@available(iOS 18.0, *)
enum ControlDestinationOption: String, AppEnum {
  case pendingTasks = "pending-tasks"
  case newTask = "new-task"
  case remoteDesktop = "remote-desktop"
  case usage = "usage"
  case automations = "automations"
  case home = "home"

  static var typeDisplayRepresentation: TypeDisplayRepresentation = "Destination"

  static var caseDisplayRepresentations: [ControlDestinationOption: DisplayRepresentation] = [
    .pendingTasks: DisplayRepresentation(title: "Pending Tasks"),
    .newTask: DisplayRepresentation(title: "New Task"),
    .remoteDesktop: DisplayRepresentation(title: "Remote Desktop"),
    .usage: DisplayRepresentation(title: "Usage & Quota"),
    .automations: DisplayRepresentation(title: "Automations"),
    .home: DisplayRepresentation(title: "Home"),
  ]

  var symbolName: String {
    switch self {
    case .pendingTasks: return "bell.badge.fill"
    case .newTask: return "square.and.pencil"
    case .remoteDesktop: return "display"
    case .usage: return "gauge.with.dots.needle.67percent"
    case .automations: return "clock.arrow.2.circlepath"
    case .home: return "house.fill"
    }
  }

  var shortLabelKey: LocalizedStringKey {
    switch self {
    case .pendingTasks: return "Pending Tasks"
    case .newTask: return "New Task"
    case .remoteDesktop: return "Remote Desktop"
    case .usage: return "Usage & Quota"
    case .automations: return "Automations"
    case .home: return "Cindy"
    }
  }
}

@available(iOS 18.0, *)
private extension ComputerEntity {
  var shortcutDeviceID: String? {
    id == Self.autoID ? nil : id
  }
}

// MARK: - Control Configuration Intents

@available(iOS 18.0, *)
struct VoiceTaskControlConfigIntent: ControlConfigurationIntent {
  static var title: LocalizedStringResource = "Voice New Task"
  static var description = IntentDescription("Choose which computer starts the voice task.")

  @Parameter(title: "Computer")
  var computer: ComputerEntity?
}

@available(iOS 18.0, *)
struct VoiceCallControlConfigIntent: ControlConfigurationIntent {
  static var title: LocalizedStringResource = "Voice Call"
  static var description = IntentDescription("Choose which Buddy to call.")

  @Parameter(title: "Buddy")
  var companion: ControlCompanionEntity?
}

@available(iOS 18.0, *)
struct NewTaskControlConfigIntent: ControlConfigurationIntent {
  static var title: LocalizedStringResource = "New Task"
  static var description = IntentDescription("Choose which computer receives the new task.")

  @Parameter(title: "Computer")
  var computer: ComputerEntity?
}

@available(iOS 18.0, *)
struct QuickOpenControlConfigIntent: ControlConfigurationIntent {
  static var title: LocalizedStringResource = "Open Cindy"
  static var description = IntentDescription("Choose which Cindy screen to open.")

  @Parameter(title: "Destination", default: .pendingTasks)
  var destination: ControlDestinationOption

  @Parameter(title: "Computer")
  var computer: ComputerEntity?
}

// MARK: - iOS 18+ Control Widgets (Action Button, Control Center, Lock Screen)

/// Direct iPhone Action Button / Lock Screen / Control Center button for instant voice new task.
@available(iOS 18.0, *)
struct CindyVoiceTaskControl: ControlWidget {
  var body: some ControlWidgetConfiguration {
    AppIntentControlConfiguration(
      kind: "CindyVoiceTaskControl",
      intent: VoiceTaskControlConfigIntent.self
    ) { config in
      ControlWidgetButton(
        action: CindyControlLaunchIntent(
          target: .voiceNewTask,
          deviceId: config.computer?.shortcutDeviceID
        )
      ) {
        if let computer = config.computer, computer.id != ComputerEntity.autoID, !computer.name.isEmpty {
          Label(computer.name, systemImage: "mic.fill")
        } else {
          Label("Voice New Task", systemImage: "mic.fill")
        }
      }
      .tint(.red)
    }
    .displayName("Voice New Task")
    .description("Open Cindy and start voice input immediately.")
  }
}

/// Direct iPhone Action Button / Lock Screen / Control Center button for Buddy real-time voice call.
@available(iOS 18.0, *)
struct CindyVoiceCallControl: ControlWidget {
  var body: some ControlWidgetConfiguration {
    AppIntentControlConfiguration(
      kind: "CindyVoiceCallControl",
      intent: VoiceCallControlConfigIntent.self
    ) { config in
      ControlWidgetButton(
        action: CindyControlLaunchIntent(
          target: .voiceCall,
          companionId: config.companion.flatMap { $0.id == ControlCompanionEntity.defaultID ? nil : $0.id }
        )
      ) {
        if let buddy = config.companion, buddy.id != ControlCompanionEntity.defaultID, !buddy.name.isEmpty {
          Label(buddy.name, systemImage: "waveform")
        } else {
          Label("Voice Call", systemImage: "waveform")
        }
      }
      .tint(.red)
    }
    .displayName("Voice Call")
    .description("Start a real-time voice call with Cindy or a chosen Buddy.")
  }
}

/// Direct iPhone Action Button / Lock Screen / Control Center button for New Task.
@available(iOS 18.0, *)
struct CindyNewTaskControl: ControlWidget {
  var body: some ControlWidgetConfiguration {
    AppIntentControlConfiguration(
      kind: "CindyNewTaskControl",
      intent: NewTaskControlConfigIntent.self
    ) { config in
      ControlWidgetButton(
        action: CindyControlLaunchIntent(
          target: .newTask,
          deviceId: config.computer?.shortcutDeviceID
        )
      ) {
        if let computer = config.computer, computer.id != ComputerEntity.autoID, !computer.name.isEmpty {
          Label(computer.name, systemImage: "square.and.pencil")
        } else {
          Label("New Task", systemImage: "square.and.pencil")
        }
      }
      .tint(.red)
    }
    .displayName("New Task")
    .description("Jump straight to creating a new Cindy task.")
  }
}

/// Configurable Action Button / Control Center launcher for Pending Tasks, Remote Desktop, Usage, or Automations.
@available(iOS 18.0, *)
struct CindyQuickOpenControl: ControlWidget {
  var body: some ControlWidgetConfiguration {
    AppIntentControlConfiguration(
      kind: "CindyQuickOpenControl",
      intent: QuickOpenControlConfigIntent.self
    ) { config in
      ControlWidgetButton(
        action: CindyControlLaunchIntent(
          target: .openDestination,
          deviceId: config.computer?.shortcutDeviceID,
          destination: config.destination.rawValue
        )
      ) {
        Label(config.destination.shortLabelKey, systemImage: config.destination.symbolName)
      }
      .tint(.red)
    }
    .displayName("Open Cindy")
    .description("Jump to Pending Tasks, Remote Desktop, Usage, or Automations.")
  }
}
#endif
