import ExpoModulesCore
import AVFoundation
import UIKit

private struct CarPlayTranscriptItemRecord: Record {
  @Field var id: String = ""
  @Field var kind: String = "user"
  @Field var text: String = ""
  @Field var handoffState: String?
  @Field var failed: String?
  @Field var time: String?
}

private struct CarPlayTranscriptPayloadRecord: Record {
  @Field var liveDraft: String = ""
  @Field var items: [CarPlayTranscriptItemRecord] = []
}

public class CindyCarPlayModule: Module {
  private var ownedScope: String?
  private var protectedDataObserver: NSObjectProtocol?
  private var sceneConnectedObserver: NSObjectProtocol?

  private static func isCarPlayEnabled() -> Bool {
    let manifest = Bundle.main.object(forInfoDictionaryKey: "UIApplicationSceneManifest") as? [String: Any]
    let scenes = manifest?["UISceneConfigurations"] as? [String: Any]
    if scenes?["CPTemplateApplicationSceneSessionRoleApplication"] != nil {
      return true
    }
    return CindyCarPlayBootstrap.hasConnectedScene
  }

  public func definition() -> ModuleDefinition {
    Name("CindyCarPlay")
    Property("enabled") { Self.isCarPlayEnabled() }
    Events("command", "connection", "protectedData", "enabledChanged")
    OnDestroy { [weak self] in
      if let observer = self?.protectedDataObserver { NotificationCenter.default.removeObserver(observer) }
      if let observer = self?.sceneConnectedObserver { NotificationCenter.default.removeObserver(observer) }
      let scope = self?.ownedScope
      Task { @MainActor in
        if #available(iOS 26.4, *), let scope, CarPlayVoiceController.shared.owner == scope {
          CarPlayVoiceController.shared.owner = nil
          CarPlayVoiceController.shared.command = nil
          CarPlayVoiceController.shared.connectionChanged = nil
          CarPlayVoiceController.shared.update("unavailable")
        }
      }
    }
    OnCreate { [weak self] in
      self?.sceneConnectedObserver = NotificationCenter.default.addObserver(
        forName: CindyCarPlayBootstrap.sceneConnected, object: nil, queue: .main
      ) { [weak self] _ in self?.sendEvent("enabledChanged", [:]) }
      self?.protectedDataObserver = NotificationCenter.default.addObserver(
        forName: UIApplication.protectedDataDidBecomeAvailableNotification, object: nil, queue: .main
      ) { [weak self] _ in self?.sendEvent("protectedData", [:]) }
      Task { @MainActor [weak self] in
        CindyCarPlayBootstrap.markReloading()
        if #available(iOS 26.4, *) {
          CarPlayVoiceController.shared.connectionChanged = { [weak self] snapshot in
            self?.sendEvent("connection", snapshot)
          }
        }
      }
    }
    AsyncFunction("prepareConnectionCredentials") { () -> Bool in
      guard Self.isCarPlayEnabled() else { return false }
      let unlocked = await MainActor.run { UIApplication.shared.isProtectedDataAvailable }
      return try CindyCarPlayCredentialAccess.prepare(unlocked: unlocked)
    }
    AsyncFunction("bootStatus") { (reason: String) in
      await MainActor.run {
        if #available(iOS 26.4, *), CarPlayVoiceController.shared.owner == nil {
          CarPlayVoiceController.shared.configure([], selected: "", reason: reason)
        }
      }
    }
    AsyncFunction("markReady") {
      await MainActor.run { CindyCarPlayBootstrap.markReady() }
    }
    AsyncFunction("getConnection") { () -> [String: Bool] in
      await MainActor.run {
        if #available(iOS 26.4, *) { return CarPlayVoiceController.shared.connectionSnapshot() }
        return ["connected": false, "active": false]
      }
    }
    AsyncFunction("attach") { (scope: String) in
      await MainActor.run {
        if #available(iOS 26.4, *) {
          self.ownedScope = scope
          CarPlayVoiceController.shared.owner = scope
          CarPlayVoiceController.shared.command = { [weak self] action in
            self?.sendEvent("command", ["action": action, "scope": scope])
          }
        }
      }
    }
    AsyncFunction("update") { (scope: String, state: String) in
      await MainActor.run {
        if #available(iOS 26.4, *), CarPlayVoiceController.shared.owner == scope { CarPlayVoiceController.shared.update(state) }
      }
    }
    AsyncFunction("setMuted") { (scope: String, muted: Bool) in
      await MainActor.run {
        if #available(iOS 26.4, *), CarPlayVoiceController.shared.owner == scope { CarPlayVoiceController.shared.setMuted(muted) }
      }
    }
    AsyncFunction("setTranscript") { (scope: String, payload: CarPlayTranscriptPayloadRecord) in
      let liveDraft = payload.liveDraft
      let items: [[String: String]] = payload.items.map { entry in
        var clean: [String: String] = [
          "id": entry.id,
          "kind": entry.kind,
          "text": entry.text,
        ]
        if let handoffState = entry.handoffState, !handoffState.isEmpty {
          clean["handoffState"] = handoffState
        }
        if let failed = entry.failed, !failed.isEmpty {
          clean["failed"] = failed
        }
        if let time = entry.time, !time.isEmpty {
          clean["time"] = time
        }
        return clean
      }
      await MainActor.run {
        if #available(iOS 26.4, *), CarPlayVoiceController.shared.owner == scope {
          CarPlayVoiceController.shared.setTranscript(liveDraft: liveDraft, items: items)
        }
      }
    }
    AsyncFunction("configure") { (scope: String, rows: [[String: String]], selected: String, reason: String) in
      await MainActor.run {
        if #available(iOS 26.4, *), CarPlayVoiceController.shared.owner == scope {
          CarPlayVoiceController.shared.configure(rows, selected: selected, reason: reason)
        }
      }
    }
    AsyncFunction("microphoneGranted") { () -> Bool in
      AVAudioSession.sharedInstance().recordPermission == .granted
    }
    AsyncFunction("detach") { (scope: String) in
      await MainActor.run {
        if #available(iOS 26.4, *) {
          guard CarPlayVoiceController.shared.owner == scope else { return }
          CarPlayVoiceController.shared.owner = nil
          CarPlayVoiceController.shared.update("unavailable")
          CarPlayVoiceController.shared.command = nil
        }
      }
    }
  }
}
