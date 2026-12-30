import Foundation

struct Manifest {
  func rawManifestJSON() -> String { "manifest" }
}
struct Update {
  let updateId = UUID()
  let manifest = Manifest()
}
final class Database {
  let databaseQueue = DispatchQueue(label: "fetch-test.database")
  var missing = false
  func update(withId: UUID, config: Int) throws -> Update? {
    dispatchPrecondition(condition: .onQueue(databaseQueue))
    return missing ? nil : Update()
  }
}
enum FetchUpdateResult {
  case success(manifest: String)
  case error(error: Error)
}
enum Event {
  case downloadError(errorMessage: String)
  case downloadCompleteWithUpdate(manifest: String)
}
final class Context {
  var events: [String] = []
  let finished = DispatchSemaphore(value: 0)
  func processStateEvent(_ event: Event) {
    switch event {
    case .downloadError: events.append("error-event")
    case .downloadCompleteWithUpdate: events.append("success-event")
    }
  }
  func onComplete() { events.append("complete"); finished.signal() }
}
enum CindyOtaJournal {
  static var shouldFail = false
  static func downloaded(_ update: Update, config: Int) throws {
    if shouldFail { throw NSError(domain: "test", code: 1) }
  }
}
final class Procedure {
  let database = Database()
  let config = 0
  let procedureContext = Context()
  func successBlock(_ result: FetchUpdateResult) {
    switch result {
    case .success: procedureContext.events.append("success")
    case .error: procedureContext.events.append("error")
    }
  }
  func run() {
    let updateToLaunch: Update? = Update()
    let procedureContext = self.procedureContext
    // FETCH_COMPLETION_BRANCH
    fatalError("missing update")
  }
}

@main struct Tests {
  static func main() {
    for onQueue in [false, true] {
      for failure in ["none", "missing", "journal"] {
        let procedure = Procedure()
        procedure.database.missing = failure == "missing"
        CindyOtaJournal.shouldFail = failure == "journal"
        if onQueue {
          procedure.database.databaseQueue.async { procedure.run() }
        } else {
          procedure.run()
        }
        guard procedure.procedureContext.finished.wait(timeout: .now() + 3) == .success else {
          fatalError("fetch completion timed out: onQueue=\(onQueue), failure=\(failure)")
        }
        let expected = failure == "none" ? ["success", "success-event", "complete"] : ["error", "error-event", "complete"]
        precondition(procedure.procedureContext.events == expected)
      }
    }
    print("PASS: fetch completion from database and external queues, including journal and lookup failures")
  }
}
