import Foundation
import WebRTC

final class AgentNetRtcBridge {
  let queue = DispatchQueue(label: "app.cindy.agent-net.rtc", qos: .userInitiated)
  private let emit: ([String: Any]) -> Void
  private var sessions: [String: AgentNetRtcPeer] = [:]
  private var background = false
  private static let factory: RTCPeerConnectionFactory = {
    RTCInitializeSSL()
    return RTCPeerConnectionFactory()
  }()

  init(emit: @escaping ([String: Any]) -> Void) { self.emit = emit }

  func offer(_ id: String, _ servers: [[String: Any]], reply: @escaping (String?) -> Void) {
    guard !background, sessions[id] == nil, sessions.count < 16 else { reply(nil); return }
    let session = AgentNetRtcPeer(queue: queue, emit: { [weak self] type, fields in
      var event = fields
      event["id"] = id
      event["type"] = type
      self?.emit(event)
    }, finish: { [weak self] in self?.close(id) })
    sessions[id] = session
    session.offer(Self.factory, servers, reply)
  }

  func answer(_ id: String, _ sdp: String, reply: @escaping (Bool) -> Void) {
    guard let session = sessions[id] else { reply(false); return }
    session.answer(sdp, reply)
  }

  func send(_ id: String, _ frame: Data) -> Bool { sessions[id]?.send(frame) ?? false }
  func close(_ id: String) { sessions.removeValue(forKey: id)?.shutdown() }

  func suspend(_ scope: String? = nil) {
    for id in Array(sessions.keys) where scope.map(id.hasPrefix) ?? true { close(id) }
  }

  func setBackground(_ value: Bool) {
    background = value
    if value { suspend() }
  }
}

private final class AgentNetRtcPeer: NSObject, RTCPeerConnectionDelegate, RTCDataChannelDelegate {
  private static let maxFrame = 16_384, maxSdp = 24_576
  private static let highWater: UInt64 = 256 * 1024, lowWater: UInt64 = 64 * 1024
  private let queue: DispatchQueue
  private let emit: (String, [String: Any]) -> Void
  private let finish: () -> Void
  private var peer: RTCPeerConnection?
  private var channel: RTCDataChannel?
  private var offerReply: ((String?) -> Void)?
  private var answerReply: ((Bool) -> Void)?
  private var disconnectTimer: DispatchWorkItem?
  private var gatheredLocal = false, opened = false, congested = false
  private var selectedRoute: String?

  init(queue: DispatchQueue, emit: @escaping (String, [String: Any]) -> Void, finish: @escaping () -> Void) {
    self.queue = queue
    self.emit = emit
    self.finish = finish
  }

  func offer(_ factory: RTCPeerConnectionFactory, _ servers: [[String: Any]], _ reply: @escaping (String?) -> Void) {
    offerReply = reply
    let config = RTCConfiguration()
    config.sdpSemantics = .unifiedPlan
    config.continualGatheringPolicy = .gatherOnce
    config.iceServers = servers.compactMap { server in
      guard let urls = server["urls"] as? [String], !urls.isEmpty else { return nil }
      return RTCIceServer(urlStrings: urls, username: server["username"] as? String, credential: server["credential"] as? String)
    }
    let constraints = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
    guard let connection = factory.peerConnection(with: config, constraints: constraints, delegate: self) else { finish(); return }
    peer = connection
    let options = RTCDataChannelConfiguration()
    options.isOrdered = false
    options.maxRetransmits = 0
    guard let dataChannel = connection.dataChannel(forLabel: "agent-net-v1", configuration: options) else { finish(); return }
    channel = dataChannel
    dataChannel.delegate = self
    connection.offer(for: constraints) { [weak self] description, error in
      self?.withPeer(connection) { session in
        guard let description, error == nil else { session.finish(); return }
        connection.setLocalDescription(description) { [weak session] error in
          session?.withPeer(connection) { current in
            guard error == nil else { current.finish(); return }
            current.gatheredLocal = true
            if connection.iceGatheringState == .complete { current.completeOffer() }
            else { current.queue.asyncAfter(deadline: .now() + 3) { [weak current] in current?.completeOffer() } }
          }
        }
      }
    }
  }

  private func completeOffer() {
    guard gatheredLocal, let reply = offerReply else { return }
    guard let sdp = peer?.localDescription?.sdp, !sdp.isEmpty, sdp.utf8.count <= Self.maxSdp else { finish(); return }
    offerReply = nil
    reply(sdp)
  }

  func answer(_ sdp: String, _ reply: @escaping (Bool) -> Void) {
    guard let connection = peer, answerReply == nil, !sdp.isEmpty, sdp.utf8.count <= Self.maxSdp else { reply(false); return }
    answerReply = reply
    connection.setRemoteDescription(RTCSessionDescription(type: .answer, sdp: sdp)) { [weak self] error in
      self?.withPeer(connection) { session in
        if error != nil { session.finish(); return }
        let done = session.answerReply
        session.answerReply = nil
        done?(true)
      }
    }
  }

  func send(_ frame: Data) -> Bool {
    guard let channel, channel.readyState == .open, !frame.isEmpty, frame.count <= Self.maxFrame else { return false }
    if channel.bufferedAmount + UInt64(frame.count) > Self.highWater {
      writable(false)
      return false
    }
    if congested { return false }
    guard channel.sendData(RTCDataBuffer(data: frame, isBinary: true)) else { finish(); return false }
    return true
  }

