#if os(watchOS)
import Foundation

@MainActor
final class WatchStandaloneRelayClient {
  var onConnectionStateChanged: ((Bool, String?) -> Void)?
  var onPresenceChanged: ((String, String, Bool) -> Void)?
  var onVoiceCallPush: ((String, [String: Any]) -> Void)?
  var onRemotePush: ((String, String, Any) -> Void)?

  private var session: URLSession?
  private var task: URLSessionWebSocketTask?
  private var receiveTask: Task<Void, Never>?
  private var pingTimer: Timer?
  private var activeCredential: CindyWatchStandaloneCredential?
  private var helloAcked = false
  private var openedPeers: Set<String> = []
  private var pendingLinks: [String: [String: CheckedContinuation<Bool, Never>]] = [:]
  private var connecting: (key: String, task: Task<Bool, Never>)?
  private var subscribedPeers: Set<String> = []
  private var pendingInvokes: [String: CheckedContinuation<[String: Any]?, Never>] = [:]
  private var requestSeq = 0
  private var lastError: String?

  var isConnected: Bool { helloAcked && task != nil }

  func connect(credential: CindyWatchStandaloneCredential) async -> Bool {
    guard credential.isValid(nowMs: Int64(Date().timeIntervalSince1970 * 1_000)) else {
      lastError = "standalone_auth_expired"
      onConnectionStateChanged?(false, lastError)
      return false
    }
    if helloAcked, activeCredential?.accountId == credential.accountId,
       activeCredential?.relayWsUrl == credential.relayWsUrl, task != nil {
      return true
    }
    let key = "\(credential.accountId)|\(credential.relayWsUrl)"
    if let connecting, connecting.key == key { return await connecting.task.value }
    disconnect()
    let attempt = Task { await self.open(credential: credential) }
    connecting = (key, attempt)
    let connected = await attempt.value
    if connecting?.task == attempt { connecting = nil }
    return connected
  }

  private func open(credential: CindyWatchStandaloneCredential) async -> Bool {
    guard let url = URL(string: credential.relayWsUrl) else {
      lastError = "invalid_relay_url"
      onConnectionStateChanged?(false, lastError)
      return false
    }
    activeCredential = credential
    var request = URLRequest(url: url)
    request.setValue("\(credential.authScheme) \(credential.accessToken)", forHTTPHeaderField: "Authorization")
    request.timeoutInterval = 12

    let config = URLSessionConfiguration.default
    config.waitsForConnectivity = false
    let urlSession = URLSession(configuration: config)
    let ws = urlSession.webSocketTask(with: request)
    session = urlSession
    task = ws
    ws.resume()

    let appVersion = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0.2.0"
    guard let helloJson = CindyWatchDeviceLinkWire.encodeHello(
      deviceName: "Apple Watch",
      appVersion: appVersion
    ) else {
      disconnect()
      return false
    }

    do {
      try await ws.send(.string(helloJson))
    } catch {
      guard task === ws else { return false }
      lastError = "standalone_network_unavailable"
      disconnect()
      return false
    }

    let acked = await awaitHelloAck(ws: ws)
    guard task === ws else { return false }
    if !acked {
      lastError = lastError ?? "standalone_network_unavailable"
      disconnect()
      return false
    }

    helloAcked = true
    lastError = nil
    onConnectionStateChanged?(true, nil)
    startReceiveLoop(ws: ws)
    startPingTimer()
    return true
  }

  func disconnect() {
    connecting = nil
    pingTimer?.invalidate()
    pingTimer = nil
    receiveTask?.cancel()
    receiveTask = nil
    let hadConnection = helloAcked || task != nil
    helloAcked = false
    openedPeers.removeAll()
    subscribedPeers.removeAll()
    task?.cancel(with: .normalClosure, reason: nil)
    task = nil
    session?.invalidateAndCancel()
    session = nil
    for deviceId in Array(pendingLinks.keys) { finishLink(deviceId, opened: false) }
    for (_, cont) in pendingInvokes { cont.resume(returning: nil) }
    pendingInvokes.removeAll()
    if hadConnection {
      onConnectionStateChanged?(false, lastError)
    }
  }

  func ensureLink(to deviceId: String) async -> Bool {
    guard isConnected, let ws = task else { return false }
    if openedPeers.contains(deviceId) { return true }
    let reqId = nextId(prefix: "wlink")
    let appVersion = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0.2.0"
    guard let frame = CindyWatchDeviceLinkWire.encodeLinkOpen(
      id: reqId,
      dst: deviceId,
      controllerName: "Apple Watch",
      appVersion: appVersion
    ) else { return false }

    let alreadyOpening = pendingLinks[deviceId]?.isEmpty == false
    return await withCheckedContinuation { continuation in
      pendingLinks[deviceId, default: [:]][reqId] = continuation
      if !alreadyOpening {
        Task {
          do {
            try await ws.send(.string(frame))
          } catch {
            self.finishLink(deviceId, opened: false)
          }
        }
      }
      Task {
        try? await Task.sleep(nanoseconds: 8_000_000_000)
        self.pendingLinks[deviceId]?.removeValue(forKey: reqId)?.resume(returning: false)
      }
    }
  }

