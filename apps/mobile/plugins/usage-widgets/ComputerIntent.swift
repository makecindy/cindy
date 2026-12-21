import AppIntents
import WidgetKit

struct ComputerEntity: AppEntity {
  static let autoID = "auto"
  static let automatic = ComputerEntity(id: autoID, name: "")

  let id: String
  let name: String

  static var typeDisplayRepresentation: TypeDisplayRepresentation = "Computer"
  static var defaultQuery = ComputerQuery()

  var displayRepresentation: DisplayRepresentation {
    id == Self.autoID
      ? DisplayRepresentation(title: "Automatic", subtitle: "The computer that answered last")
      : DisplayRepresentation(title: "\(name)")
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
    [.automatic] + (WidgetStore.load()?.computers.map { ComputerEntity(id: $0.id, name: $0.name) } ?? [])
  }
}

struct AccountEntity: AppEntity {
  let key: AccountKey
  var sourceLogo: String? = nil
  var subtitle: String? = nil

  var id: String { key.encoded }

  static var typeDisplayRepresentation: TypeDisplayRepresentation = "Account"
  static var defaultQuery = AccountQuery()

  var displayRepresentation: DisplayRepresentation {
    let logo = sourceLogo ?? widgetDisplayLogo(id: key.id, name: key.name, logo: key.logo)
    let image = logo.map { DisplayRepresentation.Image(named: "logo-\($0)") }
    return DisplayRepresentation(title: "\(key.name)", subtitle: subtitle.map { "\($0)" }, image: image)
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
      let found = (snapshot?.canonical(key) ?? key).locate(in: sources, accounts: snapshot?.sources ?? [])
      return AccountEntity(key: key, sourceLogo: found?.top.displayLogo,
                           subtitle: found.flatMap { $0.node.id == $0.top.id ? $0.top.pickerSubtitle : nil })
    }
  }

  func suggestedEntities() async throws -> [AccountEntity] {
    let snapshot = currentSnapshot()
    return (snapshot.map { $0.groupedSources ?? $0.sources } ?? []).map {
      AccountEntity(key: AccountKey(source: $0), sourceLogo: $0.displayLogo, subtitle: $0.pickerSubtitle)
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

  @Parameter(title: "Computer")
  var computer: String

  @Parameter(title: "Accounts")
  var path: [String]

  init() {
    computer = ComputerEntity.autoID
    path = []
  }

  init(computer: String, path: [String]) {
    self.computer = computer
    self.path = path
  }

  func perform() async throws -> some IntentResult {
    WidgetExpansion.set(path, computer: computer)
    return .result()
  }
}

protocol UsageWidgetConfiguration: WidgetConfigurationIntent {
  var computerID: String? { get }
  var pinnedAccounts: [String]? { get }
  var hiddenAccounts: [String]? { get }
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
}

struct QuotaWidgetIntent: UsageWidgetConfiguration {
  #if os(iOS)
  static var title: LocalizedStringResource = "Data source"
  static var description = IntentDescription(
    "Choose which computer this widget shows, which accounts come first and which to hide. Other accounts, including ones added later, follow in that computer's order."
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

  var pinnedAccounts: [String]? { pinned?.map(\.id) }
  var hiddenAccounts: [String]? { hidden?.map(\.id) }
}
