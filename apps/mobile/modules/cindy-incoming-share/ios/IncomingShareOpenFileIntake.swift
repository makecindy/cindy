import Foundation
import ImageIO
import UniformTypeIdentifiers

final class IncomingShareOpenFileGate: @unchecked Sendable {
  static let shared = IncomingShareOpenFileGate()

  final class Token: @unchecked Sendable {
    private let lock = NSLock()
    private let gate: IncomingShareOpenFileGate
    let generation: UInt64
    fileprivate let id: UInt64
    private var cancelled = false
    private var onCancel: (() -> Void)?

    fileprivate init(
      gate: IncomingShareOpenFileGate,
      generation: UInt64,
      id: UInt64,
      onCancel: (() -> Void)?
    ) {
      self.gate = gate
      self.generation = generation
      self.id = id
      self.onCancel = onCancel
    }

    var isCancelled: Bool {
      lock.lock()
      let local = cancelled
      lock.unlock()
      return local || !gate.isCurrent(generation)
    }

    func check() throws {
      if isCancelled { throw POSIXError(.ECANCELED) }
    }

    fileprivate func invalidate() {
      let callback: (() -> Void)?
      lock.lock()
      cancelled = true
      callback = onCancel
      onCancel = nil
      lock.unlock()
      callback?()
    }

    func finish() {
      lock.lock()
      onCancel = nil
      lock.unlock()
      gate.unregister(id: id)
    }
  }

  private let lock = NSLock()
  private var generation: UInt64 = 0
  private var nextTokenId: UInt64 = 0
  private var activeTokens: [UInt64: Token] = [:]

  func begin(onCancel: (() -> Void)? = nil) -> Token {
    lock.lock()
    let gen = generation
    nextTokenId &+= 1
    let id = nextTokenId
    let token = Token(gate: self, generation: gen, id: id, onCancel: onCancel)
    activeTokens[id] = token
    lock.unlock()
    return token
  }

  func isCurrent(_ candidate: UInt64) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return generation == candidate
  }

  func invalidatePending() {
    let stale: [Token]
    lock.lock()
    generation &+= 1
    let current = generation
    stale = activeTokens.values.filter { $0.generation != current }
    for token in stale {
      activeTokens.removeValue(forKey: token.id)
    }
    lock.unlock()
    for token in stale {
      token.invalidate()
    }
  }

  fileprivate func unregister(id: UInt64) {
    lock.lock()
    activeTokens.removeValue(forKey: id)
    lock.unlock()
  }
}

final class IncomingShareOpenFileFailureNotice: @unchecked Sendable {
  static let shared = IncomingShareOpenFileFailureNotice()
  private let lock = NSLock()
  private var pendingReason: String?

  func record(reason: String = "unknown") {
    lock.lock()
    pendingReason = reason
    lock.unlock()
  }

  func consume() -> Bool {
    consumeReason() != nil
  }

  func consumeReason() -> String? {
    lock.lock()
    let reason = pendingReason
    pendingReason = nil
    lock.unlock()
    return reason
  }
}

enum IncomingShareOpenFileIntake {
  static let maxCopyBytes: Int64 = 2 * 1024 * 1024 * 1024
  static let minFreeBytes: Int64 = 256 * 1024 * 1024
  private static let copyBufferBytes = 64 * 1024
  private static let freeSpaceCheckIntervalBytes: Int64 = 4 * 1024 * 1024

  enum Outcome: Equatable {
    case success(URL)
    case failed(String)
  }

  static func report(
    _ outcome: Outcome,
    backgroundTimeExpired: Bool = false,
    to failures: IncomingShareOpenFileFailureNotice,
    notifyUpdated: () -> Void
  ) {
    if case .failed(let reason) = outcome, reason != "cancelled" || backgroundTimeExpired {
      failures.record(reason: reason)
    }
    notifyUpdated()
  }

