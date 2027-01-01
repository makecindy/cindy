import Combine
import Foundation
import OSLog
import UIKit

@MainActor
final class VoiceKeyboardBridge: ObservableObject {
  private static let commandWriteErrorLogThrottleSeconds: TimeInterval = 5
  private static let cancelRetryIntervalSeconds: TimeInterval = 0.5

  @Published private(set) var hostState: VoiceKeyboardState = .empty
  @Published private(set) var translateLock: Bool
  @Published private(set) var targetLanguage: VoiceKeyboardTargetLanguage
  @Published private(set) var isRecording = false
  @Published private(set) var isProcessing = false
  @Published private(set) var pendingDeliveryMode: VoiceKeyboardDeliveryMode = .refine
  @Published private(set) var tapMode = false
  @Published private(set) var activeZone: VoiceKeyboardZone = .primary
  @Published private(set) var elapsedSeconds: TimeInterval = 0
  @Published private(set) var transientNotice: String?
  @Published private(set) var canUndo = false
  @Published private(set) var hostUnresponsive = false
  @Published var hasFullAccess = false
  @Published var hasTextToTranslate = false
  @Published var needsInputModeSwitchKey = true

  var onInsertText: ((String) -> Void)?
  var onReplaceBeforeCursor: ((Int, String) -> Void)?
  var onDeleteBackward: (() -> Void)?
  var onInsertNewline: (() -> Void)?
  var onAdvanceInputMode: (() -> Void)?
  var onReadContextBefore: ((Int) -> String)?
  var onReadSelectedText: (() -> String)?
  var onOpenHostArmURL: ((URL) -> Void)?
  var onExpansionChanged: ((Bool) -> Void)?

  private let appGroupId: String
  private let hostUrlScheme: String
  private let ipcDirectoryOverride: URL?
  private let defaults: UserDefaults?
  private let encoder = JSONEncoder()
  private let decoder = JSONDecoder()
  private let logger = Logger(subsystem: "app.cindy.voice-keyboard", category: "extension-ipc")

  private var activeCommandId: String?
  private var pendingTranslationCharCount: Int?
  private var lastAppliedCommandId: String?
  private var lastUndoEntry: (insertedText: String, previousText: String)?
  private var pendingCancellations: [(commandId: String, queuedAtMs: Double)] = []
  private var lastCancelRetryAt: TimeInterval = 0
  private var lastCommandWriteErrorLogAt: TimeInterval = 0
  private var elapsedTimer: Timer?
  private var pollTimer: Timer?
  private var noticeTimer: Timer?
  private var livenessTimer: Timer?
  private var startAckTimer: Timer?
  private var livenessCheckSentAtMs: Double?
  private var unresponsiveSinceMs: Double = 0
  private var commandSequence: UInt64 = 0
  private var startedAt: Date?
  private var darwinObserverRegistered = false
  private var cachedIpcDirectory: URL?

  init(
    appGroupId: String = Bundle.main.object(forInfoDictionaryKey: "CindyAppGroupId") as? String ?? "",
    hostUrlScheme: String = Bundle.main.object(forInfoDictionaryKey: "CindyHostUrlScheme") as? String ?? "cindy",
    ipcDirectoryOverride: URL? = nil
  ) {
    self.appGroupId = appGroupId
    self.hostUrlScheme = hostUrlScheme
    self.ipcDirectoryOverride = ipcDirectoryOverride
    let suite = appGroupId.isEmpty ? nil : UserDefaults(suiteName: appGroupId)
    self.defaults = suite
    self.translateLock = suite?.bool(forKey: VoiceKeyboardIPC.translateLockKey) ?? false
    if let raw = suite?.string(forKey: VoiceKeyboardIPC.targetLanguageKey),
       let parsed = VoiceKeyboardTargetLanguage(rawValue: raw) {
      self.targetLanguage = parsed
    } else {
      self.targetLanguage = .auto
    }
  }

  deinit {
    unregisterDarwinObserver()
  }

