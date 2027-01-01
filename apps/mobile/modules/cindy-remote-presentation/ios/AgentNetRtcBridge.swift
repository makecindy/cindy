import Foundation
import WebRTC

final class AgentNetRtcBridge {
  let queue = DispatchQueue(label: "app.cindy.agent-net.rtc", qos: .userInitiated)
  private let teardownQueue = DispatchQueue(label: "app.cindy.agent-net.rtc.teardown", qos: .utility)
  private let stateLock = NSLock()
  private let emit: ([String: Any]) -> Void
  private var sessions: [String: AgentNetRtcPeer] = [:]
  private var background = false
  private var uploadDeadline: DispatchTime?
  private static let factory: RTCPeerConnectionFactory = {
    RTCInitializeSSL()
    return RTCPeerConnectionFactory()
  }()

  init(emit: @escaping ([String: Any]) -> Void) { self.emit = emit }

  func offer(_ id: String, _ servers: [[String: Any]], _ iceTransportPolicy: String? = nil, reply: @escaping (String?) -> Void) {
    let session: AgentNetRtcPeer? = withStateLock {
      guard !background, sessions[id] == nil, sessions.count < 16 else { return nil }
      let created = AgentNetRtcPeer(queue: queue, teardownQueue: teardownQueue, emit: { [weak self] type, fields in
        var event = fields
        event["id"] = id
        event["type"] = type
        self?.emit(event)
      }, finish: { [weak self] reason in self?.closeFromQueue(id, reason: reason) })
      sessions[id] = created
      return created
    }
    guard let session else { reply(nil); return }
    session.offer(Self.factory, servers, iceTransportPolicy, reply)
  }

  func answer(_ id: String, _ sdp: String, reply: @escaping (Bool) -> Void) {
    let session = withStateLock { sessions[id] }
    guard let session else { reply(false); return }
    session.answer(sdp, reply)
  }

  func send(_ id: String, _ frame: Data) -> Bool {
    let session: AgentNetRtcPeer? = withStateLock {
      guard let peer = sessions[id], !background || canContinueUpload(peer) else { return nil }
      return peer
    }
    return session?.send(frame) ?? false
  }

  private func canContinueUpload(_ peer: AgentNetRtcPeer) -> Bool {
    switch peer.upload {
    case .none: return false
    case .pending: return uploadDeadline.map { DispatchTime.now() < $0 } ?? false
    case .granted: return true
    }
  }

  func setUploadState(_ id: String, _ raw: String) -> Bool {
    withStateLock {
      guard let state = AgentNetRtcPeer.Upload(rawValue: raw), let peer = sessions[id], peer.canHoldUpload else { return false }
      if background && (state != .granted || !canContinueUpload(peer)) { return false }
      peer.upload = state
      return true
    }
  }

  func close(_ id: String) {
    let session = withStateLock { sessions.removeValue(forKey: id) }
    guard let session else { return }
    session.markClosed()
    queue.async { session.shutdown() }
  }

  func suspend(_ scope: String? = nil) {
    let removed: [AgentNetRtcPeer] = withStateLock {
      let ids = sessions.keys.filter { scope.map($0.hasPrefix) ?? true }
      return ids.compactMap { sessions.removeValue(forKey: $0) }
    }
    for session in removed {
      session.markClosed()
      queue.async { session.shutdown() }
    }
  }

  func setBackground(_ value: Bool) {
    let removed: [AgentNetRtcPeer] = withStateLock {
      guard background != value else { return [] }
      background = value
      guard value else {
        uploadDeadline = nil
        for peer in sessions.values where peer.upload == .granted { peer.upload = .pending }
        return []
      }
      let ids = sessions.keys.filter { sessions[$0]?.upload == AgentNetRtcPeer.Upload.none }
      let dropped = ids.compactMap { sessions.removeValue(forKey: $0) }
      if sessions.values.contains(where: { $0.upload == .pending }) {
        let deadline = DispatchTime.now() + .milliseconds(2500)
        uploadDeadline = deadline
        queue.asyncAfter(deadline: deadline) { [weak self] in self?.expirePendingUploads(deadline) }
      }
      return dropped
    }
    for session in removed {
      session.markClosed()
      queue.async { session.shutdown() }
    }
  }

  private func expirePendingUploads(_ deadline: DispatchTime) {
    let removed: [AgentNetRtcPeer] = withStateLock {
      guard background, uploadDeadline == deadline else { return [] }
      uploadDeadline = nil
      let ids = sessions.keys.filter { sessions[$0]?.upload == .pending }
      return ids.compactMap { sessions.removeValue(forKey: $0) }
    }
    for session in removed { session.shutdown(reason: "suspended") }
  }

