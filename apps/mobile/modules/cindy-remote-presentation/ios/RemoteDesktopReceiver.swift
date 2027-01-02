import Foundation
import WebRTC
import UIKit

final class RemoteDesktopReceiver: NSObject, RTCPeerConnectionDelegate, RTCDataChannelDelegate {
  private static let factory: RTCPeerConnectionFactory = {
    RTCInitializeSSL()
    return RTCPeerConnectionFactory(encoderFactory: RTCDefaultVideoEncoderFactory(),
                                    decoderFactory: RTCDefaultVideoDecoderFactory())
  }()
  private static let videoCapabilities = factory.rtpReceiverCapabilities(forKind: kRTCMediaStreamTrackKindVideo).codecs
  let epoch: String
  let attempt = UUID().uuidString
  var emit: ([String: Any]) -> Void = { _ in }
  var onFrame: (RTCVideoFrame) -> Bool = { _ in false }
  var isPresenting: () -> Bool = { false }
  var isPresentationAuthorized: () -> Bool = { false }
  private var peer: RTCPeerConnection?
  private var channel: RTCDataChannel?
  private var moveChannel: RTCDataChannel?
  private let sendQueue = DispatchQueue(label: "cindy.remote-desktop.send", qos: .userInitiated)
  private var sendGeneration = 0
  private var pendingSends = 0
  private var lastReliableSequence = 0
  private var track: RTCVideoTrack?
  private var audioTrack: RTCAudioTrack?
  private var sink: RemoteDesktopFrameSink?
  private var stopped = false
  private var relayAfterDirect = false
  private var retryRelay = false
  private let privacyActive: Bool
  private var wasConnected = false
  private var audio = false
  private var trickle: Bool
  private let net: [String: Any]
  private var candidates: [[String: Any]] = []
  private var localAck = 0
  private var remoteAfter = 0
  private var exchange = 0
  private var pending: (id: Int, count: Int)?
  private var remoteSeen = Set<String>()
  private var exchangeUntil = Date.distantPast
  private var timer: Timer?
  private var iceTimer: Timer?
  private var disconnectTimer: Timer?
  private var firstFrameTimer: Timer?
  private var statsTimer: Timer?
  private struct StatsSample {
    var id: String
    var ssrc: Int?
    var path: String?
    var time: Double
    var bytes: Int?
    var frames: Int?
    var received: Int?
    var lost: Int?
    var lossBaseReceived: Int?
    var lossBaseLost: Int?
    var lossBaseTime: Double
    var unambiguous: Bool
  }
  private var statsBusy = false
  private var statsRevision = 0
  private var statsSample: StatsSample?
  private var offerSent = false
  private var recoveringFrame = false
  private var frameReady = false
  private var pendingViewChallenge: String?
  private let diagnostics: Bool
  private let diagnosticStart = ProcessInfo.processInfo.systemUptime
  private var candidateCounts: [String: Int] = [:]
  private var configuredTurnCount = 0
  private var lastPairKinds: String?

