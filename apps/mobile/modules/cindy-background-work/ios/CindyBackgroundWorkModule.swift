import ExpoModulesCore
import UIKit

public final class CindyBackgroundWorkModule: Module {
  private var tasks: [Int: UIBackgroundTaskIdentifier] = [:]
  private var lastId = 0

  public func definition() -> ModuleDefinition {
    Name("CindyBackgroundWork")

    Events("onUploadProgress", "onUploadComplete")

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
    }

    AsyncFunction("begin") { () -> [String: Int] in
      self.lastId += 1
      let id = self.lastId
      var task = UIBackgroundTaskIdentifier.invalid
      task = UIApplication.shared.beginBackgroundTask(withName: "cindy.notification-action") { [weak self] in
        self?.tasks.removeValue(forKey: id)
        UIApplication.shared.endBackgroundTask(task)
      }
      guard task != .invalid else { return ["id": 0, "remainingMs": 0] }
      self.tasks[id] = task
      let remaining = UIApplication.shared.backgroundTimeRemaining
      return ["id": id, "remainingMs": remaining > 3_600 ? -1 : Int(max(0, remaining) * 1_000)]
    }.runOnQueue(.main)

    AsyncFunction("end") { (id: Int) in
      self.end(id)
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

  private func end(_ id: Int) {
    guard let task = tasks.removeValue(forKey: id) else { return }
    UIApplication.shared.endBackgroundTask(task)
  }
}
