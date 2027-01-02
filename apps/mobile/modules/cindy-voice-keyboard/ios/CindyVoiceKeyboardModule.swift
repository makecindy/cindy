import ExpoModulesCore
import Foundation
import OSLog

public final class CindyVoiceKeyboardModule: Module {
  private static let directoryName = "voice-keyboard"
  private static let commandsDirectoryName = "commands"
  private static let commandFileName = "command.json"
  private static let stateFileName = "state.json"
  private static let commandNotification = "com.xd.cindy.voice-keyboard.command"
  private static let stateNotification = "com.xd.cindy.voice-keyboard.state"
  private static let publishErrorLogThrottleSeconds: TimeInterval = 5

  private let logger = Logger(subsystem: "app.cindy.voice-keyboard", category: "ipc")
  private let logLock = NSLock()
  private var lastStatePublishErrorLogAt: TimeInterval = 0
  private let keepAlive = VoiceKeyboardKeepAlive()
  private var observingDarwin = false

  private var appGroupId: String? {
    if let explicit = Bundle.main.object(forInfoDictionaryKey: "CindyVoiceKeyboardAppGroupId") as? String,
       !explicit.isEmpty {
      return explicit
    }
    if let fallback = Bundle.main.object(forInfoDictionaryKey: "ExpoShareIntoAppGroupId") as? String,
       !fallback.isEmpty {
      return fallback
    }
    if let bundleId = Bundle.main.bundleIdentifier, !bundleId.isEmpty {
      return "group.\(bundleId)"
    }
    return nil
  }

  private var featureEnabled: Bool {
    (Bundle.main.object(forInfoDictionaryKey: "CindyVoiceKeyboardEnabled") as? Bool) == true
  }

