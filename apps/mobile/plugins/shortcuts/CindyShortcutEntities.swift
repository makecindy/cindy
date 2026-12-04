import AppIntents
internal import CindyShortcuts
import Foundation

// MARK: - Input Entities & Enums

/// A computer registered to the user's Cindy account, or Automatic (last active / primary online).
@available(iOS 16.0, *)
struct CindyComputerEntity: AppEntity, Hashable {
  static let autoID = "auto"
  static let automatic = CindyComputerEntity(id: autoID, name: "", online: true)

  let id: String
  let name: String
  let online: Bool

  static var typeDisplayRepresentation: TypeDisplayRepresentation = "Computer"
  static var defaultQuery = CindyComputerQuery()

  var displayRepresentation: DisplayRepresentation {
    if id == Self.autoID {
      return DisplayRepresentation(
        title: "Automatic",
        subtitle: "Use the primary online computer",
        image: .init(systemName: "laptopcomputer")
      )
    }
    return DisplayRepresentation(
      title: "\(name)",
      subtitle: online ? "Online" : "Offline",
      image: .init(systemName: online ? "desktopcomputer" : "desktopcomputer.trianglebadge.exclamationmark")
    )
  }
}

@available(iOS 16.0, *)
struct CindyComputerQuery: EntityStringQuery {
  func entities(for identifiers: [String]) async throws -> [CindyComputerEntity] {
    let allItems = all()
    let lookup = Dictionary(uniqueKeysWithValues: allItems.map { ($0.id, $0) })
    return identifiers.compactMap { id in
      if let found = lookup[id] { return found }
      if id == CindyComputerEntity.autoID { return .automatic }
      return CindyComputerEntity(id: id, name: id, online: false)
    }
  }

  func entities(matching string: String) async throws -> [CindyComputerEntity] {
    let query = string.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !query.isEmpty else { return all() }
    return all().filter { item in
      if item.id == CindyComputerEntity.autoID {
        return "automatic".contains(query) || "自动".contains(query)
      }
      return item.name.lowercased().contains(query)
    }
  }

  func suggestedEntities() async throws -> [CindyComputerEntity] {
    all()
  }

  func defaultResult() async -> CindyComputerEntity? {
    .automatic
  }

  private func all() -> [CindyComputerEntity] {
    let computers = CindyShortcutsStore.knownComputers().map {
      CindyComputerEntity(id: $0.id, name: $0.name, online: $0.online)
    }
    return [.automatic] + computers
  }
}

/// An active Cindy Buddy the user can call or message from Shortcuts and Action Button controls.
@available(iOS 16.0, *)
struct CindyCompanionEntity: AppEntity, Hashable {
  static let defaultID = "default"
  static let defaultBuddy = CindyCompanionEntity(
    id: defaultID,
    botId: "",
    name: "",
    hostName: nil,
    hostOnline: true
  )

  let id: String
  let botId: String
  let name: String
  let hostName: String?
  let hostOnline: Bool

  static var typeDisplayRepresentation: TypeDisplayRepresentation = "Buddy"
  static var defaultQuery = CindyCompanionQuery()

  var displayRepresentation: DisplayRepresentation {
    if id == Self.defaultID {
      return DisplayRepresentation(
        title: "Default Buddy",
        subtitle: "Cindy or your preferred Buddy",
        image: .init(systemName: "sparkles")
      )
    }
    if let hostName, !hostName.isEmpty {
      return DisplayRepresentation(
        title: "\(name)",
        subtitle: hostOnline ? "\(hostName)" : "\(hostName) · Offline",
        image: .init(systemName: "person.wave.2.fill")
      )
    }
    return DisplayRepresentation(
      title: "\(name)",
      image: .init(systemName: "person.wave.2.fill")
    )
  }
}

@available(iOS 16.0, *)
struct CindyCompanionQuery: EntityStringQuery {
  func entities(for identifiers: [String]) async throws -> [CindyCompanionEntity] {
    let allItems = all()
    let lookup = Dictionary(uniqueKeysWithValues: allItems.map { ($0.id, $0) })
    return identifiers.compactMap { id in
      if let found = lookup[id] { return found }
      if id == CindyCompanionEntity.defaultID { return .defaultBuddy }
      return CindyCompanionEntity(id: id, botId: id, name: id, hostName: nil, hostOnline: false)
    }
  }

