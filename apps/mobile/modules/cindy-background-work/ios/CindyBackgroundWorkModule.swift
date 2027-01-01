import ExpoModulesCore
import UIKit

public final class CindyBackgroundWorkModule: Module {
  private var tasks: [Int: UIBackgroundTaskIdentifier] = [:]
  private var lastId = 0

  public func definition() -> ModuleDefinition {
    Name("CindyBackgroundWork")

    Events("onUploadProgress", "onUploadComplete", "onTaskExpiring", "onContinuedExpired")

    OnCreate {
      CindyBackgroundUploadManager.shared.setObservers(
        onProgress: { [weak self] transferId, totalBytesSent, totalBytesExpectedToSend in
          self?.sendEvent("onUploadProgress", [
            "transferId": transferId,
            "totalBytesSent": Double(totalBytesSent),
            "totalBytesExpectedToSend": Double(totalBytesExpectedToSend),
          ])
        },
        onComplete: { [weak self] result in
          self?.sendEvent("onUploadComplete", result.toDictionary())
        }
      )
      CindyBackgroundUploadManager.shared.ensureSessionAttached()
    }

    OnDestroy {
      CindyBackgroundUploadManager.shared.setObservers(onProgress: nil, onComplete: nil)
      if Thread.isMainThread {
        self.endAllTasks()
      } else {
        DispatchQueue.main.async {
          self.endAllTasks()
        }
      }
    }

    AsyncFunction("begin") { () -> [String: Int] in
      return self.beginTask(named: "cindy.notification-action", emitExpiringEvent: false)
    }.runOnQueue(.main)

    AsyncFunction("beginExpiring") { (name: String?) -> [String: Int] in
      let taskName = (name?.isEmpty == false) ? name! : "cindy.background-work"
      return self.beginTask(named: taskName, emitExpiringEvent: true)
    }.runOnQueue(.main)

    AsyncFunction("end") { (id: Int) in
      self.end(id)
    }.runOnQueue(.main)

    Function("supportsContinued") { () -> Bool in
      if #available(iOS 26.0, *) { return CindyContinuedWork.identifierPrefix != nil }
      return false
    }

    AsyncFunction("beginContinued") { (title: String, subtitle: String, promise: Promise) in
      guard #available(iOS 26.0, *) else {
        promise.resolve(0)
        return
      }
      self.lastId += 1
      let id = self.lastId
      CindyContinuedWork.shared.begin(id: id, title: title, subtitle: subtitle, onExpired: { [weak self] in
        self?.sendEvent("onContinuedExpired", ["id": id])
      }, started: { granted in
        promise.resolve(granted ? id : 0)
      })
    }.runOnQueue(.main)

