import Foundation
import Darwin

// Compiled into both the app module and generated share extension. Never unlink
// the lock file: all processes must continue locking the same inode.
enum IncomingShareSlot {
  static let key = "expo-sharing"
  static let rejectedKey = "cindy-rejected-incoming-share"

  // Main-app storage is independent of the App Group lock/synchronization that
  // may be unavailable during logout. Persist before attempting that cleanup.
  static func reject(_ expected: Data, in defaults: UserDefaults = .standard) throws {
    defaults.set(expected, forKey: rejectedKey)
    guard defaults.synchronize() else { throw POSIXError(.EIO) }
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
    // Finish the rejection even when a previous attempt already cleared the slot.
    try removeRejection(expected, from: rejections)
    return cleared
  }

  static func read(_ snapshot: Data?, rejections: UserDefaults = .standard,
                   clear: (Data) throws -> Bool) -> Data? {
    guard var rejected = rejections.data(forKey: rejectedKey) else { return snapshot }
    if rejected.isEmpty, let snapshot {
      // Pin the recovered bytes before cleanup. Later, different shares remain
      // eligible even if clearing this old slot fails again.
      do { try reject(snapshot, in: rejections) } catch { return nil }
      rejected = snapshot
    }
    if let snapshot, snapshot == rejected {
      // Retry clearing, but never return rejected bytes even if it still fails.
      do { _ = try clear(snapshot) } catch { return nil }
    }
    // Empty/replaced snapshots are safe too, but a failed flush must leave a
    // marker in this process so subsequent reads can retry its durable removal.
    try? removeRejection(rejected, from: rejections)
    return snapshot == rejected ? nil : snapshot
  }

  private static func removeRejection(_ rejected: Data, from defaults: UserDefaults) throws {
    defaults.removeObject(forKey: rejectedKey)
    guard defaults.synchronize() else {
      defaults.set(rejected, forKey: rejectedKey)
      throw POSIXError(.EIO)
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

  // Identity belongs to one system-share invocation, not its text or URL.
  // Legacy array snapshots remain readable by the JS adapter after upgrading.
  static func makeSnapshot(_ data: Data) throws -> Data {
    let payloads = try JSONSerialization.jsonObject(with: data)
    guard payloads is [[String: Any]] else { throw POSIXError(.EINVAL) }
    return try JSONSerialization.data(withJSONObject: [
      "version": 1, "id": UUID().uuidString, "payloads": payloads,
    ])
  }

  static func write(_ data: Data, group: String) throws {
    let snapshot = try makeSnapshot(data)
    try withStorage(group: group) { try $0.replace(with: snapshot) }
  }
}
