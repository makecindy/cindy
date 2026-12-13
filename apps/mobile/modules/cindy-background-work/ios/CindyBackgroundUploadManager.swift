import ExpoModulesCore
import Foundation
import UIKit

struct CindyBackgroundUploadResult: Codable {
  let transferId: String
  let status: Int
  let body: String?
  let errorCode: String?
  let errorMessage: String?
  let completedAtMs: Double

  func toDictionary() -> [String: Any] {
    var dict: [String: Any] = [
      "transferId": transferId,
      "status": status,
      "completedAtMs": completedAtMs,
    ]
    if let body { dict["body"] = body }
    if let errorCode { dict["errorCode"] = errorCode }
    if let errorMessage { dict["errorMessage"] = errorMessage }
    return dict
  }
}

struct CindyBackgroundUploadRequest {
  let transferId: String
  let url: String
  let fileUri: String
  let method: String
  let headers: [String: String]
  let disableRedirects: Bool
}

public final class CindyBackgroundUploadManager: NSObject, URLSessionDataDelegate, URLSessionTaskDelegate {
  public static let shared = CindyBackgroundUploadManager()
  public static var sessionIdentifier: String {
    "\(Bundle.main.bundleIdentifier ?? "com.xd.cindy").cindy-background-upload"
  }

  private static let maxResponseBodyBytes = 4_096
  private static let progressThrottleSeconds: TimeInterval = 0.15
  private static let resultTtlMs: Double = 24 * 60 * 60 * 1_000
  private static let backgroundEventsDrainTimeoutSeconds: TimeInterval = 12
  private static let backgroundEventsHardTimeoutSeconds: TimeInterval = 25
  private static let continuationLeaseSeconds: TimeInterval = 20

  private let stateQueue = DispatchQueue(label: "app.cindy.background-upload.state")
  private var activeTasks: [String: URLSessionUploadTask] = [:]
  private var waiters: [String: [(CindyBackgroundUploadResult) -> Void]] = [:]
  private var responseBuffers: [String: Data] = [:]
  private var lastProgressAt: [String: TimeInterval] = [:]
  private var disableRedirectIds: Set<String> = []
  private var cancelledIds: Set<String> = []
  private var results: [String: CindyBackgroundUploadResult] = [:]
  private var sessionInitialized = false
  private var progressObserver: ((String, Int64, Int64) -> Void)?
  private var completeObserver: ((CindyBackgroundUploadResult) -> Void)?
  private var backgroundCompletionHandler: (() -> Void)?
  private var backgroundHardTimer: DispatchWorkItem?
  private var backgroundDrainTimer: DispatchWorkItem?
  private var continuationTaskId: UIBackgroundTaskIdentifier = .invalid
  private var continuationTimer: DispatchWorkItem?

  private lazy var storageDirectory: URL = {
    let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
      ?? FileManager.default.temporaryDirectory
    var dir = base.appendingPathComponent("cindy-bg-uploads", isDirectory: true)
    try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try? dir.setResourceValues(values)
    return dir
  }()

  private lazy var resultsFileURL: URL = {
    storageDirectory.appendingPathComponent("results.json")
  }()

  private lazy var backgroundSession: URLSession = {
    let config = URLSessionConfiguration.background(withIdentifier: Self.sessionIdentifier)
    config.isDiscretionary = false
    config.sessionSendsLaunchEvents = true
    config.allowsCellularAccess = true
    config.timeoutIntervalForRequest = 60
    config.timeoutIntervalForResource = 600
    config.requestCachePolicy = .reloadIgnoringLocalCacheData
    config.urlCache = nil
    sessionInitialized = true
    let session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
    reconcileExistingTasks(on: session)
    return session
  }()

  private override init() {
    super.init()
    stateQueue.sync {
      loadPersistedResultsLocked()
      pruneStaleStateLocked()
    }
  }

  func setObservers(
    onProgress: ((String, Int64, Int64) -> Void)?,
    onComplete: ((CindyBackgroundUploadResult) -> Void)?
  ) {
    stateQueue.async {
      self.progressObserver = onProgress
      self.completeObserver = onComplete
    }
  }

  func ensureSessionAttached() {
    stateQueue.async {
      _ = self.backgroundSession
    }
  }