  private func ipcDirectoryURL() -> URL? {
    guard let group = appGroupId,
          let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group) else {
      return nil
    }
    let directory = container.appendingPathComponent(Self.directoryName, isDirectory: true)
    try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    return directory
  }

  private func fileURL(_ fileName: String) -> URL? {
    ipcDirectoryURL()?.appendingPathComponent(fileName)
  }

  private func commandsDirectoryURL() -> URL? {
    guard let base = ipcDirectoryURL() else { return nil }
    let directory = base.appendingPathComponent(Self.commandsDirectoryName, isDirectory: true)
    try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    return directory
  }

  private func readLatestCommandJson() -> String? {
    guard let url = fileURL(Self.commandFileName),
          let data = try? Data(contentsOf: url) else {
      return nil
    }
    return String(data: data, encoding: .utf8)
  }

  private func drainPendingCommands() -> [String] {
    guard let directory = commandsDirectoryURL(),
          let files = try? FileManager.default.contentsOfDirectory(
            at: directory,
            includingPropertiesForKeys: nil,
            options: [.skipsHiddenFiles]
          ) else {
      return []
    }
    let sorted = files
      .filter { $0.pathExtension == "json" }
      .sorted { $0.lastPathComponent < $1.lastPathComponent }
    var payloads: [String] = []
    for file in sorted {
      defer { try? FileManager.default.removeItem(at: file) }
      if let data = try? Data(contentsOf: file),
         let json = String(data: data, encoding: .utf8) {
        payloads.append(json)
      }
    }
    return payloads
  }

  private func emitPendingCommands() {
    for json in drainPendingCommands() {
      sendEvent("onCommand", ["json": json])
    }
  }

  private func registerDarwinObserver() {
    guard !observingDarwin else { return }
    observingDarwin = true
    let center = CFNotificationCenterGetDarwinNotifyCenter()
    let observer = Unmanaged.passUnretained(self).toOpaque()
    CFNotificationCenterAddObserver(
      center,
      observer,
      { _, observer, _, _, _ in
        guard let observer else { return }
        let module = Unmanaged<CindyVoiceKeyboardModule>.fromOpaque(observer).takeUnretainedValue()
        DispatchQueue.main.async {
          module.emitPendingCommands()
        }
      },
      Self.commandNotification as CFString,
      nil,
      .deliverImmediately
    )
    emitPendingCommands()
  }

  private func unregisterDarwinObserver() {
    guard observingDarwin else { return }
    observingDarwin = false
    let center = CFNotificationCenterGetDarwinNotifyCenter()
    let observer = Unmanaged.passUnretained(self).toOpaque()
    CFNotificationCenterRemoveObserver(
      center,
      observer,
      CFNotificationName(Self.commandNotification as CFString),
      nil
    )
  }

  private func logStatePublishFailure(stage: String, domain: String, code: Int) {
    let now = Date().timeIntervalSinceReferenceDate
    logLock.lock()
    let shouldLog = lastStatePublishErrorLogAt == 0
      || now - lastStatePublishErrorLogAt >= Self.publishErrorLogThrottleSeconds
    if shouldLog {
      lastStatePublishErrorLogAt = now
    }
    logLock.unlock()
    guard shouldLog else { return }
    logger.error(
      "voice_keyboard_state_publish_failed stage=\(stage, privacy: .public) domain=\(domain, privacy: .public) code=\(code, privacy: .public)"
    )
  }

  deinit {
    unregisterDarwinObserver()
  }

  public func definition() -> ModuleDefinition {
    Name("CindyVoiceKeyboard")

    Constant("enabled") {
      self.featureEnabled
    }

    Events("onCommand", "onArmedExpired")

    OnStartObserving("onCommand") {
      DispatchQueue.main.async { [weak self] in
        self?.registerDarwinObserver()
      }
    }

    OnStopObserving("onCommand") {
      DispatchQueue.main.async { [weak self] in
        self?.unregisterDarwinObserver()
      }
    }

    OnStartObserving("onArmedExpired") {
      DispatchQueue.main.async { [weak self] in
        self?.keepAlive.onExpired = { [weak self] in
          self?.sendEvent("onArmedExpired", [:])
        }
      }
    }

    OnStopObserving("onArmedExpired") {
      DispatchQueue.main.async { [weak self] in
        self?.keepAlive.onExpired = nil
      }
    }

    Function("armBackgroundAudio") { (durationSeconds: Double) -> Double in
      guard self.featureEnabled else { return 0 }
      return self.keepAlive.arm(durationSeconds: durationSeconds)
    }

    Function("disarmBackgroundAudio") { () -> Void in
      self.keepAlive.disarm()
    }

    Function("getArmedUntilMs") { () -> Double in
      return self.keepAlive.currentArmedUntilMs()
    }

    Function("isKeyboardEnabled") { () -> Bool in
      guard self.featureEnabled,
            let bundleId = Bundle.main.bundleIdentifier,
            !bundleId.isEmpty,
            let keyboards = UserDefaults.standard.stringArray(forKey: "AppleKeyboards") else {
        return false
      }
      let extensionBundleId = "\(bundleId).CindyVoiceKeyboardExtension"
      return keyboards.contains(extensionBundleId)
    }

    Function("setAudioCaptureActive") { (active: Bool) -> Void in
      self.keepAlive.setCaptureActive(active)
    }

    Function("publishState") { (json: String) -> Bool in
      guard let url = self.fileURL(Self.stateFileName) else {
        self.logStatePublishFailure(
          stage: "container_unavailable",
          domain: "CindyVoiceKeyboard",
          code: -1
        )
        return false
      }
      do {
        try Data(json.utf8).write(to: url, options: .atomic)
      } catch {
        let nsError = error as NSError
        self.logStatePublishFailure(
          stage: "write_state",
          domain: nsError.domain,
          code: nsError.code
        )
        return false
      }
      let center = CFNotificationCenterGetDarwinNotifyCenter()
      let name = CFNotificationName(Self.stateNotification as CFString)
      CFNotificationCenterPostNotification(center, name, nil, nil, true)
      return true
    }

    Function("readLatestCommand") { () -> String? in
      return self.readLatestCommandJson()
    }
  }
}
