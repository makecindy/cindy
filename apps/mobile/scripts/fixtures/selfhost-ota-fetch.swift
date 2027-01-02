import Foundation

enum FetchCase: CaseIterable {
  case databaseCallback, controllerCallback, missing, readFailure, writeFailure, unavailable, rollback

  var hasUpdate: Bool { self != .unavailable && self != .rollback }
  var succeeds: Bool { self == .databaseCallback || self == .controllerCallback }

  func run(in root: URL) throws {
    let directory = root.appendingPathComponent(String(describing: self), isDirectory: true)
    let config = try CindyOtaJournal.prepare(storageDirectoryForTesting: directory)
    let embedded = Update(1, embedded: true)
    CindyOtaJournal.observeEmbedded(embedded)
    _ = try CindyOtaJournal.begin("release")
    if self == .writeFailure {
      try FileManager.default.moveItem(at: directory, to: root.appendingPathComponent("moved"))
    }
    let database = UpdatesDatabase(self)
    let controller = DispatchQueue(label: "fixture.controller")
    let context = ProcedureContext()
    let procedure = FetchUpdateProcedure(database: database, config: config, selectionPolicy: SelectionPolicy(),
      controllerQueue: controller, updatesDirectory: directory, logger: UpdatesLogger(), getLaunchedUpdate: { embedded },
      successBlock: { result in
        if hasUpdate { dispatchPrecondition(condition: .onQueue(controller)) }
        switch result {
        case .success(let manifest):
          JournalTests.expect(manifest["channel"] == "release", "report the response manifest")
          JournalTests.expect(CindyOtaJournal.pinned(database.row.updateId), "record candidate before success")
          context.trace.append("success")
        case .failure: context.trace.append("unavailable")
        case .rollBackToEmbedded: context.trace.append("rollback")
        case .error: context.trace.append("error")
        }
      }, errorBlock: { _ in fatalError("unexpected exception") })
    procedure.run(procedureContext: context)
    JournalTests.expect(context.done.wait(timeout: .now() + 3) == .success, "fetch timeout: \(self)")
    database.databaseQueue.sync {}
    controller.sync {}
    let expected: [String]
    switch self {
    case .databaseCallback, .controllerCallback: expected = ["success", "updated"]
    case .unavailable: expected = ["unavailable", "none"]
    case .rollback: expected = ["rollback", "embedded"]
    default: expected = ["error", "failed"]
    }
    JournalTests.expect(context.trace == ["download"] + expected + ["complete"], "fetch \(self): \(context.trace)")
    JournalTests.expect(database.reads == (hasUpdate ? 1 : 0), "lookup count: \(self)")
    JournalTests.expect(CindyOtaJournal.pinned(database.row.updateId) == succeeds, "pending state: \(self)")
    if succeeds {
      try CindyOtaJournal.prepare(storageDirectoryForTesting: directory)
      CindyOtaJournal.observeEmbedded(embedded)
      let selected = CindyOtaJournal.select([embedded, database.row], config: config)
      JournalTests.expect(selected?.update === database.row, "reboot selects stored beta identity for release response")
    }
  }
}

final class UpdatesDatabase {
  let databaseQueue = DispatchQueue(label: "fixture.database")
  let scenario: FetchCase
  let row = Update(2, channel: "beta")
  var reads = 0
  init(_ scenario: FetchCase) { self.scenario = scenario }
  func update(withId id: UUID, config: UpdatesConfig) throws -> Update? {
    dispatchPrecondition(condition: .onQueue(databaseQueue))
    reads += 1
    JournalTests.expect(id == row.updateId, "lookup by response ID")
    if scenario == .readFailure { throw CocoaError(.fileReadUnknown) }
    return scenario == .missing ? nil : row
  }
}

extension Update {
  var manifest: Update { self }
  func rawManifestJSON() -> [String: String] {
    ["channel": requestHeaders?["x-cindy-update-channel"] == "" ? "release" : "beta"]
  }
}

enum FetchUpdateResult {
  case success(manifest: [String: String]), failure, rollBackToEmbedded, error(error: Error)
}
enum UpdatesStateEvent {
  case download, downloadProgress(progress: Double), downloadError(errorMessage: String)
  case downloadCompleteWithRollback, downloadCompleteWithUpdate(manifest: [String: String]), downloadCompleteUnavailable
}
final class ProcedureContext {
  let done = DispatchSemaphore(value: 0)
  var trace: [String] = []
  func processStateEvent(_ event: UpdatesStateEvent) {
    switch event {
    case .download: trace.append("download")
    case .downloadCompleteWithUpdate(let manifest):
      JournalTests.expect(manifest["channel"] == "release", "event uses response manifest")
      trace.append("updated")
    case .downloadCompleteWithRollback: trace.append("embedded")
    case .downloadCompleteUnavailable: trace.append("none")
    case .downloadError: trace.append("failed")
    case .downloadProgress: break
    }
  }
  func onComplete() { trace.append("complete"); done.signal() }
}

protocol StateMachineProcedure {}
typealias Exception = Error
struct NoUpdateAvailableUpdateDirective {}
struct RollBackToEmbeddedUpdateDirective {}
struct UpdateResponse {
  struct Directive { let updateDirective: Any? }
  struct Manifest { let updateManifest: Update? }
  struct Headers { let manifestFilters: [String: Any]? }
  let directiveUpdateResponsePart: Directive?
  let manifestUpdateResponsePart: Manifest?
  let responseHeaderData: Headers?
}
struct Asset { let filename: String; let contentHash: String }
struct UpdatesLogger {
  func info(message: String, code: Int?, updateId: UUID?, assetId: String) {}
}
struct SelectionPolicy {
  func shouldLoadNewUpdate(_ update: Update, withLaunchedUpdate: Update?, filters: [String: Any]?) -> Bool { true }
}

final class RemoteAppLoader {
  let callbackQueue: DispatchQueue
  var assetLoadProgressBlock: ((Double) -> Void)?
  init(config: UpdatesConfig, logger: UpdatesLogger, database: UpdatesDatabase, directory: URL,
       launchedUpdate: Update?, completionQueue: DispatchQueue) {
    callbackQueue = database.scenario == .controllerCallback ? completionQueue : database.databaseQueue
  }
  func loadUpdate(fromURL: URL, onUpdateResponse: (UpdateResponse) -> Bool, asset: (Asset, Int, Int, Int) -> Void,
                  success: @escaping (UpdateResponse?) -> Void, error: (Error) -> Void) {
    callbackQueue.async { success(nil) }
  }
  static func processSuccessLoaderResult(config: UpdatesConfig, logger: UpdatesLogger, database: UpdatesDatabase,
    selectionPolicy: SelectionPolicy, launchedUpdate: Update?, directory: URL, loaderTaskQueue: DispatchQueue,
    updateResponse: UpdateResponse?, priorError: Error?, onComplete: @escaping (Update?, Error?, Bool) -> Void) {
    onComplete(database.scenario.hasUpdate ? Update(2) : nil, nil, database.scenario == .rollback)
  }
}
