import Foundation
import UIKit

public enum CindyShortcutBridgeError: Error, Sendable {
  case deviceLocked
  case timedOut
  case cancelled
  case invalidResponse
}

public final class CindyShortcutsBridge: @unchecked Sendable {
  public static let shared = CindyShortcutsBridge()

  private struct PendingRequest {
    let id: String
    let payload: [String: Any]
    let continuation: CheckedContinuation<[String: Any], Error>
    let timeoutWork: DispatchWorkItem
  }

  private let lock = NSLock()
  private var pendingForegroundActions: [[String: Any]] = []
  private var pendingRequests: [String: PendingRequest] = [:]
  private var foregroundObserver: (([String: Any]) -> Void)?
  private var requestObserver: (([String: Any]) -> Void)?
  private var cancellationObserver: ((String) -> Void)?
  private var catalogChangedHook: (() -> Void)?

  private init() {}

  public func setForegroundObserver(_ observer: (([String: Any]) -> Void)?) {
    lock.lock()
    foregroundObserver = observer
    let drained = observer != nil ? pendingForegroundActions : []
    if observer != nil {
      pendingForegroundActions.removeAll()
    }
    lock.unlock()
    if let observer {
      for action in drained {
        observer(action)
      }
    }
  }

  public func setRequestObserver(_ observer: (([String: Any]) -> Void)?) {
    lock.lock()
    requestObserver = observer
    let payloads = observer != nil ? pendingRequests.values.map(\.payload) : []
    lock.unlock()
    if let observer {
      for payload in payloads {
        observer(payload)
      }
    }
  }

  public func setCancellationObserver(_ observer: ((String) -> Void)?) {
    lock.lock()
    cancellationObserver = observer
    lock.unlock()
  }

  public func setCatalogChangedHook(_ hook: (() -> Void)?) {
    lock.lock()
    catalogChangedHook = hook
    lock.unlock()
  }

  public func notifyCatalogChanged() {
    lock.lock()
    let hook = catalogChangedHook
    lock.unlock()
    hook?()
  }

  public func enqueueForegroundAction(_ action: [String: Any]) {
    var enriched = action
    if enriched["id"] == nil {
      enriched["id"] = UUID().uuidString
    }
    if enriched["createdAtMs"] == nil {
      enriched["createdAtMs"] = Date().timeIntervalSince1970 * 1000
    }
    lock.lock()
    let observer = foregroundObserver
    if observer == nil {
      pendingForegroundActions = [enriched]
    }
    lock.unlock()
    observer?(enriched)
  }

  public func consumePendingForegroundActions() -> [[String: Any]] {
    lock.lock()
    let items = pendingForegroundActions
    pendingForegroundActions.removeAll()
    lock.unlock()
    return items
  }

  public func consumePendingRequests() -> [[String: Any]] {
    lock.lock()
    let items = pendingRequests.values.map(\.payload)
    lock.unlock()
    return items
  }

  public func isRequestPending(id: String) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return pendingRequests[id] != nil
  }

  public func resolveRequest(id: String, result: [String: Any]) {
    lock.lock()
    let pending = pendingRequests.removeValue(forKey: id)
    lock.unlock()
    guard let pending else { return }
    pending.timeoutWork.cancel()
    pending.continuation.resume(returning: result)
  }

  public func cancelRequest(id: String, error: Error = CindyShortcutBridgeError.cancelled) {
    lock.lock()
    let pending = pendingRequests.removeValue(forKey: id)
    let observer = cancellationObserver
    lock.unlock()
    guard let pending else { return }
    pending.timeoutWork.cancel()
    observer?(id)
    pending.continuation.resume(throwing: error)
  }

  public func performBackgroundRequest(
    id: String = UUID().uuidString,
    kind: String,
    payload: [String: Any],
    timeoutSeconds: TimeInterval = 24
  ) async throws -> [String: Any] {
    guard !Task.isCancelled else { throw CindyShortcutBridgeError.cancelled }
    let unlocked = await MainActor.run { UIApplication.shared.isProtectedDataAvailable }
    guard unlocked else {
      throw CindyShortcutBridgeError.deviceLocked
    }

    await MainActor.run {
      CindyShortcutsBootstrap.ensureStarted()
    }

    var requestPayload = payload
    requestPayload["id"] = id
    requestPayload["kind"] = kind
    requestPayload["createdAtMs"] = Date().timeIntervalSince1970 * 1000

    return try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<[String: Any], Error>) in
        let timeoutWork = DispatchWorkItem { [weak self] in
          self?.cancelRequest(id: id, error: CindyShortcutBridgeError.timedOut)
        }
        let pending = PendingRequest(
          id: id,
          payload: requestPayload,
          continuation: continuation,
          timeoutWork: timeoutWork
        )
        lock.lock()
        if Task.isCancelled {
          lock.unlock()
          continuation.resume(throwing: CindyShortcutBridgeError.cancelled)
          return
        }
        pendingRequests[id] = pending
        let observer = requestObserver
        lock.unlock()

        DispatchQueue.global(qos: .userInitiated).asyncAfter(
          deadline: .now() + max(1, timeoutSeconds),
          execute: timeoutWork
        )
        observer?(requestPayload)
      }
    } onCancel: {
      self.cancelRequest(id: id, error: CindyShortcutBridgeError.cancelled)
    }
  }
}