  func entities(matching string: String) async throws -> [CindyCompanionEntity] {
    let query = string.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !query.isEmpty else { return all() }
    return all().filter { item in
      if item.id == CindyCompanionEntity.defaultID {
        return "default".contains(query) || "cindy".contains(query) || "默认".contains(query)
      }
      return item.name.lowercased().contains(query)
        || (item.hostName?.lowercased().contains(query) ?? false)
    }
  }

  func suggestedEntities() async throws -> [CindyCompanionEntity] {
    all()
  }

  func defaultResult() async -> CindyCompanionEntity? {
    .defaultBuddy
  }

  private func all() -> [CindyCompanionEntity] {
    let buddies = CindyShortcutsStore.knownCompanions().map {
      CindyCompanionEntity(
        id: $0.id,
        botId: $0.botId,
        name: $0.name,
        hostName: $0.hostName,
        hostOnline: $0.hostOnline ?? true
      )
    }
    return [.defaultBuddy] + buddies
  }
}

/// Primary Cindy destinations reachable in one tap from Shortcuts or the Action Button.
@available(iOS 16.0, *)
enum CindyDestinationOption: String, AppEnum {
  case pendingTasks = "pending-tasks"
  case newTask = "new-task"
  case remoteDesktop = "remote-desktop"
  case usage = "usage"
  case automations = "automations"
  case home = "home"

  static var typeDisplayRepresentation: TypeDisplayRepresentation = "Destination"

  static var caseDisplayRepresentations: [CindyDestinationOption: DisplayRepresentation] = [
    .pendingTasks: DisplayRepresentation(
      title: "Pending Tasks",
      subtitle: "Open the top task waiting for action or with unread results",
      image: .init(systemName: "bell.badge.fill")
    ),
    .newTask: DisplayRepresentation(
      title: "New Task",
      subtitle: "Open the new task composer",
      image: .init(systemName: "square.and.pencil")
    ),
    .remoteDesktop: DisplayRepresentation(
      title: "Remote Desktop",
      subtitle: "Open your computer screen",
      image: .init(systemName: "display")
    ),
    .usage: DisplayRepresentation(
      title: "Usage & Quota",
      subtitle: "View subscription quota and daily token usage",
      image: .init(systemName: "gauge.with.dots.needle.67percent")
    ),
    .automations: DisplayRepresentation(
      title: "Automations",
      subtitle: "View scheduled tasks",
      image: .init(systemName: "clock.arrow.2.circlepath")
    ),
    .home: DisplayRepresentation(
      title: "Home",
      subtitle: "Open Cindy task list",
      image: .init(systemName: "house.fill")
    ),
  ]
}

// MARK: - Output Entities (Composable Shortcuts Return Values)

/// Bounded in-memory cache so downstream Shortcuts steps can inspect properties of entities
/// returned by SendTaskIntent, GetTaskStatusIntent, and GetSubscriptionQuotaIntent.
final class CindyShortcutResultCache: @unchecked Sendable {
  static let shared = CindyShortcutResultCache()
  private let lock = NSLock()
  private var sentTasks: [String: CindySentTaskEntity] = [:]
  private var taskStatuses: [String: CindyTaskStatusEntity] = [:]
  private var quotaSummaries: [String: CindyQuotaSummaryEntity] = [:]

  func store(_ entity: CindySentTaskEntity) {
    lock.lock()
    if sentTasks.count > 32 { sentTasks.removeAll() }
    sentTasks[entity.id] = entity
    lock.unlock()
  }

  func sentTasks(for ids: [String]) -> [CindySentTaskEntity] {
    lock.lock()
    defer { lock.unlock() }
    return ids.compactMap { sentTasks[$0] }
  }

  func store(_ entity: CindyTaskStatusEntity) {
    lock.lock()
    if taskStatuses.count > 16 { taskStatuses.removeAll() }
    taskStatuses[entity.id] = entity
    lock.unlock()
  }

  func taskStatuses(for ids: [String]) -> [CindyTaskStatusEntity] {
    lock.lock()
    defer { lock.unlock() }
    return ids.compactMap { taskStatuses[$0] }
  }

