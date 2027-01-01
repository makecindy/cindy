import ExpoModulesCore
import UIKit

public final class CindyNotificationStateModule: Module {
  private static let avatarQueue = DispatchQueue(label: "app.cindy.notification-avatars", qos: .utility)

  public func definition() -> ModuleDefinition {
    Name("CindyNotificationState")
    Function("setAvatarOwner") { (owner: String) in
      CindyNotificationStateModule.avatarQueue.async { NotificationAvatarCache.shared?.activate(owner) }
    }
    Function("cacheAvatar") { (owner: String, key: String, uri: String) in
      CindyNotificationStateModule.avatarQueue.async { NotificationAvatarCache.shared?.store(owner: owner, key: key, uri: uri) }
    }
    AsyncFunction("retire") { (recipient: String, ids: [String], promise: Promise) in
      NotificationRetirement.retire(["recipientId": recipient, "dismissIds": ids]) { promise.resolve(nil) }
    }
  }
}
public final class CindyNotificationStateSubscriber: ExpoAppDelegateSubscriber {
  public func application(_ application: UIApplication, didReceiveRemoteNotification userInfo: [AnyHashable: Any],
    fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void) {
    guard userInfo["dismissIds"] != nil else { completionHandler(.noData); return }
    NotificationRetirement.retire(userInfo) { completionHandler(.newData) }
  }
}