  var isHostArmed: Bool {
    hasFullAccess && !hostUnresponsive && hostState.isArmed()
  }

  var isExpanded: Bool {
    isRecording || isProcessing
  }

  var primaryDeliveryMode: VoiceKeyboardDeliveryMode {
    translateLock ? .translate : .refine
  }

  var secondaryDeliveryMode: VoiceKeyboardDeliveryMode {
    translateLock ? .refine : .translate
  }

  var displaySettled: String {
    guard isRecording || isProcessing else { return "" }
    return hostState.settled
  }

  var displayPending: String {
    guard isRecording || isProcessing else { return "" }
    return hostState.pending
  }

  var displayLevel: Float {
    isRecording ? hostState.level : 0
  }

  func startObserving() {
    registerDarwinObserver()
    refreshHostState()
    if hasFullAccess {
      let sentAtMs = Date().timeIntervalSince1970 * 1000
      livenessCheckSentAtMs = sentAtMs
      livenessTimer?.invalidate()
      if hostState.isArmed() {
        livenessTimer = Timer.scheduledTimer(withTimeInterval: 2.5, repeats: false) { [weak self] _ in
          Task { @MainActor [weak self] in
            guard let self, self.livenessCheckSentAtMs != nil else { return }
            self.livenessCheckSentAtMs = nil
            self.markHostUnresponsive()
          }
        }
      }
      retryPendingCancellations(force: true)
      _ = sendCommand(action: .ping, deliveryMode: primaryDeliveryMode, contextBefore: nil, textToTranslate: nil)
    }
    pollTimer?.invalidate()
    pollTimer = Timer.scheduledTimer(withTimeInterval: 0.15, repeats: true) { [weak self] _ in
      Task { @MainActor [weak self] in
        self?.refreshHostState()
      }
    }
  }

  func stopObserving() {
    pollTimer?.invalidate()
    pollTimer = nil
    elapsedTimer?.invalidate()
    elapsedTimer = nil
    noticeTimer?.invalidate()
    noticeTimer = nil
    livenessTimer?.invalidate()
    livenessTimer = nil
    startAckTimer?.invalidate()
    startAckTimer = nil
    livenessCheckSentAtMs = nil
    unregisterDarwinObserver()
  }

  func toggleTranslateLock() {
    translateLock.toggle()
    defaults?.set(translateLock, forKey: VoiceKeyboardIPC.translateLockKey)
    UISelectionFeedbackGenerator().selectionChanged()
  }

  func cycleTargetLanguage() {
    targetLanguage = targetLanguage.next
    defaults?.set(targetLanguage.rawValue, forKey: VoiceKeyboardIPC.targetLanguageKey)
    UISelectionFeedbackGenerator().selectionChanged()
  }

  func requestHostArm() {
    guard let url = URL(string: "\(hostUrlScheme)://voice-keyboard/arm") else { return }
    UIImpactFeedbackGenerator(style: .medium).impactOccurred()
    onOpenHostArmURL?(url)
  }

  func beginVoiceCapture(tapMode: Bool) {
    guard hasFullAccess else {
      showNotice(VoiceKeyboardL10n.string("idle.openAccess"))
      return
    }
    guard isHostArmed else {
      requestHostArm()
      return
    }
    let commandId = UUID().uuidString
    activeCommandId = commandId
    pendingTranslationCharCount = nil
    self.tapMode = tapMode
    isRecording = true
    isProcessing = false
    activeZone = .primary
    elapsedSeconds = 0
    startedAt = Date()
    transientNotice = nil
    startElapsedTimer()
    UIImpactFeedbackGenerator(style: .medium).impactOccurred()
    onExpansionChanged?(true)
    let context = onReadContextBefore?(200)
    retryPendingCancellations(force: true)
    scheduleStartAckTimeout(commandId: commandId)
    let queued = sendCommand(
      id: commandId,
      action: .start,
      deliveryMode: primaryDeliveryMode,
      contextBefore: context,
      textToTranslate: nil
    )
    if !queued {
      stopElapsedTimer()
      startAckTimer?.invalidate()
      startAckTimer = nil
      activeCommandId = nil
      isRecording = false
      self.tapMode = false
      onExpansionChanged?(false)
      UINotificationFeedbackGenerator().notificationOccurred(.error)
    }
  }

