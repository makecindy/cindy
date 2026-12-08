import ExpoModulesCore
import UIKit

public final class CindyIncomingShareModule: Module {
  private var group: String {
    get throws {
      guard let value = Bundle.main.object(forInfoDictionaryKey: "ExpoShareIntoAppGroupId") as? String
      else { throw POSIXError(.ENOENT) }
      return value
    }
  }

  private func withBackgroundLockGuard<T>(_ operation: () throws -> T) throws -> T {
    let lock = NSLock()
    var taskId: UIBackgroundTaskIdentifier = .invalid
    let endTask = {
      lock.lock()
      let current = taskId
      taskId = .invalid
      lock.unlock()
      if current != .invalid {
        UIApplication.shared.endBackgroundTask(current)
      }
    }
    let started = UIApplication.shared.beginBackgroundTask(withName: "CindyIncomingShareLock") {
      endTask()
    }
    lock.lock()
    taskId = started
    lock.unlock()
    defer { endTask() }
    return try operation()
  }

  public func definition() -> ModuleDefinition {
    Name("CindyIncomingShare")
    let read = { (wait: Bool) throws -> String? in
      try self.withBackgroundLockGuard {
        try IncomingShareSlot.withStorage(group: self.group, wait: wait) { storage in
          try IncomingShareSlot.read(storage.snapshot()) {
            try storage.clear($0)
          }.flatMap { String(data: $0, encoding: .utf8) }
        }
      }
    }
    let ioQueue = DispatchQueue(label: "cindy.incoming-share.read")
    let clear = { (expected: String, wait: Bool, retryTimeoutMs: Int) throws -> Bool in
      try self.withBackgroundLockGuard {
        try IncomingShareSlot.withStorage(group: self.group, wait: wait, retryTimeoutMs: retryTimeoutMs) { storage in
          try storage.clear(Data(expected.utf8))
        }
      }
    }
    let discard = { (expected: String, wait: Bool, retryTimeoutMs: Int) throws -> Bool in
      let bytes = Data(expected.utf8)
      return try self.withBackgroundLockGuard {
        try IncomingShareSlot.discard(bytes) { expected in
          try IncomingShareSlot.withStorage(group: self.group, wait: wait, retryTimeoutMs: retryTimeoutMs) { storage in
            try storage.clear(expected)
          }
        }
      }
    }
    let completeDiscard = { (expected: String) throws -> Bool in
      let bytes = Data(expected.utf8)
      return try self.withBackgroundLockGuard {
        try IncomingShareSlot.completeDiscard(bytes) { expected in
          try IncomingShareSlot.withStorage(group: self.group, wait: true, retryTimeoutMs: 0) { storage in
            guard IncomingShareSlot.isRejected(expected) else { return false }
            return try storage.clear(expected)
          }
        }
      }
    }
    Function("readSnapshot") { () throws -> String? in try read(false) }
    AsyncFunction("readSnapshotAsync") { () throws -> String? in try read(true) }
      .runOnQueue(ioQueue)
    Function("clearSnapshot") { (expected: String) throws -> Bool in try clear(expected, false, 150) }
    AsyncFunction("clearSnapshotAsync") { (expected: String) throws -> Bool in try clear(expected, true, 0) }
      .runOnQueue(ioQueue)
    Function("rejectUnreadableSnapshot") { () throws -> Void in
      try IncomingShareSlot.rejectUnreadable()
    }
    Function("discardSnapshot") { (expected: String) throws -> Bool in try discard(expected, false, 150) }
    AsyncFunction("completeDiscardSnapshotAsync") { (expected: String) throws -> Bool in try completeDiscard(expected) }
      .runOnQueue(ioQueue)
    Function("getShareContainerUri") { () -> String? in
      guard let group = try? self.group,
            let url = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)
      else { return nil }
      return url.absoluteString
    }
  }
}
