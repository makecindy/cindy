import Combine
import Foundation
import UIKit

@MainActor
final class VoiceKeyboardBridge: ObservableObject {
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
  @Published var hasFullAccess = false
  @Published var hasTextToTranslate = false
  @Published var needsInputModeSwitchKey = true

  var onInsertText: ((String) -> Void)?
  var onReplaceBeforeCursor: ((Int, String) -> Void)?
  var onDeleteBackward: (() -> Void)?
  var onInsertNewline: (() -> Void)?
  var onAdvanceInputMode: (() -> Void)?
  var onReadContextBefore: ((Int) -> String)?
  var onOpenHostArmURL: ((URL) -> Void)?
  var onExpansionChanged: ((Bool) -> Void)?

  private let appGroupId: String
  private let hostUrlScheme: String
  private let ipcDirectoryOverride: URL?
  private let defaults: UserDefaults?
  private let encoder = JSONEncoder()
  private let decoder = JSONDecoder()

  private var activeCommandId: String?
  private var pendingTranslationCharCount: Int?
  private var lastAppliedCommandId: String?
  private var lastUndoEntry: (insertedText: String, previousText: String)?
  private var elapsedTimer: Timer?
  private var pollTimer: Timer?
  private var noticeTimer: Timer?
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
    hasFullAccess && hostState.isArmed()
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
      sendCommand(action: .ping, deliveryMode: primaryDeliveryMode, contextBefore: nil, textToTranslate: nil)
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
    sendCommand(
      id: commandId,
      action: .start,
      deliveryMode: primaryDeliveryMode,
      contextBefore: context,
      textToTranslate: nil
    )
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
      sendCommand(
        id: commandId,
        action: .stop,
        deliveryMode: deliveryMode,
        contextBefore: onReadContextBefore?(200),
        textToTranslate: nil
      )
    }
  }

  func cancelVoiceCapture() {
    stopElapsedTimer()
    let commandId = activeCommandId
    activeCommandId = nil
    pendingTranslationCharCount = nil
    isRecording = false
    isProcessing = false
    tapMode = false
    activeZone = .primary
    onExpansionChanged?(false)
    if let commandId {
      sendCommand(
        id: commandId,
        action: .cancel,
        deliveryMode: primaryDeliveryMode,
        contextBefore: nil,
        textToTranslate: nil
      )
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
    sendCommand(
      id: commandId,
      action: .translateText,
      deliveryMode: .translate,
      contextBefore: nil,
      textToTranslate: rawContext
    )
  }

  func validateUndoContext(contextBefore: String) {
    guard let entry = lastUndoEntry else { return }
    if !contextBefore.hasSuffix(entry.insertedText) {
      lastUndoEntry = nil
      canUndo = false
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
    guard hasFullAccess, let url = ipcFileURL(VoiceKeyboardIPC.stateFileName),
          let data = try? Data(contentsOf: url),
          let state = try? decoder.decode(VoiceKeyboardState.self, from: data) else {
      return
    }
    hostState = state
    guard let activeId = activeCommandId, state.commandId == activeId else { return }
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
            onInsertText?(text)
            lastUndoEntry = (insertedText: text, previousText: "")
          }
          canUndo = true
          UINotificationFeedbackGenerator().notificationOccurred(.success)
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
      if isProcessing {
        pendingTranslationCharCount = nil
        activeCommandId = nil
        isProcessing = false
        onExpansionChanged?(false)
      }
    case .listening, .refining, .translating:
      break
    }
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

  private func ipcFileURL(_ fileName: String) -> URL? {
    if let cached = cachedIpcDirectory {
      return cached.appendingPathComponent(fileName)
    }
    if let override = ipcDirectoryOverride {
      try? FileManager.default.createDirectory(at: override, withIntermediateDirectories: true)
      cachedIpcDirectory = override
      return override.appendingPathComponent(fileName)
    }
    guard !appGroupId.isEmpty,
          let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: appGroupId) else {
      return nil
    }
    let directory = container.appendingPathComponent(VoiceKeyboardIPC.directoryName, isDirectory: true)
    try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    cachedIpcDirectory = directory
    return directory.appendingPathComponent(fileName)
  }

  private func sendCommand(
    id: String = UUID().uuidString,
    action: VoiceKeyboardAction,
    deliveryMode: VoiceKeyboardDeliveryMode,
    contextBefore: String?,
    textToTranslate: String?
  ) {
    guard let url = ipcFileURL(VoiceKeyboardIPC.commandFileName) else { return }
    let command = VoiceKeyboardCommand(
      id: id,
      action: action,
      deliveryMode: deliveryMode,
      targetLanguage: targetLanguage,
      contextBefore: contextBefore,
      textToTranslate: textToTranslate,
      sentAtMs: Date().timeIntervalSince1970 * 1000
    )
    guard let data = try? encoder.encode(command) else { return }
    try? data.write(to: url, options: .atomic)
    let center = CFNotificationCenterGetDarwinNotifyCenter()
    let name = CFNotificationName(VoiceKeyboardIPC.commandNotification as CFString)
    CFNotificationCenterPostNotification(center, name, nil, nil, true)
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
