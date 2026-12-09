import Foundation
import Darwin

enum IncomingShareSlot {
  static let key = "expo-sharing"
  static let rejectedKey = "cindy-rejected-incoming-share"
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

  static func rejectUnreadable(in defaults: UserDefaults = .standard) throws {
    try reject(Data(), in: defaults)
  }

  static func discard(_ expected: Data, rejections: UserDefaults = .standard,
                      clear: (Data) throws -> Bool) throws -> Bool {
    try reject(expected, in: rejections)
    let cleared = try clear(expected)
    _ = try removeRejection(expected, from: rejections)
    return cleared
  }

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
      do {
        guard try replaceRejection(Data(), with: snapshot, in: rejections) else { return nil }
      } catch { return nil }
      rejected = snapshot
    }
    if let snapshot, snapshot == rejected {
      do { _ = try clear(snapshot) } catch { return nil }
    }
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

  static func withLock<T>(at url: URL, wait: Bool = true, retryTimeoutMs: Int = 0,
                          checkCancellation: (() throws -> Void)? = nil, _ operation: () throws -> T) throws -> T {
    try checkCancellation?()
    let fd = open(url.path, O_CREAT | O_RDWR, S_IRUSR | S_IWUSR)
    guard fd >= 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
    defer { close(fd) }
    if wait && checkCancellation == nil {
      guard flock(fd, LOCK_EX) == 0 else {
        throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
      }
    } else {
      let deadline = retryTimeoutMs > 0
        ? DispatchTime.now().uptimeNanoseconds + UInt64(retryTimeoutMs) * 1_000_000
        : 0
      while true {
        try checkCancellation?()
        if flock(fd, LOCK_EX | LOCK_NB) == 0 { break }
        let code = errno
        if (code == EWOULDBLOCK || code == EAGAIN) && (wait || (deadline > 0 && DispatchTime.now().uptimeNanoseconds < deadline)) {
          usleep(5_000)
          continue
        }
        throw POSIXError(POSIXErrorCode(rawValue: code) ?? .EIO)
      }
    }
    defer { flock(fd, LOCK_UN) }
    try checkCancellation?()
    return try operation()
  }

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
      UserDefaults(suiteName: group)?.removeObject(forKey: IncomingShareSlot.key)
    }

    func clear(_ expected: Data) throws -> Bool {
      guard try snapshot() == expected else { return false }
      try replace(with: Data())
      return true
    }
  }

  static func withStorage<T>(group: String, wait: Bool = true, retryTimeoutMs: Int = 0,
                             checkCancellation: (() throws -> Void)? = nil, _ operation: (Storage) throws -> T) throws -> T {
    guard let root = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group) else {
      throw POSIXError(.ENOENT)
    }
    return try withLock(at: root.appendingPathComponent(".cindy-incoming-share.lock"), wait: wait,
                        retryTimeoutMs: retryTimeoutMs, checkCancellation: checkCancellation) {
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

  static func cancel(_ expected: Data, in storage: Storage) throws -> Bool {
    guard try storage.snapshot() == expected else { return false }
    try storage.replace(with: makeCancelledSnapshot(expected))
    return true
  }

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
