#if os(iOS)
import ExpoModulesCore
import Foundation
import WatchConnectivity

private final class CindyWatchSessionRelay: NSObject, WCSessionDelegate {
  var onReachabilityChanged: (([String: Any]) -> Void)?
  var onCommandReceived: (([String: Any]) -> Void)?
  var onAudioFrameReceived: ((String) -> Void)?

  private var isActivated = false

  func activate() -> [String: Any] {
    guard WCSession.isSupported() else {
      return currentStatus()
    }
    let session = WCSession.default
    session.delegate = self
    if session.activationState != .activated {
      session.activate()
    }
    isActivated = true
    return currentStatus()
  }

  func currentStatus() -> [String: Any] {
    guard WCSession.isSupported() else {
      return [
        "supported": false,
        "paired": false,
        "watchAppInstalled": false,
        "reachable": false,
        "activationState": "notActivated",
      ]
    }
    let session = WCSession.default
    let activationName: String
    switch session.activationState {
    case .activated: activationName = "activated"
    case .inactive: activationName = "inactive"
    case .notActivated: activationName = "notActivated"
    @unknown default: activationName = "notActivated"
    }
    return [
      "supported": true,
      "paired": session.isPaired,
      "watchAppInstalled": session.isWatchAppInstalled,
      "reachable": session.isReachable,
      "activationState": activationName,
    ]
  }

  func sendEvent(_ payload: [String: Any]) -> Bool {
    guard WCSession.isSupported() else { return false }
    let session = WCSession.default
    guard session.activationState == .activated,
          session.isPaired,
          session.isWatchAppInstalled,
          session.isReachable else {
      return false
    }
    session.sendMessage(CindyWatchControlPayload.propertyList(payload), replyHandler: nil, errorHandler: nil)
    return true
  }

  func updateApplicationContext(_ payload: [String: Any]) -> Bool {
    guard WCSession.isSupported() else { return false }
    let session = WCSession.default
    guard session.activationState == .activated,
          session.isPaired,
          session.isWatchAppInstalled else {
      return false
    }
    do {
      try session.updateApplicationContext(CindyWatchControlPayload.propertyList(payload))
      return true
    } catch {
      return false
    }
  }

  func transferUserInfo(_ payload: [String: Any]) -> Bool {
    guard WCSession.isSupported() else { return false }
    let session = WCSession.default
    guard session.activationState == .activated,
          session.isPaired,
          session.isWatchAppInstalled else {
      return false
    }
    session.transferUserInfo(CindyWatchControlPayload.propertyList(payload))
    return true
  }

  func sendAudioFrame(base64Frame: String) -> Bool {
    guard WCSession.isSupported(),
          let data = Data(base64Encoded: base64Frame),
          data.count >= CindyWatchVoiceConstants.frameHeaderBytes,
          data.count <= CindyWatchVoiceConstants.maxPacketBytes else {
      return false
    }
    let session = WCSession.default
    guard session.activationState == .activated,
          session.isPaired,
          session.isWatchAppInstalled,
          session.isReachable else {
      return false
    }
    session.sendMessageData(data, replyHandler: nil, errorHandler: nil)
    return true
  }

  private func emitStatus() {
    let status = currentStatus()
    DispatchQueue.main.async { [weak self] in
      self?.onReachabilityChanged?(status)
    }
  }

  // MARK: - WCSessionDelegate

  func session(
    _ session: WCSession,
    activationDidCompleteWith activationState: WCSessionActivationState,
    error: Error?
  ) {
    emitStatus()
  }

  func sessionDidBecomeInactive(_ session: WCSession) {
    emitStatus()
  }

  func sessionDidDeactivate(_ session: WCSession) {
    // Required by Apple WatchConnectivity to handle switching between multiple paired Watches.
    if isActivated {
      session.activate()
    }
    emitStatus()
  }

  func sessionWatchStateDidChange(_ session: WCSession) {
    emitStatus()
  }

  func sessionReachabilityDidChange(_ session: WCSession) {
    emitStatus()
  }

  func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {
    DispatchQueue.main.async { [weak self] in
      self?.onCommandReceived?(message)
    }
  }

  func session(
    _ session: WCSession,
    didReceiveMessage message: [String: Any],
    replyHandler: @escaping ([String: Any]) -> Void
  ) {
    DispatchQueue.main.async { [weak self] in
      self?.onCommandReceived?(message)
    }
    replyHandler(["ok": true])
  }

  func session(_ session: WCSession, didReceiveMessageData messageData: Data) {
    guard messageData.count >= CindyWatchVoiceConstants.frameHeaderBytes,
          messageData.count <= CindyWatchVoiceConstants.maxPacketBytes else {
      return
    }
    let encoded = messageData.base64EncodedString()
    DispatchQueue.main.async { [weak self] in
      self?.onAudioFrameReceived?(encoded)
    }
  }

  func session(
    _ session: WCSession,
    didReceiveMessageData messageData: Data,
    replyHandler: @escaping (Data) -> Void
  ) {
    if messageData.count >= CindyWatchVoiceConstants.frameHeaderBytes,
       messageData.count <= CindyWatchVoiceConstants.maxPacketBytes {
      let encoded = messageData.base64EncodedString()
      DispatchQueue.main.async { [weak self] in
        self?.onAudioFrameReceived?(encoded)
      }
    }
    replyHandler(Data())
  }
}

public class CindyWatchVoiceModule: Module {
  private let relay = CindyWatchSessionRelay()

  public func definition() -> ModuleDefinition {
    Name("CindyWatchVoice")

    Constants {
      ["supported": WCSession.isSupported()]
    }

    Events("reachability", "command", "audioFrame")

    OnCreate { [weak self] in
      guard let self else { return }
      self.relay.onReachabilityChanged = { [weak self] status in
        self?.sendEvent("reachability", status)
      }
      self.relay.onCommandReceived = { [weak self] payload in
        self?.sendEvent("command", payload)
      }
      self.relay.onAudioFrameReceived = { [weak self] base64Frame in
        self?.sendEvent("audioFrame", ["base64Frame": base64Frame])
      }
    }

    OnDestroy { [weak self] in
      self?.relay.onReachabilityChanged = nil
      self?.relay.onCommandReceived = nil
      self?.relay.onAudioFrameReceived = nil
    }

    AsyncFunction("activate") { () -> [String: Any] in
      self.relay.activate()
    }

    AsyncFunction("getStatus") { () -> [String: Any] in
      self.relay.currentStatus()
    }

    AsyncFunction("sendEvent") { (payload: [String: Any]) -> Bool in
      self.relay.sendEvent(payload)
    }

    AsyncFunction("updateApplicationContext") { (payload: [String: Any]) -> Bool in
      self.relay.updateApplicationContext(payload)
    }

    AsyncFunction("transferUserInfo") { (payload: [String: Any]) -> Bool in
      self.relay.transferUserInfo(payload)
    }

    AsyncFunction("sendAudioFrame") { (base64Frame: String) -> Bool in
      self.relay.sendAudioFrame(base64Frame: base64Frame)
    }
  }
}
#endif