  func enterTapMode() {
    guard isRecording, !tapMode else { return }
    tapMode = true
    activeZone = .primary
    UISelectionFeedbackGenerator().selectionChanged()
  }

  func updateHoldZone(_ zone: VoiceKeyboardZone) {
    guard isRecording, !tapMode, zone != activeZone else { return }
    activeZone = zone
    UIImpactFeedbackGenerator(style: .light).impactOccurred()
  }

  func finishVoiceCapture(zone: VoiceKeyboardZone? = nil) {
    guard isRecording else { return }
    let resolvedZone = zone ?? activeZone
    stopElapsedTimer()
    if resolvedZone == .cancel {
      cancelVoiceCapture()
      return
    }
    let deliveryMode: VoiceKeyboardDeliveryMode = resolvedZone == .secondary
      ? secondaryDeliveryMode
      : primaryDeliveryMode
    pendingDeliveryMode = deliveryMode
    isRecording = false
    isProcessing = true
    tapMode = false
    activeZone = .primary
    UIImpactFeedbackGenerator(style: .light).impactOccurred()
    if let commandId = activeCommandId {
      let queued = sendCommand(
        id: commandId,
        action: .stop,
        deliveryMode: deliveryMode,
        contextBefore: onReadContextBefore?(200),
        textToTranslate: nil
      )
      if !queued {
        enqueuePendingCancellation(commandId)
        activeCommandId = nil
        isProcessing = false
        onExpansionChanged?(false)
        UINotificationFeedbackGenerator().notificationOccurred(.error)
      }
    }
  }

  func cancelVoiceCapture() {
    stopElapsedTimer()
    startAckTimer?.invalidate()
    startAckTimer = nil
    let commandId = activeCommandId
    activeCommandId = nil
    pendingTranslationCharCount = nil
    isRecording = false
    isProcessing = false
    tapMode = false
    activeZone = .primary
    onExpansionChanged?(false)
    if let commandId {
      let queued = sendCommand(
        id: commandId,
        action: .cancel,
        deliveryMode: primaryDeliveryMode,
        contextBefore: nil,
        textToTranslate: nil
      )
      if !queued {
        enqueuePendingCancellation(commandId)
      }
    }
  }