  private func closeFromQueue(_ id: String, reason: String? = nil) {
    let session = withStateLock { sessions.removeValue(forKey: id) }
    guard let session else { return }
    session.markClosed()
    session.shutdown(reason: reason)
  }

  private func withStateLock<T>(_ body: () -> T) -> T {
    stateLock.lock()
    defer { stateLock.unlock() }
    return body()
  }
}

private final class AgentNetRtcPeer: NSObject, RTCPeerConnectionDelegate, RTCDataChannelDelegate {
  enum Upload: String { case none, pending, granted }
  var upload: Upload = .none
  var canHoldUpload: Bool {
    sendLock.lock()
    defer { sendLock.unlock() }
    return isOpen && !isClosed
  }
  private static let maxFrame = 16_384, maxSdp = 24_576
  private static let highWater: UInt64 = 256 * 1024, lowWater: UInt64 = 64 * 1024
  private static let offerGatherDeadlineSeconds: TimeInterval = 3.0
  private static let relayOnlyOfferGatherDeadlineSeconds: TimeInterval = 6.0
  private static let offerGatherRelaySettleSeconds: TimeInterval = 0.4
  private static let offerGatherSrflxOnlySettleSeconds: TimeInterval = 1.1
  private let queue: DispatchQueue
  private let teardownQueue: DispatchQueue
  private let emit: (String, [String: Any]) -> Void
  private let finish: (String?) -> Void
  private let sendLock = NSLock()
  private var isOpen = false
  private var isClosed = false
  private var congested = false
  private var queuedBytes: UInt64 = 0
  private var reportedBufferedBytes: UInt64 = 0
  private var peer: RTCPeerConnection?
  private var channel: RTCDataChannel?
  private var offerReply: ((String?) -> Void)?
  private var answerReply: ((Bool) -> Void)?
  private var disconnectTimer: DispatchWorkItem?
  private var offerDeadlineTimer: DispatchWorkItem?
  private var offerSettleTimer: DispatchWorkItem?
  private var offerSettleDelay: TimeInterval?
  private var gatheredLocal = false, expectsRelayCandidate = false, hasSrflxCandidate = false, hasRelayCandidate = false
  private var relayOnly = false
  private var opened = false, emittedCongested = false, shutdownDone = false
  private var selectedRoute: String?
  private var selectedPairType: String?
  private var selectedPairGeneration = 0

  init(queue: DispatchQueue, teardownQueue: DispatchQueue, emit: @escaping (String, [String: Any]) -> Void, finish: @escaping (String?) -> Void) {
    self.queue = queue
    self.teardownQueue = teardownQueue
    self.emit = emit
    self.finish = finish
  }

  func markClosed() {
    sendLock.lock()
    isClosed = true
    isOpen = false
    sendLock.unlock()
  }

  private func isClosedState() -> Bool {
    sendLock.lock()
    let closed = isClosed
    sendLock.unlock()
    return closed
  }

  func offer(_ factory: RTCPeerConnectionFactory, _ servers: [[String: Any]], _ iceTransportPolicy: String? = nil, _ reply: @escaping (String?) -> Void) {
    guard !isClosedState() else { reply(nil); return }
    offerReply = reply
    let relayOnly = iceTransportPolicy == "relay"
    self.relayOnly = relayOnly
    let config = RTCConfiguration()
    config.sdpSemantics = .unifiedPlan
    config.continualGatheringPolicy = .gatherOnce
    if relayOnly {
      config.iceTransportPolicy = .relay
    }
    config.iceServers = servers.compactMap { server in
      guard let urls = server["urls"] as? [String], !urls.isEmpty else { return nil }
      if urls.contains(where: { let lower = $0.lowercased(); return lower.hasPrefix("turn:") || lower.hasPrefix("turns:") }) {
        expectsRelayCandidate = true
      }
      return RTCIceServer(urlStrings: urls, username: server["username"] as? String, credential: server["credential"] as? String)
    }
    let constraints = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
    guard let connection = factory.peerConnection(with: config, constraints: constraints, delegate: self) else { finish(nil); return }
    peer = connection
    if isClosedState() { shutdown(); return }
    let options = RTCDataChannelConfiguration()
    options.isOrdered = false
    options.maxRetransmits = 0
    guard let dataChannel = connection.dataChannel(forLabel: "agent-net-v1", configuration: options) else { finish(nil); return }
    channel = dataChannel
    dataChannel.delegate = self
    if isClosedState() { shutdown(); return }
    connection.offer(for: constraints) { [weak self] description, error in
      self?.withPeer(connection) { session in
        guard let description, error == nil else { session.finish(nil); return }
        connection.setLocalDescription(description) { [weak session] error in
          session?.withPeer(connection) { current in
            guard error == nil else { current.finish(nil); return }
            current.gatheredLocal = true
            if connection.iceGatheringState == .complete {
              current.completeOffer()
            } else {
              current.scheduleOfferDeadline()
              current.scheduleOfferSettleIfReady()
            }
          }
        }
      }
    }
  }

