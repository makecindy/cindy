import Expo
import UIKit

@MainActor
public enum CindyShortcutsBootstrap {
  public private(set) static var headlessWindow: UIWindow?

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
