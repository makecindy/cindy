import BackgroundTasks
import ExpoModulesCore
import UIKit
import WidgetKit

final class UsageWidgetBackgroundRefresh {
  static let shared = UsageWidgetBackgroundRefresh()

  static var identifier: String? {
    Bundle.main.object(forInfoDictionaryKey: "CindyUsageWidgetRefreshTaskId") as? String
  }

  private static let interval: TimeInterval = 15 * 60

  private var task: BGAppRefreshTask?
  var onRequest: (() -> Void)?

  var pending: Bool { task != nil }

  func register() {
    guard let identifier = Self.identifier else { return }
    BGTaskScheduler.shared.register(forTaskWithIdentifier: identifier, using: .main) { [weak self] task in
      guard let self, let task = task as? BGAppRefreshTask else {
        task.setTaskCompleted(success: false)
        return
      }
      self.received(task)
    }
  }

  private func received(_ task: BGAppRefreshTask) {
    self.task?.setTaskCompleted(success: false)
    guard UIApplication.shared.isProtectedDataAvailable else {
      task.setTaskCompleted(success: false)
      schedule()
      return
    }
    self.task = task
    task.expirationHandler = { [weak self] in
      DispatchQueue.main.async { self?.finish(success: false) }
    }
    onRequest?()
  }

  func finish(success: Bool) {
    guard let task else { return }
    self.task = nil
    task.setTaskCompleted(success: success)
    schedule()
  }

  func schedule() {
    guard let identifier = Self.identifier else { return }
    WidgetCenter.shared.getCurrentConfigurations { result in
      guard case .success(let widgets) = result else { return }
      DispatchQueue.main.async {
        guard !widgets.isEmpty else {
          BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: identifier)
          return
        }
        let request = BGAppRefreshTaskRequest(identifier: identifier)
        request.earliestBeginDate = Date(timeIntervalSinceNow: Self.interval)
        try? BGTaskScheduler.shared.submit(request)
      }
    }
  }
}

public class CindyUsageWidgetsAppDelegate: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    UsageWidgetBackgroundRefresh.shared.register()
    return true
  }

  public func applicationDidEnterBackground(_ application: UIApplication) {
    UsageWidgetBackgroundRefresh.shared.schedule()
  }
}