    AsyncFunction("updateContinued") { (id: Int, title: String, subtitle: String, completed: Double, total: Double) in
      if #available(iOS 26.0, *) {
        CindyContinuedWork.shared.update(id: id, title: title, subtitle: subtitle, completed: Int64(completed), total: Int64(total))
      }
    }.runOnQueue(.main)

    AsyncFunction("endContinued") { (id: Int, success: Bool) in
      if #available(iOS 26.0, *) {
        CindyContinuedWork.shared.end(id: id, success: success)
      }
    }.runOnQueue(.main)

    AsyncFunction("getForegroundState") { () -> [String: Any] in
      let appState: String
      switch UIApplication.shared.applicationState {
      case .active: appState = "active"
      case .inactive: appState = "inactive"
      case .background: appState = "background"
      @unknown default: appState = "unknown"
      }

      var windowSceneState = "none"
      var hasVisibleWindow = false
      var hasKeyWindow = false

      for scene in UIApplication.shared.connectedScenes {
        guard let windowScene = scene as? UIWindowScene,
              windowScene.session.role == .windowApplication else {
          continue
        }
        switch windowScene.activationState {
        case .foregroundActive:
          windowSceneState = "foregroundActive"
        case .foregroundInactive:
          if windowSceneState != "foregroundActive" {
            windowSceneState = "foregroundInactive"
          }
        case .background:
          if windowSceneState == "none" || windowSceneState == "unattached" {
            windowSceneState = "background"
          }
        case .unattached:
          if windowSceneState == "none" {
            windowSceneState = "unattached"
          }
        @unknown default:
          break
        }

        for window in windowScene.windows {
          if window.isKeyWindow {
            hasKeyWindow = true
          }
          if !window.isHidden && window.alpha > 0.01 && !window.bounds.isEmpty {
            hasVisibleWindow = true
          }
        }
      }

      return [
        "appState": appState,
        "windowSceneState": windowSceneState,
        "hasVisibleWindow": hasVisibleWindow,
        "hasKeyWindow": hasKeyWindow,
      ]
    }.runOnQueue(.main)

    AsyncFunction("startUpload") { (options: [String: Any], promise: Promise) in
      guard let transferId = options["transferId"] as? String,
            let url = options["url"] as? String,
            let fileUri = options["fileUri"] as? String else {
        promise.reject("INVALID_UPLOAD_ARGS", "Missing transferId, url, or fileUri")
        return
      }
      let method = (options["method"] as? String) ?? "PUT"
      let rawHeaders = (options["headers"] as? [String: Any]) ?? [:]
      var headers: [String: String] = [:]
      for (key, value) in rawHeaders {
        if let text = value as? String {
          headers[key] = text
        }
      }
      let disableRedirects = (options["disableRedirects"] as? Bool) ?? false
      let spec = CindyBackgroundUploadRequest(
        transferId: transferId,
        url: url,
        fileUri: fileUri,
        method: method,
        headers: headers,
        disableRedirects: disableRedirects
      )
      CindyBackgroundUploadManager.shared.startUpload(spec) { outcome in
        switch outcome {
        case .success(let result):
          promise.resolve(result.toDictionary())
        case .failure(let error):
          promise.reject("UPLOAD_START_FAILED", error.localizedDescription)
        }
      }
    }

    AsyncFunction("getUploadResult") { (transferId: String, promise: Promise) in
      CindyBackgroundUploadManager.shared.getUploadResult(transferId: transferId) { payload in
        promise.resolve(payload)
      }
    }

    AsyncFunction("attachUpload") { (transferId: String, promise: Promise) in
      CindyBackgroundUploadManager.shared.attachUpload(transferId: transferId) { result in
        promise.resolve(result?.toDictionary())
      }
    }

    AsyncFunction("cancelUpload") { (transferId: String, promise: Promise) in
      CindyBackgroundUploadManager.shared.cancelUpload(transferId: transferId) {
        promise.resolve(nil)
      }
    }

    AsyncFunction("acknowledgeUpload") { (transferId: String, promise: Promise) in
      CindyBackgroundUploadManager.shared.acknowledgeUpload(transferId: transferId) {
        promise.resolve(nil)
      }
    }

    AsyncFunction("listActiveUploadIds") { (promise: Promise) in
      CindyBackgroundUploadManager.shared.listActiveUploadIds { ids in
        promise.resolve(ids)
      }
    }

    AsyncFunction("finishBackgroundEvents") { () in
      CindyBackgroundUploadManager.shared.finishBackgroundEvents()
    }
  }

  private func beginTask(named name: String, emitExpiringEvent: Bool) -> [String: Int] {
    lastId += 1
    let id = lastId
    var task = UIBackgroundTaskIdentifier.invalid
    task = UIApplication.shared.beginBackgroundTask(withName: name) { [weak self] in
      guard let self else {
        if task != .invalid {
          UIApplication.shared.endBackgroundTask(task)
        }
        return
      }
      if emitExpiringEvent {
        self.handleTaskExpiring(id: id)
      } else {
        self.end(id)
      }
    }
    guard task != .invalid else { return ["id": 0, "remainingMs": 0] }
    tasks[id] = task
    let remaining = UIApplication.shared.backgroundTimeRemaining
    return ["id": id, "remainingMs": remaining > 3_600 ? -1 : Int(max(0, remaining) * 1_000)]
  }

  private func handleTaskExpiring(id: Int) {
    guard tasks[id] != nil else { return }
    sendEvent("onTaskExpiring", ["id": id])
    end(id)
  }

  private func end(_ id: Int) {
    guard let task = tasks.removeValue(forKey: id) else { return }
    UIApplication.shared.endBackgroundTask(task)
  }

  private func endAllTasks() {
    if #available(iOS 26.0, *) { CindyContinuedWork.shared.endAll() }
    let activeTasks = Array(tasks.values)
    tasks.removeAll()
    for task in activeTasks {
      UIApplication.shared.endBackgroundTask(task)
    }
  }
}