  private func finishLink(_ deviceId: String, opened: Bool) {
    for continuation in (pendingLinks.removeValue(forKey: deviceId) ?? [:]).values {
      continuation.resume(returning: opened)
    }
  }

  func subscribeToTasks(on deviceId: String) async -> Bool {
    if subscribedPeers.contains(deviceId) { return true }
    let result = await invoke(
      deviceId: deviceId,
      channel: "device-link:subscribe",
      args: CindyWatchHostContract.subscriptionArgs(topics: ["sessions"])
    )
    guard result?["ok"] as? Bool == true else { return false }
    subscribedPeers.insert(deviceId)
    return true
  }

  func invoke(
    deviceId: String,
    channel: String,
    args: [Any],
    timeoutNs: UInt64 = 12_000_000_000
  ) async -> [String: Any]? {
    guard await ensureLink(to: deviceId), let ws = task else { return nil }
    let reqId = nextId(prefix: "winv")
    guard let frame = CindyWatchDeviceLinkWire.encodeInvoke(
      id: reqId,
      dst: deviceId,
      channel: channel,
      args: args
    ) else { return nil }

    return await withCheckedContinuation { continuation in
      pendingInvokes[reqId] = continuation
      Task {
        do {
          try await ws.send(.string(frame))
        } catch {
          if let cont = self.pendingInvokes.removeValue(forKey: reqId) {
            cont.resume(returning: nil)
          }
        }
      }
      Task {
        try? await Task.sleep(nanoseconds: timeoutNs)
        if let cont = self.pendingInvokes.removeValue(forKey: reqId) {
          cont.resume(returning: nil)
        }
      }
    }
  }

  private func nextId(prefix: String) -> String {
    requestSeq += 1
    return "\(prefix)-\(requestSeq)-\(Int(Date().timeIntervalSince1970))"
  }

  private func awaitHelloAck(ws: URLSessionWebSocketTask) async -> Bool {
    do {
      let msg = try await ws.receive()
      let text: String?
      switch msg {
      case .string(let s): text = s
      case .data(let d): text = String(data: d, encoding: .utf8)
      @unknown default: text = nil
      }
      guard let text, let env = CindyWatchDeviceLinkWire.decodeEnvelope(text) else { return false }
      return (env["kind"] as? String) == "hello-ack"
    } catch {
      return false
    }
  }

  private func startReceiveLoop(ws: URLSessionWebSocketTask) {
    receiveTask?.cancel()
    receiveTask = Task { [weak self] in
      while !Task.isCancelled {
        do {
          let message = try await ws.receive()
          let text: String?
          switch message {
          case .string(let s): text = s
          case .data(let d): text = String(data: d, encoding: .utf8)
          @unknown default: text = nil
          }
          if let text {
            self?.handleInboundText(text)
          }
        } catch {
          guard let self, !Task.isCancelled, self.task === ws else { break }
          self.lastError = "standalone_network_unavailable"
          self.disconnect()
          break
        }
      }
    }
  }

  private func startPingTimer() {
    pingTimer?.invalidate()
    pingTimer = Timer.scheduledTimer(withTimeInterval: 20.0, repeats: true) { [weak self] _ in
      Task { @MainActor in
        guard let self, let ws = self.task, self.helloAcked else { return }
        if let ping = CindyWatchDeviceLinkWire.encodePing(id: self.nextId(prefix: "wping")) {
          try? await ws.send(.string(ping))
        }
      }
    }
  }

  private func handleInboundText(_ text: String) {
    guard let env = CindyWatchDeviceLinkWire.decodeEnvelope(text),
          let kind = env["kind"] as? String else { return }
    let src = env["src"] as? String
    let id = env["id"] as? String
    let payload = env["payload"]

    switch kind {
    case "presence-changed":
      if let snap = payload as? [String: Any],
         let deviceId = snap["deviceId"] as? String {
        let name = (snap["deviceName"] as? String) ?? (snap["selfName"] as? String) ?? deviceId
        let online = ((snap["online"] as? Bool) ?? false) && ((snap["remoteControlEnabled"] as? Bool) ?? true)
        onPresenceChanged?(deviceId, name, online)
      }
    case "link-accept":
      if let peer = src {
        openedPeers.insert(peer)
        finishLink(peer, opened: true)
      }
    case "link-close":
      if let peer = src {
        openedPeers.remove(peer)
        subscribedPeers.remove(peer)
        finishLink(peer, opened: false)
      }
    case "invoke-result":
      if let reqId = id, let cont = pendingInvokes.removeValue(forKey: reqId) {
        cont.resume(returning: payload as? [String: Any])
      }
    case "relay-error":
      if let reqId = id, let cont = pendingInvokes.removeValue(forKey: reqId) {
        cont.resume(returning: ["ok": false, "error": payload ?? ["code": "INTERNAL", "message": "Relay error"]])
      } else if let err = payload as? [String: Any], let dst = err["dst"] as? String {
        finishLink(dst, opened: false)
      }
    case "push":
      if let peer = src, let push = payload as? [String: Any],
         let channel = push["channel"] as? String {
        if channel == "device-link:voice:call:event", let voicePayload = push["payload"] as? [String: Any] {
          onVoiceCallPush?(peer, voicePayload)
        } else if let inner = push["payload"] {
          onRemotePush?(peer, channel, inner)
        }
      }
    default:
      break
    }
  }
}
#endif