  private func cancelOfferTimers() {
    offerDeadlineTimer?.cancel()
    offerDeadlineTimer = nil
    offerSettleTimer?.cancel()
    offerSettleTimer = nil
    offerSettleDelay = nil
  }

  private func scheduleOfferDeadline() {
    guard offerDeadlineTimer == nil, offerReply != nil else { return }
    let timer = DispatchWorkItem { [weak self] in
      self?.completeOffer()
    }
    offerDeadlineTimer = timer
    let deadlineSeconds = relayOnly ? Self.relayOnlyOfferGatherDeadlineSeconds : Self.offerGatherDeadlineSeconds
    queue.asyncAfter(deadline: .now() + deadlineSeconds, execute: timer)
  }

  private func scheduleOfferSettleIfReady() {
    guard gatheredLocal, offerReply != nil else { return }
    let desiredDelay: TimeInterval?
    if hasRelayCandidate || (hasSrflxCandidate && !expectsRelayCandidate) {
      desiredDelay = Self.offerGatherRelaySettleSeconds
    } else if hasSrflxCandidate {
      desiredDelay = Self.offerGatherSrflxOnlySettleSeconds
    } else {
      desiredDelay = nil
    }
    guard let delay = desiredDelay else { return }
    if let existingDelay = offerSettleDelay, existingDelay <= delay { return }
    offerSettleTimer?.cancel()
    let timer = DispatchWorkItem { [weak self] in
      self?.completeOffer()
    }
    offerSettleTimer = timer
    offerSettleDelay = delay
    queue.asyncAfter(deadline: .now() + delay, execute: timer)
  }

  private func completeOffer() {
    cancelOfferTimers()
    guard !isClosedState(), gatheredLocal, let reply = offerReply else { return }
    guard let sdp = peer?.localDescription?.sdp, !sdp.isEmpty, sdp.utf8.count <= Self.maxSdp else { finish(nil); return }
    if relayOnly && !hasRelayCandidate && !sdp.contains(" typ relay") {
      finish(nil)
      return
    }
    offerReply = nil
    reply(sdp)
  }

  func answer(_ sdp: String, _ reply: @escaping (Bool) -> Void) {
    guard !isClosedState(), let connection = peer, answerReply == nil, !sdp.isEmpty, sdp.utf8.count <= Self.maxSdp else { reply(false); return }
    answerReply = reply
    connection.setRemoteDescription(RTCSessionDescription(type: .answer, sdp: sdp)) { [weak self] error in
      self?.withPeer(connection) { session in
        if error != nil { session.finish(nil); return }
        let done = session.answerReply
        session.answerReply = nil
        done?(true)
      }
    }
  }

  func send(_ frame: Data) -> Bool {
    guard !frame.isEmpty, frame.count <= Self.maxFrame else { return false }
    let frameBytes = UInt64(frame.count)
    sendLock.lock()
    if !isOpen || isClosed || congested {
      sendLock.unlock()
      return false
    }
    if queuedBytes + reportedBufferedBytes + frameBytes > Self.highWater {
      congested = true
      sendLock.unlock()
      queue.async { [weak self] in self?.syncWritableEvent() }
      return false
    }
    queuedBytes += frameBytes
    sendLock.unlock()
    queue.async { [weak self] in
      self?.performSend(frame, bytes: frameBytes)
    }
    return true
  }

  private func performSend(_ frame: Data, bytes: UInt64) {
    sendLock.lock()
    queuedBytes = queuedBytes >= bytes ? queuedBytes - bytes : 0
    let closed = isClosed
    sendLock.unlock()
    guard !closed, let channel, channel.readyState == .open else { return }
    let currentBuffered = channel.bufferedAmount
    if currentBuffered + bytes > Self.highWater {
      sendLock.lock()
      reportedBufferedBytes = currentBuffered
      congested = true
      sendLock.unlock()
      syncWritableEvent()
      return
    }
    if !channel.sendData(RTCDataBuffer(data: frame, isBinary: true)) {
      if channel.readyState != .open {
        finish(nil)
        return
      }
      sendLock.lock()
      reportedBufferedBytes = channel.bufferedAmount
      congested = true
      sendLock.unlock()
      syncWritableEvent()
      return
    }
    let afterBuffered = channel.bufferedAmount
    sendLock.lock()
    reportedBufferedBytes = afterBuffered
    if congested && queuedBytes + reportedBufferedBytes <= Self.lowWater {
      congested = false
    }
    sendLock.unlock()
    syncWritableEvent()
  }

