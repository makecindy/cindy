final class UIApplication {
  enum State { case active, background }
  static let shared = UIApplication()
  var applicationState = State.active
}
func RTCInitializeSSL() {}
protocol RTCPeerConnectionDelegate: AnyObject {}
protocol RTCDataChannelDelegate: AnyObject {}
protocol RTCVideoRenderer: AnyObject {
  func setSize(_ size: CGSize)
  func renderFrame(_ frame: RTCVideoFrame?)
}
final class RTCDefaultVideoEncoderFactory {}
final class RTCDefaultVideoDecoderFactory {}
final class RTCPeerConnectionFactory {
  static var latest: RTCPeerConnection!
  static var latestConfig: RTCConfiguration!
  init(encoderFactory: RTCDefaultVideoEncoderFactory, decoderFactory: RTCDefaultVideoDecoderFactory) {}
  func peerConnection(with: RTCConfiguration, constraints: RTCMediaConstraints, delegate: RTCPeerConnectionDelegate) -> RTCPeerConnection? {
    let peer = RTCPeerConnection(); peer.delegate = delegate; Self.latest = peer; Self.latestConfig = with; return peer
  }
}
enum RTCSignalingState { case stable }
enum RTCIceConnectionState: Int { case connected }
enum RTCIceGatheringState: Int { case gathering, complete }
enum RTCPeerConnectionState: Int { case new, connected, disconnected, failed, closed }
final class RTCIceCandidateErrorEvent { var errorCode = 701; var url = "stun:test.invalid:3478" }
final class RTCConfiguration {
  enum Semantics { case unifiedPlan }
  enum BundlePolicy { case balanced, maxBundle }
  enum IceTransportPolicy { case all, relay }
  var bundlePolicy = BundlePolicy.balanced
  var iceTransportPolicy = IceTransportPolicy.all
  var sdpSemantics = Semantics.unifiedPlan
  var iceServers: [RTCIceServer] = []
}
final class RTCIceServer {
  let urls: [String]
  let username: String?
  let credential: String?
  init(urlStrings: [String], username: String?, credential: String?) {
    self.urls = urlStrings; self.username = username; self.credential = credential
  }
}
final class RTCMediaConstraints {
  init(mandatoryConstraints: [String: String]?, optionalConstraints: [String: String]?) {}
}
final class RTCSessionDescription {
  enum Kind { case offer, answer }
  let sdp: String
  init(type: Kind, sdp: String) { self.sdp = sdp }
}
final class RTCRtpTransceiverInit {
  enum Direction { case recvOnly }
  var direction = Direction.recvOnly
}
class RTCMediaStreamTrack {}
final class RTCAudioTrack: RTCMediaStreamTrack { var isEnabled = false }
final class RTCVideoFrame {}
final class RTCVideoTrack: RTCMediaStreamTrack {
  var sink: RTCVideoRenderer?
  func add(_ sink: RTCVideoRenderer) { self.sink = sink }
  func remove(_ sink: RTCVideoRenderer) { self.sink = nil }
}
final class RTCRtpTransceiver {
  final class Receiver { var track: RTCMediaStreamTrack? }
  let receiver = Receiver()
  var codecPreferences: [RTCRtpCodecCapability] = []
  func setCodecPreferences(_ codecs: [RTCRtpCodecCapability]?, error: ()) throws { codecPreferences = codecs ?? [] }
}
final class RTCRtpCodecCapability {
  let name: String; let parameters: [String: String]
  init(_ name: String, _ parameters: [String: String] = [:]) { self.name = name; self.parameters = parameters }
}
final class RTCRtpCapabilities { var codecs: [RTCRtpCodecCapability] = [] }
let kRTCMediaStreamTrackKindVideo = "video"
extension RTCPeerConnectionFactory {
  static let capabilities = [RTCRtpCodecCapability("VP8"), RTCRtpCodecCapability("rtx"),
    RTCRtpCodecCapability("H264", ["packetization-mode": "0"]), RTCRtpCodecCapability("H264", ["packetization-mode": "1"]),
    RTCRtpCodecCapability("VP9"), RTCRtpCodecCapability("red")]
  func rtpReceiverCapabilities(forKind: String) -> RTCRtpCapabilities {
    let value = RTCRtpCapabilities(); value.codecs = Self.capabilities; return value
  }
}
final class RTCMediaStream {}
final class RTCDataChannelConfiguration {
  var isOrdered = true
  var maxRetransmits: Int32 = -1
}
final class RTCDataBuffer {
  let data: Data; let isBinary: Bool
  init(data: Data, isBinary: Bool) { self.data = data; self.isBinary = isBinary }
}
final class RTCDataChannel {
  enum State { case open, closed }
  weak var delegate: RTCDataChannelDelegate?
  var readyState = State.open
  var beforeBufferRead: (() -> Void)?
  var beforeSend: (() -> Void)?
  var sendSucceeds = true
  private var buffered = 0
  var bufferedAmount: Int {
    get { beforeBufferRead?(); return buffered }
    set { buffered = newValue }
  }
  var sent: [Data] = []
  var closes = 0
  func sendData(_ data: RTCDataBuffer) -> Bool {
    beforeSend?()
    guard sendSucceeds else { return false }
    sent.append(data.data)
    return true
  }
  func close() { closes += 1; readyState = .closed }
}
final class RTCIceCandidate {
  let sdp: String; let sdpMLineIndex: Int32; let sdpMid: String?
  init(sdp: String, sdpMLineIndex: Int32, sdpMid: String?) {
    self.sdp = sdp; self.sdpMLineIndex = sdpMLineIndex; self.sdpMid = sdpMid
  }
}
final class RTCStatistics {
  var type = ""; var values: [String: Any] = [:]; var timestamp_us = 0.0; var id = ""
}
final class RTCStatisticsReport { var statistics: [String: RTCStatistics] = [:] }
final class RTCPeerConnection {
  enum Media { case video, audio }
  weak var delegate: RTCPeerConnectionDelegate?
  var localDescription: RTCSessionDescription?
  var remoteDescription: RTCSessionDescription?
  var iceGatheringState = RTCIceGatheringState.complete
  var connectionState = RTCPeerConnectionState.new
  let channel = RTCDataChannel()
  let moveChannel = RTCDataChannel()
  var lastMoveConfig: RTCDataChannelConfiguration?
  var offerCallback: ((RTCSessionDescription?, Error?) -> Void)?
  var answerCallback: ((Error?) -> Void)?
  var candidateCallbacks: [(Error?) -> Void] = []
  var closes = 0
  var answers = 0
  var transceivers: [Media: RTCRtpTransceiver] = [:]
  func addTransceiver(of media: Media, init: RTCRtpTransceiverInit) -> RTCRtpTransceiver? {
    let value = RTCRtpTransceiver(); transceivers[media] = value; return value
  }
  func dataChannel(forLabel label: String, configuration: RTCDataChannelConfiguration) -> RTCDataChannel? {
    if label == "input-move-v1" { lastMoveConfig = configuration; return moveChannel }
    return channel
  }
  func offer(for: RTCMediaConstraints, completionHandler: @escaping (RTCSessionDescription?, Error?) -> Void) { offerCallback = completionHandler }
  func setLocalDescription(_ description: RTCSessionDescription, completionHandler: @escaping (Error?) -> Void) { localDescription = description; completionHandler(nil) }
  func setRemoteDescription(_ description: RTCSessionDescription, completionHandler: @escaping (Error?) -> Void) { answers += 1; remoteDescription = description; answerCallback = completionHandler }
  func add(_ candidate: RTCIceCandidate, completionHandler: @escaping (Error?) -> Void) { candidateCallbacks.append(completionHandler) }
  var statsReport = RTCStatisticsReport()
  func statistics(_ completionHandler: @escaping (RTCStatisticsReport) -> Void) { completionHandler(statsReport) }
  func close() { closes += 1; connectionState = .closed }
}

