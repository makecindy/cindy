import AppIntents
internal import CindyShortcuts
import Foundation

/// Registers Cindy's ready-to-use App Shortcuts with Siri, Spotlight, Shortcuts gallery, and
/// iPhone Action Button → Shortcut picker. Phrases are localized via `AppShortcuts.strings`.
@available(iOS 16.0, *)
struct CindyAppShortcutsProvider: AppShortcutsProvider {
  static var shortcutTileColor: ShortcutTileColor = .red

  @AppShortcutsBuilder
  static var appShortcuts: [AppShortcut] {
    AppShortcut(
      intent: VoiceNewTaskIntent(),
      phrases: [
        "Start a voice task in \(.applicationName)",
        "Voice task in \(.applicationName)",
        "Dictate a task in \(.applicationName)",
      ],
      shortTitle: "Voice New Task",
      systemImageName: "mic.fill"
    )
    AppShortcut(
      intent: StartVoiceCallIntent(),
      phrases: [
        "Talk to \(.applicationName)",
        "Start a voice call in \(.applicationName)",
        "Call my Buddy in \(.applicationName)",
      ],
      shortTitle: "Voice Call",
      systemImageName: "waveform"
    )
    AppShortcut(
      intent: SendTaskIntent(),
      phrases: [
        "Send a task to \(.applicationName)",
        "Ask \(.applicationName) to work on something",
      ],
      shortTitle: "Send Task",
      systemImageName: "paperplane.fill"
    )
    AppShortcut(
      intent: GetTaskStatusIntent(),
      phrases: [
        "Check task status in \(.applicationName)",
        "What is \(.applicationName) working on",
      ],
      shortTitle: "Task Status",
      systemImageName: "checklist"
    )
    AppShortcut(
      intent: GetSubscriptionQuotaIntent(),
      phrases: [
        "Check subscription quota in \(.applicationName)",
        "How much quota is left in \(.applicationName)",
      ],
      shortTitle: "Subscription Quota",
      systemImageName: "gauge.with.dots.needle.67percent"
    )
    AppShortcut(
      intent: OpenCindyIntent(),
      phrases: [
        "Open pending tasks in \(.applicationName)",
        "Show \(\.$destination) in \(.applicationName)",
      ],
      shortTitle: "Open Cindy",
      systemImageName: "bell.badge.fill"
    )
  }
}

/// Hook discovered via `NSClassFromString("CindyShortcutsRegistrar")` from `CindyShortcutsAppDelegate`
/// so catalog updates refresh Siri / Shortcuts dynamic parameters without patching `AppDelegate.swift`.
@available(iOS 16.0, *)
@objc(CindyShortcutsRegistrar)
final class CindyShortcutsRegistrar: NSObject {
  @objc static func register() {
    CindyShortcutsBridge.shared.setCatalogChangedHook {
      CindyAppShortcutsProvider.updateAppShortcutParameters()
    }
    CindyAppShortcutsProvider.updateAppShortcutParameters()
  }
}
