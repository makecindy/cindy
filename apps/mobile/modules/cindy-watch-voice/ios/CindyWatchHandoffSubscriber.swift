import ExpoModulesCore
import UIKit

public final class CindyWatchHandoffSubscriber: ExpoAppDelegateSubscriber {
  private static let activityType = "app.cindy.task"

  public func application(
    _ application: UIApplication,
    continue userActivity: NSUserActivity,
    restorationHandler: @escaping ([any UIUserActivityRestoring]?) -> Void
  ) -> Bool {
    guard userActivity.activityType == Self.activityType,
          let url = Self.taskURL(userActivity.userInfo) else { return false }
    application.open(url)
    restorationHandler(nil)
    return true
  }

  private static func taskURL(_ info: [AnyHashable: Any]?) -> URL? {
    guard let sessionId = info?["sessionId"] as? String, (1...128).contains(sessionId.count),
          let deviceId = info?["deviceId"] as? String, (1...128).contains(deviceId.count),
          let path = sessionId.addingPercentEncoding(withAllowedCharacters: .alphanumerics),
          let scheme = Bundle.main.object(forInfoDictionaryKey: "CindyTaskHandoffScheme") as? String else { return nil }
    var components = URLComponents()
    components.scheme = scheme
    components.host = "session"
    components.percentEncodedPath = "/\(path)"
    components.queryItems = [URLQueryItem(name: "device", value: deviceId)]
    return components.url
  }
}
