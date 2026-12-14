import CarPlay
import UIKit

@MainActor
public enum CindyCarPlayBootstrap {
  nonisolated static let sceneConnected = Notification.Name("CindyCarPlaySceneConnected")
  public static var start: ((UIWindow) -> Void)?
  public static var window: UIWindow?
  private static var ready = false
  private static var pendingLinks: [() -> Void] = []
  private nonisolated(unsafe) static var connectedSceneFlag = false
  private nonisolated static let connectedSceneLock = NSLock()

  public nonisolated static var hasConnectedScene: Bool {
    connectedSceneLock.lock()
    defer { connectedSceneLock.unlock() }
    return connectedSceneFlag
  }

  public nonisolated static func markSceneConnected() {
    connectedSceneLock.lock()
    let firstConnection = !connectedSceneFlag
    connectedSceneFlag = true
    connectedSceneLock.unlock()
    if firstConnection {
      NotificationCenter.default.post(name: sceneConnected, object: nil)
    }
  }

  public static func sceneConfiguration(for connectingSceneSession: UISceneSession) -> UISceneConfiguration {
    if connectingSceneSession.role == .carTemplateApplication {
      let configuration = UISceneConfiguration(
        name: "Cindy CarPlay",
        sessionRole: connectingSceneSession.role
      )
      configuration.sceneClass = CPTemplateApplicationScene.self
      if #available(iOS 26.4, *) {
        configuration.delegateClass = CindyCarPlaySceneDelegate.self
      } else {
        configuration.delegateClass = CindyCarPlayUnsupportedSceneDelegate.self
      }
      return configuration
    }
    let name = connectingSceneSession.role == .windowApplication ? "Default Configuration" : nil
    return UISceneConfiguration(name: name, sessionRole: connectingSceneSession.role)
  }

  public static func whenReady(_ action: @escaping () -> Void) {
    if ready { action() } else { pendingLinks.append(action) }
  }

  public static func markReady() {
    ready = true
    let pending = pendingLinks
    pendingLinks.removeAll()
    pending.forEach { $0() }
  }

  public static func markReloading() { ready = false }

  public static func ensureStarted() {
    guard window == nil, let start else { return }
    let holder = UIWindow(frame: .zero)
    window = holder
    start(holder)
    holder.isHidden = true
  }

  public static func adopt(_ next: UIWindow) -> Bool {
    guard let previous = window, let root = previous.rootViewController else { return false }
    previous.rootViewController = nil
    next.rootViewController = root
    window = next
    return true
  }
}