  func translateExistingInput() {
    guard hasFullAccess else {
      showNotice(VoiceKeyboardL10n.string("idle.openAccess"))
      return
    }
    guard isHostArmed else {
      requestHostArm()
      return
    }
    let text = (onReadContextBefore?(600) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty else {
      showNotice(VoiceKeyboardL10n.string("status.noText"))
      return
    }
    let rawContext = onReadContextBefore?(600) ?? text
    let commandId = UUID().uuidString
    activeCommandId = commandId
    pendingTranslationCharCount = rawContext.count
    pendingDeliveryMode = .translate
    isRecording = false
    isProcessing = true
    tapMode = false
    onExpansionChanged?(true)
    UIImpactFeedbackGenerator(style: .light).impactOccurred()
    let queued = sendCommand(
      id: commandId,
      action: .translateText,
      deliveryMode: .translate,
      contextBefore: nil,
      textToTranslate: rawContext
    )
    if !queued {
      activeCommandId = nil
      pendingTranslationCharCount = nil
      isProcessing = false
      onExpansionChanged?(false)
      UINotificationFeedbackGenerator().notificationOccurred(.error)
    }
  }

  func invalidateUndo() {
    lastUndoEntry = nil
    canUndo = false
  }

  func validateUndoContext(contextBefore: String) {
    guard let entry = lastUndoEntry else { return }
    if !contextBefore.hasSuffix(entry.insertedText) {
      invalidateUndo()
    }
  }

  func undoLastInsertion() {
    guard let entry = lastUndoEntry else { return }
    let currentBefore = onReadContextBefore?(entry.insertedText.count) ?? ""
    lastUndoEntry = nil
    canUndo = false
    guard currentBefore == entry.insertedText else { return }
    onReplaceBeforeCursor?(entry.insertedText.count, entry.previousText)
    UIImpactFeedbackGenerator(style: .light).impactOccurred()
  }

  func refreshHostState() {
    guard hasFullAccess else { return }
    if let url = ipcFileURL(VoiceKeyboardIPC.stateFileName),
       let data = try? Data(contentsOf: url),
       let state = try? decoder.decode(VoiceKeyboardState.self, from: data) {
      hostState = state
      if let pingMs = livenessCheckSentAtMs, state.updatedAtMs >= pingMs - 100 {
        livenessCheckSentAtMs = nil
        livenessTimer?.invalidate()
        livenessTimer = nil
        if hostUnresponsive {
          hostUnresponsive = false
        }
      } else if hostUnresponsive, state.updatedAtMs > unresponsiveSinceMs {
        hostUnresponsive = false
      }
      if let activeId = activeCommandId, state.commandId == activeId {
        startAckTimer?.invalidate()
        startAckTimer = nil
        switch state.phase {
        case .committed:
          if lastAppliedCommandId != activeId {
            lastAppliedCommandId = activeId
            let text = state.finalText.trimmingCharacters(in: .whitespacesAndNewlines)
            if !text.isEmpty {
              if let replaceCount = pendingTranslationCharCount {
                let previous = onReadContextBefore?(replaceCount) ?? ""
                onReplaceBeforeCursor?(replaceCount, text)
                lastUndoEntry = (insertedText: text, previousText: previous)
              } else {
                let replacedSelection = onReadSelectedText?() ?? ""
                onInsertText?(text)
                lastUndoEntry = (insertedText: text, previousText: replacedSelection)
              }
              canUndo = true
              if let message = state.errorMessage, !message.isEmpty {
                showNotice(message)
                UINotificationFeedbackGenerator().notificationOccurred(.warning)
              } else {
                UINotificationFeedbackGenerator().notificationOccurred(.success)
              }
            }
          }
          pendingTranslationCharCount = nil
          activeCommandId = nil
          isRecording = false
          isProcessing = false
          tapMode = false
          stopElapsedTimer()
          onExpansionChanged?(false)
        case .error:
          pendingTranslationCharCount = nil
          activeCommandId = nil
          isRecording = false
          isProcessing = false
          tapMode = false
          stopElapsedTimer()
          onExpansionChanged?(false)
          if let message = state.errorMessage, !message.isEmpty {
            showNotice(message)
          }
          UINotificationFeedbackGenerator().notificationOccurred(.error)
        case .idle:
          if isRecording || isProcessing {
            pendingTranslationCharCount = nil
            activeCommandId = nil
            isRecording = false
            isProcessing = false
            tapMode = false
            stopElapsedTimer()
            onExpansionChanged?(false)
          }
        case .listening, .refining, .translating:
          break
        }
      }
    }
    retryPendingCancellations()
  }

  private func showNotice(_ text: String) {
    transientNotice = text
    noticeTimer?.invalidate()
    noticeTimer = Timer.scheduledTimer(withTimeInterval: 3.0, repeats: false) { [weak self] _ in
      Task { @MainActor [weak self] in
        self?.transientNotice = nil
      }
    }
  }

  private func startElapsedTimer() {
    elapsedTimer?.invalidate()
    elapsedTimer = Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { [weak self] _ in
      Task { @MainActor [weak self] in
        guard let self, let startedAt = self.startedAt, self.isRecording else { return }
        self.elapsedSeconds = Date().timeIntervalSince(startedAt)
      }
    }
  }

  private func stopElapsedTimer() {
    elapsedTimer?.invalidate()
    elapsedTimer = nil
    startedAt = nil
  }

  private func markHostUnresponsive() {
    unresponsiveSinceMs = Date().timeIntervalSince1970 * 1000
    hostUnresponsive = true
  }

  private func scheduleStartAckTimeout(commandId: String) {
    startAckTimer?.invalidate()
    startAckTimer = Timer.scheduledTimer(withTimeInterval: 3.5, repeats: false) { [weak self] _ in
      Task { @MainActor [weak self] in
        guard let self, self.activeCommandId == commandId, self.hostState.commandId != commandId else {
          return
        }
        self.cancelVoiceCapture()
        self.markHostUnresponsive()
        UINotificationFeedbackGenerator().notificationOccurred(.error)
      }
    }
  }

  private func ipcDirectoryURL() -> URL? {
    if let cached = cachedIpcDirectory {
      return cached
    }
    if let override = ipcDirectoryOverride {
      try? FileManager.default.createDirectory(at: override, withIntermediateDirectories: true)
      cachedIpcDirectory = override
      return override
    }
    guard !appGroupId.isEmpty,
          let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: appGroupId) else {
      return nil
    }
    let directory = container.appendingPathComponent(VoiceKeyboardIPC.directoryName, isDirectory: true)
    try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    cachedIpcDirectory = directory
    return directory
  }