  func startUpload(
    _ requestSpec: CindyBackgroundUploadRequest,
    completion: @escaping (Result<CindyBackgroundUploadResult, Error>) -> Void
  ) {
    guard isValidTransferId(requestSpec.transferId) else {
      completion(.failure(NSError(domain: "CindyBackgroundUpload", code: 1, userInfo: [NSLocalizedDescriptionKey: "INVALID_TRANSFER_ID"])))
      return
    }
    guard let targetUrl = URL(string: requestSpec.url),
          let scheme = targetUrl.scheme?.lowercased(),
          scheme == "https" || scheme == "http" else {
      completion(.failure(NSError(domain: "CindyBackgroundUpload", code: 2, userInfo: [NSLocalizedDescriptionKey: "INVALID_UPLOAD_URL"])))
      return
    }
    guard let sourceUrl = resolveFileURL(requestSpec.fileUri) else {
      completion(.failure(NSError(domain: "CindyBackgroundUpload", code: 3, userInfo: [NSLocalizedDescriptionKey: "INVALID_FILE_URI"])))
      return
    }

    stateQueue.async {
      self.pruneStaleStateLocked()
      let transferId = requestSpec.transferId
      if let completed = self.results[transferId] {
        completion(.success(completed))
        return
      }
      if self.activeTasks[transferId] != nil {
        self.waiters[transferId, default: []].append { result in completion(.success(result)) }
        return
      }
      self.cancelledIds.remove(transferId)
      let stagedUrl = self.stagedFileURL(for: transferId)
      do {
        try self.stageUploadFileLocked(from: sourceUrl, to: stagedUrl)
      } catch {
        completion(.failure(error))
        return
      }

      var urlRequest = URLRequest(url: targetUrl)
      urlRequest.httpMethod = requestSpec.method.isEmpty ? "PUT" : requestSpec.method
      for (key, value) in requestSpec.headers {
        urlRequest.setValue(value, forHTTPHeaderField: key)
      }

      let task = self.backgroundSession.uploadTask(with: urlRequest, fromFile: stagedUrl)
      task.taskDescription = transferId
      self.activeTasks[transferId] = task
      self.responseBuffers[transferId] = Data()
      self.lastProgressAt.removeValue(forKey: transferId)
      if requestSpec.disableRedirects {
        self.disableRedirectIds.insert(transferId)
      } else {
        self.disableRedirectIds.remove(transferId)
      }
      self.waiters[transferId, default: []].append { result in completion(.success(result)) }
      task.resume()
    }
  }

  func attachUpload(
    transferId: String,
    completion: @escaping (CindyBackgroundUploadResult?) -> Void
  ) {
    guard isValidTransferId(transferId) else {
      completion(nil)
      return
    }
    stateQueue.async {
      self.pruneStaleStateLocked()
      if let completed = self.results[transferId] {
        completion(completed)
        return
      }
      if self.activeTasks[transferId] != nil {
        self.waiters[transferId, default: []].append(completion)
        return
      }
      let session = self.backgroundSession
      session.getAllTasks { tasks in
        self.stateQueue.async {
          if let completed = self.results[transferId] {
            completion(completed)
            return
          }
          if let found = tasks.compactMap({ $0 as? URLSessionUploadTask }).first(where: { $0.taskDescription == transferId }) {
            self.activeTasks[transferId] = found
            self.waiters[transferId, default: []].append(completion)
            return
          }
          completion(nil)
        }
      }
    }
  }

  func getUploadResult(
    transferId: String,
    completion: @escaping ([String: Any]) -> Void
  ) {
    guard isValidTransferId(transferId) else {
      completion(["state": "unknown"])
      return
    }
    stateQueue.async {
      self.pruneStaleStateLocked()
      if let completed = self.results[transferId] {
        var payload = completed.toDictionary()
        payload["state"] = "completed"
        completion(payload)
        return
      }
      if self.activeTasks[transferId] != nil {
        completion(["state": "active", "transferId": transferId])
        return
      }
      let session = self.backgroundSession
      session.getAllTasks { tasks in
        self.stateQueue.async {
          if let completed = self.results[transferId] {
            var payload = completed.toDictionary()
            payload["state"] = "completed"
            completion(payload)
            return
          }
          if let found = tasks.compactMap({ $0 as? URLSessionUploadTask }).first(where: { $0.taskDescription == transferId }) {
            self.activeTasks[transferId] = found
            completion(["state": "active", "transferId": transferId])
            return
          }
          completion(["state": "unknown", "transferId": transferId])
        }
      }
    }
  }