private extension RemoteDesktopReceiver {
  func sendInputAndWait(_ message: [String: Any]) -> Bool {
    var result: Bool?
    sendInput(message) { sent in
      assert(Thread.isMainThread && result == nil)
      result = sent
    }
    ReceiverTests.until { result != nil }
    return result!
  }
  var pendingDeadline: Timer? { timer }
  var pendingFirstFrame: Timer? { firstFrameTimer }
}

@main
struct ReceiverTests {
  static func until(_ condition: () -> Bool) {
    let deadline = Date().addingTimeInterval(2)
    while !condition() && Date() < deadline { drain(0.002) }
    assert(condition())
  }
  static func drain(_ seconds: Double = 0.02) { RunLoop.main.run(until: Date().addingTimeInterval(seconds)) }
  static func main() {
    func message(_ receiver: RemoteDesktopReceiver, _ type: String, _ data: [String: Any] = [:]) -> [String: Any] {
      data.merging(["type": type, "epoch": receiver.epoch, "attemptId": receiver.attempt]) { _, value in value }
    }
    func start(privacyActive: Bool = false, disconnectedMs: Double = 30) -> (RemoteDesktopReceiver, RTCPeerConnection) {
      let receiver = RemoteDesktopReceiver(epoch: "lease", audio: false, trickle: true,
                                           net: ["disconnectedMs": disconnectedMs], privacyActive: privacyActive)
      receiver.receive(message(receiver, "iceConfig"))
      return (receiver, RTCPeerConnectionFactory.latest)
    }
    for round in 0..<60 {
      let (receiver, peer) = start(privacyActive: true)
      var events: [[String: Any]] = []
      receiver.emit = { [weak receiver] event in
        events.append(event)
        if event["type"] as? String == "channelClosed" { receiver?.stop() }
      }
      receiver.peerConnection(peer, didChange: RTCPeerConnectionState.connected)
      peer.moveChannel.readyState = .closed
      receiver.dataChannelDidChangeState(peer.moveChannel)
      receiver.dataChannelDidChangeState(peer.channel)
      drain(0.002)
      assert(events.isEmpty && peer.closes == 0)
      let states: [RTCPeerConnectionState] = [.failed, .disconnected, .closed]
      let state = states[round % states.count]
      if round.isMultiple(of: 2) { receiver.peerConnection(peer, didChange: state) }
      peer.channel.readyState = .closed
      receiver.dataChannelDidChangeState(peer.channel)
      receiver.dataChannelDidChangeState(peer.channel)
      receiver.peerConnection(peer, didChange: state)
      drain(0.005)
      assert(events.count == 1 && events.first?["type"] as? String == "channelClosed")
      assert(events.first?["attemptId"] as? String == receiver.attempt)
      assert(events.first?["epoch"] as? String == receiver.epoch)
      assert(peer.closes == 1 && peer.channel.closes == 1 && peer.moveChannel.closes == 1)
    }
    let (retired, retiredPeer) = start(privacyActive: true)
    retired.emit = { _ in assertionFailure("retired receiver posted an event") }
    retiredPeer.channel.readyState = .closed
    retired.dataChannelDidChangeState(retiredPeer.channel)
    retired.stop()
    let (ordinary, ordinaryPeer) = start()
    ordinary.emit = { _ in assertionFailure("ordinary receiver posted a protected event") }
    ordinaryPeer.channel.readyState = .closed
    ordinary.dataChannelDidChangeState(ordinaryPeer.channel)
    drain()
    assert(ordinaryPeer.closes == 0)
    ordinary.stop()
    let bridge = RemoteDesktopReceiver(epoch: "lease", audio: false, trickle: true, net: [:])
    bridge.receive(message(bridge, "iceConfig", ["iceServers": [
      ["urls": ["turn:first.test:3478"], "username": "unit", "credential": "placeholder"],
      ["urls": ["turns:second.test:5349?transport=tcp"], "username": "unit", "credential": "placeholder"],
    ]]))
    let applied = RTCPeerConnectionFactory.latestConfig!
    assert(applied.bundlePolicy == .maxBundle)
    assert(applied.iceTransportPolicy == .all)
    assert(applied.iceServers.map(\.urls) == [["turn:first.test:3478"], ["turns:second.test:5349?transport=tcp"]])
    assert(applied.iceServers.allSatisfy { $0.username == "unit" && $0.credential == "placeholder" })
    bridge.stop()
    let relayBridge = RemoteDesktopReceiver(epoch: "lease", audio: false, trickle: true, net: [:])
    relayBridge.receive(message(relayBridge, "iceConfig", [
      "iceTransportPolicy": "relay",
      "iceServers": [["urls": ["turn:first.test:3478"], "username": "unit", "credential": "placeholder"]],
    ]))
    assert(RTCPeerConnectionFactory.latestConfig!.iceTransportPolicy == .relay)
    let delays = [1000.0, 3000.0, 8000.0]
    var used = 1
    assert(relayBridge.retryDelay(reason: "connect-timeout", delays: delays, retries: &used) == 3)
    assert(used == 2)
    relayBridge.stop()
    let probe = RemoteDesktopReceiver(epoch: "lease", audio: false, trickle: true, net: [:])
    probe.receive(message(probe, "iceConfig", ["relayAfterDirect": true]))
    used = 1
    assert(probe.retryDelay(reason: "host", delays: delays, retries: &used) == 3)
    assert(probe.retryDelay(reason: "connect-timeout", delays: delays, retries: &used) == 1)
    assert(used == 1)
    probe.stop()
    let (direct, directPeer) = start()
    direct.receive(message(direct, "iceConfig", ["relayAfterDirect": true]))
    assert(direct.retryDelay(reason: "connect-timeout", delays: delays, retries: &used) == nil)
    var directFailure: String?
    direct.emit = { if $0["type"] as? String == "fallback" { directFailure = $0["reason"] as? String } }
    direct.receive(message(direct, "answer", ["sdp": "answer", "directConnectMs": NSNumber(value: 4000)]))
    assert(direct.pendingDeadline == nil)
    directPeer.answerCallback?(nil); drain()
    assert((3...4).contains(direct.pendingDeadline!.fireDate.timeIntervalSinceNow))
    direct.pendingDeadline?.fire()
    assert(directFailure == "connect-timeout" && directPeer.closes == 1)
    let (lateConfig, latePeer) = start()
    lateConfig.receive(message(lateConfig, "answer", ["sdp": "answer", "relayAfterDirect": true]))
    latePeer.answerCallback?(nil); drain()
    assert(lateConfig.retryDelay(reason: "connect-timeout", delays: delays, retries: &used) == 1)
    lateConfig.stop()
    let (relay, relayPeer) = start()
    relay.receive(message(relay, "answer", ["sdp": "answer"]))
    relayPeer.answerCallback?(nil); drain()
    assert((14...15).contains(relay.pendingDeadline!.fireDate.timeIntervalSinceNow))
    relayPeer.connectionState = .connected
    relay.peerConnection(relayPeer, didChange: RTCPeerConnectionState.connected); drain()
    assert(relay.pendingDeadline?.isValid != true && relayPeer.closes == 0)
    let initialWait = relay.pendingFirstFrame!
    assert((4...5).contains(initialWait.fireDate.timeIntervalSinceNow))
    relay.peerConnection(relayPeer, didChange: RTCPeerConnectionState.connected); drain()
    assert(relay.pendingFirstFrame === initialWait)
    relay.updateFirstFrameDeadline(active: false)
    assert(!initialWait.isValid && relay.pendingFirstFrame == nil)
    relay.updateFirstFrameDeadline(active: true)
    let resumedWait = relay.pendingFirstFrame!
    relayPeer.connectionState = .disconnected
    relay.peerConnection(relayPeer, didChange: RTCPeerConnectionState.disconnected); drain(0.005)
    assert(!resumedWait.isValid && relay.pendingFirstFrame == nil)
    relayPeer.connectionState = .connected
    relay.peerConnection(relayPeer, didChange: RTCPeerConnectionState.connected); drain()
    var frameFailures: [String] = []
    relay.emit = { if $0["type"] as? String == "fallback" { frameFailures.append($0["reason"] as! String) } }
    let expiredWait = relay.pendingFirstFrame!
    expiredWait.fire(); expiredWait.fire()
    assert(frameFailures == ["first-frame-timeout"] && relayPeer.closes == 1)
    used = 1
    assert(relay.retryDelay(reason: frameFailures.first, delays: delays, retries: &used) == 3)
    assert(relay.retryDelay(reason: frameFailures.first, delays: delays, retries: &used) == 8)
    assert(relay.retryDelay(reason: frameFailures.first, delays: delays, retries: &used) == nil)
    let (old, oldPeer) = start()
    assert(oldPeer.transceivers[.video]!.codecPreferences.map { "\($0.name)\($0.parameters["packetization-mode"] ?? "")" }
      == ["H2641", "H2640", "VP8", "rtx", "VP9", "red"])
    assert(oldPeer.transceivers[.audio]!.codecPreferences.isEmpty)
    old.stop(); old.stop()
    assert(oldPeer.closes == 1 && oldPeer.channel.closes == 1)
    let (current, peer) = start()
    current.receive(message(old, "answer", ["sdp": "stale"]))
    current.receive(message(old, "fallback"))
    assert(peer.answers == 0 && peer.closes == 0)
    var events: [String] = []
    current.emit = { events.append($0["type"] as! String) }
    oldPeer.offerCallback?(RTCSessionDescription(type: .offer, sdp: "late"), nil)
    drain()
    assert(events.isEmpty && oldPeer.localDescription == nil)
    current.receive(message(current, "answer", ["sdp": "answer"]))
    current.peerConnection(peer, didChange: RTCPeerConnectionState.disconnected)
    drain()
    current.stop(); let count = events.count
    peer.answerCallback?(nil); drain(0.06)
    assert(events.count == count && peer.closes == 1)

    for ready in [true, false] {
      let direct = RemoteDesktopReceiver(epoch: "lease", audio: false, trickle: true,
        net: ["autoDirectConnectMs": 30.0, "connectMs": 15_000.0])
      var timedOut = false
      direct.emit = { if $0["reason"] as? String == "connect-timeout" { timedOut = true } }
      direct.receive(message(direct, "iceConfig"))
      let connection = RTCPeerConnectionFactory.latest!
      direct.receive(message(direct, "answer", ["sdp": "answer", "directFallbackReady": ready]))
      connection.answerCallback?(nil)
      drain(0.1)
      assert(timedOut == ready)
      direct.stop()
    }

    let (ice, icePeer) = start()
    var iceEvents: [[String: Any]] = []
    ice.emit = { iceEvents.append($0) }
    ice.receive(message(ice, "answer", ["sdp": "answer"]))
    icePeer.answerCallback?(nil); drain()
    let exchange = iceEvents.first { $0["type"] as? String == "ice" }!["exchangeId"] as! Int
    let candidate: [String: Any] = ["candidate": "candidate:one", "sdpMLineIndex": Double(0)]
    ice.receive(message(old, "ice", ["exchangeId": exchange, "candidates": [candidate], "next": 1]))
    assert(icePeer.candidateCallbacks.isEmpty)
    ice.receive(message(ice, "ice", ["exchangeId": exchange + 1, "candidates": [candidate], "next": 1]))
    assert(icePeer.candidateCallbacks.isEmpty)
    ice.receive(message(ice, "ice", ["exchangeId": Double(exchange), "candidates": [candidate], "next": Double(1)]))
    assert(icePeer.candidateCallbacks.count == 1)
    ice.stop(); let iceCount = iceEvents.count
    icePeer.candidateCallbacks[0](nil); drain()
    assert(iceEvents.count == iceCount)

    let (numeric, numericPeer) = start()
    var numericEvents: [[String: Any]] = []
    numeric.emit = { numericEvents.append($0) }
    numeric.peerConnection(numericPeer, didGenerate: RTCIceCandidate(sdp: "candidate:local", sdpMLineIndex: 0, sdpMid: "0"))
    drain()
    numeric.receive(message(numeric, "answer", ["sdp": "answer"]))
    numericPeer.answerCallback?(nil); drain()
    let sent = numericEvents.first { $0["type"] as? String == "ice" }!
    let numericID = Double(sent["exchangeId"] as! Int)
    numeric.receive(message(numeric, "ice", ["exchangeId": numericID, "candidates": [candidate], "next": Double(1)]))
    assert(numericPeer.candidateCallbacks.count == 1)
    numericPeer.candidateCallbacks[0](nil); drain(0.3)
    let next = numericEvents.last { $0["type"] as? String == "ice" }!
    assert(next["after"] as? Int == 1)
    assert((next["candidates"] as? [[String: Any]])?.isEmpty == true)
    numericPeer.connectionState = .connected
    assert(numeric.sendInputAndWait(["sequence": Double(1), "events": [["type": "move"]]]))
    assert(!numeric.sendInputAndWait(["sequence": true, "events": [["type": "move"]]]))
    assert(!numeric.sendInputAndWait(["sequence": 1.5, "events": [["type": "move"]]]))
    numeric.stop()

    let slowConfig = RemoteDesktopReceiver(epoch: "slow", audio: false, trickle: true, net: ["iceConfigMs": 8_000.0])
    let beforeConfig = RTCPeerConnectionFactory.latest
    slowConfig.begin(fallbackServers: [])
    drain(3.6)
    assert(RTCPeerConnectionFactory.latest === beforeConfig)
    slowConfig.receive(message(slowConfig, "iceConfig"))
    assert(RTCPeerConnectionFactory.latest !== beforeConfig)
    slowConfig.stop()

    for relay in [true, false] {
      let expired = RemoteDesktopReceiver(epoch: "late", audio: false, trickle: true, net: [:])
      expired.begin(fallbackServers: [])
      expired.pendingDeadline?.fire()
      expired.receive(message(expired, "answer", ["sdp": "answer", "retryRelay": relay]))
      RTCPeerConnectionFactory.latest.answerCallback?(nil); drain()
      var consumed = 1
      let wait = expired.retryDelay(reason: "connect-timeout", delays: delays, retries: &consumed)
      assert(wait == (relay ? 3 : nil))
      expired.stop()
    }

    let (frames, framePeer) = start(disconnectedMs: 5000)
    let transceiver = RTCRtpTransceiver()
    let track = RTCVideoTrack()
    transceiver.receiver.track = track
    var rendered = 0
    framePeer.connectionState = .connected
    frames.peerConnection(framePeer, didChange: RTCPeerConnectionState.connected)
    frames.onFrame = { _ in false }
    frames.peerConnection(framePeer, didStartReceivingOn: transceiver); drain()
    let sink = track.sink!
    let firstFrameWait = frames.pendingFirstFrame!
    sink.renderFrame(RTCVideoFrame()); drain()
    assert(firstFrameWait.isValid)
    frames.onFrame = { _ in rendered += 1; return true }
    sink.renderFrame(RTCVideoFrame()); drain()
    assert(!firstFrameWait.isValid && frames.pendingFirstFrame == nil)
    frames.updateFirstFrameDeadline(active: true)
    assert(frames.pendingFirstFrame == nil && framePeer.closes == 0)
    assert(rendered == 1)
    framePeer.connectionState = .disconnected
    frames.peerConnection(framePeer, didChange: RTCPeerConnectionState.disconnected); drain()
    sink.renderFrame(RTCVideoFrame()); drain()
    assert(rendered == 1)
    framePeer.connectionState = .connected
    frames.peerConnection(framePeer, didChange: RTCPeerConnectionState.connected); drain()
    let recoveryWait = frames.pendingFirstFrame!
    assert(recoveryWait.isValid && framePeer.closes == 0)
    sink.renderFrame(RTCVideoFrame()); drain()
    assert(!recoveryWait.isValid && frames.pendingFirstFrame == nil && rendered == 2)
    sink.renderFrame(RTCVideoFrame())
    frames.stop(); drain()
    assert(rendered == 2 && track.sink == nil)

    let (busy, busyPeer) = start()
    busy.peerConnection(busyPeer, didStartReceivingOn: transceiver); drain()
    let busySink = track.sink!
    let skipped = RTCVideoFrame(), final = RTCVideoFrame(), newer = RTCVideoFrame()
    var attempts: [RTCVideoFrame] = []
    busy.onFrame = { frame in
      attempts.append(frame)
      return attempts.count == 2
    }
    busySink.renderFrame(skipped)
    busySink.renderFrame(final); drain(0.09)
    assert(attempts.count == 2 && attempts.allSatisfy { $0 === final })
    attempts.removeAll()
    busy.onFrame = { frame in
      attempts.append(frame)
      if frame === final { busySink.renderFrame(newer) }
      return frame === newer
    }
    busySink.renderFrame(final); drain(0.09)
    assert(attempts.count == 2 && attempts[0] === final && attempts[1] === newer)
    attempts.removeAll()
    busy.onFrame = { frame in attempts.append(frame); return false }
    busySink.renderFrame(final); drain(0.12)
    assert(attempts.count == 3)
    busy.onFrame = { frame in attempts.append(frame); busy.stop(); return false }
    busySink.renderFrame(newer); drain(0.09)
    assert(attempts.count == 4 && track.sink == nil)
    let reconnecting = RemoteDesktopReceiver(epoch: "video", audio: false, trickle: true, net: [:])
    reconnecting.receive(message(reconnecting, "iceConfig"))
    let reconnectingPeer = RTCPeerConnectionFactory.latest!
    var streams = 0
    reconnecting.emit = { if $0["type"] as? String == "streaming" { streams += 1 } }
    reconnecting.onFrame = { _ in true }
    reconnecting.peerConnection(reconnectingPeer, didStartReceivingOn: transceiver); drain()
    let reconnectingSink = track.sink!
    reconnectingSink.renderFrame(RTCVideoFrame()); drain()
    assert(streams == 1)
    reconnecting.peerConnection(reconnectingPeer, didChange: RTCPeerConnectionState.disconnected)
    reconnectingSink.renderFrame(RTCVideoFrame()); drain()
    reconnecting.peerConnection(reconnectingPeer, didChange: RTCPeerConnectionState.connected); drain()
    reconnectingPeer.connectionState = .connected
    let textEvents = [["kind": "text", "text": "synthetic"]]
    let forwarded = reconnecting.sendInputAndWait(["sequence": 1, "events": textEvents])
    guard streams == 1, !forwarded else {
      print("Before fresh frame: streams=\(streams), forwarded=\(forwarded)")
      exit(1)
    }
    assert(reconnecting.sendInputAndWait(["sequence": 2, "events": [["kind": "release"]]]))
    reconnectingSink.renderFrame(RTCVideoFrame()); drain()
    assert(streams == 2 && reconnecting.sendInputAndWait(["sequence": 3, "events": textEvents]))
    reconnecting.stop()

    let (view, viewPeer) = start()
    var presenting = false; var authorized = false
    view.isPresenting = { presenting }; view.isPresentationAuthorized = { authorized }
    UIApplication.shared.applicationState = .background
    let ping = RTCDataBuffer(data: Data("{\"type\":\"viewPing\",\"challenge\":\"nonce\"}".utf8), isBinary: false)
    view.dataChannel(viewPeer.channel, didReceiveMessageWith: ping); drain()
    assert(viewPeer.channel.sent.isEmpty)
    authorized = true; view.replyToViewChallenge(); assert(viewPeer.channel.sent.isEmpty)
    authorized = false
    presenting = true; view.replyToViewChallenge(); assert(viewPeer.channel.sent.isEmpty)
    authorized = true; view.replyToViewChallenge(); view.replyToViewChallenge()
    assert(viewPeer.channel.sent == [Data("nonce".utf8)])
    authorized = false; view.dataChannel(viewPeer.channel, didReceiveMessageWith: ping); drain()
    view.stop(); authorized = true; view.replyToViewChallenge()
    assert(viewPeer.channel.sent.count == 1)
    UIApplication.shared.applicationState = .active

    let (recovered, recoveredPeer) = start()
    recovered.peerConnection(recoveredPeer, didChange: RTCPeerConnectionState.disconnected)
    recoveredPeer.connectionState = .connected
    recovered.peerConnection(recoveredPeer, didChange: RTCPeerConnectionState.connected); drain(0.06)
    let stoppedWait = recovered.pendingFirstFrame!
    assert(recoveredPeer.closes == 0); recovered.stop()
    assert(!stoppedWait.isValid)
    let (failed, failedPeer) = start()
    var failures = 0
    failed.emit = { if $0["type"] as? String == "fallback" { failures += 1 } }
    failed.peerConnection(failedPeer, didChange: RTCPeerConnectionState.disconnected); drain(0.08)
    assert(failures == 1 && failedPeer.closes == 1)
    failed.stop(); assert(failedPeer.closes == 1)
    let (measured, measuredPeer) = start()
    measuredPeer.connectionState = .connected
    var samples: [[String: Any]] = []
    measured.emit = { if $0["type"] as? String == "network" { samples.append($0) } }
    func sample(_ us: Double, _ frames: Int, _ received: Int, _ lost: Int) {
      let rtp = RTCStatistics(); rtp.type = "inbound-rtp"; rtp.id = "stream"; rtp.timestamp_us = us
      rtp.values = ["kind": "video", "framesDecoded": NSNumber(value: frames),
                    "packetsReceived": NSNumber(value: received), "packetsLost": NSNumber(value: lost)]
      let transport = RTCStatistics(); transport.type = "transport"
      transport.values = ["selectedCandidatePairId": "pair"]
      let pair = RTCStatistics(); pair.id = "pair"; pair.type = "candidate-pair"
      measuredPeer.statsReport.statistics = ["stream": rtp, "transport": transport, "pair": pair]
      drain(1.04)
    }
    sample(1_000_000, 13, 0, -2)
    assert(samples.last?["type"] as? String == "network" && samples.last?["decodedFps"] == nil)
    sample(2_500_000, 15, 99, -1)
    assert(samples.last?["decodedFps"] as? Double == 4.0 / 3.0)
    assert(samples.last?["packetLossPercent"] as? Double == 1)
    sample(3_500_000, 15, 100, -2)
    assert(samples.last?["decodedFps"] as? Double == 0 && samples.last?["packetLossPercent"] == nil)
    measured.resetStats()
    sample(4_500_000, 16, 101, -2)
    assert(samples.last?["decodedFps"] == nil && samples.last?["packetLossPercent"] == nil)
    sample(5_500_000, 17, 110, -1)
    assert(samples.last?["packetLossPercent"] == nil)
    sample(6_500_000, 18, 121, -2)
    assert(samples.last?["packetLossPercent"] as? Double == 0)
    sample(7_500_000, 19, 129, 0)
    assert(samples.last?["packetLossPercent"] == nil)
    sample(8_500_000, 20, 137, 2)
    assert(samples.last?["packetLossPercent"] as? Double == 20)
    sample(9_500_000, 21, 142, 3)
    assert(samples.last?["packetLossPercent"] == nil)
    sample(13_500_000, 22, 145, 3)
    assert(samples.last?["packetLossPercent"] == nil)
    sample(14_500_000, 23, 245, 103)
    assert(samples.last?["packetLossPercent"] as? Double == 50)
    sample(15_500_000, 24, 250, 104)
    assert(samples.last?["packetLossPercent"] == nil)
    sample(19_500_000, 25, 253, 104)
    assert(samples.last?["packetLossPercent"] == nil)
    sample(20_500_000, 26, 257, 105)
    assert(samples.last?["packetLossPercent"] == nil)
    sample(21_500_000, 27, 272, 105)
    assert(samples.last?["packetLossPercent"] as? Double == 5)
    measured.stop()

    let filtered = RemoteDesktopReceiver(epoch: "lease", audio: false, trickle: true, net: ["pollMs": 20.0], diagnostics: true)
    var filteredEvents: [[String: Any]] = []
    filtered.emit = { filteredEvents.append($0) }
    filtered.receive(message(filtered, "iceConfig", [
      "iceTransportPolicy": "all",
      "iceServers": [["urls": ["turn:first.test:3478"], "username": "unit", "credential": "placeholder"]],
    ]))
    let filteredPeer = RTCPeerConnectionFactory.latest!
    let skippedCandidates = [
      "candidate:1 1 udp 2122260223 169.254.49.51 60254 typ host generation 0",
      "candidate:2 1 tcp 1518280447 169.254.182.221 9 typ host tcptype active",
      "candidate:3 1 udp 2122260223 fe80::b6:9199:a91:9a4c 51234 typ host",
      "candidate:4 1 udp 2122260223 FEBF::1%en15 51234 typ host",
      "candidate:5 1 udp 2122260223 ::ffff:169.254.10.2 51234 typ host",
    ]
    let keptCandidates = [
      "candidate:10 1 udp 2122063615 192.168.68.59 62232 typ host generation 0",
      "candidate:11 1 udp 2121801471 100.82.251.65 57013 typ host generation 0",
      "candidate:12 1 udp 2122199807 fd7a:115c:a1e0::1601:bdb5 38403 typ host",
      "candidate:13 1 udp 2122260223 240e:3b7:1::10 5353 typ host",
      "candidate:14 1 udp 1685855999 169.254.1.2 5000 typ srflx raddr 192.168.68.59 rport 5000",
      "candidate:15 1 udp 41885439 101.132.33.83 54321 typ relay raddr 169.254.49.51 rport 60254",
      "candidate:16 1 udp 2122260223 169.254.300.1 5000 typ host",
      "candidate:17 1 udp 2122260223 fec0::1 5000 typ host",
    ]
    for sdp in skippedCandidates + keptCandidates {
      filtered.peerConnection(filteredPeer, didGenerate: RTCIceCandidate(sdp: sdp, sdpMLineIndex: 0, sdpMid: "0"))
    }
    for i in 0..<125 {
      filtered.peerConnection(
        filteredPeer,
        didGenerate: RTCIceCandidate(
          sdp: "candidate:\(100 + i) 1 udp 2122063615 192.168.68.96 \(20000 + i) typ host",
          sdpMLineIndex: 0,
          sdpMid: "0"
        )
      )
    }
    drain()
    assert(filteredPeer.closes == 0)
    assert(!filteredEvents.contains { $0["type"] as? String == "fallback" })
    filtered.receive(message(filtered, "answer", ["sdp": "answer"]))
    filteredPeer.answerCallback?(nil); drain()
    var sentCandidates: [[String: Any]] = []
    for _ in 0..<10 {
      guard let iceReq = filteredEvents.last(where: { $0["type"] as? String == "ice" }),
            let id = iceReq["exchangeId"] as? Int,
            let batch = iceReq["candidates"] as? [[String: Any]] else { break }
      sentCandidates.append(contentsOf: batch)
      let prevCount = filteredEvents.count
      filtered.receive(message(filtered, "ice", ["exchangeId": Double(id), "candidates": [], "next": Double(0)]))
      drain(0.05)
      if batch.isEmpty || filteredEvents.count == prevCount { break }
    }
    assert(sentCandidates.count == 128)
    let sentSdps = sentCandidates.compactMap { $0["candidate"] as? String }
    for skipped in skippedCandidates { assert(!sentSdps.contains(skipped)) }
    for kept in keptCandidates { assert(sentSdps.contains(kept)) }
    let diagEvents = filteredEvents.filter { $0["type"] as? String == "rtcDiagnostic" }
    let appliedDiag = diagEvents.first { $0["stage"] as? String == "config-applied" }!
    assert(appliedDiag["transportPolicy"] as? String == "all")
    let latestDiag = diagEvents.last!
    assert(latestDiag["local_link_local"] as? Int == skippedCandidates.count)
    assert(latestDiag["local_capped"] as? Int == 5)
    filteredPeer.connectionState = .connected
    let transportStat = RTCStatistics(); transportStat.type = "transport"; transportStat.id = "t"
    transportStat.values = ["selectedCandidatePairId": "p"]
    let pairStat = RTCStatistics(); pairStat.type = "candidate-pair"; pairStat.id = "p"
    pairStat.values = ["localCandidateId": "lc", "remoteCandidateId": "rc", "currentRoundTripTime": 0.042]
    let localCand = RTCStatistics(); localCand.type = "local-candidate"; localCand.id = "lc"
    localCand.values = ["candidateType": "relay", "networkType": "cellular", "protocol": "udp", "relayProtocol": "udp"]
    let remoteCand = RTCStatistics(); remoteCand.type = "remote-candidate"; remoteCand.id = "rc"
    remoteCand.values = ["candidateType": "prflx"]
    filteredPeer.statsReport.statistics = ["t": transportStat, "p": pairStat, "lc": localCand, "rc": remoteCand]
    drain(1.04)
    let pairDiag = filteredEvents.last { $0["type"] as? String == "rtcDiagnostic" && $0["stage"] as? String == "selected-pair" }!
    assert(pairDiag["localKind"] as? String == "relay")
    assert(pairDiag["remoteKind"] as? String == "prflx")
    assert(pairDiag["localNetwork"] as? String == "cellular")
    assert(pairDiag["protocol"] as? String == "udp")
    assert(pairDiag["relayProtocol"] as? String == "udp")
    filtered.stop()

    let release: [String: Any] = ["sequence": 12, "events": [["kind": "release"]]]
    let move: [String: Any] = ["sequence": 13, "events": [["kind": "move", "x": 0.3, "y": 0.5]]]
    let request: [String: Any] = ["id": "check", "request": ["op": "heartbeat"]]
    let (ordered, orderedPeer) = start()
    orderedPeer.connectionState = .connected
    let gate = DispatchSemaphore(value: 0)
    var replies: [String] = []
    orderedPeer.channel.beforeSend = {
      assert(!Thread.isMainThread)
      DispatchQueue.main.async {
        assert(replies.isEmpty)
        gate.signal()
      }
      assert(gate.wait(timeout: .now() + 2) == .success)
    }
    ordered.sendInput(release) { sent in
      assert(Thread.isMainThread && sent)
      replies.append("release")
    }
    ordered.sendInput(move) { sent in
      assert(Thread.isMainThread && sent)
      replies.append("move")
    }
    assert(replies.isEmpty)
    until { replies.count == 2 }
    assert(replies == ["release", "move"])
    let orderedMove = try! JSONSerialization.jsonObject(with: orderedPeer.moveChannel.sent[0]) as! [String: Any]
    assert(orderedMove["after"] as? Int == 12)
    orderedPeer.channel.beforeSend = { assert(!Thread.isMainThread) }
    orderedPeer.channel.sendSucceeds = false
    assert(!ordered.sendInputAndWait(["sequence": 14, "events": [["kind": "release"]]]))
    assert(ordered.sendInputAndWait(["sequence": 15, "events": [["kind": "move", "x": 1, "y": 1]]]))
    let afterFailure = try! JSONSerialization.jsonObject(with: orderedPeer.moveChannel.sent[1]) as! [String: Any]
    assert(afterFailure["after"] as? Int == 12)
    orderedPeer.channel.sendSucceeds = true
    ordered.sendRequest(request) { sent in
      assert(Thread.isMainThread && sent)
      replies.append("request")
    }
    until { replies.count == 3 }
    let packet = try! JSONSerialization.jsonObject(with: orderedPeer.channel.sent[1]) as! [String: Any]
    assert(packet["type"] as? String == "request" && packet["id"] as? String == "check")
    ordered.stop()

    for event in ["stop", "background", "presentation", "disconnect", "cancel"] {
      let (pending, inputPeer) = start(disconnectedMs: 500)
      inputPeer.connectionState = .connected
      let resume = DispatchSemaphore(value: 0)
      var results: [Bool] = []
      inputPeer.channel.beforeBufferRead = {
        assert(!Thread.isMainThread)
        DispatchQueue.main.async {
          assert(results.isEmpty)
          switch event {
          case "stop": pending.stop()
          case "background": UIApplication.shared.applicationState = .background
          case "presentation": pending.isPresenting = { true }
          case "disconnect": pending.peerConnection(inputPeer, didChange: RTCPeerConnectionState.disconnected)
          default: pending.cancelPendingSends()
          }
          resume.signal()
        }
        assert(resume.wait(timeout: .now() + 2) == .success)
      }
      pending.sendInput(release) { results.append($0) }
      pending.sendInput(move) { results.append($0) }
      until { results.count == 2 }
      assert(results == [false, false])
      assert(inputPeer.channel.sent.isEmpty && inputPeer.moveChannel.sent.isEmpty)
      UIApplication.shared.applicationState = .active
      inputPeer.channel.beforeBufferRead = nil
      if event == "cancel" { assert(pending.sendInputAndWait(release)) }
      pending.stop()
    }

    let (fastMove, fastPeer) = start()
    fastPeer.connectionState = .connected
    fastPeer.channel.beforeBufferRead = { assert(!Thread.isMainThread, "Buffer queries must not block the UI") }
    fastPeer.moveChannel.beforeBufferRead = fastPeer.channel.beforeBufferRead
    fastPeer.channel.beforeSend = { assert(!Thread.isMainThread, "Data channel writes must not block the UI") }
    fastPeer.moveChannel.beforeSend = fastPeer.channel.beforeSend
    assert(fastPeer.lastMoveConfig?.isOrdered == false)
    assert(fastPeer.lastMoveConfig?.maxRetransmits == 0)
    assert(fastMove.sendInputAndWait(["sequence": 1, "events": [["kind": "move", "x": 0.25, "y": 0.5]]]))
    assert(fastPeer.moveChannel.sent.count == 1 && fastPeer.channel.sent.isEmpty)
    assert(fastMove.sendInputAndWait(["sequence": 2, "events": [["kind": "button", "button": 0, "down": true, "x": 0.25, "y": 0.5]]]))
    assert(fastPeer.channel.sent.count == 1)
    fastPeer.moveChannel.readyState = .closed
    assert(fastMove.sendInputAndWait(["sequence": 3, "events": [["kind": "move", "x": 0.3, "y": 0.5]]]))
    assert(fastPeer.channel.sent.count == 2)
    fastMove.stop()
    assert(fastPeer.moveChannel.closes == 1)
    let (resumed, resumedPeer) = start()
    resumedPeer.connectionState = .connected
    assert(resumed.epoch == fastMove.epoch)
    assert(resumed.sendInputAndWait(["sequence": 4, "events": [["kind": "move", "x": 0.4, "y": 0.5]]]))
    let firstMove = try! JSONSerialization.jsonObject(with: resumedPeer.moveChannel.sent[0]) as! [String: Any]
    assert(firstMove["sequence"] as? Int == 4 && firstMove["after"] as? Int == 0)
    assert(resumed.sendInputAndWait(["sequence": 5, "events": [["kind": "release"]]]))
    assert(resumed.sendInputAndWait(["sequence": 6, "events": [["kind": "move", "x": 0.5, "y": 0.5]]]))
    let followingMove = try! JSONSerialization.jsonObject(with: resumedPeer.moveChannel.sent[1]) as! [String: Any]
    assert(followingMove["sequence"] as? Int == 6 && followingMove["after"] as? Int == 5)
    resumedPeer.channel.bufferedAmount = 16384
    assert(resumed.sendInputAndWait(["sequence": 7, "events": [["kind": "move", "x": 0.6, "y": 0.5]]]))
    let congestedMove = try! JSONSerialization.jsonObject(with: resumedPeer.moveChannel.sent[2]) as! [String: Any]
    assert(congestedMove["sequence"] as? Int == 7 && congestedMove["after"] as? Int == 5)
    assert(!resumed.sendInputAndWait(["sequence": 8, "events": [["kind": "scroll", "dx": 0, "dy": 4]]]))
    assert(!resumed.sendInputAndWait(["sequence": 8, "events": [["kind": "release"]]]))
    assert(resumedPeer.moveChannel.sent.count == 3 && resumedPeer.channel.sent.count == 1)
    resumedPeer.moveChannel.bufferedAmount = 16384
    assert(!resumed.sendInputAndWait(["sequence": 9, "events": [["kind": "move", "x": 0.7, "y": 0.5]]]))
    resumedPeer.channel.bufferedAmount = 0
    resumedPeer.moveChannel.bufferedAmount = 0
    assert(resumed.sendInputAndWait(["sequence": 10, "events": [["kind": "button", "button": 0, "down": true, "x": 0.7, "y": 0.5]]]))
    assert(resumed.sendInputAndWait(["sequence": 11, "events": [["kind": "move", "x": 0.8, "y": 0.5]]]))
    let resumedMove = try! JSONSerialization.jsonObject(with: resumedPeer.moveChannel.sent[3]) as! [String: Any]
    assert(resumedMove["sequence"] as? Int == 11 && resumedMove["after"] as? Int == 10)
    assert(resumedPeer.moveChannel.sent.count == 4 && resumedPeer.channel.sent.count == 2)
    resumed.stop()
    let hevcOrder = RemoteDesktopCodecPreference.hardwareFirst([
      RTCRtpCodecCapability("VP8"),
      RTCRtpCodecCapability("H264", ["packetization-mode": "1"]),
      RTCRtpCodecCapability("H265"),
    ])
    assert(hevcOrder.map(\.name) == ["H265", "H264", "VP8"])
    print("Receiver lifecycle and network sampling tests passed")
  }
}
