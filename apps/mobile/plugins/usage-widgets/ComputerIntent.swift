import AppIntents
import WidgetKit

struct ComputerEntity: AppEntity {
  static let autoID = "auto"
  static var automatic: ComputerEntity { automatic(in: WidgetStore.load()) }

  static func automatic(in store: WidgetStore?) -> ComputerEntity {
    ComputerEntity(id: autoID, name: store?.automaticName ?? "", standsInFor: store?.automaticStandsInFor)
  }

  let id: String
  let name: String
  var standsInFor: String? = nil

  static var typeDisplayRepresentation: TypeDisplayRepresentation = "Computer"
  static var defaultQuery = ComputerQuery()

  var displayRepresentation: DisplayRepresentation {
    guard id == Self.autoID else { return DisplayRepresentation(title: "\(name)") }
    let title: LocalizedStringResource = name.isEmpty ? "Automatic" : "Automatic · \(name)"
    if let standsInFor {
      return DisplayRepresentation(title: title, subtitle: "Can't reach \(standsInFor) right now")
    }
    return DisplayRepresentation(title: title, subtitle: "The computer you use most")
  }
}

struct ComputerQuery: EntityQuery {
  func entities(for identifiers: [String]) async throws -> [ComputerEntity] {
    all().filter { identifiers.contains($0.id) }
  }

  func suggestedEntities() async throws -> [ComputerEntity] {
    all()
  }

  func defaultResult() async -> ComputerEntity? {
    .automatic
  }

  private func all() -> [ComputerEntity] {
    let store = WidgetStore.load()
    return [.automatic(in: store)] + (store?.computers.map { ComputerEntity(id: $0.id, name: $0.name) } ?? [])
  }
}

struct AccountEntity: AppEntity {
  let key: AccountKey
  var sourceLogo: String? = nil
  var subtitle: String? = nil
  var title: String? = nil

  var id: String { key.encoded }

  static var typeDisplayRepresentation: TypeDisplayRepresentation = "Account"
  static var defaultQuery = AccountQuery()

  var displayRepresentation: DisplayRepresentation {
    let logo = sourceLogo ?? widgetDisplayLogo(id: key.id, name: key.name, logo: key.logo)
    let image = logo.map {
      $0 == "route" ? DisplayRepresentation.Image(systemName: "sparkles") : DisplayRepresentation.Image(named: "logo-\($0)")
    }
    return DisplayRepresentation(title: "\(title ?? key.name)", subtitle: subtitle.map { "\($0)" }, image: image)
  }
}

struct AccountQuery: EntityQuery {
  #if os(iOS)
  @IntentParameterDependency<QuotaWidgetIntent>(\.$computer)
  var config
  #endif

  func entities(for identifiers: [String]) async throws -> [AccountEntity] {
    guard !identifiers.isEmpty else { return [] }
    let snapshot = currentSnapshot()
    let sources = snapshot.map { $0.groupedSources ?? $0.sources } ?? []
    return identifiers.map {
      let key = AccountKey(encoded: $0)
      let found = key.locate(in: sources, accounts: snapshot?.sources ?? [])
      let entry = found.flatMap { $0.node.id == $0.top.id ? $0.top : nil }
      return AccountEntity(key: key, sourceLogo: found?.node.displayLogo, subtitle: entry?.pickerSubtitle, title: entry?.name)
    }
  }

  func suggestedEntities() async throws -> [AccountEntity] {
    let snapshot = currentSnapshot()
    guard let snapshot else { return [] }
    return (snapshot.groupedSources ?? snapshot.sources).map {
      AccountEntity(key: snapshot.key(for: $0), sourceLogo: $0.displayLogo, subtitle: $0.pickerSubtitle, title: $0.name)
    }
  }

  private func currentSnapshot() -> WidgetSnapshot? {
    #if os(iOS)
    let computer = config?.computer.id
    #else
    let computer: String? = nil
    #endif
    return WidgetState.load(computer: computer).snapshot
  }
}

struct ToggleQuotaGroupIntent: AppIntent {
  static var title: LocalizedStringResource = "Accounts"
  static var isDiscoverable = false

  @Parameter(title: "Widget")
  var scope: String

  @Parameter(title: "Accounts")
  var path: [String]

  @Parameter(title: "Page", default: 0)
  var page: Int

  init() {
    scope = ""
    path = []
  }

  init(scope: String, path: [String], page: Int = 0) {
    self.scope = scope
    self.path = path
    self.page = page
  }

  func perform() async throws -> some IntentResult {
    WidgetExpansion.set(path, page: page, scope: scope)
    return .result()
  }
}

protocol UsageWidgetConfiguration: WidgetConfigurationIntent {
  var computerID: String? { get }
  var pinnedAccounts: [String]? { get }
  var hiddenAccounts: [String]? { get }
  var allSubscriptions: Bool { get }
}

struct SelectComputerIntent: UsageWidgetConfiguration {
  static var title: LocalizedStringResource = "Data source"
  static var description = IntentDescription("Choose which computer this widget shows.")

  #if os(iOS)
  @Parameter(title: "Computer")
  var computer: ComputerEntity?

  var computerID: String? { computer?.id }
  #else
  var computerID: String? { nil }
  #endif
  var pinnedAccounts: [String]? { nil }
  var hiddenAccounts: [String]? { nil }
  var allSubscriptions: Bool { false }
}

struct QuotaWidgetIntent: UsageWidgetConfiguration {
  #if os(iOS)
  static var title: LocalizedStringResource = "Data source"
  static var description = IntentDescription(
    "Choose which computer this widget shows, which accounts come first and which to hide, and whether to list every subscription instead of the combined summary. Other accounts, including ones added later, follow in that computer's order."
  )

  @Parameter(title: "Computer")
  var computer: ComputerEntity?

  var computerID: String? { computer?.id }
  #else
  static var title: LocalizedStringResource = "Accounts"
  static var description = IntentDescription(
    "Choose which accounts come first and which to hide. Other accounts, including ones added later, follow in the menu bar's order."
  )

  var computerID: String? { nil }
  #endif

  @Parameter(title: "Accounts first", size: [
    .systemSmall: IntentCollectionSize(min: 0, max: 4),
    .systemMedium: IntentCollectionSize(min: 0, max: 6),
    .systemLarge: IntentCollectionSize(min: 0, max: 7),
    .accessoryCircular: IntentCollectionSize(min: 0, max: 2),
    .accessoryRectangular: IntentCollectionSize(min: 0, max: 4),
    .accessoryInline: IntentCollectionSize(min: 0, max: 1),
  ])
  var pinned: [AccountEntity]?

  @Parameter(title: "Hidden accounts")
  var hidden: [AccountEntity]?

  @Parameter(title: "All subscriptions", default: false)
  var allSubscriptions: Bool

  var pinnedAccounts: [String]? { pinned?.map(\.id) }
  var hiddenAccounts: [String]? { hidden?.map(\.id) }
}