  static func sanitizeFileName(_ raw: String?) -> String {
    guard let raw, !raw.isEmpty else { return UUID().uuidString }
    let afterSlash = raw.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? ""
    var cleaned = ""
    cleaned.reserveCapacity(afterSlash.count)
    for scalar in afterSlash.unicodeScalars {
      if scalar.value < 0x20 || scalar.value == 0x7F {
        cleaned.append("_")
      } else {
        cleaned.unicodeScalars.append(scalar)
      }
    }
    let trimmed = cleaned.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty || trimmed == "." || trimmed == ".." {
      return UUID().uuidString
    }
    return trimmed
  }

  static func isInsideDirectory(_ candidate: URL, directory: URL) -> Bool {
    let candidatePath = candidate.resolvingSymlinksInPath().standardizedFileURL.path
    var dirPath = directory.resolvingSymlinksInPath().standardizedFileURL.path
    while dirPath.count > 1 && dirPath.hasSuffix("/") {
      dirPath.removeLast()
    }
    if candidatePath == dirPath { return true }
    let prefix = dirPath == "/" ? "/" : dirPath + "/"
    return candidatePath.hasPrefix(prefix)
  }

  static func systemTempInboxDir(temporaryDirectory: URL, bundleIdentifier: String?) -> URL? {
    guard let bundleIdentifier, !bundleIdentifier.isEmpty,
          !bundleIdentifier.contains("/"), bundleIdentifier != ".", bundleIdentifier != ".." else { return nil }
    return temporaryDirectory.appendingPathComponent(bundleIdentifier + "-Inbox", isDirectory: true)
  }

  static func trustedInboxDir(_ inbox: URL) -> URL? {
    let parent = inbox.deletingLastPathComponent().resolvingSymlinksInPath().standardizedFileURL
    let expected = parent.appendingPathComponent(inbox.lastPathComponent, isDirectory: true).standardizedFileURL
    let resolved = inbox.resolvingSymlinksInPath().standardizedFileURL
    return resolved.path == expected.path ? resolved : nil
  }

  static func isInsideSystemInbox(_ url: URL, allowedInboxDir: URL?, tempInboxDir: URL?) -> Bool {
    let resolved = url.resolvingSymlinksInPath().standardizedFileURL
    return [allowedInboxDir, tempInboxDir].contains { inbox in
      guard let inbox, let trusted = trustedInboxDir(inbox) else { return false }
      return isInsideDirectory(resolved, directory: trusted)
    }
  }

  static func isAllowedSourceURL(
    _ url: URL,
    privateRoots: [URL],
    tempInboxDir: URL? = nil,
    allowedInboxDir: URL?
  ) -> Bool {
    guard url.isFileURL else { return false }
    let resolved = url.resolvingSymlinksInPath().standardizedFileURL
    if isInsideSystemInbox(resolved, allowedInboxDir: allowedInboxDir, tempInboxDir: tempInboxDir) {
      return true
    }
    for root in privateRoots {
      if isInsideDirectory(resolved, directory: root) {
        return false
      }
    }
    return true
  }

  static func classifyFile(at resolved: URL, originalExtension: String) -> (shareType: String, mimeType: String, inferredExtension: String?) {
    var contentType = (try? resolved.resourceValues(forKeys: [.contentTypeKey]))?.contentType
    if contentType == nil || contentType == .data || contentType == .item {
      if !originalExtension.isEmpty, let byExt = UTType(filenameExtension: originalExtension) {
        contentType = byExt
      } else if !resolved.pathExtension.isEmpty, let byResolvedExt = UTType(filenameExtension: resolved.pathExtension) {
        contentType = byResolvedExt
      }
    }
    if (contentType == nil || contentType == .data || contentType == .item),
       let source = CGImageSourceCreateWithURL(resolved as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary),
       let identifier = CGImageSourceGetType(source),
       let imageType = UTType(identifier as String),
       imageType.conforms(to: .image) {
      contentType = imageType
    }

    let shareType: String
    if contentType?.conforms(to: .image) == true {
      shareType = "image"
    } else if contentType?.conforms(to: .movie) == true {
      shareType = "video"
    } else if contentType?.conforms(to: .audio) == true {
      shareType = "audio"
    } else {
      shareType = "file"
    }

    let mimeType = contentType?.preferredMIMEType ?? "application/octet-stream"
    let inferredExtension = contentType?.preferredFilenameExtension?.lowercased()
    return (shareType, mimeType, inferredExtension)
  }

