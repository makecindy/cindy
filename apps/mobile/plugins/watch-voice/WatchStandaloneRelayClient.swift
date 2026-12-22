#if os(watchOS)
import Foundation

private final class WatchRelaySessionDelegate: NSObject, URLSessionTaskDelegate {
  func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest,
    completionHandler: @escaping (URLRequest?) -> Void
  ) {
    completionHandler(nil)
  }
}

@MainActor
final class WatchStandaloneRelayClient {
  var onConnectionStateChanged: ((Bool, String?) -> Void)?
  var onPresenceChanged: ((String, String, Bool) -> Void)?
  var onVoiceCallPush: ((String, [String: Any]) -> Void)?
  var onRemotePush: ((String, String, Any) -> Void)?

  private var session: URLSession?
  private var task: URLSessionWebSocketTask?
  private var receiveTask: Task<Void, Never>?
  private var expiryTask: Task<Void, Never>?
  private var pingTimer: Timer?
  private var activeCredential: CindyWatchStandaloneCredential?
  private(set) var connectionId: UUID?
  private var openedPeers: Set<String> = []
  private var pendingLinks: [String: (id: String, waiters: [CheckedContinuation<Bool, Never>])] = [:]
  private var connecting: Task<Bool, Never>?
  private var subscribedPeers: Set<String> = []
  private var pendingInvokes: [String: (peer: String, continuation: CheckedContinuation<[String: Any]?, Never>)] = [:]

  private var nowMs: Int64 { Int64(Date().timeIntervalSince1970 * 1_000) }
  var isConnected: Bool { connectionId != nil && activeCredential?.isValid(nowMs: nowMs) == true }

  private static func makeSession() -> URLSession {
    let config = URLSessionConfiguration.ephemeral
    config.waitsForConnectivity = false
    config.urlCredentialStorage = nil
    config.httpCookieStorage = nil
    config.urlCache = nil
    return URLSession(configuration: config, delegate: WatchRelaySessionDelegate(), delegateQueue: nil)
  }

