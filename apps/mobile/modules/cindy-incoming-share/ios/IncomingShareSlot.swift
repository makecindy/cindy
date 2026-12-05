import Foundation
import Darwin

// Compiled into both the app module and generated share extension. Never unlink
// the lock file: all processes must continue locking the same inode.
enum IncomingShareSlot {
  static let key = "expo-sharing"
  static let rejectedKey = "cindy-rejected-incoming-share"
  // Serializes main-app rejection tombstone updates across JS and ioQueue threads.
  // Always acquired after any App Group flock (never before), so lock order is fixed.
  private static let rejectionLock = NSLock()

  private static func withRejectionLock<T>(_ operation: () throws -> T) rethrows -> T {
    rejectionLock.lock()
    defer { rejectionLock.unlock() }
    return try operation()
  }

  private static func currentRejection(in defaults: UserDefaults) -> Data? {
    withRejectionLock {
      defaults.data(forKey: rejectedKey)
    }
  }

  static func isRejected(_ expected: Data, in defaults: UserDefaults = .standard) -> Bool {
    currentRejection(in: defaults) == expected
  }

  // Main-app storage is independent of the App Group lock/synchronization that
  // may be unavailable during logout. Persist before attempting that cleanup.
  static func reject(_ expected: Data, in defaults: UserDefaults = .standard) throws {
    try withRejectionLock {
      defaults.set(expected, forKey: rejectedKey)
      guard defaults.synchronize() else { throw POSIXError(.EIO) }
    }
  }

  private static func replaceRejection(_ current: Data, with next: Data, in defaults: UserDefaults) throws -> Bool {
    try withRejectionLock {
      guard defaults.data(forKey: rejectedKey) == current else { return false }
      defaults.set(next, forKey: rejectedKey)
      guard defaults.synchronize() else { throw POSIXError(.EIO) }
      return true
    }
  }

  // An empty marker cannot be a JSON payload. It rejects the first readable
  // slot after an account transition whose App Group read failed, across restart.
  static func rejectUnreadable(in defaults: UserDefaults = .standard) throws {
    try reject(Data(), in: defaults)
  }

  static func discard(_ expected: Data, rejections: UserDefaults = .standard,
                      clear: (Data) throws -> Bool) throws -> Bool {
    try reject(expected, in: rejections)
    let cleared = try clear(expected)
    // A false comparison also means the old bytes are absent or replaced.
    // Finish the rejection only if no newer fence superseded it concurrently.
    _ = try removeRejection(expected, from: rejections)
    return cleared
  }

  // Completes an already-tombstoned discard off-thread without overwriting or
  // clearing a newer account-boundary fence written while waiting on the slot lock.
  static func completeDiscard(_ expected: Data, rejections: UserDefaults = .standard,
                              clear: (Data) throws -> Bool) throws -> Bool {
    guard isRejected(expected, in: rejections) else { return false }
    let cleared = try clear(expected)
    _ = try removeRejection(expected, from: rejections)
    return cleared
  }

  static func read(_ snapshot: Data?, rejections: UserDefaults = .standard,
                   clear: (Data) throws -> Bool) -> Data? {
    guard var rejected = currentRejection(in: rejections) else { return snapshot }
    if rejected.isEmpty, let snapshot {
      // Pin the recovered bytes before cleanup. Later, different shares remain
      // eligible even if clearing this old slot fails again.
      do {
        guard try replaceRejection(Data(), with: snapshot, in: rejections) else { return nil }
      } catch { return nil }
      rejected = snapshot
    }
    if let snapshot, snapshot == rejected {
      // Retry clearing, but never return rejected bytes even if it still fails.
      do { _ = try clear(snapshot) } catch { return nil }
    }
    // Empty/replaced snapshots are safe too, but a failed flush must leave a
    // marker in this process so subsequent reads can retry its durable removal.
    // If a newer fence superseded `rejected` concurrently, keep it and fail closed.
    let keptNewerFence: Bool
    do {
      keptNewerFence = !(try removeRejection(rejected, from: rejections))
    } catch {
      keptNewerFence = false
    }
    if keptNewerFence { return nil }
    return snapshot == rejected ? nil : snapshot
  }

  private static func removeRejection(_ rejected: Data, from defaults: UserDefaults) throws -> Bool {
    try withRejectionLock {
      guard let current = defaults.data(forKey: rejectedKey) else { return true }
      guard current == rejected else { return false }
      defaults.removeObject(forKey: rejectedKey)
      guard defaults.synchronize() else {
        defaults.set(rejected, forKey: rejectedKey)
        throw POSIXError(.EIO)
      }
      return true
    }
  }