  func store(_ entity: CindyQuotaSummaryEntity) {
    lock.lock()
    if quotaSummaries.count > 16 { quotaSummaries.removeAll() }
    quotaSummaries[entity.id] = entity
    lock.unlock()
  }

  func quotaSummaries(for ids: [String]) -> [CindyQuotaSummaryEntity] {
    lock.lock()
    defer { lock.unlock() }
    return ids.compactMap { quotaSummaries[$0] }
  }
}

@available(iOS 16.0, *)
struct CindySentTaskEntity: AppEntity {
  let id: String

  @Property(title: "Summary")
  var summary: String

  @Property(title: "Task ID")
  var taskId: String

  @Property(title: "Target")
  var targetName: String

  @Property(title: "Link")
  var link: URL?

  static var typeDisplayRepresentation: TypeDisplayRepresentation = "Sent Task"
  static var defaultQuery = CindySentTaskQuery()

  var displayRepresentation: DisplayRepresentation {
    DisplayRepresentation(title: "\(summary)", subtitle: "\(targetName)")
  }

  init(id: String = UUID().uuidString, summary: String, taskId: String, targetName: String, link: URL?) {
    self.id = id
    self.summary = summary
    self.taskId = taskId
    self.targetName = targetName
    self.link = link
  }
}

@available(iOS 16.0, *)
struct CindySentTaskQuery: EntityQuery {
  func entities(for identifiers: [String]) async throws -> [CindySentTaskEntity] {
    CindyShortcutResultCache.shared.sentTasks(for: identifiers)
  }
}

@available(iOS 16.0, *)
struct CindyTaskStatusEntity: AppEntity {
  let id: String

  @Property(title: "Summary")
  var summary: String

  @Property(title: "Needs Action")
  var waitingCount: Int

  @Property(title: "Unread Results")
  var unreadCount: Int

  @Property(title: "Running")
  var runningCount: Int

  @Property(title: "Top Task")
  var topTaskTitle: String?

  @Property(title: "Top Task Link")
  var topTaskLink: URL?

  static var typeDisplayRepresentation: TypeDisplayRepresentation = "Task Status"
  static var defaultQuery = CindyTaskStatusQuery()

  var displayRepresentation: DisplayRepresentation {
    DisplayRepresentation(title: "\(summary)")
  }

  init(
    id: String = UUID().uuidString,
    summary: String,
    waitingCount: Int,
    unreadCount: Int,
    runningCount: Int,
    topTaskTitle: String?,
    topTaskLink: URL?
  ) {
    self.id = id
    self.summary = summary
    self.waitingCount = waitingCount
    self.unreadCount = unreadCount
    self.runningCount = runningCount
    self.topTaskTitle = topTaskTitle
    self.topTaskLink = topTaskLink
  }
}

@available(iOS 16.0, *)
struct CindyTaskStatusQuery: EntityQuery {
  func entities(for identifiers: [String]) async throws -> [CindyTaskStatusEntity] {
    CindyShortcutResultCache.shared.taskStatuses(for: identifiers)
  }
}

@available(iOS 16.0, *)
struct CindyQuotaSummaryEntity: AppEntity {
  let id: String

  @Property(title: "Summary")
  var summary: String

  @Property(title: "Computer")
  var computerName: String

  @Property(title: "Lowest Remaining Percent")
  var lowestRemainingPercent: Int?

  @Property(title: "Today Tokens")
  var todayTokens: String?

  static var typeDisplayRepresentation: TypeDisplayRepresentation = "Subscription Quota"
  static var defaultQuery = CindyQuotaSummaryQuery()

  var displayRepresentation: DisplayRepresentation {
    DisplayRepresentation(title: "\(summary)", subtitle: "\(computerName)")
  }

  init(
    id: String = UUID().uuidString,
    summary: String,
    computerName: String,
    lowestRemainingPercent: Int?,
    todayTokens: String?
  ) {
    self.id = id
    self.summary = summary
    self.computerName = computerName
    self.lowestRemainingPercent = lowestRemainingPercent
    self.todayTokens = todayTokens
  }
}

@available(iOS 16.0, *)
struct CindyQuotaSummaryQuery: EntityQuery {
  func entities(for identifiers: [String]) async throws -> [CindyQuotaSummaryEntity] {
    CindyShortcutResultCache.shared.quotaSummaries(for: identifiers)
  }
}
