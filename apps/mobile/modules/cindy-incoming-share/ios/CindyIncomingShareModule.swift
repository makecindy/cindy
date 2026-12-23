import ExpoModulesCore
import UIKit

public final class CindyIncomingShareModule: Module {
  private final class LockOperationLifetime: Sendable {
    private let lock = NSLock()
    private nonisolated(unsafe) var expired = false

    func expire() {
      lock.lock()
      expired = true
      lock.unlock()
    }

    func check() throws {
      lock.lock()
      defer { lock.unlock() }
      if expired { throw POSIXError(.ECANCELED) }
    }
  }

  private var group: String {
    get throws {
      guard let value = Bundle.main.object(forInfoDictionaryKey: "ExpoShareIntoAppGroupId") as? String
      else { throw POSIXError(.ENOENT) }
      return value
    }
  }

  private func withBackgroundLockGuard<T>(
    wait: Bool, retryTimeoutMs: Int = 0, _ operation: (IncomingShareSlot.Storage) throws -> T
  ) throws -> T {
    let group = try self.group
    let lifetime = LockOperationLifetime()
    let task = UIApplication.shared.beginBackgroundTask(withName: "CindyIncomingShareLock") {
      lifetime.expire()
    }
    guard task != .invalid else { throw POSIXError(.ECANCELED) }
    defer { UIApplication.shared.endBackgroundTask(task) }
    return try IncomingShareSlot.withStorage(
      group: group, wait: wait, retryTimeoutMs: retryTimeoutMs, checkCancellation: lifetime.check, operation
    )
  }

  public func definition() -> ModuleDefinition {
    Name("CindyIncomingShare")
    AsyncFunction("shareFiles") { (urls: [URL], promise: Promise) in
      let cache = try FileManager.default.url(for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: false)
        .appendingPathComponent("remote-media-share").resolvingSymlinksInPath()
      guard (2...20).contains(urls.count), urls.allSatisfy({ url in
        url.isFileURL && url.resolvingSymlinksInPath().deletingLastPathComponent().deletingLastPathComponent().path == cache.path
          && (try? url.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true
      }), let presenter = self.appContext?.utilities?.currentViewController(),
        presenter.view.window != nil, !presenter.isBeingDismissed, presenter.presentedViewController == nil
      else { throw POSIXError(.EINVAL) }
      let sheet = UIActivityViewController(activityItems: urls, applicationActivities: nil)
      sheet.completionWithItemsHandler = { _, _, _, error in
        if let error { promise.reject(error) } else { promise.resolve(nil) }
      }
      if let popover = sheet.popoverPresentationController {
        popover.sourceView = presenter.view
        popover.sourceRect = CGRect(x: presenter.view.bounds.midX, y: presenter.view.bounds.midY, width: 1, height: 1)
        popover.permittedArrowDirections = []
      }
      presenter.present(sheet, animated: true)
    }.runOnQueue(.main)

    let read = { (wait: Bool) throws -> String? in
      try self.withBackgroundLockGuard(wait: wait) { storage in
        IncomingShareSlot.read(try storage.snapshot()) {
          try storage.clear($0)
        }.flatMap { String(data: $0, encoding: .utf8) }
      }
    }
    let ioQueue = DispatchQueue(label: "cindy.incoming-share.read")
    let clear = { (expected: String, wait: Bool, retryTimeoutMs: Int) throws -> Bool in
      try self.withBackgroundLockGuard(wait: wait, retryTimeoutMs: retryTimeoutMs) { storage in
        try storage.clear(Data(expected.utf8))
      }
    }
    let discard = { (expected: String, wait: Bool, retryTimeoutMs: Int) throws -> Bool in
      let bytes = Data(expected.utf8)
      return try IncomingShareSlot.discard(bytes) { expected in
        try self.withBackgroundLockGuard(wait: wait, retryTimeoutMs: retryTimeoutMs) { storage in
          try storage.clear(expected)
        }
      }
    }
    let completeDiscard = { (expected: String) throws -> Bool in
      let bytes = Data(expected.utf8)
      return try IncomingShareSlot.completeDiscard(bytes) { expected in
        try self.withBackgroundLockGuard(wait: true) { storage in
          guard IncomingShareSlot.isRejected(expected) else { return false }
          return try storage.clear(expected)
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