  private func ipcFileURL(_ fileName: String) -> URL? {
    ipcDirectoryURL()?.appendingPathComponent(fileName)
  }

  private func ipcCommandsDirectoryURL() -> URL? {
    guard let base = ipcDirectoryURL() else { return nil }
    let directory = base.appendingPathComponent(VoiceKeyboardIPC.commandsDirectoryName, isDirectory: true)
    try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    return directory
  }

  private func pruneStaleQueuedCommands(in directory: URL, maxRetained: Int = 16) {
    guard let files = try? FileManager.default.contentsOfDirectory(
      at: directory,
      includingPropertiesForKeys: nil,
      options: [.skipsHiddenFiles]
    ) else {
      return
    }
    let sorted = files
      .filter { $0.pathExtension == "json" }
      .sorted { $0.lastPathComponent < $1.lastPathComponent }
    guard sorted.count > maxRetained else { return }
    for obsolete in sorted.prefix(sorted.count - maxRetained) {
      try? FileManager.default.removeItem(at: obsolete)
    }
  }

  private func enqueuePendingCancellation(_ commandId: String) {
    guard !pendingCancellations.contains(where: { $0.commandId == commandId }) else { return }
    pendingCancellations.append((commandId: commandId, queuedAtMs: Date().timeIntervalSince1970 * 1000))
    if pendingCancellations.count > 4 {
      pendingCancellations.removeFirst(pendingCancellations.count - 4)
    }
  }

  private func retryPendingCancellations(force: Bool = false) {
    guard hasFullAccess, !pendingCancellations.isEmpty else { return }
    pendingCancellations.removeAll { entry in
      if hostState.phase == .idle && hostState.updatedAtMs >= entry.queuedAtMs {
        return true
      }
      return hostState.commandId == entry.commandId
        && (hostState.phase == .idle || hostState.phase == .committed || hostState.phase == .error)
    }
    guard !pendingCancellations.isEmpty else { return }
    let now = Date().timeIntervalSinceReferenceDate
    guard force || now - lastCancelRetryAt >= Self.cancelRetryIntervalSeconds else { return }
    lastCancelRetryAt = now
    var remaining: [(commandId: String, queuedAtMs: Double)] = []
    var failed = false
    for entry in pendingCancellations {
      if failed {
        remaining.append(entry)
        continue
      }
      let delivered = sendCommand(
        id: entry.commandId,
        action: .cancel,
        deliveryMode: primaryDeliveryMode,
        contextBefore: nil,
        textToTranslate: nil
      )
      if !delivered {
        remaining.append(entry)
        failed = true
      }
    }
    pendingCancellations = remaining
  }