  func taskActivity(credential: CindyWatchStandaloneCredential) async -> CindyWatchTaskActivityCounts? {
    guard credential.isValid(nowMs: nowMs), let url = credential.relayURL,
          var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return nil }
    parts.scheme = "https"
    parts.path = String(parts.path.dropLast(2)) + "task-activity"
    guard let endpoint = parts.url else { return nil }
    var request = URLRequest(url: endpoint, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 8)
    request.setValue("Bearer \(credential.accessToken)", forHTTPHeaderField: "Authorization")
    request.setValue("no-cache, no-store", forHTTPHeaderField: "Cache-Control")
    let client = Self.makeSession()
    defer { client.invalidateAndCancel() }
    guard let (data, response) = try? await client.data(for: request), response.url == endpoint,
          (response as? HTTPURLResponse)?.statusCode == 200 else { return nil }
    return CindyWatchTaskActivityCounts.parse(data, accountId: credential.accountId)
  }

  func connect(credential: CindyWatchStandaloneCredential) async -> Bool {
    guard credential.isValid(nowMs: nowMs), let url = credential.relayURL else {
      disconnect(error: "standalone_auth_expired")
      return false
    }
    if activeCredential == credential {
      if isConnected { return true }
      if let connecting { return await connecting.value }
    }
    disconnect()
    activeCredential = credential
    let attempt = Task { await self.open(url: url, credential: credential) }
    connecting = attempt
    let connected = await attempt.value
    if connecting == attempt { connecting = nil }
    return connected && activeCredential == credential && isConnected
  }

  private func open(url: URL, credential: CindyWatchStandaloneCredential) async -> Bool {
    guard !Task.isCancelled, activeCredential == credential else { return false }
    var request = URLRequest(url: url)
    request.setValue("Bearer \(credential.accessToken)", forHTTPHeaderField: "Authorization")
    request.timeoutInterval = 12

    let urlSession = Self.makeSession()
    let ws = urlSession.webSocketTask(with: request)
    session = urlSession
    task = ws
    ws.resume()
    let deadline = Task {
      try? await Task.sleep(for: .seconds(12))
      guard !Task.isCancelled, self.task === ws, self.connectionId == nil else { return }
      self.disconnect(error: "standalone_network_unavailable")
    }
    defer { deadline.cancel() }
    do {
      guard let hello = CindyWatchDeviceLinkWire.encodeHello(deviceName: "Apple Watch", appVersion: appVersion)
      else { throw URLError(.badURL) }
      try await ws.send(.string(hello))
      let ack = try await Self.receiveEnvelope(ws)
      guard task === ws, !Task.isCancelled else { return false }
      guard let ack, CindyWatchDeviceLinkWire.acceptsHello(ack, accountId: credential.accountId)
      else { throw URLError(.badServerResponse) }
    } catch {
      guard task === ws else { return false }
      let unauthorized = (ws.response as? HTTPURLResponse)?.statusCode == 401
      disconnect(error: unauthorized ? "standalone_auth_expired" : "standalone_network_unavailable")
      return false
    }
    guard credential.isValid(nowMs: nowMs) else {
      disconnect(error: "standalone_auth_expired")
      return false
    }
    connectionId = UUID()
    expiryTask = Task {
      try? await Task.sleep(for: .milliseconds(max(0, credential.expiresAtMs - self.nowMs - 30_000)))
      guard !Task.isCancelled, self.task === ws else { return }
      self.disconnect(error: "standalone_auth_expired")
    }
    startReceiveLoop(ws: ws)
    startPingTimer()
    onConnectionStateChanged?(true, nil)
    return true
  }

  func disconnect(error: String? = nil) {
    let hadConnection = activeCredential != nil
    connecting?.cancel()
    connecting = nil
    expiryTask?.cancel()
    expiryTask = nil
    pingTimer?.invalidate()
    pingTimer = nil
    receiveTask?.cancel()
    receiveTask = nil
    activeCredential = nil
    connectionId = nil
    openedPeers.removeAll()
    subscribedPeers.removeAll()
    task?.cancel(with: .normalClosure, reason: nil)
    task = nil
    session?.invalidateAndCancel()
    session = nil
    for deviceId in Array(pendingLinks.keys) { finishLink(deviceId, opened: false) }
    for pending in pendingInvokes.values { pending.continuation.resume(returning: nil) }
    pendingInvokes.removeAll()
    if hadConnection || error != nil { onConnectionStateChanged?(false, error) }
  }

  private var appVersion: String {
    Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0.2.0"
  }

  private func ensureLink(to deviceId: String) async -> Bool {
    guard isConnected, activeCredential?.permits(deviceId) == true, let ws = task else { return false }
    if openedPeers.contains(deviceId) { return true }
    let id = UUID().uuidString
    guard let frame = CindyWatchDeviceLinkWire.encodeLinkOpen(
      id: id, dst: deviceId, controllerName: "Apple Watch", appVersion: appVersion
    ) else { return false }
    return await withCheckedContinuation { continuation in
      if pendingLinks[deviceId] != nil {
        pendingLinks[deviceId]?.waiters.append(continuation)
        return
      }
      pendingLinks[deviceId] = (id, [continuation])
      Task {
        guard self.task === ws, self.pendingLinks[deviceId]?.id == id else { return }
        do {
          try await ws.send(.string(frame))
        } catch {
          if self.pendingLinks[deviceId]?.id == id { self.finishLink(deviceId, opened: false) }
        }
      }
      Task {
        try? await Task.sleep(for: .seconds(8))
        if self.pendingLinks[deviceId]?.id == id { self.finishLink(deviceId, opened: false) }
      }
    }
  }

  private func finishLink(_ deviceId: String, opened: Bool) {
    guard let pending = pendingLinks.removeValue(forKey: deviceId) else { return }
    if opened { openedPeers.insert(deviceId) }
    for continuation in pending.waiters { continuation.resume(returning: opened) }
  }

  private func closeLink(_ peer: String) {
    openedPeers.remove(peer)
    subscribedPeers.remove(peer)
    finishLink(peer, opened: false)
    for (id, request) in pendingInvokes where request.peer == peer {
      pendingInvokes.removeValue(forKey: id)?.continuation.resume(returning: nil)
    }
  }

  func subscribeToTasks(on deviceId: String) async -> Bool {
    guard let current = connectionId else { return false }
    if subscribedPeers.contains(deviceId) { return true }
    let result = await invoke(
      deviceId: deviceId,
      channel: "device-link:subscribe",
      args: CindyWatchHostContract.subscriptionArgs(topics: ["sessions"])
    )
    guard current == connectionId, openedPeers.contains(deviceId), result?["ok"] as? Bool == true else { return false }
    subscribedPeers.insert(deviceId)
    return true
  }

  func invoke(
    deviceId: String,
    channel: String,
    args: [Any],
    timeoutNs: UInt64 = 12_000_000_000
  ) async -> [String: Any]? {
    guard !Task.isCancelled, let ws = task, await ensureLink(to: deviceId),
          task === ws, isConnected, openedPeers.contains(deviceId), !Task.isCancelled else { return nil }
    let id = UUID().uuidString
    guard let frame = CindyWatchDeviceLinkWire.encodeInvoke(id: id, dst: deviceId, channel: channel, args: args)
    else { return nil }
    return await withCheckedContinuation { continuation in
      pendingInvokes[id] = (deviceId, continuation)
      Task {
        guard self.task === ws, self.isConnected, self.pendingInvokes[id] != nil else { return }
        do {
          try await ws.send(.string(frame))
        } catch {
          self.pendingInvokes.removeValue(forKey: id)?.continuation.resume(returning: nil)
        }
      }
      Task {
        try? await Task.sleep(nanoseconds: timeoutNs)
        self.pendingInvokes.removeValue(forKey: id)?.continuation.resume(returning: nil)
      }
    }
  }

  private static func receiveEnvelope(_ ws: URLSessionWebSocketTask) async throws -> [String: Any]? {
    switch try await ws.receive() {
    case .string(let text): return CindyWatchDeviceLinkWire.decodeEnvelope(text)
    case .data(let data): return String(data: data, encoding: .utf8).flatMap(CindyWatchDeviceLinkWire.decodeEnvelope)
    @unknown default: return nil
    }
  }

  private func startReceiveLoop(ws: URLSessionWebSocketTask) {
    receiveTask = Task { [weak self] in
      while !Task.isCancelled {
        do {
          let envelope = try await Self.receiveEnvelope(ws)
          guard let self, self.task === ws, !Task.isCancelled else { return }
          guard self.isConnected else {
            self.disconnect(error: "standalone_auth_expired")
            return
          }
          if let envelope { self.handleInbound(envelope) }
        } catch {
          guard let self, !Task.isCancelled, self.task === ws else { return }
          self.disconnect(error: "standalone_network_unavailable")
          return
        }
      }
    }
  }

  private func startPingTimer() {
    pingTimer = Timer.scheduledTimer(withTimeInterval: 20.0, repeats: true) { [weak self] _ in
      Task { @MainActor in
        guard let self, let ws = self.task, self.isConnected,
              let ping = CindyWatchDeviceLinkWire.encodePing(id: UUID().uuidString) else { return }
        do {
          try await ws.send(.string(ping))
        } catch {
          if self.task === ws { self.disconnect(error: "standalone_network_unavailable") }
        }
      }
    }
  }

  private func handleInbound(_ env: [String: Any]) {
    guard let kind = env["kind"] as? String, let payload = env["payload"] as? [String: Any] else { return }
    let src = env["src"] as? String
    let id = env["id"] as? String
    switch kind {
    case "presence-changed":
      guard src == nil, let peer = payload["deviceId"] as? String, activeCredential?.permits(peer) == true,
            let online = CindyWatchDeviceLinkWire.flag(payload["online"]) else { return }
      let available = online && (payload["remoteControlEnabled"] == nil ||
        CindyWatchDeviceLinkWire.flag(payload["remoteControlEnabled"]) == true)
      if !available { closeLink(peer) }
      onPresenceChanged?(peer, payload["deviceName"] as? String ?? peer, available)
    case "link-accept":
      guard let peer = src, let id, pendingLinks[peer]?.id == id,
            payload["appVersion"] is String, payload["allowlistHash"] is String else { return }
      finishLink(peer, opened: true)
    case "link-close":
      if let peer = src { closeLink(peer) }
    case "invoke-result":
      guard let id, let peer = src, pendingInvokes[id]?.peer == peer,
            CindyWatchDeviceLinkWire.flag(payload["ok"]) != nil else { return }
      pendingInvokes.removeValue(forKey: id)?.continuation.resume(returning: payload)
    case "relay-error":
      guard let id, let peer = (pendingInvokes[id]?.peer ?? pendingLinks.first { $0.value.id == id }?.key),
            src == nil || src == peer, payload["dst"] == nil || payload["dst"] as? String == peer else { return }
      pendingInvokes.removeValue(forKey: id)?.continuation.resume(returning: ["ok": false, "error": payload])
      if pendingLinks[peer]?.id == id { finishLink(peer, opened: false) }
      if ["DEVICE_OFFLINE", "REMOTE_DISABLED"].contains(payload["code"] as? String ?? "") {
        closeLink(peer)
        onPresenceChanged?(peer, peer, false)
      }
    case "push":
      guard let peer = src, openedPeers.contains(peer), let channel = payload["channel"] as? String else { return }
      if channel == "device-link:voice:call:event", let voice = payload["payload"] as? [String: Any] {
        onVoiceCallPush?(peer, voice)
      } else if let inner = payload["payload"] {
        onRemotePush?(peer, channel, inner)
      }
    default:
      break
    }
  }
}
#endif