  private func syncWritableEvent() {
    guard !isClosedState() else { return }
    sendLock.lock()
    let currentlyCongested = congested
    sendLock.unlock()
    if emittedCongested != currentlyCongested {
      emittedCongested = currentlyCongested
      emit("writable", ["ok": !currentlyCongested])
    }
  }

  func shutdown(reason: String? = nil) {
    markClosed()
    guard !shutdownDone else { return }
    shutdownDone = true
    disconnectTimer?.cancel()
    disconnectTimer = nil
    cancelOfferTimers()
    let oldChannel = channel
    oldChannel?.delegate = nil
    channel = nil
    let oldPeer = peer
    oldPeer?.delegate = nil
    peer = nil
    offerReply?(nil)
    offerReply = nil
    answerReply?(false)
    answerReply = nil
    emit("closed", reason.map { ["reason": $0] } ?? [:])
    if oldChannel != nil || oldPeer != nil {
      teardownQueue.async {
        oldChannel?.close()
        oldPeer?.close()
      }
    }
  }

  private func withPeer(_ target: RTCPeerConnection, _ work: @escaping (AgentNetRtcPeer) -> Void) {
    queue.async { [weak self] in
      guard let self, !self.isClosedState(), self.peer === target else { return }
      work(self)
    }
  }

  private static func formatPairType(_ local: String?, _ remote: String?) -> String? {
    let valid: Set<String> = ["host", "srflx", "prflx", "relay"]
    guard let local, let remote, valid.contains(local), valid.contains(remote) else { return nil }
    return "\(local)-\(remote)"
  }

  private static func candidateTypeFromSdp(_ sdp: String) -> String? {
    let parts = sdp.split(separator: " ")
    guard parts.count >= 8, parts[6] == "typ" else { return nil }
    return String(parts[7])
  }

  private func reportRoute(_ route: String, pairType: String? = nil, pairGeneration: Int? = nil) {
    guard !isClosedState() else { return }
    let routeChanged = selectedRoute != route
    let pairChanged = pairType != nil && selectedPairType != pairType
    let generationChanged = pairGeneration != nil && selectedPairGeneration != pairGeneration
    guard routeChanged || pairChanged || generationChanged else { return }
    selectedRoute = route
    if let pairType { selectedPairType = pairType }
    if let pairGeneration { selectedPairGeneration = pairGeneration }
    if opened {
      var payload: [String: Any] = ["route": route, "pairGeneration": selectedPairGeneration]
      if let pair = selectedPairType { payload["pairType"] = pair }
      emit("route", payload)
    }
  }

  private func reportOpen(_ route: String) {
    guard !isClosedState(), !opened, channel?.readyState == .open else { return }
    selectedRoute = route
    opened = true
    sendLock.lock()
    if !isClosed {
      isOpen = true
      reportedBufferedBytes = channel?.bufferedAmount ?? 0
    }
    sendLock.unlock()
    var payload: [String: Any] = ["route": route, "pairGeneration": selectedPairGeneration]
    if let pair = selectedPairType { payload["pairType"] = pair }
    emit("open", payload)
  }

  func dataChannelDidChangeState(_ dataChannel: RTCDataChannel) {
    queue.async { [weak self] in
      guard let self, !self.isClosedState(), self.channel === dataChannel, let connection = self.peer else { return }
      switch dataChannel.readyState {
      case .open:
        if self.relayOnly { self.reportOpen("turn"); return }
        if let route = self.selectedRoute { self.reportOpen(route); return }
        self.reportOpen("direct")
        connection.statistics { [weak self] report in
          self?.withPeer(connection) { session in
            let rows = report.statistics
            let pairId = rows.values.first { $0.type == "transport" }?.values["selectedCandidatePairId"] as? String
            let pair = pairId.flatMap { rows[$0] } ?? rows.values.first {
              $0.type == "candidate-pair" && $0.values["state"] as? String == "succeeded" && $0.values["nominated"] as? Bool == true
            }
            let localType = (pair?.values["localCandidateId"] as? String).flatMap { rows[$0]?.values["candidateType"] as? String }
            let remoteType = (pair?.values["remoteCandidateId"] as? String).flatMap { rows[$0]?.values["candidateType"] as? String }
            let turn = localType == "relay" || remoteType == "relay"
            session.reportRoute(turn ? "turn" : "direct", pairType: Self.formatPairType(localType, remoteType))
          }
        }
      case .closing, .closed: self.finish(nil)
      default: break
      }
    }
  }