  private func logCommandWriteFailure(
    action: VoiceKeyboardAction,
    stage: String,
    domain: String,
    code: Int
  ) {
    let now = Date().timeIntervalSinceReferenceDate
    guard lastCommandWriteErrorLogAt == 0
      || now - lastCommandWriteErrorLogAt >= Self.commandWriteErrorLogThrottleSeconds else {
      return
    }
    lastCommandWriteErrorLogAt = now
    logger.error(
      "voice_keyboard_command_write_failed action=\(action.rawValue, privacy: .public) stage=\(stage, privacy: .public) domain=\(domain, privacy: .public) code=\(code, privacy: .public)"
    )
  }

  @discardableResult
  private func sendCommand(
    id: String = UUID().uuidString,
    action: VoiceKeyboardAction,
    deliveryMode: VoiceKeyboardDeliveryMode,
    contextBefore: String?,
    textToTranslate: String?
  ) -> Bool {
    guard let latestURL = ipcFileURL(VoiceKeyboardIPC.commandFileName) else {
      logCommandWriteFailure(
        action: action,
        stage: "container_unavailable",
        domain: "VoiceKeyboardBridge",
        code: -1
      )
      return false
    }
    let sentAtMs = Date().timeIntervalSince1970 * 1000
    let command = VoiceKeyboardCommand(
      id: id,
      action: action,
      deliveryMode: deliveryMode,
      targetLanguage: targetLanguage,
      contextBefore: contextBefore,
      textToTranslate: textToTranslate,
      sentAtMs: sentAtMs
    )
    let data: Data
    do {
      data = try encoder.encode(command)
    } catch {
      let nsError = error as NSError
      logCommandWriteFailure(
        action: action,
        stage: "encode_command",
        domain: nsError.domain,
        code: nsError.code
      )
      return false
    }
    guard let commandsDir = ipcCommandsDirectoryURL() else {
      logCommandWriteFailure(
        action: action,
        stage: "commands_dir_unavailable",
        domain: "VoiceKeyboardBridge",
        code: -2
      )
      return false
    }
    commandSequence &+= 1
    let fileName = String(
      format: "%016llu-%06llu-%@.json",
      UInt64(max(0, sentAtMs)),
      commandSequence,
      id
    )
    do {
      try data.write(to: commandsDir.appendingPathComponent(fileName), options: .atomic)
    } catch {
      let nsError = error as NSError
      logCommandWriteFailure(
        action: action,
        stage: "write_queued_command",
        domain: nsError.domain,
        code: nsError.code
      )
      return false
    }
    pruneStaleQueuedCommands(in: commandsDir)
    do {
      try data.write(to: latestURL, options: .atomic)
    } catch {
      let nsError = error as NSError
      logCommandWriteFailure(
        action: action,
        stage: "write_latest_command",
        domain: nsError.domain,
        code: nsError.code
      )
    }
    let center = CFNotificationCenterGetDarwinNotifyCenter()
    let name = CFNotificationName(VoiceKeyboardIPC.commandNotification as CFString)
    CFNotificationCenterPostNotification(center, name, nil, nil, true)
    return true
  }

  private func registerDarwinObserver() {
    guard !darwinObserverRegistered else { return }
    darwinObserverRegistered = true
    let center = CFNotificationCenterGetDarwinNotifyCenter()
    let observer = Unmanaged.passUnretained(self).toOpaque()
    CFNotificationCenterAddObserver(
      center,
      observer,
      { _, observer, _, _, _ in
        guard let observer else { return }
        let bridge = Unmanaged<VoiceKeyboardBridge>.fromOpaque(observer).takeUnretainedValue()
        Task { @MainActor in
          bridge.refreshHostState()
        }
      },
      VoiceKeyboardIPC.stateNotification as CFString,
      nil,
      .deliverImmediately
    )
  }

  private nonisolated func unregisterDarwinObserver() {
    let center = CFNotificationCenterGetDarwinNotifyCenter()
    let observer = Unmanaged.passUnretained(self).toOpaque()
    CFNotificationCenterRemoveObserver(
      center,
      observer,
      CFNotificationName(VoiceKeyboardIPC.stateNotification as CFString),
      nil
    )
  }
}
