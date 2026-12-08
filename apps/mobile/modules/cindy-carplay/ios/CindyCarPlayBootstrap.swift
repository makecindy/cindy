import UIKit

@MainActor
public enum CindyCarPlayBootstrap {
  public static var start: ((UIWindow) -> Void)?
  public static var window: UIWindow?
  private static var ready = false
  private static var pendingLinks: [() -> Void] = []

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