  func dataChannel(_ dataChannel: RTCDataChannel, didReceiveMessageWith buffer: RTCDataBuffer) {
    guard buffer.isBinary, !buffer.data.isEmpty, buffer.data.count <= Self.maxFrame else { return }
    queue.async { [weak self] in
      guard let self, !self.isClosedState(), self.channel === dataChannel else { return }
      self.emit("datagram", ["frame": buffer.data])
    }
  }

  func dataChannel(_ dataChannel: RTCDataChannel, didChangeBufferedAmount amount: UInt64) {
    queue.async { [weak self] in
      guard let self, !self.isClosedState(), self.channel === dataChannel else { return }
      let buffered = dataChannel.bufferedAmount
      self.sendLock.lock()
      self.reportedBufferedBytes = buffered
      if self.congested && self.queuedBytes + buffered <= Self.lowWater {
        self.congested = false
      }
      self.sendLock.unlock()
      self.syncWritableEvent()
    }
  }

  func peerConnection(_ connection: RTCPeerConnection, didChangeLocalCandidate local: RTCIceCandidate,
                      remoteCandidate remote: RTCIceCandidate, lastReceivedMs: Int32, changeReason: String) {
    let localType = Self.candidateTypeFromSdp(local.sdp)
    let remoteType = Self.candidateTypeFromSdp(remote.sdp)
    let isRelay = localType == "relay" || remoteType == "relay"
    let pairType = Self.formatPairType(localType, remoteType)
    withPeer(connection) { session in
      let pairGeneration = session.selectedPairGeneration + 1
      session.reportRoute((session.relayOnly || isRelay) ? "turn" : "direct", pairType: pairType, pairGeneration: pairGeneration)
    }
  }

  func peerConnection(_ connection: RTCPeerConnection, didChange state: RTCIceGatheringState) {
    if state == .complete { withPeer(connection) { $0.completeOffer() } }
  }

  func peerConnection(_ connection: RTCPeerConnection, didChange state: RTCPeerConnectionState) {
    withPeer(connection) { session in
      switch state {
      case .failed: session.finish("network-failed")
      case .closed: session.finish(nil)
      case .disconnected:
        guard session.disconnectTimer == nil else { return }
        let timer = DispatchWorkItem { [weak session] in
          guard let session, session.peer === connection, connection.connectionState != .connected else { return }
          session.finish("network-failed")
        }
        session.disconnectTimer = timer
        session.queue.asyncAfter(deadline: .now() + 5.0, execute: timer)
      case .connected:
        session.disconnectTimer?.cancel()
        session.disconnectTimer = nil
      default: break
      }
    }
  }

  func peerConnection(_ connection: RTCPeerConnection, didChange state: RTCIceConnectionState) {
    if state == .failed { withPeer(connection) { $0.finish("network-failed") } }
    else if state == .closed { withPeer(connection) { $0.finish(nil) } }
  }
  func peerConnection(_ connection: RTCPeerConnection, didOpen dataChannel: RTCDataChannel) {
    withPeer(connection) { _ in dataChannel.close() }
  }
  func peerConnection(_ connection: RTCPeerConnection, didChange state: RTCSignalingState) {}
  func peerConnection(_ connection: RTCPeerConnection, didGenerate candidate: RTCIceCandidate) {
    let parts = candidate.sdp.split(separator: " ")
    guard parts.count >= 8, parts[6] == "typ" else { return }
    let candidateType = parts[7]
    guard candidateType == "srflx" || candidateType == "relay" else { return }
    let isRelay = candidateType == "relay"
    withPeer(connection) { session in
      if isRelay {
        guard !session.hasRelayCandidate else { return }
        session.hasRelayCandidate = true
      } else {
        guard !session.hasSrflxCandidate else { return }
        session.hasSrflxCandidate = true
      }
      session.scheduleOfferSettleIfReady()
    }
  }
  func peerConnection(_ connection: RTCPeerConnection, didRemove candidates: [RTCIceCandidate]) {}
  func peerConnection(_ connection: RTCPeerConnection, didAdd stream: RTCMediaStream) {}
  func peerConnection(_ connection: RTCPeerConnection, didRemove stream: RTCMediaStream) {}
  func peerConnectionShouldNegotiate(_ connection: RTCPeerConnection) {}
}
