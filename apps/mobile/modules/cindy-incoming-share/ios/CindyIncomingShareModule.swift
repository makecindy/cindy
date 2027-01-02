import ExpoModulesCore
import UIKit

private func incomingShareFailureException(_ error: Error) -> Exception {
  let info = IncomingShareFailure.info(for: error)
  return Exception(
    name: "IncomingShareError",
    description: info.description,
    code: info.code
  )
}

private final class CindyIncomingShareUpdateBridge: @unchecked Sendable {
  static let shared = CindyIncomingShareUpdateBridge()
  private let lock = NSLock()
  private var pendingUpdate = false
  private var observer: (() -> Void)?

  func notifyUpdated() {
    let callback: (() -> Void)?
    lock.lock()
    if let observer {
      callback = observer
    } else {
      pendingUpdate = true
      callback = nil
    }
    lock.unlock()
    if let callback {
      DispatchQueue.main.async { callback() }
    }
  }

  func clearPendingUpdate() {
    lock.lock()
    pendingUpdate = false
    lock.unlock()
  }

  func setObserver(_ handler: (() -> Void)?) {
    let shouldFlush: Bool
    lock.lock()
    observer = handler
    if handler != nil && pendingUpdate {
      pendingUpdate = false
      shouldFlush = true
    } else {
      shouldFlush = false
    }
    lock.unlock()
    if shouldFlush, let handler {
      DispatchQueue.main.async { handler() }
    }
  }
}

private final class OpenFileLifetime: @unchecked Sendable {
  private let lock = NSLock()
  private var expired = false
  private var backgroundTimeEnded = false
  private var taskId: UIBackgroundTaskIdentifier = .invalid
  private weak var coordinator: NSFileCoordinator?

  func setTask(_ id: UIBackgroundTaskIdentifier) {
    var shouldEndImmediately = false
    lock.lock()
    if expired {
      shouldEndImmediately = id != .invalid
    } else {
      taskId = id
    }
    lock.unlock()
    if shouldEndImmediately {
      DispatchQueue.main.async { UIApplication.shared.endBackgroundTask(id) }
    }
  }

  func setCoordinator(_ next: NSFileCoordinator?) {
    var cancelImmediately = false
    lock.lock()
    if expired {
      coordinator = nil
      cancelImmediately = next != nil
    } else {
      coordinator = next
    }
    lock.unlock()
    if cancelImmediately {
      next?.cancel()
    }
  }

  func cancel() {
    let activeCoordinator: NSFileCoordinator?
    lock.lock()
    expired = true
    activeCoordinator = coordinator
    coordinator = nil
    lock.unlock()
    activeCoordinator?.cancel()
  }

  func expire(on app: UIApplication) {
    let activeCoordinator: NSFileCoordinator?
    let activeTaskId: UIBackgroundTaskIdentifier
    lock.lock()
    expired = true
    backgroundTimeEnded = true
    activeCoordinator = coordinator
    coordinator = nil
    activeTaskId = taskId
    taskId = .invalid
    lock.unlock()
    activeCoordinator?.cancel()
    if activeTaskId != .invalid {
      app.endBackgroundTask(activeTaskId)
    }
  }

  func endTask(on app: UIApplication) {
    let activeTaskId: UIBackgroundTaskIdentifier
    lock.lock()
    activeTaskId = taskId
    taskId = .invalid
    lock.unlock()
    if activeTaskId != .invalid {
      DispatchQueue.main.async { app.endBackgroundTask(activeTaskId) }
    }
  }

  func isExpired() -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return expired
  }

  func didBackgroundTimeEnd() -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return backgroundTimeEnded
  }

  func check() throws {
    if isExpired() { throw POSIXError(.ECANCELED) }
  }
}

public final class CindyIncomingShareModule: Module {
  deinit {
    CindyIncomingShareUpdateBridge.shared.setObserver(nil)
  }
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
    Events("onIncomingShareUpdated")

    OnStartObserving("onIncomingShareUpdated") {
      CindyIncomingShareUpdateBridge.shared.setObserver { [weak self] in
        self?.sendEvent("onIncomingShareUpdated", [:])
      }
    }