  static func withLock<T>(at url: URL, wait: Bool = true, retryTimeoutMs: Int = 0, _ operation: () throws -> T) throws -> T {
    let fd = open(url.path, O_CREAT | O_RDWR, S_IRUSR | S_IWUSR)
    guard fd >= 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
    defer { close(fd) }
    // Synchronous JS callers must never block indefinitely behind the extension process,
    // but an explicit short retry window absorbs brief contention with background reads.
    if wait {
      guard flock(fd, LOCK_EX) == 0 else {
        throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
      }
    } else {
      let deadline = retryTimeoutMs > 0
        ? DispatchTime.now().uptimeNanoseconds + UInt64(retryTimeoutMs) * 1_000_000
        : 0
      while flock(fd, LOCK_EX | LOCK_NB) != 0 {
        let code = errno
        if (code == EWOULDBLOCK || code == EAGAIN) && deadline > 0 && DispatchTime.now().uptimeNanoseconds < deadline {
          usleep(5_000)
          continue
        }
        throw POSIXError(POSIXErrorCode(rawValue: code) ?? .EIO)
      }
    }
    defer { flock(fd, LOCK_UN) }
    return try operation()
  }

  // Accessed under the shared lock. A zero-length file means the current slot
  // has been consumed. It prevents a stale defaults value from resurfacing.
  struct Storage {
    let file: URL
    let group: String

    func snapshot() throws -> Data? {
      do {
        let bytes = try Data(contentsOf: file)
        return bytes.isEmpty ? nil : bytes
      } catch let error as CocoaError where error.code == .fileReadNoSuchFile {
        guard let legacy = UserDefaults(suiteName: group) else { throw POSIXError(.ENOENT) }
        return legacy.data(forKey: IncomingShareSlot.key)
      }
    }

    func replace(with bytes: Data) throws {
      try bytes.write(to: file, options: .atomic)
      // Older versions stored the snapshot in shared preferences. The file is
      // authoritative once published, even if preferences are unavailable.
      UserDefaults(suiteName: group)?.removeObject(forKey: IncomingShareSlot.key)
    }

    func clear(_ expected: Data) throws -> Bool {
      guard try snapshot() == expected else { return false }
      try replace(with: Data())
      return true
    }
  }

  static func withStorage<T>(group: String, wait: Bool = true, retryTimeoutMs: Int = 0, _ operation: (Storage) throws -> T) throws -> T {
    guard let root = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group) else {
      throw POSIXError(.ENOENT)
    }
    return try withLock(at: root.appendingPathComponent(".cindy-incoming-share.lock"), wait: wait, retryTimeoutMs: retryTimeoutMs) {
      try operation(Storage(file: root.appendingPathComponent(".cindy-incoming-share.json"), group: group))
    }
  }

  static func makeCancelledSnapshot(_ expected: Data) throws -> Data {
    guard var object = try JSONSerialization.jsonObject(with: expected) as? [String: Any],
          object["version"] as? Int == 1,
          object["id"] is String,
          object["payloads"] is [[String: Any]]
    else { throw POSIXError(.EINVAL) }
    object["cancelled"] = true
    return try JSONSerialization.data(withJSONObject: object)
  }

  // Mark an unclaimed snapshot cancelled without deleting its copied files from
  // the extension process. The main app may already hold this batch in memory;
  // only the main app invalidates the batch and reclaims its files.
  static func cancel(_ expected: Data, in storage: Storage) throws -> Bool {
    guard try storage.snapshot() == expected else { return false }
    try storage.replace(with: makeCancelledSnapshot(expected))
    return true
  }

  // Identity belongs to one system-share invocation, not its text or URL.
  // Legacy array snapshots remain readable by the JS adapter after upgrading.
  static func makeSnapshot(_ data: Data) throws -> Data {
    let payloads = try JSONSerialization.jsonObject(with: data)
    guard payloads is [[String: Any]] else { throw POSIXError(.EINVAL) }
    return try JSONSerialization.data(withJSONObject: [
      "version": 1,
      "id": UUID().uuidString,
      "createdAt": Int64((Date().timeIntervalSince1970 * 1000).rounded()),
      "payloads": payloads,
    ])
  }

  @discardableResult
  static func write(_ data: Data, group: String) throws -> Data {
    let snapshot = try makeSnapshot(data)
    try withStorage(group: group) { try $0.replace(with: snapshot) }
    return snapshot
  }
}