  private static func defaultAvailableBytes(at dir: URL) -> Int64? {
    let values = try? dir.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey, .volumeAvailableCapacityKey])
    if let important = values?.volumeAvailableCapacityForImportantUsage {
      return important
    }
    if let regular = values?.volumeAvailableCapacity {
      return Int64(regular)
    }
    return nil
  }

  private static func streamCopyRegularFile(
    from source: URL,
    to destination: URL,
    maxCopyBytes: Int64,
    availableBytes: () -> Int64?,
    isCancelled: () -> Bool
  ) throws {
    if isCancelled() { throw POSIXError(.ECANCELED) }
    guard let input = InputStream(url: source),
          let output = OutputStream(url: destination, append: false) else {
      throw POSIXError(.EIO)
    }
    input.open()
    output.open()
    defer {
      input.close()
      output.close()
    }
    let buffer = UnsafeMutablePointer<UInt8>.allocate(capacity: copyBufferBytes)
    defer { buffer.deallocate() }
    var copied: Int64 = 0
    var bytesSinceFreeCheck: Int64 = freeSpaceCheckIntervalBytes
    while true {
      if isCancelled() { throw POSIXError(.ECANCELED) }
      let readCount = input.read(buffer, maxLength: copyBufferBytes)
      if readCount < 0 {
        throw input.streamError ?? POSIXError(.EIO)
      }
      if readCount == 0 { break }
      if isCancelled() { throw POSIXError(.ECANCELED) }
      let count64 = Int64(readCount)
      if count64 > maxCopyBytes - copied {
        throw POSIXError(.EFBIG)
      }
      bytesSinceFreeCheck += count64
      if bytesSinceFreeCheck >= freeSpaceCheckIntervalBytes {
        if let free = availableBytes(), free < minFreeBytes + count64 {
          throw POSIXError(.ENOSPC)
        }
        bytesSinceFreeCheck = 0
      }
      var writtenTotal = 0
      while writtenTotal < readCount {
        let written = output.write(buffer.advanced(by: writtenTotal), maxLength: readCount - writtenTotal)
        if written <= 0 {
          throw output.streamError ?? POSIXError(.EIO)
        }
        writtenTotal += written
      }
      copied += count64
    }
    if let err = input.streamError { throw err }
    if let err = output.streamError { throw err }
  }

  static func importFile(
    from url: URL,
    containerDir: URL,
    privateRoots: [URL],
    tempInboxDir: URL? = nil,
    allowedInboxDir: URL?,
    maxCopyBytes: Int64 = maxCopyBytes,
    availableBytes: (() -> Int64?)? = nil,
    isCancelled: () -> Bool = { false },
    onCoordinatorChange: ((NSFileCoordinator?) -> Void)? = nil,
    writeSnapshot: (Data) throws -> Void
  ) -> Outcome {
    guard url.isFileURL else { return .failed("disallowed_scheme") }
    if isCancelled() { return .failed("cancelled") }

    let accessed = url.startAccessingSecurityScopedResource()
    defer { if accessed { url.stopAccessingSecurityScopedResource() } }

    do {
      try FileManager.default.createDirectory(at: containerDir, withIntermediateDirectories: true)
    } catch {
      return .failed("container_create_failed")
    }

    let itemDir = containerDir.appendingPathComponent("cindy-share-" + UUID().uuidString, isDirectory: true)
    do {
      try FileManager.default.createDirectory(at: itemDir, withIntermediateDirectories: true)
    } catch {
      return .failed("item_dir_failed")
    }

    let rollback = {
      try? FileManager.default.removeItem(at: itemDir)
    }

    func freeSpace() -> Int64? {
      if let availableBytes {
        return availableBytes()
      }
      return defaultAvailableBytes(at: containerDir)
    }

    var copiedDestination: URL?
    var shareType = "file"
    var mimeType = "application/octet-stream"
    var copyFailureReason: String?
    var sourceWasInbox = false

    func copyAttempt(_ sourceURL: URL) -> Bool {
      let resolved = sourceURL.resolvingSymlinksInPath().standardizedFileURL
      guard isAllowedSourceURL(
        resolved, privateRoots: privateRoots, tempInboxDir: tempInboxDir, allowedInboxDir: allowedInboxDir
      ) else {
        copyFailureReason = "disallowed_uri"
        return false
      }
      if isInsideSystemInbox(resolved, allowedInboxDir: allowedInboxDir, tempInboxDir: tempInboxDir) {
        sourceWasInbox = true
      }
      let values = try? resolved.resourceValues(forKeys: [.isRegularFileKey, .isDirectoryKey])
      guard values?.isRegularFile == true else {
        copyFailureReason = "not_regular_file"
        return false
      }
      let initialName = sanitizeFileName(sourceURL.lastPathComponent)
      let originalExt = (initialName as NSString).pathExtension.lowercased()
      let classified = classifyFile(at: resolved, originalExtension: originalExt)
      var finalName = initialName
      if originalExt.isEmpty, let inferred = classified.inferredExtension, !inferred.isEmpty {
        finalName = initialName + "." + inferred
      }
      let destination = itemDir.appendingPathComponent(finalName)
      do {
        try streamCopyRegularFile(
          from: resolved,
          to: destination,
          maxCopyBytes: maxCopyBytes,
          availableBytes: freeSpace,
          isCancelled: isCancelled
        )
        copiedDestination = destination
        shareType = classified.shareType
        mimeType = classified.mimeType
        copyFailureReason = nil
        return true
      } catch let error as POSIXError where error.code == .ECANCELED {
        try? FileManager.default.removeItem(at: destination)
        copyFailureReason = "cancelled"
        return false
      } catch let error as POSIXError where error.code == .EFBIG {
        try? FileManager.default.removeItem(at: destination)
        copyFailureReason = "file_too_large"
        return false
      } catch let error as POSIXError where error.code == .ENOSPC {
        try? FileManager.default.removeItem(at: destination)
        copyFailureReason = "no_space"
        return false
      } catch {
        try? FileManager.default.removeItem(at: destination)
        copyFailureReason = "copy_failed"
        return false
      }
    }

    var coordError: NSError?
    var copied = false
    let coordinator = NSFileCoordinator()
    onCoordinatorChange?(coordinator)
    if !isCancelled() {
      coordinator.coordinate(readingItemAt: url, options: [], error: &coordError) { coordinatedURL in
        copied = copyAttempt(coordinatedURL)
      }
    } else {
      copyFailureReason = "cancelled"
    }
    onCoordinatorChange?(nil)
    if !copied && !isCancelled() && copyFailureReason != "disallowed_uri" && copyFailureReason != "cancelled" && copyFailureReason != "file_too_large" && copyFailureReason != "no_space" && copyFailureReason != "not_regular_file" {
      copied = copyAttempt(url)
    }

    guard copied, let destinationURL = copiedDestination else {
      rollback()
      return .failed(copyFailureReason ?? "copy_failed")
    }

    if isCancelled() {
      rollback()
      return .failed("cancelled")
    }

    let payloadObject: [[String: Any]] = [[
      "type": shareType,
      "value": destinationURL.absoluteString,
      "mimeType": mimeType,
    ]]

    let encoded: Data
    do {
      encoded = try JSONSerialization.data(withJSONObject: payloadObject)
    } catch {
      rollback()
      return .failed("encode_failed")
    }

    do {
      try writeSnapshot(encoded)
    } catch let error as POSIXError where error.code == .ECANCELED {
      rollback()
      return .failed("cancelled")
    } catch {
      rollback()
      return .failed("slot_write_failed")
    }

    if sourceWasInbox {
      try? FileManager.default.removeItem(at: url)
    }

    return .success(destinationURL)
  }
}
