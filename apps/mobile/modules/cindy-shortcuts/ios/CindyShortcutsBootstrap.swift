import Expo
import UIKit

/// Boots React Native headlessly into a detached holder window when a background App Intent
/// launches the terminated app under iOS's UIScene lifecycle (where no UIWindowScene connects),
/// and hands that single root view controller to the real UIWindow if the user later opens Cindy.
@MainActor
public enum CindyShortcutsBootstrap {
  public private(set) static var headlessWindow: UIWindow?

  /// Ensures React Native is running so JS bridges can fulfill a background Shortcut request.
  /// No-ops if a foreground scene or CarPlay already booted the root.
  public static func ensureStarted() {
    guard let provider = UIApplication.shared.delegate as? ExpoReactNativeFactoryProvider else {
      return
    }
    if provider.window != nil {
      return
    }
    guard let factory = provider.reactNativeFactory else {
      return
    }
    let holder = UIWindow(frame: .zero)
    holder.isHidden = true
    headlessWindow = holder
    provider.window = holder
    factory.startReactNative(
      withModuleName: provider.reactNativeFactoryModuleName,
      in: holder,
      initialProperties: nil,
      launchOptions: nil
    )
  }

  /// Moves the headless React Native root onto the foreground scene's UIWindow so the app
  /// never mounts a second AuthProvider / DeviceLinkProvider.
  public static func adoptIfNeeded(into windowScene: UIWindowScene) -> UIWindow? {
    guard let previous = headlessWindow,
          let provider = UIApplication.shared.delegate as? ExpoReactNativeFactoryProvider,
          provider.window === previous,
          let root = previous.rootViewController
    else {
      return nil
    }
    headlessWindow = nil
    previous.rootViewController = nil
    let next = UIWindow(windowScene: windowScene)
    next.rootViewController = root
    provider.window = next
    next.makeKeyAndVisible()
    return next
  }
}
