import ExpoModulesCore
import UIKit
import WidgetKit

/// Expo native module exposing the iOS Shortcuts / Action Button bridge to JS.
public final class CindyShortcutsModule: Module {
  public func definition() -> ModuleDefinition {
    Name("CindyShortcuts")

    Events("onForegroundAction", "onShortcutRequest", "onShortcutRequestCancelled")

    OnStartObserving("onForegroundAction") {
      CindyShortcutsBridge.shared.setForegroundObserver { [weak self] payload in
        self?.sendEvent("onForegroundAction", payload)
      }
    }

    OnStopObserving("onForegroundAction") {
      CindyShortcutsBridge.shared.setForegroundObserver(nil)
    }

    OnStartObserving("onShortcutRequest") {
      CindyShortcutsBridge.shared.setRequestObserver { [weak self] payload in
        self?.sendEvent("onShortcutRequest", payload)
      }
    }

    OnStopObserving("onShortcutRequest") {
      CindyShortcutsBridge.shared.setRequestObserver(nil)
    }

    OnStartObserving("onShortcutRequestCancelled") {
      CindyShortcutsBridge.shared.setCancellationObserver { [weak self] id in
        self?.sendEvent("onShortcutRequestCancelled", ["id": id])
      }
    }

    OnStopObserving("onShortcutRequestCancelled") {
      CindyShortcutsBridge.shared.setCancellationObserver(nil)
    }

    Function("writeCatalog") { (json: String) -> Bool in
      let ok = CindyShortcutsStore.writeCatalogJSON(json)
      if ok {
        CindyShortcutsBridge.shared.notifyCatalogChanged()
        Self.reloadSystemControls()
      }
      return ok
    }

    Function("readCatalog") { () -> String? in
      CindyShortcutsStore.readCatalogJSON()
    }

    Function("clearCatalog") { () -> Void in
      CindyShortcutsStore.clearCatalog()
      CindyShortcutsBridge.shared.notifyCatalogChanged()
      Self.reloadSystemControls()
    }

    Function("consumePendingForegroundActions") { () -> [[String: Any]] in
      CindyShortcutsBridge.shared.consumePendingForegroundActions()
    }

    Function("consumePendingRequests") { () -> [[String: Any]] in
      CindyShortcutsBridge.shared.consumePendingRequests()
    }

    Function("isRequestPending") { (id: String) -> Bool in
      CindyShortcutsBridge.shared.isRequestPending(id: id)
    }

    AsyncFunction("resolveRequest") { (id: String, resultJson: String) in
      let decoded = (try? JSONSerialization.jsonObject(with: Data(resultJson.utf8))) as? [String: Any]
      CindyShortcutsBridge.shared.resolveRequest(
        id: id,
        result: decoded ?? ["ok": false, "errorCode": "invalid_response"]
      )
    }

    Function("cleanupAttachments") { (requestId: String) -> Void in
      CindyShortcutsStore.cleanupAttachments(requestId: requestId)
    }

    Function("reloadControls") { () -> Void in
      Self.reloadSystemControls()
    }

    AsyncFunction("isProtectedDataAvailable") { () -> Bool in
      UIApplication.shared.isProtectedDataAvailable
    }.runOnQueue(.main)
  }

  private static func reloadSystemControls() {
    if #available(iOS 18.0, *) {
      ControlCenter.shared.reloadAllControls()
    }
  }
}

public final class CindyShortcutsAppDelegate: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    CindyShortcutsStore.sweepExpiredAttachments()
    if let registrar = NSClassFromString("CindyShortcutsRegistrar") as? NSObject.Type {
      let selector = NSSelectorFromString("register")
      if registrar.responds(to: selector) {
        registrar.perform(selector)
      }
    }
    return true
  }
}