  func cancelUpload(transferId: String, completion: @escaping () -> Void) {
    guard isValidTransferId(transferId) else {
      completion()
      return
    }
    stateQueue.async {
      self.cancelledIds.insert(transferId)
      let task = self.activeTasks.removeValue(forKey: transferId)
      self.responseBuffers.removeValue(forKey: transferId)
      self.lastProgressAt.removeValue(forKey: transferId)
      self.disableRedirectIds.remove(transferId)
      self.results.removeValue(forKey: transferId)
      self.persistResultsLocked()
      self.removeStagedFileLocked(transferId: transferId)
      let cancelledResult = CindyBackgroundUploadResult(
        transferId: transferId,
        status: 0,
        body: nil,
        errorCode: "UPLOAD_CANCELLED",
        errorMessage: "Upload cancelled",
        completedAtMs: Date().timeIntervalSince1970 * 1_000
      )
      let pendingWaiters = self.waiters.removeValue(forKey: transferId) ?? []
      task?.cancel()
      if self.sessionInitialized {
        self.backgroundSession.getAllTasks { tasks in
          for candidate in tasks where candidate.taskDescription == transferId {
            candidate.cancel()
          }
        }
      }
      for waiter in pendingWaiters {
        waiter(cancelledResult)
      }
      completion()
    }
  }

  func acknowledgeUpload(transferId: String, completion: @escaping () -> Void) {
    guard isValidTransferId(transferId) else {
      completion()
      return
    }
    stateQueue.async {
      if self.results.removeValue(forKey: transferId) != nil {
        self.persistResultsLocked()
      }
      self.removeStagedFileLocked(transferId: transferId)
      completion()
    }
  }

  func listActiveUploadIds(completion: @escaping ([String]) -> Void) {
    stateQueue.async {
      let session = self.backgroundSession
      session.getAllTasks { tasks in
        self.stateQueue.async {
          var ids = Set(self.activeTasks.keys)
          for task in tasks {
            if let id = task.taskDescription, !id.isEmpty {
              ids.insert(id)
            }
          }
          completion(ids.sorted())
        }
      }
    }
  }

  public func handleBackgroundSessionEvents(completionHandler: @escaping () -> Void) {
    DispatchQueue.main.async {
      self.backgroundHardTimer?.cancel()
      self.backgroundDrainTimer?.cancel()
      if let existing = self.backgroundCompletionHandler {
        existing()
      }
      self.backgroundCompletionHandler = completionHandler
      self.ensureSessionAttached()
      let hardTimer = DispatchWorkItem { [weak self] in
        self?.invokeBackgroundCompletionHandlerOnMain()
      }
      self.backgroundHardTimer = hardTimer
      DispatchQueue.main.asyncAfter(deadline: .now() + Self.backgroundEventsHardTimeoutSeconds, execute: hardTimer)
    }
  }

  func finishBackgroundEvents() {
    DispatchQueue.main.async {
      self.invokeBackgroundCompletionHandlerOnMain()
      self.endContinuationBackgroundTaskOnMain()
    }
  }