    OnStopObserving("onIncomingShareUpdated") {
      CindyIncomingShareUpdateBridge.shared.setObserver(nil)
    }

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
      do {
        return try self.withBackgroundLockGuard(wait: wait) { storage in
          IncomingShareSlot.read(try storage.snapshot()) {
            try storage.clear($0)
          }.flatMap { String(data: $0, encoding: .utf8) }
        }
      } catch {
        throw incomingShareFailureException(error)
      }
    }
    let ioQueue = DispatchQueue(label: "cindy.incoming-share.read")
    let clear = { (expected: String, wait: Bool, retryTimeoutMs: Int) throws -> Bool in
      do {
        return try self.withBackgroundLockGuard(wait: wait, retryTimeoutMs: retryTimeoutMs) { storage in
          try storage.clear(Data(expected.utf8))
        }
      } catch {
        throw incomingShareFailureException(error)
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
    Function("cancelPendingImports") { () -> Void in
      IncomingShareOpenFileGate.shared.invalidatePending()
      CindyIncomingShareUpdateBridge.shared.clearPendingUpdate()
      _ = IncomingShareOpenFileFailureNotice.shared.consume()
    }
    Function("discardSnapshot") { (expected: String) throws -> Bool in try discard(expected, false, 150) }
    AsyncFunction("completeDiscardSnapshotAsync") { (expected: String) throws -> Bool in try completeDiscard(expected) }
      .runOnQueue(ioQueue)
    Function("consumeOpenFileFailure") { () -> Bool in
      IncomingShareOpenFileFailureNotice.shared.consume()
    }
    Function("consumeOpenFileFailureReason") { () -> String? in
      IncomingShareOpenFileFailureNotice.shared.consumeReason()
    }
    Function("getShareContainerUri") { () -> String? in
      guard let group = try? self.group,
            let url = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)
      else { return nil }
      return url.absoluteString
    }
  }
}

public final class CindyIncomingShareAppDelegateSubscriber: ExpoAppDelegateSubscriber {
  private static let openFileQueue = DispatchQueue(label: "cindy.incoming-share.open-file", qos: .userInitiated)

  public func application(
    _ app: UIApplication,
    open url: URL,
    options: [UIApplication.OpenURLOptionsKey: Any] = [:]
  ) -> Bool {
    guard url.isFileURL else { return false }
    let lifetime = OpenFileLifetime()
    let importToken = IncomingShareOpenFileGate.shared.begin {
      lifetime.cancel()
    }
    guard let group = Bundle.main.object(forInfoDictionaryKey: "ExpoShareIntoAppGroupId") as? String,
          let containerURL = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group) else {
      NSLog("[CindyShare] open file failed (missing_app_group)")
      Self.openFileQueue.async {
        defer { importToken.finish() }
        if importToken.isCancelled { return }
        IncomingShareOpenFileIntake.report(.failed("missing_app_group"), to: .shared) {
          if !importToken.isCancelled {
            CindyIncomingShareUpdateBridge.shared.notifyUpdated()
          }
        }
      }
      return true
    }

    let accessed = url.startAccessingSecurityScopedResource()
    let task = app.beginBackgroundTask(withName: "CindyIncomingShareOpenFile") {
      lifetime.expire(on: app)
    }
    lifetime.setTask(task)
    let homeURL = URL(fileURLWithPath: NSHomeDirectory(), isDirectory: true)
    let tempURL = FileManager.default.temporaryDirectory
    let inboxURL = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first?
      .appendingPathComponent("Inbox", isDirectory: true)
    let tempInboxURL = IncomingShareOpenFileIntake.systemTempInboxDir(
      temporaryDirectory: tempURL, bundleIdentifier: Bundle.main.bundleIdentifier
    )
    let privateRoots = [homeURL, tempURL, containerURL]

    Self.openFileQueue.async {
      defer {
        importToken.finish()
        if accessed { url.stopAccessingSecurityScopedResource() }
        lifetime.endTask(on: app)
      }
      let isImportCancelled = {
        lifetime.isExpired() || importToken.isCancelled
      }
      let checkImportCancellation = {
        try lifetime.check()
        try importToken.check()
      }
      let outcome = IncomingShareOpenFileIntake.importFile(
        from: url,
        containerDir: containerURL,
        privateRoots: privateRoots,
        tempInboxDir: tempInboxURL,
        allowedInboxDir: inboxURL,
        isCancelled: isImportCancelled,
        onCoordinatorChange: lifetime.setCoordinator
      ) { encoded in
        try checkImportCancellation()
        let snapshot = try IncomingShareSlot.makeSnapshot(encoded)
        try IncomingShareSlot.withStorage(group: group, wait: true, checkCancellation: checkImportCancellation) { storage in
          try checkImportCancellation()
          try storage.replace(with: snapshot)
          if isImportCancelled() {
            _ = try? storage.clear(snapshot)
            throw POSIXError(.ECANCELED)
          }
        }
      }
      if case .failed(let reason) = outcome {
        NSLog("[CindyShare] open file failed (%@)", reason)
      }
      if importToken.isCancelled { return }
      IncomingShareOpenFileIntake.report(
        outcome, backgroundTimeExpired: lifetime.didBackgroundTimeEnd(), to: .shared
      ) {
        if !importToken.isCancelled {
          CindyIncomingShareUpdateBridge.shared.notifyUpdated()
        }
      }
    }
    return true
  }
}
