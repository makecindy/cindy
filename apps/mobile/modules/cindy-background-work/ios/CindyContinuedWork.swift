import BackgroundTasks
import Foundation

@available(iOS 26.0, *)
final class CindyContinuedWork {
  static let shared = CindyContinuedWork()

  private struct Entry {
    let identifier: String
    var title: String
    var subtitle: String
    var completed: Int64 = 0
    var total: Int64 = 0
    var task: BGContinuedProcessingTask?
    var started: ((Bool) -> Void)?
    let onExpired: () -> Void
  }

  private var entries: [Int: Entry] = [:]
  private let submissions = DispatchQueue(label: "app.cindy.continued-work")

  static let identifierPrefix: String? = {
    guard let bundleId = Bundle.main.bundleIdentifier,
          let permitted = Bundle.main.object(forInfoDictionaryKey: "BGTaskSchedulerPermittedIdentifiers") as? [String] else {
      return nil
    }
    let prefix = "\(bundleId).file-download."
    return permitted.contains(prefix + "*") ? prefix : nil
  }()

  func begin(id: Int, title: String, subtitle: String, onExpired: @escaping () -> Void, started: @escaping (Bool) -> Void) {
    guard let prefix = Self.identifierPrefix else {
      started(false)
      return
    }
    let identifier = prefix + UUID().uuidString
    entries[id] = Entry(identifier: identifier, title: title, subtitle: subtitle, started: started, onExpired: onExpired)
    let registered = BGTaskScheduler.shared.register(forTaskWithIdentifier: identifier, using: .main) { [weak self] task in
      guard let self, let task = task as? BGContinuedProcessingTask else {
        task.setTaskCompleted(success: false)
        return
      }
      self.run(id: id, task: task)
    }
    guard registered else {
      settle(id: id, granted: false)
      return
    }
    let request = BGContinuedProcessingTaskRequest(identifier: identifier, title: title, subtitle: subtitle)
    request.strategy = .fail
    submissions.async { [weak self] in
      do {
        try BGTaskScheduler.shared.submit(request)
      } catch {
        DispatchQueue.main.async { self?.settle(id: id, granted: false) }
      }
    }
  }

  func update(id: Int, title: String, subtitle: String, completed: Int64, total: Int64) {
    guard var entry = entries[id] else { return }
    let renamed = entry.title != title || entry.subtitle != subtitle
    entry.title = title
    entry.subtitle = subtitle
    entry.completed = completed
    entry.total = total
    entries[id] = entry
    guard let task = entry.task else { return }
    report(entry, to: task)
    if renamed { task.updateTitle(title, subtitle: subtitle) }
  }

  func end(id: Int, success: Bool) {
    guard let entry = entries.removeValue(forKey: id) else { return }
    if let task = entry.task {
      if success {
        task.progress.completedUnitCount = task.progress.totalUnitCount
      }
      task.setTaskCompleted(success: success)
    } else {
      BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: entry.identifier)
      entry.started?(false)
    }
  }

  func endAll() {
    for id in Array(entries.keys) { end(id: id, success: false) }
  }

  private func run(id: Int, task: BGContinuedProcessingTask) {
    guard var entry = entries[id] else {
      task.setTaskCompleted(success: false)
      return
    }
    entry.task = task
    entries[id] = entry
    report(entry, to: task)
    task.expirationHandler = { [weak self] in
      DispatchQueue.main.async {
        guard let self, let entry = self.entries.removeValue(forKey: id) else { return }
        entry.onExpired()
        task.setTaskCompleted(success: false)
      }
    }
    settle(id: id, granted: true)
  }

  private func report(_ entry: Entry, to task: BGContinuedProcessingTask) {
    task.progress.totalUnitCount = max(entry.total, 1)
    task.progress.completedUnitCount = min(entry.completed, max(entry.total, 1))
  }

  private func settle(id: Int, granted: Bool) {
    guard let started = entries[id]?.started else { return }
    if granted {
      entries[id]?.started = nil
    } else {
      entries.removeValue(forKey: id)
    }
    started(granted)
  }
}
