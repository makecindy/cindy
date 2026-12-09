import CoreHaptics
import ExpoModulesCore
import UIKit

public final class CindyHapticsModule: Module {
  private static let supportedKinds = ["selection", "commit", "read", "archive", "success"]
  private var lastFeedback: TimeInterval = -.infinity
  private weak var feedbackView: UIView?
  private var selection: UISelectionFeedbackGenerator?
  private var impact: UIImpactFeedbackGenerator?
  private var rigidImpact: UIImpactFeedbackGenerator?
  private var softImpact: UIImpactFeedbackGenerator?
  private var notification: UINotificationFeedbackGenerator?

  public func definition() -> ModuleDefinition {
    Name("CindyHaptics")
    Constants([
      "supportedKinds": Self.supportedKinds,
    ])
    AsyncFunction("play") { (kind: String) -> Bool in
      guard Self.supportedKinds.contains(kind),
            CHHapticEngine.capabilitiesForHardware().supportsHaptics,
            UIApplication.shared.applicationState == .active else { return false }
      guard let window = UIApplication.shared.connectedScenes
        .compactMap({ $0 as? UIWindowScene })
        .first(where: { $0.activationState == .foregroundActive })?
        .windows.first(where: { $0.isKeyWindow }) else { return false }
      if self.feedbackView !== window {
        self.releaseFeedback()
        self.feedbackView = window
        if #available(iOS 17.5, *) {
          self.selection = UISelectionFeedbackGenerator(view: window)
          self.impact = UIImpactFeedbackGenerator(style: .light, view: window)
          self.rigidImpact = UIImpactFeedbackGenerator(style: .rigid, view: window)
          self.softImpact = UIImpactFeedbackGenerator(style: .soft, view: window)
          self.notification = UINotificationFeedbackGenerator(view: window)
        } else {
          self.selection = UISelectionFeedbackGenerator()
          self.impact = UIImpactFeedbackGenerator(style: .light)
          self.rigidImpact = UIImpactFeedbackGenerator(style: .rigid)
          self.softImpact = UIImpactFeedbackGenerator(style: .soft)
          self.notification = UINotificationFeedbackGenerator()
        }
      }
      let now = ProcessInfo.processInfo.systemUptime
      guard now - self.lastFeedback >= 0.08 else { return false }
      self.lastFeedback = now
      switch kind {
      case "selection":
        self.selection?.selectionChanged()
        self.selection?.prepare()
      case "read":
        self.rigidImpact?.impactOccurred(intensity: 0.55)
        self.rigidImpact?.prepare()
      case "archive":
        self.softImpact?.impactOccurred(intensity: 0.9)
        self.softImpact?.prepare()
      case "success":
        self.notification?.notificationOccurred(.success)
        self.notification?.prepare()
      default:
        self.impact?.impactOccurred()
        self.impact?.prepare()
      }
      return true
    }.runOnQueue(.main)
    OnDestroy { [weak self] in
      guard let self else { return }
      DispatchQueue.main.async { self.releaseFeedback() }
    }
  }

  private func releaseFeedback() {
    if #available(iOS 17.5, *) {
      if let selection { feedbackView?.removeInteraction(selection) }
      if let impact { feedbackView?.removeInteraction(impact) }
      if let rigidImpact { feedbackView?.removeInteraction(rigidImpact) }
      if let softImpact { feedbackView?.removeInteraction(softImpact) }
      if let notification { feedbackView?.removeInteraction(notification) }
    }
    selection = nil
    impact = nil
    rigidImpact = nil
    softImpact = nil
    notification = nil
    feedbackView = nil
  }
}