  init(epoch: String, audio: Bool, trickle: Bool, net: [String: Any], privacyActive: Bool = false, diagnostics: Bool = false) {
    self.privacyActive = privacyActive
    self.epoch = epoch
    self.audio = audio
    self.trickle = trickle
    self.net = net
    self.diagnostics = diagnostics
    super.init()
  }
  private func seconds(_ key: String, _ fallback: Double) -> Double {
    ((net[key] as? Double) ?? fallback) / 1000
  }
  func post(_ type: String, _ payload: [String: Any] = [:]) {
    guard !stopped else { return }
    emit(payload.merging(["type": type, "epoch": epoch, "attemptId": attempt]) { _, new in new })
  }
  private func diagnose(_ stage: String, _ fields: [String: Any] = [:]) {
    guard diagnostics else { return }
    var values: [String: Any] = ["stage": stage,
      "elapsedMs": Int((ProcessInfo.processInfo.systemUptime - diagnosticStart) * 1000),
      "turnUrlCount": configuredTurnCount, "localAck": localAck, "remoteAfter": remoteAfter,
      "trickleEnabled": trickle]
    for (key, count) in candidateCounts { values[key] = count }
    values.merge(fields) { _, new in new }
    post("rtcDiagnostic", values)
  }
  private func serverSummary(_ servers: [[String: Any]]) -> [String: Any] {
    let urls = servers.flatMap { ($0["urls"] as? [String]) ?? ($0["urls"] as? String).map { [$0] } ?? [] }
    return ["serverCount": servers.count,
      "turnUrlCount": urls.filter { $0.hasPrefix("turn:") || $0.hasPrefix("turns:") }.count]
  }
  private static func parseIPv4Octet(_ part: Substring) -> Int? {
    let bytes = Array(part.utf8)
    guard !bytes.isEmpty, bytes.count <= 3, bytes.allSatisfy({ $0 >= 48 && $0 <= 57 }) else { return nil }
    return Int(part)
  }
  private static func isHexDigit(_ byte: UInt8) -> Bool {
    (byte >= 48 && byte <= 57) || (byte >= 97 && byte <= 102)
  }
  private static func isLinkLocalHostCandidate(_ sdp: String) -> Bool {
    let parts = sdp.split(whereSeparator: { $0.isWhitespace })
    guard parts.count >= 8,
          parts[0].hasPrefix("candidate:"),
          parts[6] == "typ",
          parts[7] == "host" else { return false }
    let rawAddress = parts[4].split(separator: "%", maxSplits: 1, omittingEmptySubsequences: false).first ?? parts[4]
    let address = rawAddress.lowercased()
    let ipv4 = address.hasPrefix("::ffff:") ? String(address.dropFirst(7)) : address
    let octets = ipv4.split(separator: ".", omittingEmptySubsequences: false)
    if octets.count == 4, octets[0] == "169", octets[1] == "254",
       let third = parseIPv4Octet(octets[2]), let fourth = parseIPv4Octet(octets[3]) {
      return third <= 255 && fourth <= 255
    }
    let utf8 = Array(address.utf8)
    guard utf8.count >= 5,
          utf8[0] == UInt8(ascii: "f"),
          utf8[1] == UInt8(ascii: "e"),
          (utf8[2] == UInt8(ascii: "8") || utf8[2] == UInt8(ascii: "9") ||
           utf8[2] == UInt8(ascii: "a") || utf8[2] == UInt8(ascii: "b")),
          isHexDigit(utf8[3]),
          utf8[4] == UInt8(ascii: ":") else { return false }
    return true
  }
  private func countCandidate(_ sdp: String, side: String) {
    guard diagnostics else { return }
    let parts = sdp.split(whereSeparator: { $0.isWhitespace })
    let kind = parts.firstIndex(of: "typ").flatMap { $0 + 1 < parts.count ? String(parts[$0 + 1]) : nil } ?? "unknown"
    let safeKind = ["host", "srflx", "prflx", "relay"].contains(kind) ? kind : "unknown"
    let key = side + "_" + safeKind
    candidateCounts[key, default: 0] += 1
    if candidateCounts[key] == 1 { diagnose("candidate-kind") }
  }
  func begin(fallbackServers: [[String: Any]]) {
    post("iceConfig")
    diagnose("config-requested")
    timer = Timer.scheduledTimer(withTimeInterval: seconds("iceConfigMs", 8_000) + seconds("iceConfigBridgeMs", 500), repeats: false) { [weak self] _ in
      self?.diagnose("config-deadline")
      self?.start(servers: fallbackServers, source: "native-deadline")
    }
  }
  func receive(_ message: [String: Any]) {
    guard !stopped, message["epoch"] as? String == epoch,
          message["attemptId"] as? String == attempt else { return }
    switch message["type"] as? String {
    case "iceConfig":
      if peer == nil { relayAfterDirect = message["relayAfterDirect"] as? Bool == true }
      let servers = message["iceServers"] as? [[String: Any]] ?? []
      let policy = message["iceTransportPolicy"] as? String
      diagnose(peer == nil ? "config-received" : "config-late-ignored", serverSummary(servers))
      start(servers: servers, source: "bridge", transportPolicy: policy)
    case "answer":
      guard let peer, let sdp = message["sdp"] as? String, sdp.utf8.count <= 64_000 else { return }
      if message["relayAfterDirect"] as? Bool == true { relayAfterDirect = true }
      retryRelay = retryRelay && message["retryRelay"] as? Bool == true
      let connectLimit = seconds("connectMs", 15_000)
      let directLimit = (message["directConnectMs"] as? Double).map { max(1, $0 / 1000) }
      let connectDeadline = message["directFallbackReady"] as? Bool == true
        ? min(connectLimit, seconds("autoDirectConnectMs", 6_000))
        : min(connectLimit, directLimit ?? connectLimit)
      peer.setRemoteDescription(RTCSessionDescription(type: .answer, sdp: sdp)) { [weak self] error in
        DispatchQueue.main.async {
          guard let self, !self.stopped else { return }
          guard error == nil else { self.fail("answer"); return }
          self.diagnose("answer-applied")
          self.deadline(connectDeadline, "connect-timeout")
          self.exchangeUntil = Date().addingTimeInterval(self.seconds("exchangeMs", 30_000))
          self.pollIce()
        }
      }
    case "ice": receiveIce(message)
    case "fallback": fail("host", retry: message["retry"] as? Bool != false)
    default: break
    }
  }
  private func start(servers: [[String: Any]], source: String, transportPolicy: String? = nil) {
    guard !stopped, peer == nil else { return }
    timer?.invalidate()
    let config = RTCConfiguration()
    config.sdpSemantics = .unifiedPlan
    config.bundlePolicy = .maxBundle
    if transportPolicy == "relay" {
      config.iceTransportPolicy = .relay
    } else if transportPolicy == "all" {
      config.iceTransportPolicy = .all
    }
    config.iceServers = servers.compactMap { server in
      let urls = (server["urls"] as? [String]) ?? (server["urls"] as? String).map { [$0] } ?? []
      guard !urls.isEmpty else { return nil }
      return RTCIceServer(urlStrings: urls, username: server["username"] as? String,
                         credential: server["credential"] as? String)
    }
    configuredTurnCount = serverSummary(servers)["turnUrlCount"] as? Int ?? 0
    retryRelay = source == "native-deadline"
    diagnose("config-applied", [
      "source": source,
      "serverCount": config.iceServers.count,
      "transportPolicy": transportPolicy == "relay" ? "relay" : "all",
    ])
    let constraints = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
    guard let rtc = Self.factory.peerConnection(with: config, constraints: constraints, delegate: self) else {
      fail("setup"); return
    }
    peer = rtc
    let direction = RTCRtpTransceiverInit()
    direction.direction = .recvOnly
    RemoteDesktopCodecPreference.apply(to: rtc.addTransceiver(of: .video, init: direction),
                                       capabilities: Self.videoCapabilities)
    rtc.addTransceiver(of: .audio, init: direction)
    channel = rtc.dataChannel(forLabel: "input-v1", configuration: RTCDataChannelConfiguration())
    channel?.delegate = self
    let moveConfig = RTCDataChannelConfiguration()
    moveConfig.isOrdered = false
    moveConfig.maxRetransmits = 0
    moveChannel = rtc.dataChannel(forLabel: "input-move-v1", configuration: moveConfig)
    moveChannel?.delegate = self
    rtc.offer(for: constraints) { [weak self] description, error in
      DispatchQueue.main.async {
        guard let self, !self.stopped else { return }
        guard let description, error == nil else { self.fail("offer"); return }
        rtc.setLocalDescription(description) { [weak self] error in
          DispatchQueue.main.async {
            guard let self, !self.stopped else { return }
            guard error == nil else { self.fail("offer"); return }
            if self.trickle || rtc.iceGatheringState == .complete { self.sendOffer() }
            else {
              self.timer = Timer.scheduledTimer(withTimeInterval: self.seconds("legacyGatherMs", 5_000), repeats: false) { [weak self] _ in self?.sendOffer() }
            }
          }
        }
      }
    }
    statsTimer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in self?.reportStats() }
  }
  private func sendOffer() {
    guard !stopped, !offerSent, let sdp = peer?.localDescription?.sdp else { return }
    offerSent = true
    diagnose("offer-sent")
    deadline(seconds("answerMs", 45_000), "answer-timeout")
    post("offer", ["sdp": sdp])
  }
  private func deadline(_ duration: Double, _ reason: String) {
    timer?.invalidate()
    timer = Timer.scheduledTimer(withTimeInterval: duration, repeats: false) { [weak self] _ in
      guard let self, self.peer?.connectionState != .connected else { return }
      self.fail(reason)
    }
  }
  func updateFirstFrameDeadline(active: Bool) {
    guard active, !stopped, !frameReady, peer?.connectionState == .connected else {
      firstFrameTimer?.invalidate()
      firstFrameTimer = nil
      return
    }
    guard firstFrameTimer == nil else { return }
    firstFrameTimer = Timer.scheduledTimer(withTimeInterval: 5, repeats: false) { [weak self] timer in
      guard let self, self.firstFrameTimer === timer else { return }
      self.firstFrameTimer = nil
      guard !self.stopped, !self.frameReady, self.peer?.connectionState == .connected,
            UIApplication.shared.applicationState == .active else { return }
      self.fail("first-frame-timeout")
    }
  }
  private func pollIce() {
    guard !stopped, trickle, peer?.remoteDescription != nil, pending == nil,
          Date() < exchangeUntil else { return }
    let batch = Array(candidates.dropFirst(localAck).prefix(16))
    exchange += 1
    pending = (exchange, batch.count)
    diagnose("exchange-sent", ["exchangeId": exchange, "batchCount": batch.count])
    post("ice", ["candidates": batch, "after": remoteAfter, "exchangeId": exchange])
    scheduleIce(4.5)
  }
  private func scheduleIce(_ seconds: Double) {
    iceTimer?.invalidate()
    iceTimer = Timer.scheduledTimer(withTimeInterval: seconds, repeats: false) { [weak self] _ in
      self?.pending = nil
      self?.pollIce()
    }
  }
  private func receiveIce(_ message: [String: Any]) {
    guard let batch = pending,
          RemoteDesktopBridgeNumber.integer(message["exchangeId"]) == batch.id, let peer else { return }
    iceTimer?.invalidate()
    if message["error"] as? Bool == true { diagnose("exchange-error"); pending = nil; scheduleIce(1); return }
    guard let values = message["candidates"] as? [[String: Any]], values.count <= 16,
          let next = RemoteDesktopBridgeNumber.integer(message["next"]), next == remoteAfter + values.count, next <= 128 else {
      fail("candidates"); return
    }
    func add(_ index: Int) {
      guard !stopped, pending?.id == batch.id else { return }
      if index == values.count {
        localAck += batch.count
        remoteAfter = next
        pending = nil
        if batch.count > 0 || !values.isEmpty { diagnose("exchange-applied") }
        if !(message["complete"] as? Bool == true && peer.iceGatheringState == .complete && localAck == candidates.count) {
          scheduleIce(seconds("pollMs", 250))
        }
        return
      }
      let value = values[index]
      guard let sdp = value["candidate"] as? String, sdp.utf8.count <= 4096,
            let line = RemoteDesktopBridgeNumber.integer(value["sdpMLineIndex"]), line >= 0, line <= 65535 else {
        fail("candidates"); return
      }
      let key = "\(value["sdpMid"] as? String ?? ""):\(line):\(sdp)"
      if remoteSeen.contains(key) { add(index + 1); return }
      guard remoteSeen.count < 128 else { fail("candidates"); return }
      peer.add(RTCIceCandidate(sdp: sdp, sdpMLineIndex: Int32(line), sdpMid: value["sdpMid"] as? String)) { [weak self] error in
        DispatchQueue.main.async {
          guard let self, !self.stopped else { return }
          guard error == nil else { self.fail("candidates"); return }
          self.remoteSeen.insert(key)
          self.countCandidate(sdp, side: "remote")
          add(index + 1)
        }
      }
    }
    add(0)
  }
  func stop() {
    guard !stopped else { return }
    stopped = true
    cancelPendingSends()
    pendingViewChallenge = nil
    for task in [timer, iceTimer, disconnectTimer, firstFrameTimer, statsTimer] { task?.invalidate() }
    if let sink { track?.remove(sink) }
    sink?.onFrame = nil
    sink = nil
    track = nil
    audioTrack?.isEnabled = false
    audioTrack = nil
    moveChannel?.delegate = nil
    moveChannel?.close()
    moveChannel = nil
    channel?.delegate = nil
    channel?.close()
    channel = nil
    peer?.delegate = nil
    peer?.close()
    peer = nil
    emit = { _ in }
    onFrame = { _ in false }
  }
  private func isUnorderedMoveBatch(_ events: [[String: Any]]) -> Bool {
    guard !events.isEmpty else { return false }
    return events.allSatisfy { event in
      guard let kind = event["kind"] as? String else { return false }
      if kind == "move" { return true }
      guard kind == "touch", let touches = event["touches"] as? [[String: Any]], !touches.isEmpty else {
        return false
      }
      return touches.allSatisfy {
        let phase = $0["phase"] as? String
        return phase == "moved" || phase == "stationary"
      }
    }
  }
  func cancelPendingSends() {
    sendGeneration &+= 1
  }
  private var canSend: Bool {
    !stopped && !isPresenting() && UIApplication.shared.applicationState == .active
  }
  func sendInput(_ message: [String: Any], completion: @escaping (Bool) -> Void) {
    guard let sequence = RemoteDesktopBridgeNumber.integer(message["sequence"]), sequence >= 0,
          let events = message["events"] as? [[String: Any]], events.count <= 64,
          !recoveringFrame || events.allSatisfy({ $0["kind"] as? String == "release" }) else {
      completion(false)
      return
    }
    send(["sequence": sequence, "events": events], sequence: sequence,
         allowMove: isUnorderedMoveBatch(events), completion: completion)
  }
  func sendRequest(_ message: [String: Any], completion: @escaping (Bool) -> Void) {
    guard let id = message["id"] as? String, !id.isEmpty, id.utf8.count <= 64,
          let request = message["request"] as? [String: Any] else {
      completion(false)
      return
    }
    send(["type": "request", "id": id, "request": request], completion: completion)
  }
  private func send(_ envelope: [String: Any], sequence: Int? = nil, allowMove: Bool = false,
                    completion: @escaping (Bool) -> Void) {
    guard canSend, let peer, let channel, pendingSends < 64 else {
      completion(false)
      return
    }
    let generation = sendGeneration
    let move = allowMove ? moveChannel : nil
    pendingSends += 1
    sendQueue.async { [weak self] in
      let target = Self.writableChannel(peer, channel, move)
      let data: Data? = DispatchQueue.main.sync {
        guard let self, let target, self.sendGeneration == generation, self.canSend,
              self.peer === peer, self.channel === channel else { return nil }
        var packet = envelope
        if target !== channel { packet["after"] = self.lastReliableSequence }
        guard JSONSerialization.isValidJSONObject(packet),
              let data = try? JSONSerialization.data(withJSONObject: packet),
              data.count <= 32_768 else { return nil }
        return data
      }
      let sent = data.map { target?.sendData(RTCDataBuffer(data: $0, isBinary: false)) == true } ?? false
      DispatchQueue.main.async { [weak self] in
        if let self {
          self.pendingSends -= 1
          if sent, target === channel, let sequence {
            self.lastReliableSequence = max(self.lastReliableSequence, sequence)
          }
        }
        completion(sent)
      }
    }
  }
  private static func writableChannel(_ peer: RTCPeerConnection, _ channel: RTCDataChannel,
                                      _ move: RTCDataChannel?) -> RTCDataChannel? {
    guard peer.connectionState == .connected, channel.readyState == .open else { return nil }
    if let move, move !== channel, move.readyState == .open, move.bufferedAmount < 16384 {
      return move
    }
    return channel.bufferedAmount < 16384 ? channel : nil
  }
  func retryDelay(reason: String?, delays: [Double], retries: inout Int) -> Double? {
    if relayAfterDirect && ["connect-timeout", "transport", "disconnected", "candidates"].contains(reason ?? "") {
      retries = 0
    }
    let limit = reason == "connect-timeout" && configuredTurnCount == 0 && !retryRelay ? min(1, delays.count) : delays.count
    guard retries < limit else { return nil }
    let delay = delays[retries]
    retries += 1
    return delay / 1000
  }
  private func fail(_ reason: String, retry: Bool = true) {
    diagnose("failed", ["reason": reason])
    post("fallback", ["reason": reason, "retry": retry])
    stop()
  }
  func resetStats() {
    statsSample = nil
    statsRevision += 1
  }
  private func reportStats() {
    guard !stopped, !statsBusy, UIApplication.shared.applicationState == .active,
          let peer, peer.connectionState == .connected else { return }
    statsBusy = true
    let revision = statsRevision
    peer.statistics { [weak self] report in
      DispatchQueue.main.async {
        guard let self, !self.stopped else { return }
        self.statsBusy = false
        guard self.statsRevision == revision, UIApplication.shared.applicationState == .active,
              self.peer?.connectionState == .connected else { return }
        let rows = Array(report.statistics.values)
        let videos = rows.filter { $0.type == "inbound-rtp" && (($0.values["kind"] as? String) ?? ($0.values["mediaType"] as? String)) == "video" }
        let video = videos.first
        let transport = (video?.values["transportId"] as? String)
          .map { report.statistics[$0] } ?? rows.first(where: { $0.type == "transport" && $0.values["selectedCandidatePairId"] != nil })
        let pairID = transport?.values["selectedCandidatePairId"] as? String
        let pair = pairID.flatMap { report.statistics[$0] }
        let localCandidate = (pair?.values["localCandidateId"] as? String).flatMap { report.statistics[$0] }
        let remoteCandidate = (pair?.values["remoteCandidateId"] as? String).flatMap { report.statistics[$0] }
        let local = localCandidate?.values["candidateType"] as? String
        let remote = remoteCandidate?.values["candidateType"] as? String
        let localNetwork = localCandidate?.values["networkType"] as? String
        let proto = localCandidate?.values["protocol"] as? String
        let relayProto = localCandidate?.values["relayProtocol"] as? String
        if let local, let remote {
          let signature = [local, remote, localNetwork ?? "", proto ?? "", relayProto ?? ""].joined(separator: "/")
          if signature != self.lastPairKinds {
            self.lastPairKinds = signature
            var fields: [String: Any] = ["localKind": local, "remoteKind": remote]
            if let localNetwork { fields["localNetwork"] = localNetwork }
            if let proto { fields["protocol"] = proto }
            if let relayProto { fields["relayProtocol"] = relayProto }
            self.diagnose("selected-pair", fields)
          }
        }
        var data: [String: Any] = ["transport": local == "relay" || remote == "relay" ? "relay" : (local != nil && remote != nil ? "direct" : "video")]
        if let rtt = pair?.values["currentRoundTripTime"] as? Double { data["latencyMs"] = rtt * 1000 }
        if let video, video.timestamp_us.isFinite {
          func counter(_ key: String, signed: Bool = false) -> Int? {
            guard let value = RemoteDesktopBridgeNumber.integer(video.values[key]), signed || value >= 0 else { return nil }
            return value
          }
          let receivedCounter = counter("packetsReceived")
          let lostCounter = counter("packetsLost", signed: true)
          let sample = StatsSample(id: video.id, ssrc: counter("ssrc"), path: pair?.id,
                                   time: video.timestamp_us, bytes: counter("bytesReceived"),
                                   frames: counter("framesDecoded"), received: receivedCounter,
                                   lost: lostCounter, lossBaseReceived: receivedCounter,
                                   lossBaseLost: lostCounter, lossBaseTime: video.timestamp_us,
                                   unambiguous: videos.count == 1 && pair != nil)
          let previous = self.statsSample
          self.statsSample = sample
          if let previous, sample.id == previous.id, sample.ssrc == previous.ssrc, sample.path == previous.path {
            let elapsed = (sample.time - previous.time) / 1_000_000
            if elapsed <= 0 { self.statsSample = nil }
            else {
              func delta(_ value: Int?, _ before: Int?) -> Double? {
                guard let value, let before, value >= before else { return nil }
                return Double(value - before)
              }
              if let bytes = delta(sample.bytes, previous.bytes) { data["bytesPerSecond"] = bytes / elapsed }
              if elapsed <= 5 && sample.unambiguous && previous.unambiguous {
                if let frames = delta(sample.frames, previous.frames) { data["decodedFps"] = frames / elapsed }
                let carriedElapsed = (sample.time - previous.lossBaseTime) / 1_000_000
                let useCarried = carriedElapsed > 0 && carriedElapsed <= 5
                let baseReceived = useCarried ? previous.lossBaseReceived : previous.received
                let baseLost = useCarried ? previous.lossBaseLost : previous.lost
                let baseTime = useCarried ? previous.lossBaseTime : previous.time
                if let received = delta(sample.received, baseReceived),
                   let lost = delta(sample.lost, baseLost),
                   received + lost > 0 {
                  let total = received + lost
                  if lost == 0 {
                    data["packetLossPercent"] = 0.0
                  } else if total >= 20 {
                    data["packetLossPercent"] = lost * 100 / total
                  } else {
                    var carried = sample
                    carried.lossBaseReceived = baseReceived
                    carried.lossBaseLost = baseLost
                    carried.lossBaseTime = baseTime
                    self.statsSample = carried
                  }
                }
              }
            }
          }
        } else { self.statsSample = nil }
        self.post("network", data)
      }
    }
  }
  func peerConnection(_ peerConnection: RTCPeerConnection, didGenerate candidate: RTCIceCandidate) {
    DispatchQueue.main.async { [weak self] in
      guard let self, !self.stopped else { return }
      if Self.isLinkLocalHostCandidate(candidate.sdp) {
        if self.diagnostics { self.candidateCounts["local_link_local", default: 0] += 1 }
        return
      }
      self.countCandidate(candidate.sdp, side: "local")
      guard self.trickle else { return }
      guard self.candidates.count < 128 else {
        if self.diagnostics { self.candidateCounts["local_capped", default: 0] += 1 }
        return
      }
      var value: [String: Any] = ["candidate": candidate.sdp, "sdpMLineIndex": Int(candidate.sdpMLineIndex)]
      if let mid = candidate.sdpMid { value["sdpMid"] = mid }
      self.candidates.append(value)
    }
  }
  func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceGatheringState) {
    DispatchQueue.main.async { [weak self] in
      self?.diagnose("gathering", ["stateCode": newState.rawValue])
      if newState == .complete && self?.trickle == false { self?.sendOffer() }
    }
  }
  func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCPeerConnectionState) {
    DispatchQueue.main.async { [weak self] in
      guard let self, !self.stopped, self.peer === peerConnection else { return }
      self.diagnose("connection", ["stateCode": newState.rawValue])
      if newState == .disconnected || newState == .failed || newState == .closed {
        self.cancelPendingSends()
      }
      if self.privacyActive && (self.wasConnected || self.frameReady) &&
          (newState == .disconnected || newState == .failed || newState == .closed) {
        self.post("channelClosed")
        return
      }
      if newState == .failed || newState == .closed { self.fail("transport") }
      else if newState == .disconnected {
        self.updateFirstFrameDeadline(active: false)
        self.resetStats()
        guard self.disconnectTimer == nil else { return }
        self.recoveringFrame = true
        self.frameReady = false
        self.sink?.discardPending()
        self.post("reconnecting")
        self.disconnectTimer = Timer.scheduledTimer(withTimeInterval: self.seconds("disconnectedMs", 5_000), repeats: false) { [weak self] _ in self?.fail("disconnected") }
      } else if newState == .connected {
        self.wasConnected = true
        self.timer?.invalidate()
        self.disconnectTimer?.invalidate()
        self.disconnectTimer = nil
        self.updateFirstFrameDeadline(active: UIApplication.shared.applicationState == .active)
      }
    }
  }
  func peerConnection(_ peerConnection: RTCPeerConnection, didStartReceivingOn transceiver: RTCRtpTransceiver) {
    DispatchQueue.main.async { [weak self] in
      guard let self, !self.stopped else { return }
      if let audio = transceiver.receiver.track as? RTCAudioTrack {
        self.audioTrack = audio
        audio.isEnabled = self.audio
      }
      guard let video = transceiver.receiver.track as? RTCVideoTrack else { return }
      self.resetStats()
      if let sink = self.sink {
        sink.onFrame = nil
        self.track?.remove(sink)
      }
      let sink = RemoteDesktopFrameSink()
      sink.onFrame = { [weak self] frame in
        guard let self, !self.stopped, self.disconnectTimer == nil else { return true }
        guard self.onFrame(frame) else { return false }
        if !self.frameReady {
          self.recoveringFrame = false
          self.frameReady = true
          self.updateFirstFrameDeadline(active: false)
          self.diagnose("first-frame")
          self.post("videoFrameReady")
          self.post("streaming")
        }
        return true
      }
      self.sink = sink
      self.track = video
      video.add(sink)
    }
  }
  func dataChannel(_ dataChannel: RTCDataChannel, didReceiveMessageWith buffer: RTCDataBuffer) {
    guard !buffer.isBinary, buffer.data.count <= 80_000 else { return }
    DispatchQueue.main.async { [weak self] in
      guard let self, !self.stopped, self.channel === dataChannel,
            let message = try? JSONSerialization.jsonObject(with: buffer.data) as? [String: Any] else { return }
      if message["type"] as? String == "viewPing",
         let challenge = message["challenge"] as? String, challenge.utf8.count <= 64,
         dataChannel.readyState == .open {
        self.pendingViewChallenge = challenge
        self.replyToViewChallenge()
      } else if message["type"] as? String == "cursor", UIApplication.shared.applicationState == .active {
        self.post("nativeCursor", ["cursor": message["cursor"] ?? NSNull()])
      } else if message["type"] as? String == "windowDisplay",
                UIApplication.shared.applicationState == .active,
                let id = message["id"] as? String, id.utf8.count <= 64,
                let serial = message["serial"] as? Int {
        self.post("windowDisplay", ["id": id, "serial": serial])
      } else if message["type"] as? String == "reply",
                let id = message["id"] as? String, !id.isEmpty, id.utf8.count <= 64 {
        var reply: [String: Any] = ["id": id, "ok": message["ok"] as? Bool == true]
        if let result = message["result"] { reply["result"] = result }
        if let error = message["error"] as? String { reply["error"] = error }
        self.post("channelReply", reply)
      }
    }
  }
  func replyToViewChallenge() {
    guard !stopped, isPresenting(), isPresentationAuthorized(), let challenge = pendingViewChallenge,
          let channel, channel.readyState == .open else { return }
    if channel.sendData(RTCDataBuffer(data: Data(challenge.utf8), isBinary: false)) {
      pendingViewChallenge = nil
    }
  }
  func dataChannelDidChangeState(_ dataChannel: RTCDataChannel) {
    guard dataChannel.readyState == .closed else { return }
    DispatchQueue.main.async { [weak self, weak dataChannel] in
      guard let self, let dataChannel, self.privacyActive, !self.stopped,
            self.channel === dataChannel else { return }
      self.post("channelClosed")
    }
  }
  func peerConnection(_ peerConnection: RTCPeerConnection, didChange stateChanged: RTCSignalingState) {}
  func peerConnection(_ peerConnection: RTCPeerConnection, didAdd stream: RTCMediaStream) {}
  func peerConnection(_ peerConnection: RTCPeerConnection, didRemove stream: RTCMediaStream) {}
  func peerConnectionShouldNegotiate(_ peerConnection: RTCPeerConnection) {}
  func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceConnectionState) {
    DispatchQueue.main.async { [weak self] in self?.diagnose("ice-state", ["stateCode": newState.rawValue]) }
  }
  func peerConnection(_ peerConnection: RTCPeerConnection, didFailToGatherIceCandidate event: RTCIceCandidateErrorEvent) {
    let code = event.errorCode
    let kind = event.url.hasPrefix("turns:") ? "turns" : (event.url.hasPrefix("turn:") ? "turn" : "stun")
    let transport = event.url.hasPrefix("turns:") ? "tls" : (event.url.contains("transport=tcp") ? "tcp" : "udp")
    DispatchQueue.main.async { [weak self] in
      self?.diagnose("ice-error", ["errorCode": code, "serverKind": kind, "transportKind": transport])
    }
  }
  func peerConnection(_ peerConnection: RTCPeerConnection, didRemove candidates: [RTCIceCandidate]) {}
  func peerConnection(_ peerConnection: RTCPeerConnection, didOpen dataChannel: RTCDataChannel) {}
}