  private func writable(_ ok: Bool) {
    guard congested == ok else { return }
    congested = !ok
    emit("writable", ["ok": ok])
  }

  func shutdown() {
    disconnectTimer?.cancel()
    disconnectTimer = nil
    channel?.delegate = nil
    channel?.close()
    channel = nil
    peer?.delegate = nil
    peer?.close()
    peer = nil
    offerReply?(nil)
    offerReply = nil
    answerReply?(false)
    answerReply = nil
    emit("closed", [:])
  }

  private func withPeer(_ target: RTCPeerConnection, _ work: @escaping (AgentNetRtcPeer) -> Void) {
    queue.async { [weak self] in
      guard let self, self.peer === target else { return }
      work(self)
    }
  }

  private func reportRoute(_ route: String) {
    guard selectedRoute != route else { return }
    selectedRoute = route
    if opened { emit("route", ["route": route]) }
  }

  private func reportOpen(_ route: String) {
    guard !opened, channel?.readyState == .open else { return }
    selectedRoute = route
    opened = true
    emit("open", ["route": route])
  }

  func dataChannelDidChangeState(_ dataChannel: RTCDataChannel) {
    queue.async { [weak self] in
      guard let self, self.channel === dataChannel, let connection = self.peer else { return }
      switch dataChannel.readyState {
      case .open:
        if let route = self.selectedRoute { self.reportOpen(route); return }
        connection.statistics { [weak self] report in
          self?.withPeer(connection) { session in
            let rows = report.statistics
            let pairId = rows.values.first { $0.type == "transport" }?.values["selectedCandidatePairId"] as? String
            let pair = pairId.flatMap { rows[$0] } ?? rows.values.first {
              $0.type == "candidate-pair" && $0.values["state"] as? String == "succeeded" && $0.values["nominated"] as? Bool == true
            }
            let turn = ["localCandidateId", "remoteCandidateId"].contains { key in
              (pair?.values[key] as? String).flatMap { rows[$0] }?.values["candidateType"] as? String == "relay"
            }
            session.reportOpen(session.selectedRoute ?? (turn ? "turn" : "direct"))
          }
        }
      case .closing, .closed: self.finish()
      default: break
      }
    }
  }

  func dataChannel(_ dataChannel: RTCDataChannel, didReceiveMessageWith buffer: RTCDataBuffer) {
    guard buffer.isBinary, !buffer.data.isEmpty, buffer.data.count <= Self.maxFrame else { return }
    queue.async { [weak self] in
      guard let self, self.channel === dataChannel else { return }
      self.emit("datagram", ["frame": buffer.data])
    }
  }

  func dataChannel(_ dataChannel: RTCDataChannel, didChangeBufferedAmount amount: UInt64) {
    queue.async { [weak self] in
      guard let self, self.channel === dataChannel, self.congested, dataChannel.bufferedAmount <= Self.lowWater else { return }
      self.writable(true)
    }
  }

  func peerConnection(_ connection: RTCPeerConnection, didChangeLocalCandidate local: RTCIceCandidate,
                      remoteCandidate remote: RTCIceCandidate, lastReceivedMs: Int32, changeReason: String) {
    let isRelay = [local, remote].contains { candidate in
      let parts = candidate.sdp.split(separator: " ")
      return parts.count >= 8 && parts[6] == "typ" && parts[7] == "relay"
    }
    withPeer(connection) { $0.reportRoute(isRelay ? "turn" : "direct") }
  }

  func peerConnection(_ connection: RTCPeerConnection, didChange state: RTCIceGatheringState) {
    if state == .complete { withPeer(connection) { $0.completeOffer() } }
  }

  func peerConnection(_ connection: RTCPeerConnection, didChange state: RTCPeerConnectionState) {
    withPeer(connection) { session in
      switch state {
      case .failed, .closed: session.finish()
      case .disconnected:
        guard session.disconnectTimer == nil else { return }
        let timer = DispatchWorkItem { [weak session] in
          guard let session, session.peer === connection, connection.connectionState != .connected else { return }
          session.finish()
        }
        session.disconnectTimer = timer
        session.queue.asyncAfter(deadline: .now() + 2.5, execute: timer)
      case .connected:
        session.disconnectTimer?.cancel()
        session.disconnectTimer = nil
      default: break
      }
    }
  }

  func peerConnection(_ connection: RTCPeerConnection, didChange state: RTCIceConnectionState) {
    if state == .failed || state == .closed { withPeer(connection) { $0.finish() } }
  }
  func peerConnection(_ connection: RTCPeerConnection, didOpen dataChannel: RTCDataChannel) {
    withPeer(connection) { _ in dataChannel.close() }
  }
  func peerConnection(_ connection: RTCPeerConnection, didChange state: RTCSignalingState) {}
  func peerConnection(_ connection: RTCPeerConnection, didGenerate candidate: RTCIceCandidate) {}
  func peerConnection(_ connection: RTCPeerConnection, didRemove candidates: [RTCIceCandidate]) {}
  func peerConnection(_ connection: RTCPeerConnection, didAdd stream: RTCMediaStream) {}
  func peerConnection(_ connection: RTCPeerConnection, didRemove stream: RTCMediaStream) {}
  func peerConnectionShouldNegotiate(_ connection: RTCPeerConnection) {}
}
