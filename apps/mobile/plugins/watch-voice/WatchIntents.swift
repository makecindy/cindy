#if os(watchOS)
import AppIntents

struct CindyWatchDispatchIntent: AppIntent {
  static let title: LocalizedStringResource = "watch.intent.dispatch"
  static let description = IntentDescription("watch.intent.dispatchDetail")
  static let openAppWhenRun = true
  static let authenticationPolicy: IntentAuthenticationPolicy = .requiresLocalDeviceAuthentication

  @Parameter(title: "watch.intent.request", requestValueDialog: "watch.dispatch.prompt")
  var request: String?

  static var parameterSummary: some ParameterSummary {
    Summary("watch.intent.dispatch \(\.$request)")
  }

  @MainActor
  func perform() async throws -> some IntentResult {
    WatchVoiceController.shared.beginDispatch(
      (request ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    )
    return .result()
  }
}

struct CindyWatchPendingIntent: AppIntent {
  static let title: LocalizedStringResource = "watch.intent.pending"
  static let openAppWhenRun = true
  static let authenticationPolicy: IntentAuthenticationPolicy = .requiresLocalDeviceAuthentication

  @MainActor
  func perform() async throws -> some IntentResult {
    WatchVoiceController.shared.showApprovalSheet = true
    return .result()
  }
}

struct CindyWatchShortcuts: AppShortcutsProvider {
  static var appShortcuts: [AppShortcut] {
    AppShortcut(
      intent: CindyWatchDispatchIntent(),
      phrases: ["Ask \(.applicationName)", "New task in \(.applicationName)"],
      shortTitle: "watch.intent.dispatch",
      systemImageName: "mic.fill"
    )
    AppShortcut(
      intent: CindyWatchPendingIntent(),
      phrases: ["What needs me in \(.applicationName)"],
      shortTitle: "watch.intent.pending",
      systemImageName: "checkmark.shield.fill"
    )
  }
}
#endif