private final class RemoteDesktopFrameSink: NSObject, RTCVideoRenderer {
  var onFrame: ((RTCVideoFrame) -> Bool)?
  private let lock = NSLock()
  private var latest: RTCVideoFrame?
  private var revision = 0
  private var queued = false
  func discardPending() {
    lock.lock()
    latest = nil
    revision &+= 1
    lock.unlock()
  }
  func setSize(_ size: CGSize) {}
  func renderFrame(_ frame: RTCVideoFrame?) {
    guard let frame else { return }
    lock.lock()
    latest = frame
    revision &+= 1
    if queued { lock.unlock(); return }
    queued = true
    lock.unlock()
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      self.lock.lock()
      let frame = self.latest
      let revision = self.revision
      self.latest = nil
      self.queued = false
      self.lock.unlock()
      if let frame { self.deliver(frame, revision: revision, retries: 2) }
    }
  }
  private func deliver(_ frame: RTCVideoFrame, revision: Int, retries: Int) {
    guard onFrame?(frame) == false, retries > 0 else { return }
    DispatchQueue.main.asyncAfter(deadline: .now() + 1.0 / 60) { [weak self] in
      guard let self else { return }
      self.lock.lock()
      let current = self.revision == revision
      self.lock.unlock()
      if current { self.deliver(frame, revision: revision, retries: retries - 1) }
    }
  }
}