  public func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    didSendBodyData bytesSent: Int64,
    totalBytesSent: Int64,
    totalBytesExpectedToSend: Int64
  ) {
    guard let transferId = task.taskDescription, !transferId.isEmpty else { return }
    let now = ProcessInfo.processInfo.systemUptime
    stateQueue.async {
      let last = self.lastProgressAt[transferId] ?? 0
      let isFinal = totalBytesExpectedToSend > 0 && totalBytesSent >= totalBytesExpectedToSend
      guard isFinal || now - last >= Self.progressThrottleSeconds else { return }
      self.lastProgressAt[transferId] = now
      let observer = self.progressObserver
      if let observer {
        observer(transferId, totalBytesSent, totalBytesExpectedToSend)
      }
    }
  }

  public func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    guard let transferId = dataTask.taskDescription, !transferId.isEmpty else { return }
    stateQueue.async {
      var buffer = self.responseBuffers[transferId] ?? Data()
      if buffer.count < Self.maxResponseBodyBytes {
        let remaining = Self.maxResponseBodyBytes - buffer.count
        buffer.append(data.prefix(remaining))
        self.responseBuffers[transferId] = buffer
      }
    }
  }

  public func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest,
    completionHandler: @escaping (URLRequest?) -> Void
  ) {
    guard let transferId = task.taskDescription, !transferId.isEmpty else {
      completionHandler(request)
      return
    }
    stateQueue.async {
      if self.disableRedirectIds.contains(transferId) {
        completionHandler(nil)
      } else {
        completionHandler(request)
      }
    }
  }

  public func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    guard let transferId = task.taskDescription, !transferId.isEmpty else { return }
    stateQueue.async {
      self.activeTasks.removeValue(forKey: transferId)
      self.lastProgressAt.removeValue(forKey: transferId)
      self.disableRedirectIds.remove(transferId)
      let responseData = self.responseBuffers.removeValue(forKey: transferId)
      self.removeStagedFileLocked(transferId: transferId)

      if self.cancelledIds.remove(transferId) != nil {
        let pendingWaiters = self.waiters.removeValue(forKey: transferId) ?? []
        if !pendingWaiters.isEmpty {
          let cancelled = CindyBackgroundUploadResult(
            transferId: transferId,
            status: 0,
            body: nil,
            errorCode: "UPLOAD_CANCELLED",
            errorMessage: "Upload cancelled",
            completedAtMs: Date().timeIntervalSince1970 * 1_000
          )
          for waiter in pendingWaiters { waiter(cancelled) }
        }
        return
      }

      let status = (task.response as? HTTPURLResponse)?.statusCode ?? 0
      let bodyText: String? = responseData.flatMap { data in
        data.isEmpty ? nil : String(data: data, encoding: .utf8)
      }
      let result: CindyBackgroundUploadResult
      if let error {
        let nsError = error as NSError
        let code = nsError.domain == NSURLErrorDomain ? "NSURLError:\(nsError.code)" : "UPLOAD_ERROR"
        result = CindyBackgroundUploadResult(
          transferId: transferId,
          status: status,
          body: bodyText,
          errorCode: code,
          errorMessage: error.localizedDescription,
          completedAtMs: Date().timeIntervalSince1970 * 1_000
        )
      } else {
        result = CindyBackgroundUploadResult(
          transferId: transferId,
          status: status,
          body: bodyText,
          errorCode: nil,
          errorMessage: nil,
          completedAtMs: Date().timeIntervalSince1970 * 1_000
        )
      }

      self.results[transferId] = result
      self.persistResultsLocked()

      let pendingWaiters = self.waiters.removeValue(forKey: transferId) ?? []
      let observer = self.completeObserver
      self.beginContinuationBackgroundTaskIfNeeded()
      for waiter in pendingWaiters {
        waiter(result)
      }
      observer?(result)
    }
  }

  public func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
    DispatchQueue.main.async {
      guard self.backgroundCompletionHandler != nil else { return }
      self.backgroundDrainTimer?.cancel()
      let drainTimer = DispatchWorkItem { [weak self] in
        self?.invokeBackgroundCompletionHandlerOnMain()
      }
      self.backgroundDrainTimer = drainTimer
      DispatchQueue.main.asyncAfter(deadline: .now() + Self.backgroundEventsDrainTimeoutSeconds, execute: drainTimer)
    }
  }

  private func reconcileExistingTasks(on session: URLSession) {
    session.getAllTasks { tasks in
      self.stateQueue.async {
        for task in tasks {
          guard let uploadTask = task as? URLSessionUploadTask,
                let id = uploadTask.taskDescription,
                !id.isEmpty else { continue }
          if uploadTask.state == .running || uploadTask.state == .suspended {
            self.activeTasks[id] = uploadTask
          }
        }
      }
    }
  }

  private func beginContinuationBackgroundTaskIfNeeded() {
    DispatchQueue.main.async {
      guard UIApplication.shared.applicationState != .active else { return }
      self.endContinuationBackgroundTaskOnMain()
      var taskId = UIBackgroundTaskIdentifier.invalid
      taskId = UIApplication.shared.beginBackgroundTask(withName: "cindy.background-upload-continuation") { [weak self] in
        self?.endContinuationBackgroundTaskOnMain()
      }
      guard taskId != .invalid else { return }
      self.continuationTaskId = taskId
      let timer = DispatchWorkItem { [weak self] in
        self?.endContinuationBackgroundTaskOnMain()
      }
      self.continuationTimer = timer
      DispatchQueue.main.asyncAfter(deadline: .now() + Self.continuationLeaseSeconds, execute: timer)
    }
  }

  private func endContinuationBackgroundTaskOnMain() {
    continuationTimer?.cancel()
    continuationTimer = nil
    if continuationTaskId != .invalid {
      let id = continuationTaskId
      continuationTaskId = .invalid
      UIApplication.shared.endBackgroundTask(id)
    }
  }

  private func invokeBackgroundCompletionHandlerOnMain() {
    backgroundHardTimer?.cancel()
    backgroundHardTimer = nil
    backgroundDrainTimer?.cancel()
    backgroundDrainTimer = nil
    if let handler = backgroundCompletionHandler {
      backgroundCompletionHandler = nil
      handler()
    }
  }

  private func isValidTransferId(_ value: String) -> Bool {
    guard !value.isEmpty && value.count <= 128 else { return false }
    return value.unicodeScalars.allSatisfy { scalar in
      (scalar.value >= 48 && scalar.value <= 57)
        || (scalar.value >= 65 && scalar.value <= 90)
        || (scalar.value >= 97 && scalar.value <= 122)
        || scalar == "." || scalar == "_" || scalar == "-"
    }
  }

  private func resolveFileURL(_ fileUri: String) -> URL? {
    if fileUri.hasPrefix("file://") {
      if let url = URL(string: fileUri), url.isFileURL {
        return url
      }
      let rawPath = String(fileUri.dropFirst("file://".count))
      let decoded = rawPath.removingPercentEncoding ?? rawPath
      return URL(fileURLWithPath: decoded)
    }
    if fileUri.hasPrefix("/") {
      return URL(fileURLWithPath: fileUri)
    }
    return nil
  }

  private func stagedFileURL(for transferId: String) -> URL {
    storageDirectory.appendingPathComponent("upload-\(transferId).bin")
  }

  private func stageUploadFileLocked(from sourceUrl: URL, to targetUrl: URL) throws {
    let fm = FileManager.default
    guard fm.fileExists(atPath: sourceUrl.path) else {
      throw NSError(domain: "CindyBackgroundUpload", code: 4, userInfo: [NSLocalizedDescriptionKey: "UPLOAD_FILE_MISSING"])
    }
    if fm.fileExists(atPath: targetUrl.path) {
      try? fm.removeItem(at: targetUrl)
    }
    try fm.copyItem(at: sourceUrl, to: targetUrl)
    var staged = targetUrl
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try? staged.setResourceValues(values)
  }

  private func removeStagedFileLocked(transferId: String) {
    let url = stagedFileURL(for: transferId)
    if FileManager.default.fileExists(atPath: url.path) {
      try? FileManager.default.removeItem(at: url)
    }
  }

  private func loadPersistedResultsLocked() {
    guard let data = try? Data(contentsOf: resultsFileURL),
          let decoded = try? JSONDecoder().decode([String: CindyBackgroundUploadResult].self, from: data) else {
      return
    }
    results = decoded
  }

  private func persistResultsLocked() {
    guard let data = try? JSONEncoder().encode(results) else { return }
    try? data.write(to: resultsFileURL, options: [.atomic])
  }

  private func pruneStaleStateLocked() {
    let cutoffMs = Date().timeIntervalSince1970 * 1_000 - Self.resultTtlMs
    var changed = false
    for (id, result) in results where result.completedAtMs < cutoffMs {
      results.removeValue(forKey: id)
      changed = true
    }
    if changed {
      persistResultsLocked()
    }
    let fm = FileManager.default
    guard let files = try? fm.contentsOfDirectory(at: storageDirectory, includingPropertiesForKeys: [.contentModificationDateKey]) else {
      return
    }
    let cutoffDate = Date().addingTimeInterval(-Self.resultTtlMs / 1_000)
    for file in files {
      let name = file.lastPathComponent
      guard name.hasPrefix("upload-") && name.hasSuffix(".bin") else { continue }
      let transferId = String(name.dropFirst("upload-".count).dropLast(".bin".count))
      if activeTasks[transferId] != nil { continue }
      if let modified = (try? file.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate,
         modified < cutoffDate {
        try? fm.removeItem(at: file)
      }
    }
  }
}

public final class CindyBackgroundUploadAppDelegateSubscriber: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    handleEventsForBackgroundURLSession identifier: String,
    completionHandler: @escaping () -> Void
  ) {
    guard identifier == CindyBackgroundUploadManager.sessionIdentifier else { return }
    CindyBackgroundUploadManager.shared.handleBackgroundSessionEvents(completionHandler: completionHandler)
  }
}
